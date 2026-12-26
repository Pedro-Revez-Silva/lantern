import Foundation
@testable import LanternCore
import XCTest

/// One-attempt lifetimes: confirm/open once, late grants closed, renewal
/// without overlap or player state, first failure reported once, original
/// session closed for the original profile. Intervals are shortened for tests.
final class LifetimeTests: XCTestCase {
    let owned = Fixture.object("session-owned")
    var offered: JSONObject { owned.setting("mediaOwnership.state", "offered") }
    var profile: String { URLComponents(string: "https://x.invalid" + owned.string("url")!)!.queryItems!.first!.value! }

    final class Counter: @unchecked Sendable {
        private let lock = NSLock()
        private var values: [String] = []
        private(set) var concurrent = 0
        private var active = 0

        func enter(_ value: String) {
            lock.lock()
            values.append(value)
            active += 1
            concurrent = max(concurrent, active)
            lock.unlock()
        }

        func leave() {
            lock.lock()
            active -= 1
            lock.unlock()
        }

        var all: [String] { lock.lock(); defer { lock.unlock() }; return values }
    }

    func testOwnershipConfirmsOnceThenRenewsWithoutOverlapAndReportsFirstFailureOnce() async throws {
        let counter = Counter()
        let owned = self.owned
        let failAfter = 3
        let lease = VodLease(offered: offered, profile: profile, interval: .milliseconds(30)) { path in
            counter.enter(path)
            defer { counter.leave() }
            try await Task.sleep(for: .milliseconds(40)) // Slower than the interval: must never overlap.
            if path.hasSuffix("/heartbeat"), counter.all.filter({ $0.hasSuffix("/heartbeat") }).count > failAfter {
                throw LanternError.api(status: 410, message: "gone", code: nil)
            }
            return .object(owned)
        }
        let tracked = try await lease.confirm()
        XCTAssertNotNil(tracked)
        let reports = Counter()
        await lease.startHeartbeats { _ in reports.enter("lost") }
        let lost = await eventually(timeout: 5) { reports.all.count == 1 }
        XCTAssertTrue(lost)
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(reports.all.count, 1, "first failure reported exactly once")
        XCTAssertEqual(counter.concurrent, 1, "renewals never overlap")
        XCTAssertEqual(counter.all.first, VodOwnership.confirmPath(lease.sessionId))
        XCTAssertEqual(counter.all.filter { $0.hasSuffix("/heartbeat") }.count, failAfter + 1, "renewal stops at the first failure")
        do {
            _ = try await lease.confirm()
            XCTFail("confirm runs once per attempt")
        } catch {}
    }

    func testConfirmationAnsweredAfterCloseIsNeverAttached() async throws {
        let owned = self.owned
        let gate = AsyncGate()
        let lease = VodLease(offered: offered, profile: profile) { _ in
            await gate.wait()
            return .object(owned)
        }
        async let result = lease.confirm()
        try await Task.sleep(for: .milliseconds(20))
        await lease.close()
        await gate.open()
        let tracked = try await result
        XCTAssertNil(tracked)
        let state = await lease.state
        XCTAssertEqual(state, .closed)
    }

    func testUnsupportedOrLegacyOffersNeverConfirm() async {
        for value in [JSONValue.null, .object(JSONObject([("protocol", 2), ("state", "offered"), ("heartbeatSeconds", 15)]))] {
            let lease = VodLease(offered: offered.setting("mediaOwnership", value), profile: profile) { _ in .null }
            do {
                _ = try await lease.confirm()
                XCTFail("refused")
            } catch {
                XCTAssertEqual(error as? LanternError, .refused(VodOwnership.invalid))
            }
        }
    }

    func testPreparationStopsTheOriginalSessionOnEveryRefusal() async throws {
        let offeredSession = Fixture.object("session-offered")
        let negotiated = Fixture.object("session-negotiated")
        let versions = try MediaVersionList.read(Fixture.value("versions-film"))
        let request = VodRequest(titleId: versions.titleId, episodeId: nil, version: versions.preferred!, direct: false, audioTrack: nil,
                                 cap: nil, startTime: 0, burnInTrack: nil, burnInMode: .all)
        // 1. A tampered negotiation stops the session and opens nothing.
        let tamperedNegotiation = ScriptedTransport { sent in
            if sent.path.hasSuffix("/playback") { return .object(offeredSession) }
            if sent.path.hasSuffix("/capabilities") { return .object(negotiated.setting("selectedAudio", 9)) }
            return .object(JSONObject())
        }
        let prep = VodPreparation(transport: tamperedNegotiation, profileId: "p", isCurrent: { true })
        do {
            _ = try await prep.prepare(request)
            XCTFail("refused")
        } catch {}
        XCTAssertEqual(tamperedNegotiation.paths("POST").last, VodOwnership.stopPath(offeredSession.string("id")!))
        XCTAssertTrue(tamperedNegotiation.sent.allSatisfy { $0.profile == "p" }, "every request uses the captured profile")

        // 2. An explicit null ownership offer is refused without fallback and stopped.
        let nullOffer = ScriptedTransport { sent in
            if sent.path.hasSuffix("/playback") { return .object(offeredSession.setting("mediaOwnership", .null)) }
            if sent.path.hasSuffix("/capabilities") { return .object(negotiated.setting("mediaOwnership", .null)) }
            return .object(JSONObject())
        }
        do {
            _ = try await VodPreparation(transport: nullOffer, profileId: "p", isCurrent: { true }).prepare(request)
            XCTFail("refused")
        } catch {
            XCTAssertEqual(error as? LanternError, .refused(VodOwnership.unsupported))
        }
        XCTAssertEqual(nullOffer.paths().last, VodOwnership.stopPath(offeredSession.string("id")!))

        // 3. Abandoned during the start: the late session is stopped and nil is returned.
        let abandoned = ScriptedTransport { sent in
            sent.path.hasSuffix("/playback") ? .object(offeredSession) : .object(JSONObject())
        }
        let result = try await VodPreparation(transport: abandoned, profileId: "p", isCurrent: { false }).prepare(request)
        XCTAssertNil(result)
        XCTAssertEqual(abandoned.paths(), ["media-versions/\(URIEncoding.component(versions.titleId))/playback",
                                           VodOwnership.stopPath(offeredSession.string("id")!)])
    }

