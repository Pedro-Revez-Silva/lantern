import Foundation
@testable import LanternCore
import XCTest

final class UpdateScheduleTests: XCTestCase {
    func testSuccessAndNotFoundScheduleSixHours() {
        for outcome in [UpdateSchedule.Outcome.success, .notFound] {
            var schedule = UpdateSchedule()
            XCTAssertNil(schedule.tick(at: 0))
            XCTAssertEqual(schedule.setEligible(true, at: 0), .check(token: 1, timeout: 12))
            XCTAssertTrue(schedule.complete(token: 1, outcome: outcome, at: 5))
            let due = 5.0 + UpdateSchedule.successInterval
            XCTAssertEqual(schedule.nextDue, due)
            XCTAssertFalse(schedule.isDue(at: due - 0.01))
            XCTAssertNil(schedule.tick(at: due - 0.01))
            XCTAssertTrue(schedule.isDue(at: due))
            XCTAssertEqual(schedule.tick(at: due), .check(token: 2, timeout: 12))
        }
    }

    func testTransportFailureSchedulesThirtyMinutes() {
        var schedule = UpdateSchedule(eligible: true)
        XCTAssertEqual(schedule.tick(at: 0), .check(token: 1, timeout: 12))
        XCTAssertTrue(schedule.complete(token: 1, outcome: .failure, at: 5))
        XCTAssertEqual(schedule.nextDue, 5.0 + UpdateSchedule.failureInterval)
        XCTAssertNil(schedule.tick(at: 5.0 + UpdateSchedule.failureInterval - 0.01))
        XCTAssertEqual(schedule.tick(at: 5.0 + UpdateSchedule.failureInterval), .check(token: 2, timeout: 12))
    }

    func testCompletionUsesActualElapsedTimeAndRejectsLateResults() {
        var schedule = UpdateSchedule(eligible: true)
        XCTAssertEqual(schedule.tick(at: 0), .check(token: 1, timeout: 12))
        XCTAssertTrue(schedule.complete(token: 1, outcome: .success, at: 11.75))
        XCTAssertEqual(schedule.nextDue, 11.75 + UpdateSchedule.successInterval)
        XCTAssertFalse(schedule.isDue(at: 11.75 + UpdateSchedule.successInterval - 0.01))
        var late = UpdateSchedule(eligible: true)
        XCTAssertEqual(late.tick(at: 0), .check(token: 1, timeout: 12))
        XCTAssertFalse(late.complete(token: 1, outcome: .success, at: 12))
        XCTAssertEqual(late.tick(at: 12), .timedOut(token: 1))
        XCTAssertEqual(late.nextDue, 12 + UpdateSchedule.failureInterval)
        var lateAfterDeadline = UpdateSchedule(eligible: true)
        XCTAssertEqual(lateAfterDeadline.tick(at: 0), .check(token: 1, timeout: 12))
        XCTAssertFalse(lateAfterDeadline.complete(token: 1, outcome: .success, at: 12.5))
        XCTAssertEqual(lateAfterDeadline.tick(at: 12.5), .timedOut(token: 1))
        XCTAssertEqual(lateAfterDeadline.nextDue, 12.5 + UpdateSchedule.failureInterval)
    }

    func testTwelveSecondTimeoutAndStaleCompletions() {
        var schedule = UpdateSchedule(eligible: true)
        XCTAssertEqual(schedule.tick(at: 100), .check(token: 1, timeout: 12))
        XCTAssertNil(schedule.tick(at: 111.99))
        XCTAssertFalse(schedule.complete(token: 1, outcome: .success, at: 112))
        XCTAssertEqual(schedule.tick(at: 112), .timedOut(token: 1))
        XCTAssertEqual(schedule.nextDue, 112.0 + UpdateSchedule.failureInterval)
        XCTAssertFalse(schedule.complete(token: 1, outcome: .success, at: 112.5))
        XCTAssertNil(schedule.tick(at: 112.5))
        var retry = UpdateSchedule(eligible: true)
        XCTAssertEqual(retry.tick(at: 0), .check(token: 1, timeout: 12))
        XCTAssertFalse(retry.complete(token: 99, outcome: .success, at: 1))
        XCTAssertTrue(retry.inFlight?.token == 1)
        XCTAssertTrue(retry.complete(token: 1, outcome: .failure, at: 1))
        XCTAssertFalse(retry.complete(token: 1, outcome: .success, at: 2))
        XCTAssertEqual(retry.nextDue, 1.0 + UpdateSchedule.failureInterval)
    }

