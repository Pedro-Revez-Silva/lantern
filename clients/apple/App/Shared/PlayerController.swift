import AVFoundation
import Foundation
import LanternCore
import Observation

/// One playback on screen: a movie/episode version, a live lease, a catch-up
/// lease or a recording. Each instance is one immutable attempt with its own
/// captured profile, relay, AVPlayer and lifetimes. Positions are saved only
/// after this instance's own item reached ready at the requested point, so
/// opening, reopening or switching never writes a zero or stale clock.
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
    /// This attempt's ordered progress writes (movies, episodes, recordings); nil for live and catch-up.
    private let progress: ProgressCoordinator?
    /// The original session/lease/viewer is closed exactly once per attempt.
    @ObservationIgnored private var lifetimesClosed = false
    /// A natural completion owns this attempt's final drain, close and unsaved report.
    @ObservationIgnored private var completionStarted = false

    init(model: AppModel, http: LanternHTTP, relay: LoopbackRelay, target: Target, request: PlayRequest, ticket: Ticket,
         profileId: String, start: Double)
    {
        self.model = model
        self.http = http
        self.relay = relay
        self.target = target
        self.request = request
        self.ticket = ticket
        self.profileId = profileId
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

    /// Content position on the item's own clock (episode-relative for reviewed ranges).
    private func contentPosition() -> Double {
        let seconds = player.currentTime().seconds
        return seconds.isFinite ? max(0, seconds - mediaClockOffset) : 0
    }

    // MARK: building

    /// Attaches the relay URL for the verified root resource and starts renewals.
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

    /// The first ready-at-start of this instance: from now on its clock is trusted.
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

    // MARK: transport controls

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

    func skip(_ seconds: Double) {
        guard !closed, verified, !isLive else {
            if isLive { message = LiveLease.pauseUnavailable }
            return
        }
        let upper = duration > 0 ? duration - 1 : Double.greatestFiniteMagnitude
        let target = min(max(0, contentPosition() + seconds), max(0, upper))
        player.seek(to: CMTime(seconds: target + mediaClockOffset, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
    }

    // MARK: progress

    private func progressSave(completed: Bool) -> ProgressPlan.Save? {
        guard verified else { return nil }
        switch target {
        case let .vod(t, _, session, _):
            return ProgressPlan.vod(title: t.title, episode: t.episode, version: t.version, session: session,
                                    position: lastPosition, completed: completed, sessionKey: sessionKey)
        case let .recording(recording, _):
            return ProgressPlan.recording(recording, position: lastPosition, completed: completed)
        case .live, .catchup:
            return nil // Live and catch-up write no progress or history.
        }
    }

    /// Queues this playback's own verified position behind any write already on
    /// the wire; a newer position replaces an older unsent one. Refused after the
    /// terminal fence (completion or teardown).
    private func submitProgress() {
        guard !closed, let save = progressSave(completed: false) else { return }
        progress?.submit(save)
    }

    // MARK: endings

    private func playedToEnd() {
        guard !closed, !ended else { return }
        if isCatchup {
            // Its own lease closes now; no next programme and no live by itself.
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
        // The completion is the terminal body: renewal stops and the player is
        // released now, earlier positions drain first, the completion goes last,
        // then the original session/viewer is closed once.
        let completion = progressSave(completed: true)
        completionStarted = true
        let closer: (@Sendable () async -> Void)? = lifetimesClosed ? nil : lifetimeCloser()
        lifetimesClosed = true
        releasePlayer()
        let progress = self.progress
        Task { [weak self] in
            let result = await AttemptTeardown.run(progress: progress, final: completion, close: closer)
            self?.completionFinished(result)
        }
    }

    /// Reports a completion's real outcome. Never navigates and never reopens media.
    private func completionFinished(_ result: AttemptTeardown.Result) {
        if let unsaved = result.unsaved { model?.recordUnsaved(UnsavedProgress(profileId: profileId, save: unsaved)) }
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

    /// Programme access can change at a boundary: stop before it; reopening re-checks access.
    private func watchBoundary(_ channel: TvChannel) {
        guard let change = channel.accessChangeAt, let at = ISO8601.parse(change), let now = ISO8601.parse(channel.serverTime) else { return }
        // Both instants come from the server clock; the device clock only measures the interval.
        let delay = max(0, at.timeIntervalSince(now) - 1)
        boundary = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard let self, !Task.isCancelled, !self.closed else { return }
            self.stop(with: "The programme changed. Open the channel again to check your profile’s access.")
        }
    }

    /// Stops the picture now and hands the screen to an explicit Retry/Back page.
    private func stop(with message: String) {
        guard !closed else { return }
        let resume = verified ? lastPosition : startPosition
        let stopped = Stopped(request: retryRequest(at: resume), message: message, back: backRoute)
        teardown()
        model?.playerStopped(self, stopped: stopped)
    }

    /// The same version, audio, bitmap mode and current text caption at the last verified point.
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

    // MARK: closing

    /// Viewer-initiated close (Back, profile switch, disconnect): release now, then save and stop.
    func close() {
        guard !closed else { return }
        teardown()
    }

    /// App hidden: tracked lifetimes close before suspension; the return path is an explicit Retry.
    func hideStop() -> Stopped {
        let resume = verified ? lastPosition : startPosition
        let stopped = Stopped(request: retryRequest(at: resume), message: "Playback stopped when Lantern was hidden. Your last verified position is kept.",
                              back: backRoute)
        teardown()
        return stopped
    }

    /// Owns this attempt's teardown through `AttemptTeardown`: renewal stops and
    /// the player and relay are released now; the verified position is queued
    /// behind earlier writes as the terminal body and drained (bounded); nothing
    /// unsent starts afterwards; the original session/lease/viewer close is then
    /// ALWAYS sent for the original profile (bounded), even when the save failed.
    /// Nothing here navigates.
    private func teardown() {
        if verified, !ended { lastPosition = contentPosition() }
        closed = true
        let final = completionStarted || isLive || isCatchup ? nil : progressSave(completed: false)
        let closer: (@Sendable () async -> Void)? = lifetimesClosed ? nil : lifetimeCloser()
        lifetimesClosed = true
        releasePlayer()
        // A running completion already owns the drain, the close and the unsaved report.
        guard !completionStarted else { return }
        let progress = self.progress, profileId = self.profileId
        let model = self.model
        Task { @MainActor in
            let result = await AttemptTeardown.run(progress: progress, final: final, close: closer)
            if let unsaved = result.unsaved { model?.recordUnsaved(UnsavedProgress(profileId: profileId, save: unsaved)) }
        }
    }

    /// The bounded close of this attempt's ORIGINAL session, lease or viewer, for its original profile.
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

    /// Releases AVPlayer, observers, timers and the relay. Idempotent.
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
        // Renewals stop before any save or network close is sent (the close itself follows later).
        switch target {
        case let .vod(_, _, _, lease?): Task { await lease.close() }
        case let .recording(_, viewer?): Task { await viewer.stopRenewal() }
        case let .catchup(_, _, attempt, _): Task { await attempt.stopRenewal() }
        case let .live(_, visit?): Task { await visit.stopRenewal() }
        default: break
        }
        relay.stop()
    }

    // MARK: captions (VOD text tracks drawn on the item's own clock)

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

    /// A reopen of the same item with changed choices: this player is released first.
    func reopen(_ options: VodOptions) {
        guard case let .vod(t, _, _, _) = target, let model else { return }
        var next = t
        next.start = verified ? contentPosition() : startPosition
        next.options = options
        model.go(.preparing(.vod(next)), remember: false)
    }

    func switchVersion(_ version: MediaVersion) {
        guard case let .vod(t, _, _, _) = target, let model, version.versionKey != t.version.versionKey else { return }
        // Timelines never carry across editions: the target's own position or its start.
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
