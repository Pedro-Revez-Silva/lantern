import Foundation
@testable import LanternCore
import XCTest

/// Contract checks against replies recorded from the production handler
/// (copied from clients/android/app/src/test/resources/contract).
final class FixtureContractTests: XCTestCase {
    var filmVersions: MediaVersionList { try! MediaVersionList.read(Fixture.value("versions-film")) }
    var rangeVersions: MediaVersionList { try! MediaVersionList.read(Fixture.value("versions-range")) }

    func request(_ versions: MediaVersionList? = nil, version: MediaVersion? = nil, direct: Bool = false, audio: Int? = nil,
                 cap: Int? = nil, burn: Int? = nil, mode: VodRequest.BurnInMode = .all, episode: String? = nil) -> VodRequest
    {
        let list = versions ?? filmVersions
        return VodRequest(titleId: list.titleId, episodeId: episode, version: version ?? list.preferred!, direct: direct, audioTrack: audio,
                          cap: cap, startTime: 3, burnInTrack: burn, burnInMode: mode)
    }

    func session(_ name: String) -> PlaybackSession { try! PlaybackSession.read(Fixture.value(name)) }

    func session(_ object: JSONObject) -> PlaybackSession { try! PlaybackSession.read(.object(object)) }

    /// The range version re-keyed to the identity the recorded range session opened.
    func rangeRequest(_ name: String = "session-range", versions: MediaVersionList? = nil, burn: Int? = nil,
                      mode: VodRequest.BurnInMode = .all) -> VodRequest
    {
        let list = versions ?? rangeVersions
        let s = session(name)
        let raw = list.preferred!.raw.setting("fileId", .string(s.fileId)).setting("segmentId", .optional(s.segmentId))
            .setting("versionKey", .optional(s.versionKey))
        return request(list, version: try! MediaVersion.read(raw), burn: burn, mode: mode, episode: "show-e2")
    }

    func testReadsRealServerDtos() throws {
        let boot = try Bootstrap.read(Fixture.value("bootstrap"))
        XCTAssertFalse(boot.profiles.isEmpty)
        let series = try Title.read(Fixture.object("title-series"))
        XCTAssertTrue(series.isSeries)
        XCTAssertTrue(series.episodes.contains { $0.playable?.segmentId != nil })
        XCTAssertTrue(series.episodes.contains { !$0.isPlayable })
        XCTAssertFalse(try Title.readList(Fixture.value("catalogue")).isEmpty)
        let range = try XCTUnwrap(rangeVersions.preferred)
        XCTAssertTrue(range.isRange)
        XCTAssertEqual(range.allowedModes, ["auto"])
    }

    func testOneUnreadableEntryMakesTheWholeListUnreadable() {
        guard case var .array(items) = Fixture.value("catalogue") else { return XCTFail() }
        items.append(.object(JSONObject([("id", "x"), ("kind", "movie")])))
        XCTAssertThrowsError(try Title.readList(.array(items)))
    }

    func testStrictRequestBodies() throws {
        let body = try XCTUnwrap(request().body.objectValue)
        XCTAssertEqual(body.keySet, ["episodeId", "fileId", "mode", "cap", "startTime"])
        XCTAssertEqual(body["episodeId"], .null)
        let all = try XCTUnwrap(request(burn: 3).body.objectValue)
        XCTAssertTrue(all.has("burnInSubtitleTrack"))
        XCTAssertFalse(all.has("burnInSubtitleMode"), "All omits the mode for older strict servers")
        XCTAssertEqual(request(burn: 3, mode: .forcedOnly).body.objectValue?.string("burnInSubtitleMode"), "forced-only")
        XCTAssertEqual(request(rangeVersions).body.objectValue?.string("segmentId"), rangeVersions.preferred?.segmentId)
        XCTAssertEqual(request(audio: 2).body.objectValue?["audioTrack"], .number(2))
    }

    func testRequestRefusalsBeforeSending() {
        XCTAssertEqual(SessionCheck.requestProblem(request(rangeVersions, direct: true)), SessionCheck.segmentModeReason)
        XCTAssertNil(SessionCheck.requestProblem(request(rangeVersions, burn: 3)))
        XCTAssertNil(SessionCheck.requestProblem(request(rangeVersions, burn: 3, mode: .forcedOnly)))
        XCTAssertEqual(SessionCheck.requestProblem(request(direct: true, burn: 3)), BurnIn.modeNotice)
        XCTAssertNil(SessionCheck.requestProblem(request()))
    }