    func testPreparationWithoutAnOfferIsTheOlderServerPath() async throws {
        let offeredSession = Fixture.object("session-offered")
        let negotiated = Fixture.object("session-negotiated")
        let versions = try MediaVersionList.read(Fixture.value("versions-film"))
        let request = VodRequest(titleId: versions.titleId, episodeId: nil, version: versions.preferred!, direct: false, audioTrack: nil,
                                 cap: nil, startTime: 0, burnInTrack: nil, burnInMode: .all)
        let legacy = ScriptedTransport { sent in
            if sent.path.hasSuffix("/playback") { return .object(offeredSession.setting("mediaOwnership", nil)) }
            if sent.path.hasSuffix("/capabilities") { return .object(negotiated.setting("mediaOwnership", nil).setting("expiresAt", nil)) }
            return .object(JSONObject())
        }
        let prepared = try await VodPreparation(transport: legacy, profileId: "p", isCurrent: { true }).prepare(request)
        XCTAssertNotNil(prepared)
        XCTAssertNil(prepared?.lease)
        XCTAssertFalse(legacy.paths().contains { $0.hasSuffix("/ownership") || $0.hasSuffix("/stop") })
    }

    func testRecordingViewerLateAndInvalidGrantsAreClosed() async throws {
        let recording = "rec", profile = String(repeating: "a", count: 32), id = String(repeating: "b", count: 32)
        let receipt: JSONValue = .object(JSONObject([
            ("protocol", 1), ("id", .string(id)), ("recordingId", .string(recording)), ("profileId", .string(profile)), ("expiresAt", 1),
            ("heartbeatSeconds", 15), ("masterUrl", .string(RecordingViewers.trustedMaster(recording, profile: profile, viewer: id))),
        ]))
        // Invalid receipt: the issued token is still closed, the error surfaces.
        let invalidSends = Counter()
        let invalid = RecordingViewerLease(recording: recording, profile: profile) { path, method in
            invalidSends.enter("\(method) \(path)")
            return method == "POST" ? receipt.setting(["heartbeatSeconds"], 16) : .null
        }
        do {
            _ = try await invalid.open()
            XCTFail("refused")
        } catch {}
        await invalid.settled()
        XCTAssertEqual(invalidSends.all.last, "DELETE \(RecordingViewers.closePath(recording, id))")

        // Late grant: closed, not returned.
        let gate = AsyncGate()
        let lateSends = Counter()
        let late = RecordingViewerLease(recording: recording, profile: profile) { path, method in
            lateSends.enter("\(method) \(path)")
            if method == "POST" { await gate.wait() }
            return receipt
        }
        async let opened = late.open()
        try await Task.sleep(for: .milliseconds(20))
        await late.close()
        await gate.open()
        let value = try await opened
        XCTAssertNil(value)
        await late.settled()
        XCTAssertEqual(lateSends.all, ["POST \(RecordingViewers.openPath(recording))", "DELETE \(RecordingViewers.closePath(recording, id))"])

        // Renewal while paused (no player state involved) then close exactly once.
        let sends = Counter()
        let lease = RecordingViewerLease(recording: recording, profile: profile, interval: .milliseconds(20)) { path, method in
            sends.enter("\(method) \(path)")
            return receipt
        }
        _ = try await lease.open()
        await lease.startHeartbeats { _ in XCTFail("no failure") }
        let renewed = await eventually { sends.all.filter { $0.hasSuffix("/heartbeat") }.count >= 2 }
        XCTAssertTrue(renewed)
        await lease.close()
        await lease.close()
        await lease.settled()
        XCTAssertEqual(sends.all.filter { $0.hasPrefix("DELETE") }.count, 1)
    }

