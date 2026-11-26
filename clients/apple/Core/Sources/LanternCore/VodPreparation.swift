import Foundation

/// Opens one movie/episode attempt up to the point where media may be used:
/// start → exact echo → device check (not-checked evidence) → ownership mode →
/// ownership confirmation. Every refusal or abandonment stops the ORIGINAL
/// session for the ORIGINAL profile (bounded) and never falls back to another
/// version, mode, Original/Remux or captionless playback.
public struct VodPreparation {
    public struct Prepared {
        public let session: PlaybackSession
        /// Protocol-1 ownership of this attempt; nil only when the server offered none (older server).
        public let lease: VodLease?
    }

    public let transport: LanternTransport
    public let profileId: String
    /// True while the screen that asked still wants this attempt (not Back, profile switch, hidden).
    public let isCurrent: @Sendable () async -> Bool
    public let stopTimeout: Duration

    public init(transport: LanternTransport, profileId: String, stopTimeout: Duration = .seconds(5),
                isCurrent: @escaping @Sendable () async -> Bool)
    {
        self.transport = transport
        self.profileId = profileId
        self.stopTimeout = stopTimeout
        self.isCurrent = isCurrent
    }

    func post(_ path: String, _ body: JSONValue = .object(JSONObject())) async throws -> JSONValue {
        try await transport.call(path, method: "POST", body: body, profile: profileId)
    }

    /// Bounded, best-effort stop of one original session through the existing route.
    public static func stop(_ transport: LanternTransport, sessionId: String, profileId: String,
                            timeout: Duration = .seconds(5)) async -> Bool
    {
        await withBoundedTime(timeout) {
            _ = try await transport.call(VodOwnership.stopPath(sessionId), method: "POST", body: .object(JSONObject()), profile: profileId)
            return true
        } ?? false
    }

    /// Returns nil when the attempt was abandoned (its session already stopped).
    ///
    /// The issued session token is captured before anything else is decoded:
    /// a reply with a usable 32-hex `id` but an unreadable body (for example a
    /// null duration or malformed audio), an abandonment, an echo/capability/
    /// ownership refusal or any later parser error stops that ORIGINAL token
    /// exactly once for the captured profile. A reply without a usable id cannot
    /// be stopped (nothing is guessed) and is refused as unreadable. Nothing
    /// confirms ownership or opens media for an unreadable reply.
    public func prepare(_ request: VodRequest) async throws -> Prepared? {
        if let problem = SessionCheck.requestProblem(request) { throw LanternError.refused(problem) }
        let rawValue = try await post("media-versions/\(URIEncoding.component(request.titleId))/playback", request.body)
        guard let raw = rawValue.objectValue, let issued = raw.string("id"), Read.isToken32(issued) else {
            throw LanternError.unreadable
        }
        let original = OriginalStop(transport: transport, sessionId: issued, profileId: profileId, timeout: stopTimeout)
        do {
            return try await prepareIssued(request, raw: raw, original: original)
        } catch {
            await original.stop()
            throw error
        }
    }