    func testRealSessionsPassTheirOwnEcho() {
        XCTAssertNil(SessionCheck.echoProblem(request(), session("session-offered")))
        XCTAssertNil(SessionCheck.echoProblem(request(audio: 1, cap: 240), session("session-capped-audio")))
        XCTAssertNil(SessionCheck.echoProblem(request(direct: true), session("session-direct")))
        let pgs = session("session-burn-forced")
        let pgsRaw = Fixture.object("versions-film").setting("titleId", "pgs").setting("versions.0.fileId", "pgs-a")
            .setting("versions.0.versionKey", "file:pgs-a")
        let pgsVersions = try! MediaVersionList.read(.object(pgsRaw))
        XCTAssertNil(SessionCheck.echoProblem(request(pgsVersions, burn: pgs.burnInSubtitleTrack, mode: .forcedOnly), pgs))
        XCTAssertNil(SessionCheck.echoProblem(rangeRequest(), session("session-range")))
    }

    func testMismatchedEchoesAreRefused() {
        let offered = Fixture.object("session-offered")
        func check(_ path: String, _ value: JSONValue?, _ r: VodRequest? = nil) -> String? {
            SessionCheck.echoProblem(r ?? request(), session(offered.setting(path, value)))
        }
        XCTAssertNotNil(check("fileId", "film-b"))
        XCTAssertNotNil(check("mode", "direct"))
        XCTAssertNotNil(check("startTime", 4))
        XCTAssertNotNil(check("selectedAudio", 2, request(audio: 1)))
        XCTAssertEqual(check("burnInSubtitleTrack", .null, request(burn: 3)), BurnIn.unsupported)
        let tracked = offered.setting("burnInSubtitleTrack", 3)
        XCTAssertEqual(SessionCheck.echoProblem(request(burn: 3, mode: .forcedOnly), session(tracked.setting("burnInSubtitleMode", nil))),
                       BurnIn.forcedUnconfirmed)
        XCTAssertEqual(SessionCheck.echoProblem(request(burn: 3, mode: .forcedOnly), session(tracked.setting("burnInSubtitleMode", "all"))),
                       BurnIn.forcedUnconfirmed)
        XCTAssertNil(SessionCheck.echoProblem(request(burn: 3), session(tracked.setting("burnInSubtitleMode", nil))),
                     "an older server omitting the mode can draw All")
        XCTAssertNotNil(check("segmentId", .string(String(repeating: "a", count: 32))))
        XCTAssertNotNil(SessionCheck.echoProblem(request(cap: 144), session(offered)), "levels above the cap")
        XCTAssertNotNil(check("url", "https://elsewhere.example/master.m3u8"))
    }

    func testRangeEchoRequiresClockGrantAndIdentity() {
        let range = Fixture.object("session-range")
        let base = rangeRequest()
        XCTAssertNil(SessionCheck.echoProblem(base, session(range)))
        for (path, value) in [("progressGrant", nil), ("timeline", "source"), ("mediaTimeOffset", 0.5), ("mediaTimeOffset", nil),
                              ("segmentId", .string(String(repeating: "b", count: 32))), ("versionKey", "file:x")] as [(String, JSONValue?)]
        {
            XCTAssertNotNil(SessionCheck.echoProblem(base, session(range.setting(path, value))), path)
        }
    }

    func testRealNegotiatedAnswerMatchesOurDecision() throws {
        let offered = Fixture.object("session-offered")
        let evidence = Capabilities.notChecked(try XCTUnwrap(offered.object("capabilities")))
        XCTAssertEqual(evidence.json, Fixture.value("evidence-not-checked"))
        XCTAssertNil(Capabilities.negotiatedProblem(offered: offered, evidence: evidence, answer: Fixture.object("session-negotiated")))
        XCTAssertTrue(Capabilities.notice(Fixture.object("session-negotiated").object("capabilities")).hasPrefix("Device decoding was not checked"))
    }

