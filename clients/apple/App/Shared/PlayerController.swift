import AVFoundation
import Foundation
import LanternCore
import Observation

@MainActor
@Observable
final class PlayerController {
    enum Target {
        case vod(VodTarget, VodRequest, PlaybackSession, VodLease?)
        case live(TvChannel, LiveVisit?)
        case catchup(TvChannel, CatchupProgramme, CatchupAttempt, CatchupLease)
        case recording(Recording, RecordingViewerLease?)
    }

    let target: Target
    let request: PlayRequest
    let ticket: Ticket
    let profileId: String
    let visitID: Int
    let originValue: String
    let heading: String
    let player = AVPlayer()
    private(set) var verified = false
    private(set) var paused = false
    private(set) var position: Double = 0
    private(set) var duration: Double = 0
    private(set) var message = ""
    private(set) var captionText = ""
    private(set) var captionId: String?
    private(set) var finishedNote: String?
    private(set) var nextEpisode: Episode?
    var controlsVisible = true

    @ObservationIgnored private weak var model: AppModel?
    private let http: LanternHTTP
    private let relay: LoopbackRelay
    private let sessionKey = RelayTable.randomToken()
    @ObservationIgnored private var startPosition: Double
    @ObservationIgnored private var lastPosition: Double
    @ObservationIgnored private var ended = false
    @ObservationIgnored private var closed = false
    @ObservationIgnored private var cues: [Vtt.Cue] = []
    @ObservationIgnored private var captionGeneration = 0
    @ObservationIgnored private var statusObservation: NSKeyValueObservation?
    @ObservationIgnored private var timeObserver: Any?
    @ObservationIgnored private var notifications: [NSObjectProtocol] = []
    @ObservationIgnored private var saver: Task<Void, Never>?
    @ObservationIgnored private var boundary: Task<Void, Never>?
    @ObservationIgnored private let liveReceivedAt: Double?

    private let progress: ProgressCoordinator?

    @ObservationIgnored private var lifetimesClosed = false

    @ObservationIgnored private var completionStarted = false

    init(model: AppModel, http: LanternHTTP, relay: LoopbackRelay, target: Target, request: PlayRequest, ticket: Ticket,
         profileId: String, start: Double, liveReceivedAt: Double? = nil)
    {
        self.model = model
        self.http = http
        self.relay = relay
        self.target = target
        self.request = request
        self.ticket = ticket
        self.profileId = profileId
        self.visitID = ticket.visitID
        self.originValue = http.origin.value
        self.liveReceivedAt = liveReceivedAt
        startPosition = max(0, start)
        lastPosition = max(0, start)
        heading = request.label
        switch target {
        case .vod, .recording:
            progress = ProgressCoordinator(profileId: profileId) { path, body, profile in
                _ = try await http.call(path, method: "POST", body: body, profile: profile)
            }
        case .live, .catchup:
            progress = nil
        }
        switch target {
        case let .vod(_, _, session, _): duration = session.duration
        case let .catchup(_, _, _, lease): duration = lease.duration
        case let .recording(recording, _): duration = recording.duration
        case .live: duration = 0
        }
    }

    var isLive: Bool { if case .live = target { return true }; return false }
    var isVod: Bool { if case .vod = target { return true }; return false }

    var vod: (target: VodTarget, request: VodRequest, session: PlaybackSession)? {
        if case let .vod(t, r, s, _) = target { return (t, r, s) }
        return nil
    }

    private var mediaClockOffset: Double {
        if case let .vod(_, _, session, _) = target { return session.mediaClockOffset }
        return 0
    }

    private func contentPosition() -> Double {
        let seconds = player.currentTime().seconds
        return seconds.isFinite ? max(0, seconds - mediaClockOffset) : 0
    }

