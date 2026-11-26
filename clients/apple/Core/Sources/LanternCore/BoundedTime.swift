import Foundation

/// What a bounded wait observed. A timeout or a failure is never a confirmed
/// remote result: the work may still be running (or may already have reached
/// the server) when the caller stops waiting.
public enum BoundedOutcome<Value: Sendable> {
    /// The work returned before the deadline.
    case completed(Value)
    /// The work threw before the deadline (including its own cancellation).
    case failed(any Error)
    /// The deadline passed first. The work was asked to cancel only when the
    /// caller requested it; its real outcome is unknown.
    case timedOut

    public var value: Value? {
        if case let .completed(value) = self { return value }
        return nil
    }

    public var isTimedOut: Bool {
        if case .timedOut = self { return true }
        return false
    }
}

/// One-shot delivery of a single outcome to a single waiter. Whichever side
/// (work or deadline) resolves first wins; later resolutions are ignored, so a
/// continuation is never resumed twice and never left pending once resolved.
final class OneShot<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var result: BoundedOutcome<Value>?
    private var waiter: CheckedContinuation<BoundedOutcome<Value>, Never>?

    /// Returns true when this call decided the outcome.
    @discardableResult
    func resolve(_ outcome: BoundedOutcome<Value>) -> Bool {
        lock.lock()
        guard result == nil else {
            lock.unlock()
            return false
        }
        result = outcome
        let continuation = waiter
        waiter = nil
        lock.unlock()
        continuation?.resume(returning: outcome)
        return true
    }

    func wait() async -> BoundedOutcome<Value> {
        await withCheckedContinuation { (continuation: CheckedContinuation<BoundedOutcome<Value>, Never>) in
            lock.lock()
            if let result {
                lock.unlock()
                continuation.resume(returning: result)
            } else {
                waiter = continuation
                lock.unlock()
            }
        }
    }
}

/// Runs `work` in its own unstructured task and returns to the caller at the
/// latest when `limit` elapses, without joining a work task that ignores
/// cancellation (for example one awaiting another task's value or a held
/// continuation).
///
/// - The work does not inherit the caller's cancellation: a screen that was
///   cancelled (Back, profile switch, hidden app) still sends its bounded
///   save, stop or close. The caller's own cancellation does not shorten the
///   wait either; only the deadline does.
/// - At the deadline the work is cancelled when `cancelOnTimeout` is true
///   (cooperative: it may keep running), and the caller gets `.timedOut`.
/// - Exactly one outcome is delivered; a late success or failure is dropped.
public func boundedOutcome<Value: Sendable>(
    _ limit: Duration,
    cancelOnTimeout: Bool = true,
    _ work: @escaping @Sendable () async throws -> Value
) async -> BoundedOutcome<Value> {
    let shot = OneShot<Value>()
    let worker = Task.detached {
        do {
            let value = try await work()
            shot.resolve(.completed(value))
        } catch {
            shot.resolve(.failed(error))
        }
    }
    let timer = Task.detached {
        do { try await Task.sleep(for: limit) } catch { return }
        if shot.resolve(.timedOut), cancelOnTimeout { worker.cancel() }
    }
    let outcome = await shot.wait()
    timer.cancel()
    return outcome
}

/// Value of `work` if it completed before `limit`; nil when it failed or the
/// deadline passed first (an unknown outcome, never a confirmed one).
public func withBoundedTime<T: Sendable>(_ limit: Duration, _ work: @escaping @Sendable () async throws -> T) async -> T? {
    await boundedOutcome(limit, work).value
}
