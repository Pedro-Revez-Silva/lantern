import Foundation

/// One explicit live lease (`POST tv/playback/:channel`, renewed by `POST tv/session/:id`,
/// released by `DELETE tv/session/:id`): the exact identity and URL the server builds.
///
/// This Apple client does not advertise the reordered-snapshot clock (`clock=1`):
/// that contract requires measured AVPlayer presentation timing, which has not
/// been taken yet. Pause/rewind (timeshift) therefore stays off; the lease's
/// `timeshift` field is read only to state why.
public struct LiveLease: Equatable {
    public let id: String
    public let channelId: String
    public let streamUrl: String
    public let leaseSeconds: Int
    /// Fields beyond the lease core that this app does not use (for example `timeshift`).
    public let extras: Set<String>

    static let core: Set<String> = ["id", "channelId", "streamUrl", "leaseSeconds"]

    public static let tunerPreempted = "tuner-preempted"
    public static let tunerPreemptedMessage =
        "A scheduled recording needed this channel’s tuner, so live TV stopped. Choose Retry when you want to try again; it may still be busy."
    public static let invalid = "Lantern sent a live session this app cannot verify."
    public static let pauseUnavailable =
        "Pause and rewind are not available in the Apple app yet: they need measured AVPlayer timing that has not been taken. Live TV still works."
    public static let renewInterval: Duration = .seconds(10)

    public static func streamUrl(channelId: String, profileId: String, leaseId: String) -> String {
        "/api/tv/stream/\(URIEncoding.component(channelId))?profile=\(URIEncoding.component(profileId))&session=\(leaseId)"
    }

    /// The lease core must be exact or nothing plays.
    public static func read(_ value: JSONValue, channelId: String, profileId: String) throws -> LiveLease {
        guard let o = value.objectValue, o.keySet.isSuperset(of: core),
              let id = o.string("id"), Read.isToken32(id),
              o.string("channelId") == channelId,
              o.string("streamUrl") == streamUrl(channelId: channelId, profileId: profileId, leaseId: id),
              let seconds = o.exactInt("leaseSeconds"), (1 ... 3600).contains(seconds)
        else { throw LanternError.refused(invalid) }
        return LiveLease(id: id, channelId: channelId, streamUrl: o.string("streamUrl")!, leaseSeconds: seconds,
                         extras: o.keySet.subtracting(core))
    }

    /// A renewal must name the same lease; anything else ends this visit.
    public static func renewal(_ value: JSONValue, lease: LiveLease, profileId: String) throws -> LiveLease {
        let next = try read(value, channelId: lease.channelId, profileId: profileId)
        guard next.id == lease.id, next.streamUrl == lease.streamUrl else { throw LanternError.refused(invalid) }
        return next
    }
}

/// One live visit's lease lifetime: renewed every 10 s while playing and while
/// paused, released once for the original profile. Renewal failures are
/// reported once; network uncertainty keeps the lease until the server decides.
public actor LiveVisit {
    public enum Ending: Equatable {
        case tunerPreempted
        case lost(String)
    }

    public nonisolated let lease: LiveLease
    public nonisolated let profileId: String
    public private(set) var released = false
    private let send: LeaseSend
    private let interval: Duration
    private var renewal: Task<Void, Never>?

    public init(lease: LiveLease, profileId: String, interval: Duration = LiveLease.renewInterval, send: @escaping LeaseSend) {
        self.lease = lease
        self.profileId = profileId
        self.interval = interval
        self.send = send
    }

    public func startRenewal(ended: @escaping @Sendable (Ending) -> Void) {
        guard !released, renewal == nil else { return }
        renewal = Task { [weak self] in await self?.renew(ended: ended) }
    }

    private func renew(ended: @escaping @Sendable (Ending) -> Void) async {
        while !Task.isCancelled, !released {
            do { try await Task.sleep(for: interval) } catch { return }
            guard !released else { return }
            do {
                let reply = try await send("tv/session/\(lease.id)", "POST")
                guard !released else { return }
                _ = try LiveLease.renewal(reply, lease: lease, profileId: profileId)
            } catch let error as LanternError {
                guard !released, !Task.isCancelled else { return }
                switch error {
                case let .api(_, message, code):
                    renewal = nil
                    ended(code == LiveLease.tunerPreempted ? .tunerPreempted : .lost(message))
                    return
                case .refused:
                    renewal = nil
                    ended(.lost("Lantern answered for a different live session. Open the channel again."))
                    return
                default:
                    continue // Network uncertainty: the server's own expiry decides.
                }
            } catch {
                continue
            }
        }
    }

    /// Stops renewing without releasing; `release()` still releases once.
    public func stopRenewal() {
        renewal?.cancel()
        renewal = nil
    }

    /// Releases once (bounded by the caller); later calls do nothing.
    public func release() async {
        renewal?.cancel()
        renewal = nil
        guard !released else { return }
        released = true
        _ = try? await send("tv/session/\(lease.id)", "DELETE")
    }
}
