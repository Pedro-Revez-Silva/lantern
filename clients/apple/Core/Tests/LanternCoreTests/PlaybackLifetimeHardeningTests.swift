import Foundation
@testable import LanternCore
import XCTest

/// Regressions for the lifetime/progress hardening (apple-playback-lifetime-hardening):
/// a real caller deadline, issued-session cleanup before decoding, and ordered,
/// bounded, fenced progress writes with the teardown sequence the player uses.
/// Written without a Swift toolchain: these have NOT been compiled or run.
final class PlaybackLifetimeHardeningTests: XCTestCase {
    /// Thread-safe event log with an in-flight counter.
    final class Recorder: @unchecked Sendable {
        private let lock = NSLock()
        private var items: [String] = []
        private var active = 0
        private(set) var maxActive = 0

        func record(_ value: String) {
            lock.lock()
            items.append(value)
            lock.unlock()
        }

        func enter(_ value: String) {
            lock.lock()
            items.append(value)
            active += 1
            maxActive = max(maxActive, active)
            lock.unlock()
        }

        func leave() {
            lock.lock()
            active -= 1
            lock.unlock()
        }

        var all: [String] {
            lock.lock()
            defer { lock.unlock() }
            return items
        }
    }

    struct Boom: Error, Equatable {}

    // MARK: 1. hard caller deadline

    /// An independent close task that ignores waiter cancellation: the bounded
    /// caller must return while it is still held, then cleanup is released.
    func testDeadlineReturnsWhileAnIndependentCloseIsStillHeld() async {
        let gate = AsyncGate()
        let finished = Recorder()
        let close = Task.detached {
            await gate.wait()
            finished.record("closed")
        }
        let started = Date()
        let outcome = await boundedOutcome(.milliseconds(100)) { () async -> Bool in
            await close.value // Joins a task that does not observe our cancellation.
            return true
        }
        XCTAssertTrue(outcome.isTimedOut)
        XCTAssertLessThan(Date().timeIntervalSince(started), 2, "the caller is not joined to the held close")
        XCTAssertEqual(finished.all, [], "the gate is still closed when the caller returned")
        await gate.open()
        await close.value
        XCTAssertEqual(finished.all, ["closed"])
    }

    func testLateSuccessAndLateFailureNeverReplaceTheTimeout() async {
        for fails in [false, true] {
            let gate = AsyncGate()
            let done = Recorder()
            let outcome = await boundedOutcome(.milliseconds(50), cancelOnTimeout: false) { () async throws -> Int in
                await gate.wait()
                done.record("late")
                if fails { throw Boom() }
                return 1
            }
            XCTAssertTrue(outcome.isTimedOut)
            await gate.open()
            let finished = await eventually { done.all == ["late"] }
            XCTAssertTrue(finished, "the late work still ran to its end")
            XCTAssertTrue(outcome.isTimedOut, "a late result resumes nothing a second time")
        }
    }

    func testNormalSuccessAndFailureAreReportedAsSuch() async {
        let success = await boundedOutcome(.seconds(5)) { 7 }
        XCTAssertEqual(success.value, 7)
        let failure = await boundedOutcome(.seconds(5)) { () async throws -> Int in throw Boom() }
        guard case let .failed(error) = failure else { return XCTFail("expected failure") }
        XCTAssertEqual(error as? Boom, Boom())
        let failedValue = await withBoundedTime(.seconds(5)) { () async throws -> Int in throw Boom() }
        XCTAssertNil(failedValue)
    }

    /// A cancelled screen still sends its write: the work is not cancelled with the caller.
    func testCancelledCallerDoesNotCancelTheWork() async {
        let gate = AsyncGate()
        let seen = Recorder()
        let caller = Task {
            await boundedOutcome(.seconds(5)) { () async -> Int in
                await gate.wait()
                seen.record(Task.isCancelled ? "work-cancelled" : "work-ran")
                return 3
            }
        }
        caller.cancel()
        try? await Task.sleep(for: .milliseconds(30))
        await gate.open()
        let outcome = await caller.value
        XCTAssertEqual(outcome.value, 3)
        XCTAssertEqual(seen.all, ["work-ran"])
    }