    func attach(local: URL) {
        let asset = AVURLAsset(url: local)
        let item = AVPlayerItem(asset: asset)
        statusObservation = item.observe(\.status, options: [.new]) { [weak self] item, _ in
            let status = item.status
            Task { @MainActor in self?.statusChanged(status) }
        }
        notifications.append(NotificationCenter.default.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.playedToEnd() }
        })
        notifications.append(NotificationCenter.default.addObserver(forName: .AVPlayerItemFailedToPlayToEndTime, object: item, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.failed("Playback failed while loading media.") }
        })
        timeObserver = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.5, preferredTimescale: 600), queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
        player.replaceCurrentItem(with: item)
        startLifetimes()
    }

    private func startLifetimes() {
        switch target {
        case let .vod(_, _, _, lease?):
            Task { await lease.startHeartbeats { [weak self] error in Task { @MainActor in self?.ownershipLost(error) } } }
        case let .live(channel, visit):
            if let visit {
                Task { await visit.startRenewal { [weak self] ending in Task { @MainActor in self?.liveEnded(ending) } } }
            }
            watchBoundary(channel)
        case let .catchup(_, _, attempt, _):
            Task { await attempt.startHeartbeats { [weak self] error in Task { @MainActor in self?.catchupLost(error) } } }
        case let .recording(_, viewer?):
            Task { await viewer.startHeartbeats { [weak self] error in Task { @MainActor in self?.viewerLost(error) } } }
        default:
            break
        }
        if !isLive, !isCatchup {
            saver = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(10))
                    guard let self, !self.closed else { return }
                    if self.player.timeControlStatus == .playing { self.submitProgress() }
                }
            }
        }
    }

    private var isCatchup: Bool { if case .catchup = target { return true }; return false }

    private func statusChanged(_ status: AVPlayerItem.Status) {
        guard !closed else { return }
        switch status {
        case .readyToPlay where !verified:
            if isLive {
                verified = true
                player.play()
                return
            }
            let target = CMTime(seconds: startPosition + mediaClockOffset, preferredTimescale: 600)
            if startPosition + mediaClockOffset <= 0 {
                markVerified()
                return
            }
            player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] finished in
                Task { @MainActor in
                    guard let self, !self.closed else { return }
                    if finished { self.markVerified() } else { self.failed("Playback could not reach the requested position.") }
                }
            }
        case .failed:
            failed("Playback failed: this device could not open the media.")
        default:
            break
        }
    }

    private func markVerified() {
        verified = true
        lastPosition = contentPosition()
        message = ""
        player.play()
        if case let .vod(target, _, _, _) = target { Task { await initialCaptions(target) } }
    }

    private func tick() {
        guard !closed else { return }
        paused = player.timeControlStatus == .paused
        if verified, !isLive {
            position = contentPosition()
            lastPosition = position
            if !captionText.isEmpty || !cues.isEmpty {
                let text = Vtt.active(cues, at: position)
                if text != captionText { captionText = text }
            }
            if case .recording = target, let itemDuration = player.currentItem?.duration.seconds, itemDuration.isFinite {
                duration = max(duration, itemDuration)
            }
        }
    }

    func togglePlay() {
        guard !closed, verified else { return }
        if isLive {
            message = LiveLease.pauseUnavailable
            return
        }
        if player.timeControlStatus == .paused {
            player.play()
        } else {
            player.pause()
            submitProgress()
        }
        paused = player.timeControlStatus == .paused
    }

    func play() { if paused { togglePlay() } }
    func pause() { if !paused { togglePlay() } }

    func seek(toContent target: Double) {
        guard target.isFinite else { return }
        guard !closed, verified, !isLive else {
            if isLive, !closed { message = LiveLease.pauseUnavailable }
            return
        }
        let upper = duration > 0 ? max(0, duration - 1) : Double.greatestFiniteMagnitude
        let clamped = min(max(0, target), upper)
        player.seek(to: CMTime(seconds: clamped + mediaClockOffset, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
    }

    func skip(_ seconds: Double) {
        guard seconds.isFinite else { return }
        guard !closed, verified, !isLive else {
            if isLive, !closed { message = LiveLease.pauseUnavailable }
            return
        }
        seek(toContent: contentPosition() + seconds)
    }

    private func targetIdentity() -> String {
        switch target {
        case let .vod(t, _, _, _): return "vod:\(t.title.id):\(t.episode?.id ?? "none"):\(t.version.versionKey)"
        case let .live(channel, _): return "live:\(channel.id)"
        case let .catchup(channel, programme, _, _): return "catchup:\(channel.id):\(programme.id)"
        case let .recording(recording, _): return "recording:\(recording.id)"
        }
    }

    private func progressSave(completed: Bool) -> ProgressPlan.Save? {
        guard verified else { return nil }
        switch target {
        case let .vod(t, _, session, _):
            return ProgressPlan.vod(title: t.title, episode: t.episode, version: t.version, session: session,
                                    position: lastPosition, completed: completed, sessionKey: sessionKey)
        case let .recording(recording, _):
            return ProgressPlan.recording(recording, position: lastPosition, completed: completed)
        case .live, .catchup:
            return nil
        }
    }

    private func submitProgress() {
        guard !closed, let save = progressSave(completed: false) else { return }
        progress?.submit(save)
    }

    private func playedToEnd() {
        guard !closed, !ended else { return }
        if isCatchup {

            ended = true
            let closer: (@Sendable () async -> Void)? = lifetimesClosed ? nil : lifetimeCloser()
            lifetimesClosed = true
            releasePlayer()
            Task { _ = await AttemptTeardown.run(progress: nil, final: nil, close: closer) }
            finishedNote = "This programme finished."
            return
        }
        if isLive {
            liveEnded(.lost("This live stream ended. Open the channel again."))
            return
        }
        let total = duration
        if total > 0, contentPosition() < total - 2 {
            submitProgress()
            message = "The stream ended early. Choose Retry to continue from your saved position."
            return
        }
        ended = true
        lastPosition = total

        let completion = progressSave(completed: true)
        completionStarted = true
        let closer: (@Sendable () async -> Void)? = lifetimesClosed ? nil : lifetimeCloser()
        lifetimesClosed = true
        releasePlayer()
        let progress = self.progress
        let model = self.model
        let destination = (visitID: visitID, origin: originValue, profileId: profileId,
                           target: targetIdentity(), position: lastPosition)
        Task { [weak self] in
            let result = await AttemptTeardown.run(progress: progress, final: completion, close: closer)
            if let unsaved = result.unsaved {
                model?.recordUnsaved(UnsavedProgress(profileId: destination.profileId, visitID: destination.visitID,
                                                     origin: destination.origin, target: destination.target,
                                                     position: destination.position, save: unsaved))
            }
            self?.completionFinished(result)
        }
    }

    private func completionFinished(_ result: AttemptTeardown.Result) {
        guard !closed else { return }
        let saved: Bool
        if case .saved = result.progress { saved = true } else { saved = false }
        let note = saved ? "Your progress is saved." : "Lantern couldn’t confirm that your progress was saved."
        if case let .vod(t, _, _, _) = target, let episode = t.episode {
            let next = t.title.episode(after: episode)
            if let next, next.isPlayable {
                nextEpisode = next
                finishedNote = "Episode finished. \(note)"
            } else if next != nil {
                finishedNote = "Episode finished. \(note) The next episode has no playable file, so Lantern stops here."
            } else {
                finishedNote = "Finished. \(note)"
            }
        } else {
            finishedNote = "Finished. \(note)"
        }
    }

    private func failed(_ reason: String) {
        guard !closed else { return }
        stop(with: "\(reason) Your last verified position is kept.")
    }

    private func ownershipLost(_ error: LanternError) {
        stop(with: error.message == VodOwnership.invalid ? VodOwnership.invalid : VodOwnership.lost)
    }

    private func viewerLost(_ error: LanternError) {
        stop(with: "\(error.message) Playback stopped. Retry opens the recording again with a new viewer.")
    }

    private func catchupLost(_ error: LanternError) {
        if error.code == LiveLease.tunerPreempted { return stop(with: LiveLease.tunerPreemptedMessage) }
        if case let .api(_, message, _) = error { return stop(with: "\(message) \(Catchup.lost)") }
        stop(with: Catchup.lost)
    }

    private func liveEnded(_ ending: LiveVisit.Ending) {
        switch ending {
        case .tunerPreempted: stop(with: LiveLease.tunerPreemptedMessage)
        case let .lost(message): stop(with: message)
        }
    }

    private func watchBoundary(_ channel: TvChannel) {
        guard let change = channel.accessChangeAt else { return }
        guard let receivedAt = liveReceivedAt,
              let clock = GuideClock(serverTime: channel.serverTime, receivedAt: receivedAt),
              let remaining = clock.remainingAccessDelay(accessChangeAt: change, at: ProcessInfo.processInfo.systemUptime) else {
            stop(with: "Lantern sent a live access deadline this app cannot verify.")
            return
        }
        if remaining <= 0 {
            stop(with: "The programme changed. Open the channel again to check your profile’s access.")
            return
        }
        let delay = max(0, remaining - 1)
        boundary = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard let self, !Task.isCancelled, !self.closed else { return }
            self.stop(with: "The programme changed. Open the channel again to check your profile’s access.")
        }
    }

    private func stop(with message: String) {
        guard !closed else { return }
        let resume = verified ? lastPosition : startPosition
        let stopped = Stopped(request: retryRequest(at: resume), message: message, back: backRoute)
        teardown()
        model?.playerStopped(self, stopped: stopped)
    }

    func retryRequest(at position: Double) -> PlayRequest {
        switch target {
        case let .vod(t, _, _, _):
            var next = t
            next.start = position
            if next.options.burnIn == nil { next.options.subtitle = captionId ?? "off" }
            return .vod(next)
        case let .live(channel, _): return .live(channel: channel)
        case let .catchup(channel, programme, _, _): return .catchup(channel: channel, programme: programme)
        case let .recording(recording, _): return .recording(recording: recording, start: position)
        }
    }

    var backRoute: Route {
        switch target {
        case let .vod(t, _, _, _):
            return t.episode.map { .episode(titleId: t.title.id, episodeId: $0.id) } ?? .title(titleId: t.title.id)
        case let .live(channel, _), let .catchup(channel, _, _, _):
            return .channel(channelId: channel.id, notice: nil)
        case let .recording(recording, _):
            return .recording(recordingId: recording.id)
        }
    }

    func close() {
        guard !closed else { return }
        teardown()
    }

    func hideStop() -> Stopped {
        let resume = verified ? lastPosition : startPosition
        let stopped = Stopped(request: retryRequest(at: resume), message: "Playback stopped when Lantern was hidden. Your last verified position is kept.",
                              back: backRoute)
        teardown()
        return stopped
    }

    private func teardown() {
        if verified, !ended { lastPosition = contentPosition() }
        closed = true
        let final = completionStarted || isLive || isCatchup ? nil : progressSave(completed: false)
        let closer: (@Sendable () async -> Void)? = lifetimesClosed ? nil : lifetimeCloser()
        lifetimesClosed = true
        releasePlayer()

        guard !completionStarted else { return }
        let progress = self.progress, profileId = self.profileId, visitID = self.visitID, originValue = self.originValue
        let target = targetIdentity()
        let position = lastPosition
        let model = self.model
        Task { @MainActor in
            let result = await AttemptTeardown.run(progress: progress, final: final, close: closer)
            if let unsaved = result.unsaved {
                model?.recordUnsaved(UnsavedProgress(profileId: profileId, visitID: visitID, origin: originValue,
                                                     target: target, position: position, save: unsaved))
            }
        }
    }

    private func lifetimeCloser() -> @Sendable () async -> Void {
        let http = self.http, profileId = self.profileId
        switch target {
        case let .vod(_, _, session, lease):
            let sessionId = session.id
            return {
                await lease?.close()
                _ = await VodPreparation.stop(http, sessionId: sessionId, profileId: profileId)
            }
        case let .live(_, visit):
            return { await visit?.release() }
        case let .catchup(_, _, attempt, _):
            return {
                await attempt.close()
                await attempt.settled()
            }
        case let .recording(_, viewer):
            return {
                await viewer?.close()
                await viewer?.settled()
            }
        }
    }

    private func releasePlayer() {
        saver?.cancel()
        saver = nil
        boundary?.cancel()
        boundary = nil
        captionGeneration += 1
        statusObservation?.invalidate()
        statusObservation = nil
        for token in notifications { NotificationCenter.default.removeObserver(token) }
        notifications.removeAll()
        if let timeObserver { player.removeTimeObserver(timeObserver) }
        timeObserver = nil
        player.pause()
        player.replaceCurrentItem(with: nil)

        switch target {
        case let .vod(_, _, _, lease?): Task { await lease.close() }
        case let .recording(_, viewer?): Task { await viewer.stopRenewal() }
        case let .catchup(_, _, attempt, _): Task { await attempt.stopRenewal() }
        case let .live(_, visit?): Task { await visit.stopRenewal() }
        default: break
        }
        relay.stop()
    }

    struct TextTrack: Equatable, Identifiable {
        let id: String
        let label: String
        let path: String
        let language: String
    }

    var textTracks: [TextTrack] {
        guard case let .vod(t, _, session, _) = target else { return [] }
        var tracks: [TextTrack] = []
        if t.version.isRange {
            tracks += session.sidecars.map { TextTrack(id: $0.id, label: $0.label.isEmpty ? $0.language : $0.label, path: $0.url, language: $0.language) }
        } else if !t.version.isParts {
            tracks += t.version.subtitles.map { s in
                TextTrack(id: s.id, label: s.label.isEmpty ? s.language : s.label,
                          path: "/api/subtitles/\(URIEncoding.component(s.id))?profile=\(URIEncoding.component(profileId))", language: s.language)
            }
        }
        tracks += session.subtitles.filter { $0.supported && $0.url != nil }.map { track in
            TextTrack(id: "embedded-\(track.index)", label: "\(track.name) · embedded", path: track.url!, language: track.language)
        }
        return tracks
    }

    private func initialCaptions(_ t: VodTarget) async {
        guard t.options.burnIn == nil else { return }
        let tracks = textTracks
        let wanted: String?
        switch t.options.subtitle {
        case "off"?: wanted = nil
        case nil:
            let preference = model?.preferences?.subtitleLanguage
            wanted = tracks.first { Languages.matches($0.language, preference) }?.id
        case let explicit?: wanted = tracks.contains { $0.id == explicit } ? explicit : nil
        }
        if let wanted { await selectCaption(wanted) }
    }

    func selectCaption(_ id: String?) async {
        captionGeneration += 1
        let generation = captionGeneration
        cues = []
        captionText = ""
        captionId = id
        guard let id, let track = textTracks.first(where: { $0.id == id }) else { return }
        do {
            let text = try await http.text(path: track.path, profile: profileId)
            guard !closed, generation == captionGeneration else { return }
            cues = Vtt.parse(text)
            if cues.isEmpty { message = "This caption track has no readable cues." }
        } catch {
            if !closed, generation == captionGeneration {
                message = "Captions could not be loaded: \((error as? LanternError)?.message ?? LanternError.connection.message)"
            }
        }
    }

    func say(_ text: String) { message = text }

    func reopen(_ options: VodOptions) {
        guard case let .vod(t, _, _, _) = target, let model, !closed,
              model.player === self, model.visitID == visitID, model.profile?.id == profileId else { return }
        var next = t
        next.start = verified ? contentPosition() : startPosition
        next.options = options
        model.go(.preparing(.vod(next)), remember: false)
    }

    func switchVersion(_ version: MediaVersion) {
        guard case let .vod(t, _, _, _) = target, let model, version.versionKey != t.version.versionKey, !closed,
              model.player === self, model.visitID == visitID, model.profile?.id == profileId else { return }
        var next = t
        next.version = version
        next.start = version.resumePoint
        next.options = VodOptions()
        model.go(.preparing(.vod(next)), remember: false)
    }
}

enum ISO8601 {
    static func parse(_ text: String) -> Date? {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: text) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: text)
    }
}
