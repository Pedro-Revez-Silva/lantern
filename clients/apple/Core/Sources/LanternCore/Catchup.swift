import Foundation

/// Provider catch-up protocol 1 (docs/provider-catchup.md, src/lib/tv-catchup.ts).
public enum Catchup {
    public static let protocolVersion = 1
    public static let unverified =
        "Lantern cannot verify that the provider’s archive matches this programme. Times are as the provider declares them."
    public static let invalid = "Lantern sent a catch-up session this app cannot verify, so nothing was played."
    public static let lost =
        "This catch-up programme stopped because its session ended or is no longer allowed. Nothing more was played."
    public static let update = "This server offers catch-up in a version this app does not support. Update Lantern."

    static let leaseKeys: Set<String> = [
        "alignment", "channelId", "duration", "end", "heartbeatSeconds", "id", "leaseSeconds",
        "profileId", "programmeId", "protocol", "qualityCap", "start", "streamUrl",
    ]

    public static func streamUrl(_ leaseId: String, profile: String) -> String {
        "/api/tv/catchup/stream/\(leaseId)?profile=\(URIEncoding.component(profile))"
    }

    public struct Expected: Equatable {
        public let channelId: String
        public let programmeId: String
        public let start: String
        public let end: String
        public let profileId: String
        public let qualityCap: Int?

        public init(channelId: String, programmeId: String, start: String, end: String, profileId: String, qualityCap: Int? = nil) {
            self.channelId = channelId
            self.programmeId = programmeId
            self.start = start
            self.end = end
            self.profileId = profileId
            self.qualityCap = qualityCap
        }
    }

    /// `catchupLeaseProblem`: nil when the reply is exactly the requested lease.
    public static func leaseProblem(_ reply: JSONValue, _ expected: Expected) -> String? {
        guard let lease = reply.objectValue, lease.keySet == leaseKeys else { return invalid }
        guard lease["protocol"]?.isExactly(protocolVersion) == true else { return update }
        guard let id = lease.string("id"), Read.isToken32(id) else { return invalid }
        let cap: JSONValue = expected.qualityCap.map { .number(Double($0)) } ?? .null
        guard lease.string("channelId") == expected.channelId,
              lease.string("programmeId") == expected.programmeId,
              lease.string("profileId") == expected.profileId,
              lease.string("start") == expected.start,
              lease.string("end") == expected.end,
              lease["leaseSeconds"]?.isExactly(45) == true,
              lease["heartbeatSeconds"]?.isExactly(15) == true,
              lease.string("alignment") == "verified" || lease.string("alignment") == "provider",
              lease["qualityCap"] == cap,
              let duration = lease["duration"]?.numberValue, duration.isFinite, duration > 0,
              lease.string("streamUrl") == streamUrl(id, profile: expected.profileId)
        else { return invalid }
        return nil
    }

    /// `catchupPageProblem`.
    public static func pageProblem(_ page: JSONValue, channelId: String) -> String? {
        guard let p = page.objectValue, p["protocol"]?.isExactly(protocolVersion) == true,
              p.object("status")?["protocol"]?.isExactly(protocolVersion) == true,
              p.string("channelId") == channelId, p.array("programmes") != nil else { return update }
        return nil
    }
}

public struct CatchupStatus: Equatable {
    public let available: Bool
    public let reason: String?
    public let message: String?
    public let windowHours: Int
}

public struct CatchupProgramme: Equatable, Identifiable {
    public let id: String
    public let title: String
    public let description: String
    public let start: String
    public let end: String
    public let restricted: Bool
    public let playable: Bool
    public let message: String?
}

public struct CatchupPage: Equatable {
    public let channelId: String
    public let status: CatchupStatus
    public let programmes: [CatchupProgramme]
    public let next: String?

    public static func read(_ value: JSONValue, channelId: String) throws -> CatchupPage {
        if let problem = Catchup.pageProblem(value, channelId: channelId) { throw LanternError.refused(problem) }
        let o = value.objectValue!
        let s = o.object("status")!
        guard let available = s.bool("available") else { throw LanternError.refused(Catchup.update) }
        let status = CatchupStatus(available: available, reason: s.string("reason"), message: s.string("message"),
                                   windowHours: s.exactInt("windowHours") ?? 0)
        let programmes = try Read.objects(o.array("programmes") ?? []) { p in
            let restricted = try Read.bool(p, "restricted")
            let playable = try Read.bool(p, "playable")
            if restricted, playable { throw LanternError.unreadable }
            return CatchupProgramme(
                id: try Read.str(p, "id"), title: try Read.str(p, "title"), description: p.string("description") ?? "",
                start: try Read.str(p, "start"), end: try Read.str(p, "end"), restricted: restricted,
                playable: playable, message: p.string("message")
            )
        }
        return CatchupPage(channelId: channelId, status: status, programmes: programmes, next: o.string("next"))
    }
}