    func testDeadlineRacesResolveExactlyOnce() async {
        for _ in 0 ..< 200 {
            let outcome = await boundedOutcome(.milliseconds(2)) { () async throws -> Int in
                try await Task.sleep(for: .milliseconds(2))
                return 1
            }
            switch outcome {
            case .completed(1), .timedOut, .failed: break
            default: XCTFail("unexpected \(outcome)")
            }
        }
    }

    /// The real recording close path: `settled()` waits for an independently
    /// created DELETE. The bounded waiter returns while the DELETE is held.
    func testRecordingCloseWaitIsBoundedByTheCallerDeadline() async throws {
        let recording = "rec", profile = String(repeating: "a", count: 32), id = String(repeating: "b", count: 32)
        let receipt: JSONValue = .object(JSONObject([
            ("protocol", 1), ("id", .string(id)), ("recordingId", .string(recording)), ("profileId", .string(profile)), ("expiresAt", 1),
            ("heartbeatSeconds", 15), ("masterUrl", .string(RecordingViewers.trustedMaster(recording, profile: profile, viewer: id))),
        ]))
        let gate = AsyncGate()
        let viewer = RecordingViewerLease(recording: recording, profile: profile) { _, method in
            if method == "DELETE" { await gate.wait() }
            return receipt
        }
        _ = try await viewer.open()
        await viewer.close()
        let started = Date()
        let waited = await withBoundedTime(.milliseconds(100)) { await viewer.settled(); return true }
        XCTAssertNil(waited, "unconfirmed, not success")
        XCTAssertLessThan(Date().timeIntervalSince(started), 2)
        await gate.open()
        await viewer.settled()
    }

    // MARK: 2. issued-session cleanup before decoding

    var versions: MediaVersionList { try! MediaVersionList.read(Fixture.value("versions-film")) }

    var request: VodRequest {
        VodRequest(titleId: versions.titleId, episodeId: nil, version: versions.preferred!, direct: false, audioTrack: nil, cap: nil,
                   startTime: 0, burnInTrack: nil, burnInMode: .all)
    }

    func stops(_ transport: ScriptedTransport) -> [ScriptedTransport.Sent] { transport.sent.filter { $0.path.hasSuffix("/stop") } }

    func testUnreadableIssuedSessionIsStoppedOnceAndNothingElseOpens() async throws {
        let good = Fixture.object("session-offered")
        let id = try XCTUnwrap(good.string("id"))
        for (name, broken) in [("null duration", good.setting("duration", .null)), ("malformed audio", good.setting("audio", "x")),
                               ("missing url", good.setting("url", nil))]
        {
            for current in [true, false] {
                let transport = ScriptedTransport { sent in
                    sent.path.hasSuffix("/playback") ? .object(broken) : .object(JSONObject())
                }
                let preparation = VodPreparation(transport: transport, profileId: "p", isCurrent: { current })
                do {
                    let prepared = try await preparation.prepare(request)
                    XCTAssertNil(prepared, "\(name): abandoned returns nil")
                    XCTAssertFalse(current, "\(name): a current unreadable reply must throw")
                } catch {
                    XCTAssertTrue(current, "\(name): abandoned must not throw")
                }
                XCTAssertEqual(stops(transport), [.init(path: VodOwnership.stopPath(id), method: "POST", body: .object(JSONObject()), profile: "p")],
                               "\(name) current=\(current): exactly one stop of the issued token for the captured profile")
                XCTAssertFalse(transport.paths().contains { $0.hasSuffix("/capabilities") || $0.hasSuffix("/ownership") },
                               "\(name): no capability check or ownership confirmation for an unreadable reply")
            }
        }
    }

