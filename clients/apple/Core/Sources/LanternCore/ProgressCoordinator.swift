import Foundation

/// The ordered progress writes of ONE playback attempt.
///
/// Main-actor isolation does not serialize network writes (every `await`
/// yields), and the server's progress write is an unconditional upsert, so an
/// older partial position that reaches the server after the completion would
/// regress it. This coordinator therefore:
///
/// - sends at most one write at a time, in submission order, from one pump;
/// - freezes each submission (path, body with source/range/parts grant) and the
///   attempt's captured profile at submission time;
/// - coalesces non-terminal updates into a single pending slot, so a stalled
///   network can never grow an unbounded queue;
/// - installs a terminal fence (completion or final teardown position) before
///   anything awaits it: later non-terminal submissions are refused, a pending
///   older body is superseded, and a non-completed body can never follow a
///   completion;
/// - never lets an older write's failure replace newer state;
/// - starts nothing after `close()`; a body still unsent at close is reported
///   as unsaved, a body already on the wire is reported as unconfirmed.
///
/// It does not and cannot order writes that are already on the wire against
/// the server's own processing or against other clients; that needs a server
/// contract. Bodies already sent keep their real (possibly unknown) outcome.
public final class ProgressCoordinator: @unchecked Sendable {
    public typealias Send = @Sendable (_ path: String, _ body: JSONValue, _ profileId: String) async throws -> Void

    public enum Status: Equatable, Sendable {
        /// Accepted but never started.
        case unsent
        /// On the wire; the outcome is not known yet (or will never be known after close).
        case sending
        case saved
        case failed
    }

    public enum Outcome: Equatable, Sendable {
        /// Nothing was ever submitted (no verified position).
        case nothing
        /// The newest accepted body was confirmed by the server.
        case saved(ProgressPlan.Save)
        /// The newest accepted body is not confirmed; it stays an explicit unsaved retry.
        case unsaved(ProgressPlan.Save, Status)

        public var unsavedBody: ProgressPlan.Save? {
            if case let .unsaved(save, _) = self { return save }
            return nil
        }
    }

    private struct Entry {
        let save: ProgressPlan.Save
        let sequence: Int
        let terminal: Bool
        let completed: Bool
        var status: Status
    }

    public let profileId: String
    private let send: Send
    private let lock = NSLock()
    private var queued: Entry?
    private var latest: Entry?
    private var sequence = 0
    private var fenced = false
    private var closed = false
    private var pumping = false
    private var idleWaiters: [CheckedContinuation<Void, Never>] = []

    public init(profileId: String, send: @escaping Send) {
        self.profileId = profileId
        self.send = send
    }

    public var isClosed: Bool {
        lock.lock()
        defer { lock.unlock() }
        return closed
    }

    public var isFenced: Bool {
        lock.lock()
        defer { lock.unlock() }
        return fenced
    }

    /// A periodic, pause or early-end position. Replaces any not-yet-started
    /// non-terminal body. Refused (false) after the terminal fence or close.
    @discardableResult
    public func submit(_ save: ProgressPlan.Save) -> Bool {
        lock.lock()
        guard !closed, !fenced else {
            lock.unlock()
            return false
        }
        let entry = makeEntryLocked(save, terminal: false)
        queued = entry
        latest = entry
        let start = claimPumpLocked()
        lock.unlock()
        if start { startPump() }
        return true
    }

    /// Installs the terminal fence, optionally with a final body (completion, or
    /// the teardown position). A second terminal body is accepted only to
    /// replace an unstarted or failed terminal, and never downgrades a
    /// completion to a non-completed position.
    @discardableResult
    public func finish(_ save: ProgressPlan.Save?) -> Bool {
        lock.lock()
        guard !closed else {
            lock.unlock()
            return false
        }
        guard let save else {
            fenced = true
            lock.unlock()
            return true
        }
        let completed = Self.isCompleted(save)
        if fenced, let previous = latest, previous.terminal {
            let replaceable = previous.status == .unsent || previous.status == .failed
            guard replaceable, completed || !previous.completed else {
                lock.unlock()
                return false
            }
        } else if fenced, let previous = latest, previous.completed, !completed {
            lock.unlock()
            return false
        }
        fenced = true
        let entry = makeEntryLocked(save, terminal: true)
        // The terminal body is newer than anything pending: it supersedes it.
        queued = entry
        latest = entry
        let start = claimPumpLocked()
        lock.unlock()
        if start { startPump() }
        return true
    }