    func testTamperedNegotiationIsRefused() throws {
        let offered = Fixture.object("session-offered")
        let evidence = Capabilities.notChecked(try XCTUnwrap(offered.object("capabilities")))
        let answer = Fixture.object("session-negotiated")
        func tampered(_ path: String, _ value: JSONValue?) -> String? {
            Capabilities.negotiatedProblem(offered: offered, evidence: evidence, answer: answer.setting(path, value))
        }
        XCTAssertEqual(tampered("url", "/api/playback/x/master.m3u8"), "url")
        XCTAssertEqual(tampered("selectedAudio", 2), "selectedAudio")
        XCTAssertEqual(tampered("capabilities.levels.0.bitrate", 1), "capabilities")
        XCTAssertEqual(tampered("capabilities.decision.state", "unchanged"), "decision")
        let levels = answer.array("levels")!
        XCTAssertEqual(tampered("levels", .array(Array(levels.dropFirst()))), "levels")
        // An early contract-v1 server that does not report unchecked ids is still exact.
        XCTAssertNil(tampered("capabilities.decision.unchecked", nil))
    }

    func testDecisionPortMatchesSharedRules() {
        let levels = [Capabilities.Level(id: "360", height: 360), Capabilities.Level(id: "720", height: 720),
                      Capabilities.Level(id: "1080", height: 1080)]
        func evidence(_ source: String, _ observations: [(String, String, Bool?)]) -> Capabilities.Evidence {
            .init(source: source, reason: nil, levels: observations.map { .init(id: $0.0, decode: $0.1, smooth: $0.2) })
        }
        guard case let .allowed(bounded) = Capabilities.decideAuto(levels, evidence("media-capabilities", [
            ("360", "supported", true), ("720", "supported", true), ("1080", "unsupported", nil),
        ])) else { return XCTFail() }
        XCTAssertEqual(bounded.state, "bounded")
        XCTAssertEqual(bounded.bound, 720)
        XCTAssertFalse(bounded.allowed.contains("1080"))
        guard case .refused = Capabilities.decideAuto(levels, evidence("media-capabilities", levels.map { ($0.id, "unsupported", nil) }))
        else { return XCTFail() }
        guard case let .allowed(unknown) = Capabilities.decideAuto(levels, evidence("not-checked", levels.map { ($0.id, "unknown", nil) }))
        else { return XCTFail() }
        XCTAssertEqual(unknown.state, "unknown")
        XCTAssertEqual(unknown.allowed, ["360", "720", "1080"])
        XCTAssertEqual(unknown.unchecked, ["360", "720", "1080"])
    }

    func testOfferValidation() throws {
        let offer = try XCTUnwrap(Fixture.object("session-offered")["capabilities"])
        XCTAssertTrue(Capabilities.isAdaptiveOffer(offer))
        XCTAssertFalse(Capabilities.isAdaptiveOffer(offer.setting(["contract"], "x")))
        XCTAssertFalse(Capabilities.isAdaptiveOffer(offer.setting(["levels", "0", "videoCodec"], "hvc1.1")))
        XCTAssertFalse(Capabilities.isAdaptiveOffer(Fixture.object("session-direct")["capabilities"]))
    }

    // MARK: bitmap captions on reviewed ranges

    var rangePgsVersions: MediaVersionList { try! MediaVersionList.read(Fixture.value("range-pgs-versions")) }

    func rangePgs(_ burn: Int?, _ mode: VodRequest.BurnInMode = .all) -> VodRequest {
        request(rangePgsVersions, burn: burn, mode: mode, episode: "show-e1")
    }

    func testRangeBurnRequestsCarryTheRangeTrackAndMode() throws {
        let all = try XCTUnwrap(rangePgs(3).body.objectValue)
        XCTAssertEqual(all.string("segmentId"), rangePgsVersions.preferred?.segmentId)
        XCTAssertEqual(all.exactInt("burnInSubtitleTrack"), 3)
        XCTAssertFalse(all.has("burnInSubtitleMode"))
        XCTAssertEqual(rangePgs(3, .forcedOnly).body.objectValue?.string("burnInSubtitleMode"), "forced-only")
        XCTAssertEqual(all.string("mode"), "auto")
    }