    func testUnusableIdsAreNeverGuessed() async {
        let good = Fixture.object("session-offered")
        for reply in [JSONValue.object(good.setting("id", "not-a-token").setting("duration", .null)),
                      .object(good.setting("id", nil)), .array([]), .string("x")]
        {
            let transport = ScriptedTransport { sent in sent.path.hasSuffix("/playback") ? reply : .object(JSONObject()) }
            do {
                _ = try await VodPreparation(transport: transport, profileId: "p", isCurrent: { true }).prepare(request)
                XCTFail("refused")
            } catch {
                XCTAssertEqual(error as? LanternError, .unreadable)
            }
            XCTAssertEqual(transport.paths().count, 1, "only the start was sent; nothing is stopped by guessing")
        }
    }

    func testPositiveAndExistingRulesStillHold() async throws {
        let offered = Fixture.object("session-offered")
        let negotiated = Fixture.object("session-negotiated")
        // Legacy (no offer) opens without stopping.
        let legacy = ScriptedTransport { sent in
            if sent.path.hasSuffix("/playback") { return .object(offered.setting("mediaOwnership", nil)) }
            return .object(negotiated.setting("mediaOwnership", nil).setting("expiresAt", nil))
        }
        let prepared = try await VodPreparation(transport: legacy, profileId: "p", isCurrent: { true }).prepare(request)
        XCTAssertNotNil(prepared)
        XCTAssertTrue(stops(legacy).isEmpty)
        // A 422 capability refusal keeps the existing rule: no stop.
        let refused = ScriptedTransport { sent in
            if sent.path.hasSuffix("/capabilities") { throw LanternError.api(status: 422, message: "x", code: nil) }
            return .object(offered)
        }
        do {
            _ = try await VodPreparation(transport: refused, profileId: "p", isCurrent: { true }).prepare(request)
            XCTFail("refused")
        } catch {}
        XCTAssertTrue(stops(refused).isEmpty)
        // An unreadable negotiated answer stops the original exactly once.
        let badAnswer = ScriptedTransport { sent in
            if sent.path.hasSuffix("/playback") { return .object(offered) }
            if sent.path.hasSuffix("/capabilities") { return .object(negotiated.setting("duration", .null)) }
            return .object(JSONObject())
        }
        do {
            _ = try await VodPreparation(transport: badAnswer, profileId: "p", isCurrent: { true }).prepare(request)
            XCTFail("refused")
        } catch {}
        XCTAssertEqual(stops(badAnswer).count, 1)
        // An echo mismatch stops once (no double stop through the outer cleanup).
        let mismatch = ScriptedTransport { sent in
            sent.path.hasSuffix("/playback") ? .object(offered.setting("fileId", "other")) : .object(JSONObject())
        }
        do {
            _ = try await VodPreparation(transport: mismatch, profileId: "p", isCurrent: { true }).prepare(request)
            XCTFail("refused")
        } catch {}
        XCTAssertEqual(stops(mismatch).count, 1)
    }

    // MARK: 3. ordered, bounded, fenced progress

    func save(_ position: Double, completed: Bool = false, grant: String? = nil) -> ProgressPlan.Save {
        var body = JSONObject([("position", .number(position)), ("completed", .bool(completed))])
        if let grant { body["grant"] = .string(grant) }
        return ProgressPlan.Save(path: "media-versions/t/progress", body: .object(body))
    }

    /// A gated sender: the first write is held until `gate` opens.
    func coordinator(gate: AsyncGate, log: Recorder, failing: Set<Double> = [], profile: String = "p1") -> ProgressCoordinator {
        let first = Recorder()
        return ProgressCoordinator(profileId: profile) { _, body, profileId in
            let position = body.objectValue?.number("position") ?? -1
            let completed = body.objectValue?.bool("completed") ?? false
            log.enter("\(profileId):\(position)\(completed ? "!" : "")")
            defer { log.leave() }
            first.record("x")
            if first.all.count == 1 { await gate.wait() }
            if failing.contains(position) { throw Boom() }
        }
    }