    private func prepareIssued(_ request: VodRequest, raw: JSONObject, original: OriginalStop) async throws -> Prepared? {
        guard await isCurrent() else {
            await original.stop()
            return nil
        }
        var session = try PlaybackSession.read(.object(raw))
        if let problem = SessionCheck.echoProblem(request, session) { throw LanternError.refused(problem) }
        if session.mode == "adaptive", Capabilities.isAdaptiveOffer(raw["capabilities"]), let offer = session.capabilities {
            let evidence = Capabilities.notChecked(offer)
            let answer: JSONValue
            do {
                answer = try await post("playback/\(session.id)/capabilities", evidence.json)
            } catch {
                // An unprocessable-evidence answer keeps the existing rule: the server already
                // refused this session's evidence, so no stop is sent for it.
                if (error as? LanternError)?.status == 422 { original.disarm() }
                throw error
            }
            guard let answered = answer.objectValue, await isCurrent(),
                  Capabilities.negotiatedProblem(offered: raw, evidence: evidence, answer: answered) == nil else {
                if !(await isCurrent()) {
                    await original.stop()
                    return nil
                }
                throw LanternError.refused("The server’s device check did not match this playback. Reopen playback.")
            }
            session = try PlaybackSession.read(answer)
        }
        // Only an omitted offer is legacy; the start and the capability answer must agree.
        let started = VodOwnership.mode(raw)
        guard started == VodOwnership.mode(session.raw), started != .unsupported else {
            throw LanternError.refused(started == .unsupported ? VodOwnership.unsupported : VodOwnership.invalid)
        }
        guard started == .tracked else { return Prepared(session: session, lease: nil) }
        let transport = self.transport, profileId = self.profileId
        let lease = VodLease(offered: session.raw, profile: profileId) { path in
            try await transport.call(path, method: "POST", body: .object(JSONObject()), profile: profileId)
        }
        guard let tracked = try await lease.confirm(), await isCurrent() else {
            // Abandoned while confirming: the late grant is closed, never attached.
            await lease.close()
            await original.stop()
            return nil
        }
        do {
            return Prepared(session: try PlaybackSession.read(.object(tracked)), lease: lease)
        } catch {
            await lease.close()
            throw error
        }
    }
}

/// The stop of one issued session, sent at most once for the captured profile.
final class OriginalStop: @unchecked Sendable {
    let sessionId: String
    let profileId: String
    private let transport: LanternTransport
    private let timeout: Duration
    private let lock = NSLock()
    private var armed = true
    private var sent = false

    init(transport: LanternTransport, sessionId: String, profileId: String, timeout: Duration) {
        self.transport = transport
        self.sessionId = sessionId
        self.profileId = profileId
        self.timeout = timeout
    }

    /// No stop will be sent (the server already ended this session's attempt).
    func disarm() {
        lock.lock()
        armed = false
        lock.unlock()
    }

    func stop() async {
        lock.lock()
        let send = armed && !sent
        sent = sent || send
        lock.unlock()
        guard send else { return }
        _ = await VodPreparation.stop(transport, sessionId: sessionId, profileId: profileId, timeout: timeout)
    }
}

/// What one playback saves, built only from its own verified clock.
public enum ProgressPlan {
    public struct Save: Equatable, Sendable {
        public let path: String
        public let body: JSONValue
    }

    public static func vod(title: Title, episode: Episode?, version: MediaVersion, session: PlaybackSession,
                           position: Double, completed: Bool, sessionKey: String) -> Save?
    {
        let total = session.duration
        guard total > 0, position.isFinite else { return nil }
        var body = JSONObject([
            ("itemId", .string(episode?.id ?? title.id)), ("fileId", .string(version.fileId)),
            ("position", .number(min(max(0, position), total))), ("duration", .number(total)),
            ("completed", .bool(completed)), ("sessionKey", .string(sessionKey)),
        ])
        if version.isRange {
            // A reviewed range saves only with its own source-bound grant on the episode clock.
            guard let grant = session.progressGrant, let segment = version.segmentId else { return nil }
            body["segmentId"] = .string(segment)
            body["grant"] = .string(grant)
        }
        if version.isParts {
            // A joined episode saves its total position against its own grant only.
            guard let grant = session.progressGrant, let parts = version.partsId, session.partsId == parts else { return nil }
            body["partsId"] = .string(parts)
            body["grant"] = .string(grant)
        }
        return Save(path: "media-versions/\(URIEncoding.component(title.id))/progress", body: .object(body))
    }

    public static func recording(_ recording: Recording, position: Double, completed: Bool) -> Save? {
        guard position.isFinite else { return nil }
        return Save(path: "recordings/\(URIEncoding.component(recording.id))/progress",
                    body: .object(JSONObject([("position", .number(min(max(0, position), 28800))), ("completed", .bool(completed))])))
    }
}