public struct CatchupLease: Equatable {
    public let raw: JSONObject
    public let id: String
    public let duration: Double
    public let streamUrl: String
    public let alignment: String
}

/// One catch-up attempt's lease lifetime: opens once, verifies the exact echo
/// before anything is attached, renews every 15 s (playing or paused) one
/// request at a time, reports the first loss once and closes the original
/// lease exactly once. A grant arriving after `close` is closed and never returned.
public actor CatchupAttempt {
    public enum State: Equatable { case new, opening, open, lost, closed }

    public nonisolated let expected: Catchup.Expected
    public private(set) var lease: CatchupLease?
    public private(set) var state: State = .new
    public private(set) var closesSent: [String] = []
    private let send: @Sendable (_ path: String, _ method: String, _ body: JSONValue?) async throws -> JSONValue
    private let interval: Duration
    private var renewal: Task<Void, Never>?
    private var closes: [Task<Void, Never>] = []

    public init(expected: Catchup.Expected, interval: Duration = .seconds(15),
                send: @escaping @Sendable (_ path: String, _ method: String, _ body: JSONValue?) async throws -> JSONValue)
    {
        self.expected = expected
        self.interval = interval
        self.send = send
    }

    public func open() async throws -> CatchupLease? {
        guard state == .new else { throw LanternError.refused(Catchup.invalid) }
        state = .opening
        let reply: JSONValue
        do {
            reply = try await send("tv/catchup/playback", "POST", .object(JSONObject([
                ("channelId", .string(expected.channelId)), ("programmeId", .string(expected.programmeId)),
            ])))
        } catch {
            if state == .closed { return nil }
            state = .closed
            throw (error as? LanternError) ?? .refused(Catchup.lost)
        }
        let issued = reply.objectValue?.string("id").flatMap { Read.isToken32($0) ? $0 : nil }
        let problem = Catchup.leaseProblem(reply, expected)
        if problem != nil || state == .closed {
            let late = state == .closed
            state = .closed
            if let issued { closeId(issued) }
            if late { return nil }
            throw LanternError.refused(problem ?? Catchup.invalid)
        }
        let o = reply.objectValue!
        let lease = CatchupLease(raw: o, id: o.string("id")!, duration: o.number("duration")!,
                                 streamUrl: o.string("streamUrl")!, alignment: o.string("alignment")!)
        self.lease = lease
        state = .open
        return lease
    }

    public func startHeartbeats(lost: @escaping @Sendable (LanternError) -> Void) {
        guard state == .open, let lease, renewal == nil else { return }
        renewal = Task { [weak self] in await self?.renew(lease: lease, lost: lost) }
    }

    private func renew(lease: CatchupLease, lost: @escaping @Sendable (LanternError) -> Void) async {
        while !Task.isCancelled, state == .open {
            do { try await Task.sleep(for: interval) } catch { return }
            guard state == .open else { return }
            do {
                let renewed = try await send("tv/catchup/session/\(lease.id)", "POST", .object(JSONObject()))
                guard state == .open else { return }
                // `sameLease`: a renewal must echo the identical lease.
                guard renewed == .object(lease.raw) else { throw LanternError.refused(Catchup.lost) }
            } catch {
                guard state == .open, !Task.isCancelled else { return }
                renewal = nil
                state = .lost
                lost((error as? LanternError).map { error -> LanternError in
                    if case .api = error { return error }
                    return LanternError.refused(Catchup.lost)
                } ?? .refused(Catchup.lost))
                return
            }
        }
    }

    /// Stops renewing without closing; `close()` still closes the lease once.
    public func stopRenewal() {
        renewal?.cancel()
        renewal = nil
    }

    /// Idempotent: the original lease is closed once, after the owner tore its player down.
    public func close() {
        renewal?.cancel()
        renewal = nil
        let previous = state
        state = .closed
        if previous == .open || previous == .lost, let lease { closeId(lease.id) }
    }

    public func settled() async {
        for task in closes { await task.value }
    }

    private func closeId(_ id: String) {
        guard !closesSent.contains(id) else { return }
        closesSent.append(id)
        let send = self.send
        closes.append(Task { _ = try? await send("tv/catchup/session/\(id)", "DELETE", nil) })
    }
}