    func testHeldPartialIsNeverOvertakenAndTheCompletionStaysLast() async {
        let gate = AsyncGate(), log = Recorder()
        let progress = coordinator(gate: gate, log: log)
        XCTAssertTrue(progress.submit(save(10)))
        _ = await eventually { log.all.count == 1 }
        XCTAssertTrue(progress.submit(save(20)))
        XCTAssertTrue(progress.finish(save(100, completed: true)))
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(log.all, ["p1:10.0"], "nothing overtakes the held partial")
        await gate.open()
        let outcome = await progress.settle(within: .seconds(5))
        XCTAssertEqual(log.all, ["p1:10.0", "p1:100.0!"], "the superseded partial is never sent; the completion is last")
        XCTAssertEqual(log.maxActive, 1, "no overlapping writes")
        XCTAssertEqual(outcome, .saved(save(100, completed: true)))
        XCTAssertFalse(progress.submit(save(30)), "no partial after the terminal fence")
        XCTAssertFalse(progress.finish(save(40)), "no non-completed body after a completion")
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(log.all.last, "p1:100.0!")
    }

    func testStalledNetworkCoalescesInsteadOfQueueing() async {
        let gate = AsyncGate(), log = Recorder()
        let progress = coordinator(gate: gate, log: log)
        progress.submit(save(1))
        _ = await eventually { log.all.count == 1 }
        for position in 2 ... 200 { progress.submit(save(Double(position))) }
        await gate.open()
        _ = await progress.settle(within: .seconds(5))
        XCTAssertEqual(log.all, ["p1:1.0", "p1:200.0"])
    }

    func testOlderFailureNeverReplacesNewerState() async {
        let gate = AsyncGate(), log = Recorder()
        let progress = coordinator(gate: gate, log: log, failing: [5])
        progress.submit(save(5))
        _ = await eventually { log.all.count == 1 }
        progress.submit(save(6))
        await gate.open()
        let outcome = await progress.settle(within: .seconds(5))
        XCTAssertEqual(outcome, .saved(save(6)), "the failure of 5 does not override the confirmed 6")
        // Alone, a failure stays explicitly unsaved.
        let solo = ProgressCoordinator(profileId: "p1") { _, _, _ in throw Boom() }
        solo.submit(save(7))
        let soloOutcome = await solo.settle(within: .seconds(5))
        XCTAssertEqual(soloOutcome, .unsaved(save(7), .failed))
    }

    func testFailedCompletionMayBeRetriedButNeverDowngraded() async {
        let attempts = Recorder()
        let progress = ProgressCoordinator(profileId: "p1") { _, body, _ in
            attempts.record("\(body.objectValue?.number("position") ?? -1)")
            if attempts.all.count == 1 { throw Boom() }
        }
        progress.finish(save(100, completed: true))
        let first = await progress.settle(within: .seconds(5))
        XCTAssertEqual(first, .unsaved(save(100, completed: true), .failed))
        XCTAssertFalse(progress.finish(save(50)), "a non-completed body never follows a completion")
        XCTAssertTrue(progress.finish(save(100, completed: true)), "the same completion may be retried once it failed")
        let second = await progress.settle(within: .seconds(5))
        XCTAssertEqual(second, .saved(save(100, completed: true)))
        XCTAssertEqual(attempts.all, ["100.0", "100.0"])
    }