    func testRealRangeBurnSessionsPassOnlyTheirOwnEcho() {
        let all = session("range-pgs-all"), forced = session("range-pgs-forced")
        XCTAssertNil(SessionCheck.echoProblem(rangePgs(3), all))
        XCTAssertNil(SessionCheck.echoProblem(rangePgs(3), session("range-pgs-all-owned")))
        XCTAssertNil(SessionCheck.echoProblem(rangePgs(3, .forcedOnly), forced))
        XCTAssertEqual(SessionCheck.echoProblem(rangePgs(3, .forcedOnly), all), BurnIn.forcedUnconfirmed)
        XCTAssertEqual(SessionCheck.echoProblem(rangePgs(3), forced), BurnIn.displayMismatch)
        XCTAssertEqual(SessionCheck.echoProblem(rangePgs(4), all), BurnIn.unsupported)
        XCTAssertEqual(SessionCheck.echoProblem(rangePgs(nil), all), BurnIn.displayMismatch)
        let raw = Fixture.object("range-pgs-forced")
        func echo(_ path: String, _ value: JSONValue?) -> String? { SessionCheck.echoProblem(rangePgs(3, .forcedOnly), session(raw.setting(path, value))) }
        XCTAssertEqual(echo("burnInSubtitleTrack", .null), BurnIn.unsupported)
        XCTAssertEqual(echo("burnInSubtitleTrack", nil), BurnIn.unsupported)
        XCTAssertEqual(echo("burnInSubtitleMode", nil), BurnIn.forcedUnconfirmed)
        for (path, value) in [("progressGrant", nil), ("progressGrant", "x"), ("timeline", "source"),
                              ("segmentId", .string(String(repeating: "b", count: 32))),
                              ("versionKey", .string("file:\(raw.string("fileId")!)")), ("fileId", "other"), ("mode", "direct")] as [(String, JSONValue?)]
        {
            XCTAssertNotNil(echo(path, value), path)
        }
    }

    func testRangeCaptionMenuOffersExactlyTheServerCapability() throws {
        let choices = BurnIn.choices(session("range-pgs-offer"), burnIn: nil, mode: .all)
        XCTAssertEqual(choices.map(\.track), [3, 3, 4, 4])
        XCTAssertEqual(choices.map(\.mode), [.all, .forcedOnly, .all, .forcedOnly])
        XCTAssertTrue(choices.allSatisfy { !$0.selected && $0.reason == nil })
        let burning = BurnIn.choices(session("range-pgs-forced"), burnIn: 3, mode: .forcedOnly)
        XCTAssertEqual(burning.map(\.selected), [false, true, false, false])
        var older = Fixture.object("range-pgs-offer")
        let count = older.array("subtitles")?.count ?? 0
        for i in 0 ..< count {
            older = older.setting("subtitles.\(i).burnIn", .object(JSONObject([("available", false), ("reason", "Not on this server.")])))
        }
        let refused = BurnIn.choices(session(older), burnIn: nil, mode: .all)
        XCTAssertEqual(refused.map(\.mode), [nil, nil])
        XCTAssertEqual(refused.map(\.reason), ["Not on this server.", "Not on this server."])
        let empty = Fixture.object("range-pgs-refused-forced-empty")
        XCTAssertEqual(empty.exactInt("status"), 409)
        let reason = try XCTUnwrap(empty.object("body")?.string("error"))
        XCTAssertTrue(reason.contains("Choose All captions or turn captions off"))
        XCTAssertNil(reason.range(of: "stream|index|/api/|segment", options: [.regularExpression, .caseInsensitive]))
    }

    // MARK: joined episodes, ownership, catch-up, viewers