    /// The newest accepted body's state now.
    public var outcome: Outcome {
        lock.lock()
        defer { lock.unlock() }
        return outcomeLocked()
    }

    /// Waits (bounded) until nothing is queued or on the wire, then reports.
    public func settle(within limit: Duration) async -> Outcome {
        _ = await boundedOutcome(limit, cancelOnTimeout: false) { [self] in await self.waitIdle() }
        return outcome
    }

    /// Stops the attempt's writes: nothing starts after this. Returns the final
    /// truth about the newest accepted body (unsent stays unsaved, on-the-wire
    /// stays unconfirmed). Idempotent.
    @discardableResult
    public func close() -> Outcome {
        lock.lock()
        closed = true
        fenced = true
        queued = nil
        let waiters = idleWaiters
        idleWaiters = []
        let result = outcomeLocked()
        lock.unlock()
        for waiter in waiters { waiter.resume() }
        return result
    }

    // MARK: pump

    private func makeEntryLocked(_ save: ProgressPlan.Save, terminal: Bool) -> Entry {
        sequence += 1
        return Entry(save: save, sequence: sequence, terminal: terminal, completed: Self.isCompleted(save), status: .unsent)
    }

    private func claimPumpLocked() -> Bool {
        guard !pumping, !closed, queued != nil else { return false }
        pumping = true
        return true
    }

    private func startPump() {
        Task.detached { [self] in await self.pump() }
    }

    private func pump() async {
        while true {
            lock.lock()
            guard !closed, var next = queued else {
                pumping = false
                let waiters = idleWaiters
                idleWaiters = []
                lock.unlock()
                for waiter in waiters { waiter.resume() }
                return
            }
            queued = nil
            next.status = .sending
            if latest?.sequence == next.sequence { latest = next }
            lock.unlock()

            var confirmed = false
            do {
                try await send(next.save.path, next.save.body, profileId)
                confirmed = true
            } catch {
                confirmed = false
            }

            lock.lock()
            // Only the same entry may change the newest state: an older write's
            // failure (or success) never overwrites a newer pending body.
            if latest?.sequence == next.sequence { latest?.status = confirmed ? .saved : .failed }
            lock.unlock()
        }
    }

    private func waitIdle() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            lock.lock()
            if closed || (!pumping && queued == nil) {
                lock.unlock()
                continuation.resume()
            } else {
                idleWaiters.append(continuation)
                lock.unlock()
            }
        }
    }

    private func outcomeLocked() -> Outcome {
        guard let latest else { return .nothing }
        return latest.status == .saved ? .saved(latest.save) : .unsaved(latest.save, latest.status)
    }

    static func isCompleted(_ save: ProgressPlan.Save) -> Bool {
        save.body.objectValue?.bool("completed") ?? false
    }
}

/// The ordered end of one playback attempt, used by the player for every
/// teardown (Back, profile switch, disconnect, hide, lost lease, error) and for
/// a natural completion. The caller has already stopped renewal and released
/// the player and relay locally. Then:
///
/// 1. the final body (if any) is submitted behind the terminal fence;
/// 2. the attempt's writes are drained, bounded by `saveDeadline`;
/// 3. the coordinator is closed, so nothing unsent can start later;
/// 4. the ORIGINAL session/lease/viewer close ALWAYS runs, bounded by
///    `closeDeadline`, even when the save failed, timed out or never started.
public enum AttemptTeardown {
    public struct Result: Equatable, Sendable {
        public let progress: ProgressCoordinator.Outcome
        /// False when the close did not finish before its deadline (outcome unknown).
        public let closeFinished: Bool

        /// The body to offer as an explicit "Retry saving position", if any.
        public var unsaved: ProgressPlan.Save? { progress.unsavedBody }
    }

    public static func run(
        progress: ProgressCoordinator?,
        final: ProgressPlan.Save?,
        saveDeadline: Duration = .seconds(10),
        closeDeadline: Duration = .seconds(6),
        close: (@Sendable () async -> Void)?
    ) async -> Result {
        var outcome = ProgressCoordinator.Outcome.nothing
        if let progress {
            progress.finish(final)
            _ = await progress.settle(within: saveDeadline)
            outcome = progress.close()
        }
        var closeFinished = true
        if let close {
            closeFinished = await boundedOutcome(closeDeadline) { await close(); return true }.value ?? false
        }
        return Result(progress: outcome, closeFinished: closeFinished)
    }
}
