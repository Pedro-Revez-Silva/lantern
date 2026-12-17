import Foundation
import LanternCore

/// Builds one verified playback attempt for a `PlayRequest`. Nothing reaches
/// AVPlayer until the server's answer was checked exactly; a grant that
/// arrives after the screen changed (Back, profile switch, hidden app) is
/// closed and never attached.
@MainActor
enum PlaybackLauncher {
    static func open(_ request: PlayRequest, model: AppModel, ticket: Ticket) async -> String? {
        guard let profile = model.profile, ticket.profileId == profile.id else { return "Choose your profile again." }
        guard let http = try? model.api(), let token = http.deviceToken else { return "Connect this device again." }
        let isCurrent: @Sendable () async -> Bool = { await MainActor.run { model.isCurrent(ticket) } }
        do {
            switch request {
            case let .vod(target):
                return try await openVod(target, request: request, model: model, http: http, token: token, profile: profile, ticket: ticket,
                                         isCurrent: isCurrent)
            case let .live(channel):
                return try await openLive(channel, request: request, model: model, http: http, token: token, profile: profile, ticket: ticket)
            case let .catchup(channel, programme):
                return try await openCatchup(channel, programme, request: request, model: model, http: http, token: token,
                                             profile: profile, ticket: ticket)
            case let .recording(recording, start):
                return try await openRecording(recording, start: start, request: request, model: model, http: http, token: token,
                                               profile: profile, ticket: ticket)
            }
        } catch let error as LanternError {
            if error.code == LiveLease.tunerPreempted { return LiveLease.tunerPreemptedMessage }
            return error.message
        } catch let error as LoopbackRelay.RelayError {
            return relayMessage(error)
        } catch {
            return "Playback could not start on this device."
        }
    }

    static func relayMessage(_ error: LoopbackRelay.RelayError) -> String {
        switch error {
        case .listenerFailed: return "This device could not start Lantern’s private media connection. Try again."
        case .stopped: return "Playback was closed before it started."
        case .refused: return "Lantern refused a media address outside this playback, so nothing was played."
        }
    }

    private static func relay(http: LanternHTTP, token: String, profile: Profile, prefixes: [String]) async throws -> LoopbackRelay {
        let relay = LoopbackRelay(origin: http.origin, credentials: .init(deviceToken: token, profileId: profile.id), prefixes: prefixes)
        do {
            _ = try await relay.start()
        } catch {
            relay.stop()
            throw error
        }
        return relay
    }

    // MARK: movie / episode

    private static func openVod(_ target: VodTarget, request: PlayRequest, model: AppModel, http: LanternHTTP, token: String,
                                profile: Profile, ticket: Ticket, isCurrent: @escaping @Sendable () async -> Bool) async throws -> String?
    {
        let options = target.options
        let vodRequest = VodRequest(
            titleId: target.title.id, episodeId: target.episode?.id, version: target.version, direct: options.direct,
            audioTrack: options.audio, cap: options.direct ? nil : model.preferences?.qualityCap, startTime: target.start,
            burnInTrack: options.burnIn, burnInMode: options.burnInMode
        )
        let preparation = VodPreparation(transport: http, profileId: profile.id, isCurrent: isCurrent)
        guard let prepared = try await preparation.prepare(vodRequest) else { return nil }
        let session = prepared.session
        let stopAll = { () async in
            await prepared.lease?.close()
            _ = await VodPreparation.stop(http, sessionId: session.id, profileId: profile.id)
        }
        let relay: LoopbackRelay
        let local: URL
        do {
            relay = try await Self.relay(http: http, token: token, profile: profile, prefixes: ["/api/playback/\(session.id)/"])
            do {
                local = try relay.admitRoot(session.url, kind: session.mode == "adaptive" ? .playlist : .media)
            } catch {
                relay.stop()
                throw error
            }
        } catch {
            await stopAll()
            throw error
        }
        let controller = PlayerController(model: model, http: http, relay: relay, target: .vod(target, vodRequest, session, prepared.lease),
                                          request: request, ticket: ticket, profileId: profile.id, start: vodRequest.startTime)
        guard model.adopt(controller, ticket: ticket) else {
            relay.stop()
            await stopAll()
            return nil
        }
        controller.attach(local: local)
        return nil
    }

