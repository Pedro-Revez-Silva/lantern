import Foundation

/// How a client must treat a started session, from the server's offer
/// (src/lib/vod-ownership.ts, docs/playback-ownership.md).
public enum VodOwnershipMode: String, Equatable {
    case legacy, tracked, unsupported
}

/// Swift port of the shared VOD source-ownership contract, protocol 1.
/// Nothing here records progress or history; it keeps an open player's
/// server-side lifetime explicit, playing or paused.
public enum VodOwnership {
    public static let unsupported =
        "This title needs a newer version of Lantern on this device. Update or reload Lantern, then try again."
    public static let lost =
        "Playback stopped because Lantern could not confirm this player is still open. Retry to continue from the same position."
    public static let invalid =
        "Playback stopped because the server sent an unexpected playback response. Retry to continue."
    public static let heartbeatSeconds = 15

    public static func confirmPath(_ id: String) -> String { "playback/\(id)/ownership" }
    public static func heartbeatPath(_ id: String) -> String { "playback/\(id)/heartbeat" }
    public static func stopPath(_ id: String) -> String { "playback/\(id)/stop" }

    /// `{protocol: 1, state, heartbeatSeconds: 15}` with no other key.
    static func exactOwnership(_ value: JSONValue?, state: String) -> Bool {
        guard let o = value?.objectValue, o.count == 3 else { return false }
        return o["protocol"]?.isExactly(1) == true && o.string("state") == state &&
            o["heartbeatSeconds"]?.isExactly(heartbeatSeconds) == true
    }

    /// Only an omitted field selects the older-server path. An explicit `null`,
    /// an unknown protocol, a malformed or an already-tracked offer is refused.
    public static func mode(_ session: JSONValue) -> VodOwnershipMode {
        guard let o = session.objectValue else { return .unsupported }
        guard o.has("mediaOwnership") else { return .legacy }
        return exactOwnership(o["mediaOwnership"], state: "offered") ? .tracked : .unsupported
    }

    public static func mode(_ session: JSONObject) -> VodOwnershipMode { mode(.object(session)) }

    static func resource(_ mode: String) -> String {
        mode == "adaptive" ? "master.m3u8" : mode == "remux" ? "remux.mp4" : "original"
    }

    private static func sidecarIdValid(_ id: String) -> Bool {
        (1 ... 64).contains(id.count) && id.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") }
    }

    /// The only media URLs a tracked session may open: this exact session id,
    /// its mode's resource and the captured profile. Returns the problem or nil.
    public static func urlProblem(_ session: JSONObject, profile: String) -> String? {
        guard let id = session.string("id"), Read.isToken32(id), let mode = session.string("mode") else { return invalid }
        let query = "?profile=" + URIEncoding.component(profile)
        let base = "/api/playback/\(id)/"
        guard session.string("url") == base + resource(mode) + query else { return invalid }
        if let subtitles = session["subtitles"], !subtitles.isNull {
            guard let list = subtitles.arrayValue else { return invalid }
            for item in list {
                guard let track = item.objectValue else { return invalid }
                // `track.url !== null && track.url !== expected`: an omitted url is not null.
                if let url = track["url"], url.isNull { continue }
                guard let index = track["index"]?.numberValue, track.string("url") == "\(base)subtitle/\(JSON.numberText(index)).vtt\(query)"
                else { return invalid }
            }
        }
        if let sidecars = session["sidecars"], !sidecars.isNull {
            guard let list = sidecars.arrayValue else { return invalid }
            for item in list {
                guard let sidecar = item.objectValue, let sid = sidecar.string("id"), sidecarIdValid(sid),
                      sidecar.string("url") == "\(base)sidecar/\(sid).vtt\(query)" else { return invalid }
            }
        }
        return nil
    }

    static func identity(_ value: JSONObject) -> JSONObject { value.removing("mediaOwnership", "expiresAt") }