    func testPartsVersionAndSessionEcho() throws {
        let list = try MediaVersionList.read(Fixture.value("versions-parts"))
        let version = try XCTUnwrap(list.versions.first)
        XCTAssertTrue(version.isParts)
        XCTAssertNil(Parts.offerProblem(version.raw))
        let r = VodRequest(titleId: list.titleId, episodeId: list.episodeId, version: version, direct: false, audioTrack: nil, cap: nil,
                           startTime: 0, burnInTrack: nil, burnInMode: .all)
        XCTAssertEqual(SessionCheck.requestProblem(VodRequest(titleId: list.titleId, episodeId: list.episodeId, version: version, direct: true,
                                                              audioTrack: nil, cap: nil, startTime: 0, burnInTrack: nil, burnInMode: .all)),
                       Parts.modeReason)
        let body = try XCTUnwrap(r.body.objectValue)
        XCTAssertEqual(body.string("partsId"), version.partsId)
        XCTAssertEqual(body["partsContract"], .number(1))
        let parts = Fixture.object("session-parts").setting("mediaOwnership.state", "offered")
        XCTAssertNil(Parts.echoProblem(Parts.Requested(version), parts))
        XCTAssertEqual(Parts.echoProblem(nil, parts), Parts.refused, "a joined episode never answers a whole-file request")
        // A whole-file request is refused if the server answers with any joined-episode sign.
        XCTAssertNil(Parts.echoProblem(nil, Fixture.object("session-offered")))
        XCTAssertEqual(Parts.echoProblem(nil, Fixture.object("session-offered").setting("timeline", "episode-parts")), Parts.refused)
        // Progress for a joined episode carries only its own grant.
        let s = session(parts)
        let title = try Title.read(Fixture.object("title-series"))
        let save = try XCTUnwrap(ProgressPlan.vod(title: title, episode: nil, version: version, session: s, position: 12, completed: false,
                                                  sessionKey: "k"))
        XCTAssertEqual(save.body.objectValue?.string("grant"), s.progressGrant)
        XCTAssertEqual(save.body.objectValue?.string("partsId"), version.partsId)
        XCTAssertNil(ProgressPlan.vod(title: title, episode: nil, version: version, session: session(parts.setting("partsId", "x")), position: 12,
                                      completed: false, sessionKey: "k"))
    }

    func testOwnershipAgainstRecordedReplies() throws {
        let owned = Fixture.object("session-owned")
        let offered = owned.setting("mediaOwnership.state", "offered")
        let profile = try XCTUnwrap(URLComponents(string: "https://x.invalid" + owned.string("url")!)?.queryItems?.first?.value)
        XCTAssertEqual(VodOwnership.mode(offered), .tracked)
        XCTAssertNoThrow(try VodOwnership.checkOwned(expected: offered, value: .object(owned), profile: profile))
        XCTAssertNoThrow(try VodOwnership.checkOwned(expected: offered, value: Fixture.value("session-owned-repeat"), profile: profile))
        XCTAssertNoThrow(try VodOwnership.checkOwned(expected: offered, value: Fixture.value("session-heartbeat"), profile: profile))
        XCTAssertThrowsError(try VodOwnership.checkOwned(expected: offered, value: .object(owned), profile: String(repeating: "c", count: 32)),
                             "another profile's URLs are refused")
        XCTAssertEqual(VodOwnership.mode(.object(offered.setting("mediaOwnership", nil))), .legacy)
        XCTAssertEqual(VodOwnership.mode(.object(offered.setting("mediaOwnership", .null))), .unsupported)
    }

    func testCatchupLeaseAgainstRecordedReply() throws {
        let lease = Fixture.value("catchup-lease")
        let request = Fixture.object("catchup-lease-request")
        let programme = try XCTUnwrap(request.object("programme"))
        let expected = Catchup.Expected(channelId: request.string("channelId")!, programmeId: programme.string("id")!,
                                        start: programme.string("start")!, end: programme.string("end")!, profileId: request.string("profileId")!)
        XCTAssertNil(Catchup.leaseProblem(lease, expected))
        XCTAssertEqual(Catchup.leaseProblem(lease.setting(["protocol"], 2), expected), Catchup.update)
        XCTAssertEqual(Catchup.leaseProblem(lease, Catchup.Expected(channelId: expected.channelId, programmeId: expected.programmeId,
                                                                    start: expected.start, end: expected.end, profileId: expected.profileId,
                                                                    qualityCap: 720)), Catchup.invalid)
    }

    func testRecordingViewerUrlEncodingMatchesTheServer() throws {
        let profile = String(repeating: "a", count: 32), viewer = String(repeating: "b", count: 32)
        XCTAssertEqual(RecordingViewers.trustedMaster("rec 1/é", profile: profile, viewer: viewer),
                       "/api/recordings/rec%201%2F%C3%A9/master.m3u8?profile=\(profile)&viewer=\(viewer)")
        XCTAssertEqual(URIEncoding.form("a b*~'"), "a+b*%7E%27")
        XCTAssertEqual(URIEncoding.component("a b*~'"), "a%20b*~'")
    }
}