    // MARK: live

    private static func openLive(_ channel: TvChannel, request: PlayRequest, model: AppModel, http: LanternHTTP, token: String,
                                 profile: Profile, ticket: Ticket) async throws -> String?
    {
        let fresh = try TvChannel.read(try await model.call("tv/channel/\(URIEncoding.component(channel.id))", ticket: ticket))
        let receivedAt = ProcessInfo.processInfo.systemUptime
        guard model.isCurrent(ticket) else { return nil }
        guard fresh.id == channel.id else { return "Lantern answered for a different channel. Nothing was played." }
        guard fresh.available, fresh.playbackAllowed else { return "This programme is not available for this profile right now." }
        guard fresh.now?.restricted != true else { return "This programme is not available for this profile right now." }
        var visit: LiveVisit?
        let path: String
        if fresh.sample {
            guard fresh.format == "hls" else { return "This sample channel’s stream format cannot be played on this device." }
            path = "/api/tv/stream/\(URIEncoding.component(fresh.id))?profile=\(URIEncoding.component(profile.id))"
        } else {
            // No `clock=1`: snapshot timing is not yet measured on AVPlayer, so pause/rewind stays off.
            let reply = try await model.call("tv/playback/\(URIEncoding.component(fresh.id))", method: "POST", body: .object(JSONObject()),
                                             ticket: ticket)
            let lease: LiveLease
            do {
                lease = try LiveLease.read(reply, channelId: fresh.id, profileId: profile.id)
            } catch {
                // An unverifiable grant is released at once and never attached.
                if let id = reply.objectValue?.string("id"), id.count == 32, id.allSatisfy({ $0.isHexDigit && !$0.isUppercase }) {
                    _ = try? await http.call("tv/session/\(id)", method: "DELETE", body: nil, profile: profile.id)
                }
                throw error
            }
            let send: LeaseSend = { path, method in
                try await http.call(path, method: method, body: method == "POST" ? .object(JSONObject()) : nil, profile: profile.id)
            }
            visit = LiveVisit(lease: lease, profileId: profile.id, send: send)
            path = lease.streamUrl
        }
        let liveVisit = visit
        let releaseLease = { () async in
            if let liveVisit { _ = await withBoundedTime(.seconds(5)) { await liveVisit.release(); return true } }
        }
        guard model.isCurrent(ticket) else {
            await releaseLease()
            return nil
        }
        let relay: LoopbackRelay
        let local: URL
        do {
            relay = try await Self.relay(http: http, token: token, profile: profile, prefixes: ["/api/tv/stream/"])
            do { local = try relay.admitRoot(path, kind: .playlist) } catch {
                relay.stop()
                throw error
            }
        } catch {
            await releaseLease()
            throw error
        }
        let attachedAt = ProcessInfo.processInfo.systemUptime
        if let change = fresh.accessChangeAt, !change.isEmpty {
            guard let clock = GuideClock(serverTime: fresh.serverTime, receivedAt: receivedAt),
                  GuideClock.parseTimestamp(change) != nil else {
                relay.stop()
                await releaseLease()
                return "Lantern sent a live access deadline this app cannot verify."
            }
            if clock.isAccessExpired(accessChangeAt: change, at: attachedAt) {
                relay.stop()
                await releaseLease()
                return "This programme is not available for this profile right now."
            }
        }
        let controller = PlayerController(model: model, http: http, relay: relay, target: .live(fresh, liveVisit), request: request,
                                          ticket: ticket, profileId: profile.id, start: 0, liveReceivedAt: receivedAt)
        guard model.adopt(controller, ticket: ticket) else {
            relay.stop()
            await releaseLease()
            return nil
        }
        controller.attach(local: local)
        return nil
    }