    /// The teardown deadline passes while an earlier write is held: the final body
    /// was never sent, stays unsaved, and cannot start later after close.
    func testFinalBodyUnsentByTheDeadlineNeverStartsAfterClose() async {
        let gate = AsyncGate(), log = Recorder(), closes = Recorder()
        let progress = coordinator(gate: gate, log: log)
        progress.submit(save(10))
        _ = await eventually { log.all.count == 1 }
        let started = Date()
        let result = await AttemptTeardown.run(progress: progress, final: save(42), saveDeadline: .milliseconds(80),
                                               closeDeadline: .seconds(2)) { closes.record("close") }
        XCTAssertLessThan(Date().timeIntervalSince(started), 2)
        XCTAssertEqual(result.unsaved, save(42), "the final body stays an explicit unsaved retry")
        XCTAssertEqual(result.progress, .unsaved(save(42), .unsent))
        XCTAssertEqual(closes.all, ["close"], "the original close is always sent, even after a timed-out save")
        XCTAssertTrue(result.closeFinished)
        await gate.open()
        try? await Task.sleep(for: .milliseconds(80))
        XCTAssertEqual(log.all, ["p1:10.0"], "nothing starts after close")
        XCTAssertFalse(progress.submit(save(50)))
        XCTAssertFalse(progress.finish(save(60, completed: true)))
    }

    func testTeardownSavesBeforeClosingAndClosesEvenAfterAFailure() async {
        for fails in [false, true] {
            let events = Recorder()
            let progress = ProgressCoordinator(profileId: "p9") { _, _, profile in
                events.record("save:\(profile)")
                if fails { throw Boom() }
            }
            let result = await AttemptTeardown.run(progress: progress, final: save(12), close: { events.record("close") })
            XCTAssertEqual(events.all, ["save:p9", "close"], "the captured profile saves first; the close follows")
            XCTAssertEqual(result.unsaved, fails ? save(12) : nil)
        }
    }

    func testHeldCloseIsBoundedByItsDeadline() async {
        let gate = AsyncGate()
        let started = Date()
        let result = await AttemptTeardown.run(progress: nil, final: nil, closeDeadline: .milliseconds(80)) { await gate.wait() }
        XCTAssertFalse(result.closeFinished, "an unconfirmed close is not reported as finished")
        XCTAssertLessThan(Date().timeIntervalSince(started), 2)
        await gate.open()
    }

    /// The completion run owns the terminal; a later teardown adds no older body.
    func testCompletionThenTeardownSendsNoOlderBody() async {
        let log = Recorder()
        let progress = ProgressCoordinator(profileId: "p1") { _, body, _ in
            log.record("\(body.objectValue?.number("position") ?? -1)\(body.objectValue?.bool("completed") == true ? "!" : "")")
        }
        progress.submit(save(80))
        let completion = await AttemptTeardown.run(progress: progress, final: save(100, completed: true), close: nil)
        XCTAssertEqual(completion.progress, .saved(save(100, completed: true)))
        let late = await AttemptTeardown.run(progress: progress, final: save(90), close: nil)
        XCTAssertEqual(late.unsaved, nil)
        XCTAssertEqual(log.all.last, "100.0!")
        XCTAssertFalse(log.all.contains("90.0"))
    }

    /// Range and joined-episode saves keep their own frozen grant through the coordinator.
    func testFrozenSourceGrantsReachTheServerUnchanged() async throws {
        let versions = try MediaVersionList.read(Fixture.value("versions-range"))
        let version = try XCTUnwrap(versions.preferred)
        let range = try PlaybackSession.read(Fixture.value("session-range"))
        let title = try Title.read(Fixture.object("title-series"))
        let plan = try XCTUnwrap(ProgressPlan.vod(title: title, episode: nil, version: version, session: range, position: 5,
                                                  completed: false, sessionKey: "k"))
        let bodies = Recorder()
        let progress = ProgressCoordinator(profileId: "p1") { path, body, profile in
            bodies.record("\(profile) \(path) \(body.objectValue?.string("grant") ?? "-") \(body.objectValue?.string("segmentId") ?? "-")")
        }
        progress.submit(plan)
        _ = await progress.settle(within: .seconds(5))
        XCTAssertEqual(bodies.all, ["p1 \(plan.path) \(range.progressGrant!) \(version.segmentId!)"])
    }
}
