import Foundation
@testable import LanternCore
import XCTest

final class GuideClockTests: XCTestCase {
    let epoch = 1_797_465_600.0

    func programme(start: String = "2026-12-17T00:00:00Z", end: String? = "2026-12-17T00:01:40Z",
                   restricted: Bool = false) -> TvProgramme
    {
        TvProgramme(id: "p", title: "Programme", description: "Description", start: start, end: end, restricted: restricted)
    }

    func testParsesRFC3339TimestampsWithoutSystemClock() {
        XCTAssertEqual(GuideClock.parseTimestamp("2026-12-17T00:00:00Z"), epoch)
        XCTAssertEqual(GuideClock.parseTimestamp("2026-12-17T00:00:00.250Z"), epoch + 0.25)
        XCTAssertEqual(GuideClock.parseTimestamp("2026-12-17T01:00:00+01:00"), epoch)
        XCTAssertEqual(GuideClock.parseTimestamp("2026-12-16T19:00:00-05:00"), epoch)
        XCTAssertEqual(GuideClock.parseTimestamp("2024-02-29T00:00:00Z"), 1_709_164_800)
        XCTAssertEqual(GuideClock.parseTimestamp("2026-12-17t00:00:00z"), epoch)
        XCTAssertEqual(GuideClock.parseTimestamp("2026-12-17T00:00:00.123456789Z"), epoch + 0.123456789)
        for invalid in [
            "", "2026-12-17T00:00:00", "2026-12-17 00:00:00Z", "2026-02-29T00:00:00Z",
            "2026-13-17T00:00:00Z", "2026-00-17T00:00:00Z", "2026-12-00T00:00:00Z",
            "2026-12-32T00:00:00Z", "2026-12-17T24:00:00Z", "2026-12-17T00:60:00Z",
            "2026-12-17T00:00:60Z", "2026-12-17T00:00:00.Z", "2026-12-17T00:00:00+24:00",
            "2026-12-17T00:00:00+01:60", "2026-12-17T00:00:00Z ", "2026-12-17T00:00:00Zjunk",
        ] {
            XCTAssertNil(GuideClock.parseTimestamp(invalid), invalid)
        }
        XCTAssertNil(GuideClock(serverTime: "bad", receivedAt: 0))
        XCTAssertNil(GuideClock(serverTime: "2026-12-17T00:00:00Z", receivedAt: .nan))
        XCTAssertNil(GuideClock(serverTime: .nan, receivedAt: 0))
        XCTAssertNotNil(GuideClock(serverTime: "2026-12-17T00:00:00Z", receivedAt: 0))
    }

    func testServerTimeUsesInjectedMonotonicElapsed() throws {
        let clock = try XCTUnwrap(GuideClock(serverTime: "2026-12-17T00:00:50Z", receivedAt: 1000))
        XCTAssertEqual(clock.serverNow(at: 1000), epoch + 50)
        XCTAssertEqual(clock.serverNow(at: 1025), epoch + 75)
        XCTAssertEqual(clock.serverNow(at: 900), epoch + 50)
        XCTAssertNil(clock.serverNow(at: .nan))
        XCTAssertNil(clock.serverNow(at: .infinity))
    }

    func testProgressClampsAndOmitsMissingOrInvalidEnds() throws {
        let p = programme()
        let startClock = try XCTUnwrap(GuideClock(serverTime: "2026-12-16T23:59:50Z", receivedAt: 0))
        XCTAssertEqual(startClock.progress(for: p, at: 0), 0)
        let midClock = try XCTUnwrap(GuideClock(serverTime: "2026-12-17T00:00:25Z", receivedAt: 100))
        XCTAssertEqual(midClock.progress(for: p, at: 125), 0.5)
        let endClock = try XCTUnwrap(GuideClock(serverTime: "2026-12-17T00:02:40Z", receivedAt: 0))
        XCTAssertEqual(endClock.progress(for: p, at: 0), 1)
        let skewClock = try XCTUnwrap(GuideClock(serverTime: 1_000_000, receivedAt: 500))
        XCTAssertEqual(skewClock.progress(for: programme(start: "1970-01-12T13:46:40Z", end: "1970-01-12T13:48:20Z"), at: 550),
                       0.5)
        XCTAssertNil(midClock.progress(for: programme(end: nil), at: 125))
        XCTAssertNil(midClock.progress(for: programme(end: ""), at: 125))
        XCTAssertNil(midClock.progress(for: programme(start: "bad"), at: 125))
        XCTAssertNil(midClock.progress(for: programme(end: "bad"), at: 125))
        XCTAssertNil(midClock.progress(for: programme(end: "2026-12-17T00:00:00Z"), at: 125))
        XCTAssertNil(midClock.progress(for: programme(restricted: true), at: 125))
        XCTAssertNil(midClock.progress(for: programme(end: nil, restricted: true), at: 125))
        XCTAssertNil(midClock.progress(for: p, at: .nan))
    }

    func testIntervalAndBoundaryHelpers() throws {
        let clock = try XCTUnwrap(GuideClock(serverTime: "2026-12-17T00:01:39Z", receivedAt: 10))
        let p = programme()
        let interval = try XCTUnwrap(clock.interval(for: p))
        XCTAssertEqual(interval.start, epoch)
        XCTAssertEqual(interval.end, epoch + 100)
        XCTAssertEqual(clock.isAtOrPastEnd(p, at: 10), false)
        XCTAssertEqual(clock.isAtOrPastEnd(p, at: 11), true)
        XCTAssertNil(clock.isAtOrPastEnd(programme(end: nil), at: 10))
        XCTAssertEqual(clock.isAtOrPastEnd(p, at: 5, accessChangeAt: "2026-12-17T00:01:35Z"), true)
        XCTAssertEqual(clock.isAtOrPastEnd(p, at: 5, accessChangeAt: "bad"), false)
        XCTAssertEqual(clock.isAtOrPastEnd(p, at: 5, accessChangeAt: nil), false)
        XCTAssertNil(clock.interval(for: programme(end: nil)))
    }

    func testAccessDelayUsesMonotonicReceiptAndElapsedSetup() throws {
        let clock = try XCTUnwrap(GuideClock(serverTime: "2026-12-17T10:00:00Z", receivedAt: 100))
        let access = "2026-12-17T10:00:10Z"
        XCTAssertEqual(clock.remainingAccessDelay(accessChangeAt: access, at: 100), 10)
        XCTAssertEqual(clock.remainingAccessDelay(accessChangeAt: access, at: 108), 2)
        XCTAssertFalse(clock.isAccessExpired(accessChangeAt: access, at: 109.9))
        XCTAssertTrue(clock.isAccessExpired(accessChangeAt: access, at: 110))
        XCTAssertNil(clock.remainingAccessDelay(accessChangeAt: "bad", at: 100))
        XCTAssertFalse(clock.isAccessExpired(accessChangeAt: "bad", at: 200))
        XCTAssertFalse(clock.isAccessExpired(accessChangeAt: nil, at: 200))
    }
}