    func testPauseAndResumeWhenIneligible() {
        var schedule = UpdateSchedule()
        XCTAssertNil(schedule.tick(at: 0))
        XCTAssertEqual(schedule.setEligible(true, at: 0), .check(token: 1, timeout: 12))
        XCTAssertNil(schedule.setEligible(false, at: 1))
        XCTAssertNil(schedule.tick(at: 100))
        XCTAssertEqual(schedule.setEligible(true, at: 100), .check(token: 2, timeout: 12))
        XCTAssertNil(schedule.setEligible(false, at: 101))
        XCTAssertFalse(schedule.complete(token: 2, outcome: .success, at: 102))
        XCTAssertEqual(schedule.nextDue, 0)
        XCTAssertNil(schedule.tick(at: 150))
        XCTAssertEqual(schedule.setEligible(true, at: 200), .check(token: 3, timeout: 12))
        XCTAssertTrue(schedule.complete(token: 3, outcome: .success, at: 201))
        let due = 201.0 + UpdateSchedule.successInterval
        XCTAssertNil(schedule.setEligible(false, at: 202))
        XCTAssertNil(schedule.tick(at: due))
        XCTAssertNil(schedule.setEligible(true, at: 203))
        XCTAssertNil(schedule.tick(at: due - 1))
        XCTAssertNil(schedule.foreground(at: due - 1))
        XCTAssertEqual(schedule.foreground(at: due), .check(token: 4, timeout: 12))
    }

    func testOverdueCheckOnlyOnceOnResumeAndForeground() {
        var schedule = UpdateSchedule(eligible: true)
        XCTAssertEqual(schedule.tick(at: 0), .check(token: 1, timeout: 12))
        XCTAssertTrue(schedule.complete(token: 1, outcome: .success, at: 10))
        let due = 10.0 + UpdateSchedule.successInterval
        XCTAssertNil(schedule.setEligible(false, at: due - 1))
        XCTAssertEqual(schedule.setEligible(true, at: due + 50), .check(token: 2, timeout: 12))
        XCTAssertNil(schedule.foreground(at: due + 60))
        XCTAssertNil(schedule.tick(at: due + 60))
        XCTAssertTrue(schedule.complete(token: 2, outcome: .notFound, at: due + 61))
        XCTAssertNil(schedule.foreground(at: due + 62))
        XCTAssertEqual(schedule.foreground(at: due + 61 + UpdateSchedule.successInterval), .check(token: 3, timeout: 12))
    }

    func testDemoAndUnknownBootstrapDisableAllDistributionOperations() throws {
        let fixture = Fixture.object("bootstrap")
        let normal = try Bootstrap.read(.object(fixture))
        XCTAssertEqual(normal.demo, false)
        XCTAssertFalse(normal.demoMode)
        let demo = try Bootstrap.read(.object(fixture.setting("demo", true)))
        XCTAssertTrue(demo.demoMode)
        let missing = try Bootstrap.read(.object(fixture.removing("demo")))
        XCTAssertNil(missing.demo)
        XCTAssertTrue(missing.demoMode)
        let malformed = try Bootstrap.read(.object(fixture.setting("demo", "no")))
        XCTAssertNil(malformed.demo)
        XCTAssertTrue(malformed.demoMode)
        for bootstrap in [demo, missing, malformed] {
            let policy = UpdateAccessPolicy(configured: true, isDebug: false, isDemo: bootstrap.demoMode, sameTrustedHome: true)
            XCTAssertFalse(policy.allowsAnyWork)
            for operation in UpdateOperation.allCases {
                XCTAssertFalse(policy.allows(operation), operation.rawValue)
            }
        }
        let allowed = UpdateAccessPolicy(configured: true, isDebug: false, isDemo: false, sameTrustedHome: true)
        XCTAssertTrue(allowed.allowsAnyWork)
        for operation in UpdateOperation.allCases {
            XCTAssertTrue(allowed.allows(operation), operation.rawValue)
        }
        XCTAssertFalse(UpdateAccessPolicy(configured: true, isDebug: true, isDemo: false, sameTrustedHome: true).allowsAnyWork)
        XCTAssertFalse(UpdateAccessPolicy(configured: true, isDebug: false, isDemo: false, sameTrustedHome: false).allowsAnyWork)
        XCTAssertFalse(UpdateAccessPolicy(configured: false, isDebug: false, isDemo: false, sameTrustedHome: true).allowsAnyWork)
    }

    func testManualBypassesDeadlineButRespectsOneInFlight() {
        var schedule = UpdateSchedule(eligible: true)
        XCTAssertEqual(schedule.tick(at: 0), .check(token: 1, timeout: 12))
        XCTAssertTrue(schedule.complete(token: 1, outcome: .success, at: 1))
        XCTAssertEqual(schedule.manual(at: 100), .check(token: 2, timeout: 12))
        XCTAssertNil(schedule.manual(at: 101))
        XCTAssertNil(schedule.foreground(at: 102))
        XCTAssertTrue(schedule.complete(token: 2, outcome: .failure, at: 103))
        XCTAssertEqual(schedule.nextDue, 103.0 + UpdateSchedule.failureInterval)
        XCTAssertEqual(schedule.manual(at: 104), .check(token: 3, timeout: 12))
        XCTAssertTrue(schedule.complete(token: 3, outcome: .success, at: 105))
        XCTAssertNil(schedule.setEligible(false, at: 106))
        XCTAssertNil(schedule.manual(at: 107))
        XCTAssertNil(schedule.tick(at: 108))
        XCTAssertNil(schedule.setEligible(true, at: 109))
        XCTAssertEqual(schedule.manual(at: 110), .check(token: 4, timeout: 12))
        XCTAssertNil(schedule.foreground(at: 111))
        XCTAssertTrue(schedule.complete(token: 4, outcome: .success, at: 112))
        XCTAssertEqual(schedule.nextDue, 112.0 + UpdateSchedule.successInterval)
    }
}
