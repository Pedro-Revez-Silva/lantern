import Foundation

public enum RecordingViewerMode: String, Equatable {
    case legacy, tracked, unsupported
}

/// A viewer lifetime, not proof that any part of a recording was watched.
public struct RecordingViewer: Equatable {
    public let id: String
    public let recordingId: String
    public let profileId: String
    public let expiresAt: Double
    public let masterUrl: String
}

/// Swift port of src/lib/recording-viewers.ts (docs/recording-viewers.md).
public enum RecordingViewers {
    public static let unsupported =
        "This recording needs a newer version of Lantern on this device. Update or reload Lantern, then try again."
    public static let lost =
        "Playback stopped because Lantern could not confirm this player is still open. Retry to continue from the same position."
    public static let invalid =
        "Playback stopped because the server sent an unexpected recording player response. Retry to continue."

    /// An older server omits the field; an unknown advertised value (including null) never falls back.
    public static func mode(_ recording: JSONObject) -> RecordingViewerMode {
        guard let value = recording["viewerProtocol"] else { return .legacy }
        return value.isExactly(1) ? .tracked : .unsupported
    }

    public static func openPath(_ recording: String) -> String { "recordings/\(URIEncoding.component(recording))/viewer" }
    public static func heartbeatPath(_ recording: String, _ viewer: String) -> String { "\(openPath(recording))/\(viewer)/heartbeat" }
    public static func closePath(_ recording: String, _ viewer: String) -> String { "\(openPath(recording))/\(viewer)" }

    /// The compatible untracked master for a server that does not advertise a protocol.
    public static func legacyMaster(_ recording: String, profile: String) -> String {
        "/api/recordings/\(URIEncoding.component(recording))/master.m3u8?profile=\(URIEncoding.component(profile))"
    }

    /// `trustedRecordingMaster`: path component encoding plus `URLSearchParams` query encoding.
    public static func trustedMaster(_ recording: String, profile: String, viewer: String) -> String {
        "/api/recordings/\(URIEncoding.component(recording))/master.m3u8?profile=\(URIEncoding.form(profile))&viewer=\(URIEncoding.form(viewer))"
    }

    /// Verifies a start/heartbeat receipt for exactly this recording, profile
    /// and (for a heartbeat) viewer. The returned URL is the one this client built.
    public static func check(_ value: JSONValue, recording: String, profile: String, viewer: String? = nil) throws -> RecordingViewer {
        let v = value.objectValue ?? JSONObject()
        guard let id = v.string("id"), Read.isToken32(id),
              v["protocol"]?.isExactly(1) == true,
              viewer == nil || id == viewer,
              v.string("recordingId") == recording,
              v.string("profileId") == profile,
              let expires = v["expiresAt"]?.numberValue, expires.isFinite, expires > 0,
              v["heartbeatSeconds"]?.isExactly(15) == true,
              v.string("masterUrl") == trustedMaster(recording, profile: profile, viewer: id)
        else { throw LanternError.refused(invalid) }
        return RecordingViewer(id: id, recordingId: recording, profileId: profile, expiresAt: expires,
                               masterUrl: trustedMaster(recording, profile: profile, viewer: id))
    }
}

/// One JSON request for the captured profile (`POST {}` or `DELETE`); no query, retry or profile swap.
public typealias LeaseSend = @Sendable (_ path: String, _ method: String) async throws -> JSONValue

/// One viewer grant for one recording playback attempt. `open` at most once;
/// `close` is idempotent. A grant that arrives after `close` (or that cannot be
/// verified) is closed instead of returned. Heartbeats renew every 15 s,
/// playing or paused, never overlap, and report the first failure once.
public actor RecordingViewerLease {
    public enum State: Equatable { case new, opening, open, lost, closed }

    public nonisolated let recording: String
    public nonisolated let profile: String
    public private(set) var viewer: RecordingViewer?
    public private(set) var state: State = .new
    public private(set) var closesSent: [String] = []
    private let send: LeaseSend
    private let interval: Duration
    private var renewal: Task<Void, Never>?
    private var closes: [Task<Void, Never>] = []

    public init(recording: String, profile: String, interval: Duration = .seconds(15), send: @escaping LeaseSend) {
        self.recording = recording
        self.profile = profile
        self.interval = interval
        self.send = send
    }

    /// The verified receipt, or nil when the lease was closed while opening.
    public func open() async throws -> RecordingViewer? {
        guard state == .new else { throw LanternError.refused(RecordingViewers.invalid) }
        state = .opening
        let value: JSONValue
        do {
            value = try await send(RecordingViewers.openPath(recording), "POST")
        } catch {
            if state == .closed { return nil }
            state = .closed
            throw Self.failure(error)
        }
        // Any well-formed token issued for this exact path belongs to this attempt.
        let issued = value.objectValue?.string("id").flatMap { Read.isToken32($0) ? $0 : nil }
        let receipt: RecordingViewer
        do {
            receipt = try RecordingViewers.check(value, recording: recording, profile: profile)
        } catch {
            let wasClosed = state == .closed
            state = .closed
            if let issued { closeToken(issued) }
            if wasClosed { return nil }
            throw error
        }
        if state == .closed {
            closeToken(receipt.id)
            return nil
        }
        state = .open
        viewer = receipt
        return receipt
    }

    public func startHeartbeats(lost: @escaping @Sendable (LanternError) -> Void) {
        guard state == .open, let viewer, renewal == nil else { return }
        renewal = Task { [weak self] in await self?.renew(viewer: viewer, lost: lost) }
    }

    private func renew(viewer: RecordingViewer, lost: @escaping @Sendable (LanternError) -> Void) async {
        while !Task.isCancelled, state == .open {
            do { try await Task.sleep(for: interval) } catch { return }
            guard state == .open else { return }
            do {
                let value = try await send(RecordingViewers.heartbeatPath(recording, viewer.id), "POST")
                guard state == .open else { return }
                self.viewer = try RecordingViewers.check(value, recording: recording, profile: profile, viewer: viewer.id)
            } catch {
                // A renewal cancelled by stopRenewal()/close() is not a lost viewer.
                guard state == .open, !Task.isCancelled else { return }
                renewal = nil
                // Renewal stops here; the owner tears its player down and then calls close(),
                // which still closes the original grant exactly once.
                state = .lost
                lost(Self.failure(error))
                return
            }
        }
    }

    static func failure(_ error: Error) -> LanternError {
        guard let lantern = error as? LanternError else { return .refused(RecordingViewers.lost) }
        switch lantern {
        case .api, .refused: return lantern
        default: return .refused(RecordingViewers.lost)
        }
    }

    /// Stops renewing without closing: the owner's teardown saves its position
    /// first and then calls `close()`, which still closes the grant once.
    public func stopRenewal() {
        renewal?.cancel()
        renewal = nil
    }

    /// Stops renewing and closes the grant once with the original profile, after local teardown.
    public func close() {
        renewal?.cancel()
        renewal = nil
        let previous = state
        state = .closed
        if previous == .open || previous == .lost, let viewer { closeToken(viewer.id) }
    }

    /// Waits for every close this lease sent (callers bound the wait).
    public func settled() async {
        for task in closes { await task.value }
    }

    private func closeToken(_ token: String) {
        guard !closesSent.contains(token) else { return }
        closesSent.append(token)
        let send = self.send
        let path = RecordingViewers.closePath(recording, token)
        closes.append(Task { _ = try? await send(path, "DELETE") })
    }
}