    func testCatchupAttemptVerifiesEchoAndClosesOnce() async throws {
        let lease = Fixture.value("catchup-lease")
        let request = Fixture.object("catchup-lease-request")
        let programme = request.object("programme")!
        let expected = Catchup.Expected(channelId: request.string("channelId")!, programmeId: programme.string("id")!,
                                        start: programme.string("start")!, end: programme.string("end")!, profileId: request.string("profileId")!)
        let sends = Counter()
        let attempt = CatchupAttempt(expected: expected, interval: .milliseconds(20)) { path, method, _ in
            sends.enter("\(method) \(path)")
            return lease
        }
        let opened = try await attempt.open()
        XCTAssertNotNil(opened)
        let reports = Counter()
        await attempt.startHeartbeats { _ in reports.enter("lost") }
        _ = await eventually { sends.all.count >= 3 }
        await attempt.close()
        await attempt.close()
        await attempt.settled()
        XCTAssertEqual(sends.all.filter { $0.hasPrefix("DELETE") }.count, 1)
        XCTAssertEqual(reports.all, [])

        // A renewal answering a different lease is a loss, reported once.
        let calls = Counter()
        let changed = CatchupAttempt(expected: expected, interval: .milliseconds(20)) { path, method, _ in
            calls.enter(path)
            // The open is exact; every renewal answers a different duration.
            return method == "POST" && calls.all.count > 1 ? lease.setting(["duration"], 1) : lease
        }
        let lostReports = Counter()
        _ = try await changed.open()
        await changed.startHeartbeats { _ in lostReports.enter("lost") }
        let lost = await eventually { lostReports.all.count == 1 }
        XCTAssertTrue(lost)
        await changed.close()
    }

    func testLiveVisitReportsTunerPreemptionAndReleasesOnce() async throws {
        let channel = "tv-1", profile = String(repeating: "a", count: 32), id = String(repeating: "c", count: 32)
        let reply: JSONValue = .object(JSONObject([
            ("id", .string(id)), ("channelId", .string(channel)), ("leaseSeconds", 30),
            ("streamUrl", .string(LiveLease.streamUrl(channelId: channel, profileId: profile, leaseId: id))),
        ]))
        let lease = try LiveLease.read(reply, channelId: channel, profileId: profile)
        XCTAssertThrowsError(try LiveLease.read(reply.setting(["streamUrl"], .string("/api/tv/stream/other?profile=x&session=\(id)")),
                                                channelId: channel, profileId: profile))
        let sends = Counter()
        let visit = LiveVisit(lease: lease, profileId: profile, interval: .milliseconds(20)) { path, method in
            sends.enter("\(method) \(path)")
            if method == "POST" { throw LanternError.api(status: 409, message: "busy", code: LiveLease.tunerPreempted) }
            return .null
        }
        let endings = Counter()
        await visit.startRenewal { ending in endings.enter(ending == .tunerPreempted ? "tuner" : "other") }
        let ended = await eventually { endings.all == ["tuner"] }
        XCTAssertTrue(ended)
        await visit.release()
        await visit.release()
        XCTAssertEqual(sends.all.filter { $0.hasPrefix("DELETE") }, ["DELETE tv/session/\(id)"])
    }

    func testBoundedTimeNeverWaitsForASlowClose() async {
        let started = Date()
        let value = await withBoundedTime(.milliseconds(50)) { () async throws -> Bool in
            try await Task.sleep(for: .seconds(5))
            return true
        }
        XCTAssertNil(value)
        XCTAssertLessThan(Date().timeIntervalSince(started), 2)
    }

    func testProgressNeverSavesRangesWithoutTheirOwnGrant() throws {
        let versions = try MediaVersionList.read(Fixture.value("versions-range"))
        let version = try XCTUnwrap(versions.preferred)
        let range = try PlaybackSession.read(Fixture.value("session-range"))
        let title = try Title.read(Fixture.object("title-series"))
        let save = try XCTUnwrap(ProgressPlan.vod(title: title, episode: nil, version: version, session: range, position: 5,
                                                  completed: false, sessionKey: "k"))
        XCTAssertEqual(save.body.objectValue?.string("grant"), range.progressGrant)
        XCTAssertEqual(save.body.objectValue?.string("segmentId"), version.segmentId)
        let withoutGrant = try PlaybackSession.read(.object(range.raw.setting("progressGrant", nil)))
        XCTAssertNil(ProgressPlan.vod(title: title, episode: nil, version: version, session: withoutGrant, position: 5, completed: false,
                                      sessionKey: "k"))
        XCTAssertEqual(ProgressPlan.vod(title: title, episode: nil, version: version, session: range, position: 1e9, completed: true,
                                        sessionKey: "k")?.body.objectValue?["position"], .number(range.duration), "never past the end")
    }
}

/// A one-shot async gate for ordering tests.
actor AsyncGate {
    private var isOpen = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        if isOpen { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    func open() {
        isOpen = true
        for waiter in waiters { waiter.resume() }
        waiters.removeAll()
    }
}