    /// An ownership or heartbeat answer: the identical session (file, version,
    /// range, parts, mode, backend, audio, captions, bitmap mode, start, levels,
    /// URLs and capability state), now tracked, with a finite positive
    /// server-clock expiry that is never compared with this device's clock.
    public static func checkOwned(expected: JSONObject, value: JSONValue, profile: String) throws -> JSONObject {
        guard let v = value.objectValue,
              identity(v) == identity(expected),
              exactOwnership(v["mediaOwnership"], state: "tracked"),
              let expiry = v["expiresAt"]?.numberValue, expiry.isFinite, expiry > 0,
              urlProblem(v, profile: profile) == nil
        else { throw LanternError.refused(invalid) }
        return v
    }
}

/// Sends one strict `{}` POST for the captured profile; no query, retry or profile swap.
public typealias OwnershipSend = @Sendable (_ path: String) async throws -> JSONValue

/// The ownership of exactly one playback attempt. `confirm` runs at most
/// once, before any media opens; a confirmation answered after `close` is
/// never attached. Renewal is sequential, independent of play/pause, and
/// stops at the first refused, malformed or lost answer with one report.
/// The playback stop itself is sent by the attempt's owner after its local teardown.
public actor VodLease {
    public enum State: Equatable { case new, confirming, tracked, closed }

    public nonisolated let sessionId: String
    public nonisolated let profile: String
    public private(set) var session: JSONObject
    public private(set) var state: State = .new
    public private(set) var renewals = 0
    private let send: OwnershipSend
    private let interval: Duration
    private var renewal: Task<Void, Never>?

    public init(offered: JSONObject, profile: String, interval: Duration = .seconds(VodOwnership.heartbeatSeconds),
                send: @escaping OwnershipSend)
    {
        session = offered
        sessionId = offered.string("id") ?? ""
        self.profile = profile
        self.interval = interval
        self.send = send
    }

    public var isClosed: Bool { state == .closed }

    /// The tracked session, or nil when the attempt was closed while confirming.
    public func confirm() async throws -> JSONObject? {
        guard state == .new else { throw LanternError.refused(VodOwnership.invalid) }
        guard VodOwnership.mode(session) == .tracked, VodOwnership.urlProblem(session, profile: profile) == nil else {
            state = .closed
            throw LanternError.refused(VodOwnership.invalid)
        }
        state = .confirming
        let value: JSONValue
        do {
            value = try await send(VodOwnership.confirmPath(sessionId))
        } catch {
            if state == .closed { return nil }
            state = .closed
            throw Self.lostError(error)
        }
        if state == .closed { return nil }
        do {
            session = try VodOwnership.checkOwned(expected: session, value: value, profile: profile)
        } catch {
            state = .closed
            throw error
        }
        state = .tracked
        return session
    }

    /// Starts renewal; `lost` runs at most once and never after `close`.
    public func startHeartbeats(lost: @escaping @Sendable (LanternError) -> Void) {
        guard state == .tracked, renewal == nil else { return }
        let expected = session
        renewal = Task { [weak self] in
            await self?.renew(expected: expected, lost: lost)
        }
    }

    private func renew(expected: JSONObject, lost: @escaping @Sendable (LanternError) -> Void) async {
        while !Task.isCancelled, state == .tracked {
            do { try await Task.sleep(for: interval) } catch { return }
            guard state == .tracked, !Task.isCancelled else { return }
            var failure: LanternError?
            do {
                let value = try await send(VodOwnership.heartbeatPath(sessionId))
                guard state == .tracked else { return }
                session = try VodOwnership.checkOwned(expected: expected, value: value, profile: profile)
                renewals += 1
            } catch {
                failure = Self.lostError(error)
            }
            if let failure {
                guard state == .tracked else { return }
                state = .closed
                renewal = nil
                lost(failure)
                return
            }
        }
    }

    /// Stops renewal. Idempotent; later answers are ignored.
    public func close() {
        state = .closed
        renewal?.cancel()
        renewal = nil
    }

    static func lostError(_ error: Error) -> LanternError {
        if let lantern = error as? LanternError {
            switch lantern {
            case .refused, .api: return lantern
            default: return .refused(VodOwnership.lost)
            }
        }
        return .refused(VodOwnership.lost)
    }
}