    // MARK: catch-up

    private static func openCatchup(_ channel: TvChannel, _ programme: CatchupProgramme, request: PlayRequest, model: AppModel,
                                    http: LanternHTTP, token: String, profile: Profile, ticket: Ticket) async throws -> String?
    {
        let expected = Catchup.Expected(channelId: channel.id, programmeId: programme.id, start: programme.start, end: programme.end,
                                        profileId: profile.id)
        let attempt = CatchupAttempt(expected: expected) { path, method, body in
            try await http.call(path, method: method, body: body, profile: profile.id)
        }
        guard let lease = try await attempt.open() else { return nil }
        let closeLease = { () async in
            await attempt.close()
            _ = await withBoundedTime(.seconds(5)) { await attempt.settled(); return true }
        }
        guard model.isCurrent(ticket) else {
            await closeLease()
            return nil
        }
        let relay: LoopbackRelay
        let local: URL
        do {
            relay = try await Self.relay(http: http, token: token, profile: profile, prefixes: ["/api/tv/catchup/stream/\(lease.id)"])
            do { local = try relay.admitRoot(lease.streamUrl, kind: .playlist) } catch {
                relay.stop()
                throw error
            }
        } catch {
            await closeLease()
            throw error
        }
        let controller = PlayerController(model: model, http: http, relay: relay, target: .catchup(channel, programme, attempt, lease),
                                          request: request, ticket: ticket, profileId: profile.id, start: 0)
        guard model.adopt(controller, ticket: ticket) else {
            relay.stop()
            await closeLease()
            return nil
        }
        controller.attach(local: local)
        return nil
    }

    // MARK: recordings

    private static func openRecording(_ recording: Recording, start: Double, request: PlayRequest, model: AppModel, http: LanternHTTP,
                                      token: String, profile: Profile, ticket: Ticket) async throws -> String?
    {
        let fresh = try Recording.read(try await model.call("recordings/\(URIEncoding.component(recording.id))", ticket: ticket))
        guard model.isCurrent(ticket) else { return nil }
        guard fresh.id == recording.id else { return "Lantern answered for a different recording. Nothing was played." }
        guard fresh.available, !fresh.restricted else { return "This recording cannot be played right now." }
        var viewer: RecordingViewerLease?
        let path: String
        switch fresh.viewerMode {
        case .legacy:
            path = RecordingViewers.legacyMaster(fresh.id, profile: profile.id)
        case .unsupported:
            return RecordingViewers.unsupported
        case .tracked:
            let lease = RecordingViewerLease(recording: fresh.id, profile: profile.id) { path, method in
                try await http.call(path, method: method, body: method == "POST" ? .object(JSONObject()) : nil, profile: profile.id)
            }
            guard let receipt = try await lease.open() else { return nil }
            viewer = lease
            path = receipt.masterUrl
        }
        let recordingViewer = viewer
        let closeViewer = { () async in
            if let viewer = recordingViewer {
                await viewer.close()
                _ = await withBoundedTime(.seconds(5)) { await viewer.settled(); return true }
            }
        }
        guard model.isCurrent(ticket) else {
            await closeViewer()
            return nil
        }
        let relay: LoopbackRelay
        let local: URL
        do {
            relay = try await Self.relay(http: http, token: token, profile: profile,
                                         prefixes: ["/api/recordings/\(URIEncoding.component(fresh.id))/"])
            do { local = try relay.admitRoot(path, kind: .playlist) } catch {
                relay.stop()
                throw error
            }
        } catch {
            await closeViewer()
            throw error
        }
        let controller = PlayerController(model: model, http: http, relay: relay, target: .recording(fresh, recordingViewer), request: request,
                                          ticket: ticket, profileId: profile.id, start: start)
        guard model.adopt(controller, ticket: ticket) else {
            relay.stop()
            await closeViewer()
            return nil
        }
        controller.attach(local: local)
        return nil
    }
}
