import Foundation
@testable import LanternCore
import XCTest

final class BrowseModelsTests: XCTestCase {
    func title(_ id: String, name: String? = nil) -> JSONObject {
        Fixture.object("title-series").setting("id", .string(id)).setting("name", .string(name ?? id))
    }

    func feedObject(watchLater: JSONValue?? = nil) -> JSONObject {
        var o = JSONObject([
            ("featured", .object(title("featured"))),
            ("continuing", .array([.object(title("c1", name: "First C1")), .object(title("c2")), .object(title("c1", name: "Second C1"))])),
            ("nextUp", .array([.object(title("n1"))])),
            ("ready", .array([.object(title("r1"))])),
            ("recommended", .array([.object(title("rec1").setting("reason", "Saved to watch later"))])),
            ("family", .array([.object(title("f1"))])),
            ("recent", .array([.object(title("recent1"))])),
        ])
        if let watchLater {
            o["watchLater"] = watchLater ?? .null
        }
        return o
    }

    func testReadsAllRailsAndDeduplicatesStably() throws {
        let feed = try Feed.read(.object(feedObject(watchLater: .some(.array([.object(title("w1")), .object(title("w1")), .object(title("w2"))])))))
        XCTAssertEqual(feed.featured?.id, "featured")
        XCTAssertEqual(feed.continuing.map(\.id), ["c1", "c2"])
        XCTAssertEqual(feed.continuing.first?.name, "First C1")
        XCTAssertEqual(feed.nextUp.map(\.id), ["n1"])
        XCTAssertEqual(feed.ready.map(\.id), ["r1"])
        XCTAssertEqual(feed.recommended.first?.reason, "Saved to watch later")
        XCTAssertEqual(feed.family.map(\.id), ["f1"])
        XCTAssertEqual(feed.recent.map(\.id), ["recent1"])
        XCTAssertEqual(feed.watchLater?.map(\.id), ["w1", "w2"])
        let empty = try Feed.read(.object(feedObject(watchLater: .some(.array([])))))
        XCTAssertEqual(empty.watchLater, [])
        let absent = try Feed.read(.object(feedObject(watchLater: nil)))
        XCTAssertNil(absent.watchLater)
        let nullFeatured = try Feed.read(.object(feedObject().setting("featured", .null)))
        XCTAssertNil(nullFeatured.featured)
    }

    func testFeedRejectsMissingAndWrongTypedFields() {
        XCTAssertThrowsError(try Feed.read(.object(feedObject().setting("continuing", nil))))
        XCTAssertThrowsError(try Feed.read(.object(feedObject().setting("featured", nil))))
        XCTAssertThrowsError(try Feed.read(.object(feedObject().setting("featured", "not a title"))))
        XCTAssertThrowsError(try Feed.read(.object(feedObject().setting("ready", .null))))
        XCTAssertThrowsError(try Feed.read(.object(feedObject().setting("family", .number(1)))))
        XCTAssertThrowsError(try Feed.read(.object(feedObject().setting("recent", .array([.string("x")])))))
        XCTAssertThrowsError(try Feed.read(.object(feedObject(watchLater: .some(.null)))))
        XCTAssertThrowsError(try Feed.read(.object(feedObject().setting("nextUp", ["not-an-object"]))))
        XCTAssertThrowsError(try Feed.read(.number(1)))
    }

    func testTitleAdditiveFieldsAndDefaults() throws {
        let raw = Fixture.object("title-series")
        let fromFixture = try Title.read(raw)
        XCTAssertEqual(fromFixture.backdrop, "")
        XCTAssertFalse(fromFixture.inList)
        XCTAssertEqual(fromFixture.progress, 0)
        XCTAssertNil(fromFixture.reason)
        XCTAssertEqual(fromFixture.playSeason, 1)
        XCTAssertFalse(fromFixture.requested)
        let extended = try Title.read(raw.setting("backdrop", "/api/artwork/x/backdrop/0123456789abcdef0123456789abcdef")
            .setting("inList", true).setting("progress", 0.4).setting("reason", "Because you liked this title")
            .setting("playSeason", 2).setting("requested", true))
        XCTAssertEqual(extended.backdrop, "/api/artwork/x/backdrop/0123456789abcdef0123456789abcdef")
        XCTAssertTrue(extended.inList)
        XCTAssertEqual(extended.progress, 0.4)
        XCTAssertEqual(extended.reason, "Because you liked this title")
        XCTAssertEqual(extended.playSeason, 2)
        XCTAssertTrue(extended.requested)
        XCTAssertEqual(try Title.read(raw.setting("progress", 2)).progress, 1)
        XCTAssertEqual(try Title.read(raw.setting("progress", -1)).progress, 0)
        let absent = raw.removing("backdrop", "inList", "progress", "reason", "playSeason", "requested")
        let defaults = try Title.read(absent)
        XCTAssertEqual(defaults.backdrop, "")
        XCTAssertFalse(defaults.inList)
        XCTAssertEqual(defaults.progress, 0)
        XCTAssertNil(defaults.reason)
        XCTAssertNil(defaults.playSeason)
        XCTAssertFalse(defaults.requested)
        XCTAssertThrowsError(try Title.read(raw.setting("progress", "0.5")))
        XCTAssertThrowsError(try Title.read(raw.setting("inList", 1)))
        XCTAssertThrowsError(try Title.read(raw.setting("playSeason", 1.5)))
        XCTAssertThrowsError(try Title.read(raw.setting("backdrop", 1)))
    }

    func testGuideAndChannelAdditiveFields() throws {
        let programme = JSONValue.object(JSONObject([
            ("id", "p1"), ("title", "Programme"), ("description", "About"), ("start", "2026-12-17T10:00:00Z"),
            ("end", "2026-12-17T11:00:00Z"), ("restricted", false),
        ]))
        let channel = JSONObject([
            ("id", "ch1"), ("name", "Channel"), ("number", 1), ("group", "News"), ("sample", false),
            ("available", true), ("playbackAllowed", true), ("accessChangeAt", .null), ("serverTime", "2026-12-17T10:30:00Z"),
            ("format", "hls"), ("now", programme), ("next", .null), ("favorite", true), ("guideStatus", "matched"),
            ("programmes", .array([programme])),
        ])
        let guide = try TvGuide.read(.object(JSONObject([
            ("channels", .array([.object(channel)])), ("total", 1), ("more", false), ("warning", .null),
            ("groups", ["News", "Sports"]), ("source", "configured"), ("updatedAt", "2026-12-17T09:00:00Z"),
        ])))
        XCTAssertEqual(guide.total, 1)
        XCTAssertEqual(guide.groups, ["News", "Sports"])
        XCTAssertEqual(guide.source, "configured")
        XCTAssertEqual(guide.updatedAt, "2026-12-17T09:00:00Z")
        let parsed = try XCTUnwrap(guide.channels.first)
        XCTAssertTrue(parsed.favorite)
        XCTAssertEqual(parsed.guideStatus, "matched")
        XCTAssertEqual(parsed.programmes.map(\.id), ["p1"])
        XCTAssertEqual(parsed.now?.title, "Programme")
        let plainChannel = channel.removing("favorite", "guideStatus", "programmes")
        let plainGuide = try TvGuide.read(.object(JSONObject([
            ("channels", .array([.object(plainChannel)])), ("total", 1), ("more", false), ("warning", .null),
        ])))
        let plain = try XCTUnwrap(plainGuide.channels.first)
        XCTAssertFalse(plain.favorite)
        XCTAssertEqual(plain.guideStatus, "")
        XCTAssertEqual(plain.programmes, [])
        XCTAssertEqual(plainGuide.groups, [])
        XCTAssertEqual(plainGuide.source, "")
        XCTAssertNil(plainGuide.updatedAt)
        XCTAssertThrowsError(try TvChannel.read(.object(channel.setting("favorite", "yes"))))
        XCTAssertThrowsError(try TvChannel.read(.object(channel.setting("guideStatus", 1))))
        XCTAssertThrowsError(try TvChannel.read(.object(channel.setting("programmes", .array([.string("x")])))))
        XCTAssertThrowsError(try TvGuide.read(.object(JSONObject([
            ("channels", .array([])), ("total", 0), ("more", false), ("groups", [1]),
        ]))))
    }

    func testRestrictedFlagsFailClosedAndContradictionsRejected() throws {
        let programme = JSONObject([
            ("id", "p1"), ("title", "Programme"), ("description", "About"), ("start", "2026-12-17T10:00:00Z"),
            ("end", "2026-12-17T11:00:00Z"), ("restricted", false),
        ])
        let channel = JSONObject([
            ("id", "ch1"), ("name", "Channel"), ("number", 1), ("group", "News"), ("sample", false),
            ("available", true), ("playbackAllowed", true), ("accessChangeAt", .null), ("serverTime", "2026-12-17T10:30:00Z"),
            ("format", "hls"), ("now", .object(programme)), ("next", .null), ("favorite", true), ("guideStatus", "matched"),
            ("programmes", .array([.object(programme)])),
        ])
        XCTAssertNoThrow(try TvChannel.read(.object(channel)))
        XCTAssertThrowsError(try TvChannel.read(.object(channel.setting("now.restricted", "yes"))))
        XCTAssertThrowsError(try TvChannel.read(.object(channel.setting("now.restricted", nil))))
        XCTAssertThrowsError(try TvChannel.read(.object(channel.setting("now.restricted", true))))
        let restrictedChannel = channel.setting("now.restricted", true).setting("playbackAllowed", false)
        XCTAssertNoThrow(try TvChannel.read(.object(restrictedChannel)))
        XCTAssertThrowsError(try TvChannel.read(.object(channel.setting("programmes.0.restricted", 1))))
        let recording = JSONObject([
            ("id", "r1"), ("title", "Recording"), ("startsAt", 1), ("endsAt", 2), ("state", "done"),
            ("restricted", false), ("available", true),
        ])
        XCTAssertNoThrow(try Recording.read(.object(recording)))
        XCTAssertThrowsError(try Recording.read(.object(recording.setting("restricted", "no"))))
        XCTAssertThrowsError(try Recording.read(.object(recording.removing("restricted"))))
        XCTAssertThrowsError(try Recording.read(.object(recording.setting("restricted", true).setting("available", true))))
        let restrictedUnavailable = recording.setting("restricted", true).setting("available", false)
        XCTAssertNoThrow(try Recording.read(.object(restrictedUnavailable)))
    }

    func testAccessChangeAtDecodesStrictlyAndFailsClosed() throws {
        let channel = JSONObject([
            ("id", "ch1"), ("name", "Channel"), ("number", 1), ("group", "News"), ("sample", false),
            ("available", true), ("playbackAllowed", true), ("accessChangeAt", "2026-12-17T11:00:00.000Z"),
            ("serverTime", "2026-12-17T10:30:00Z"), ("format", "hls"), ("now", .null), ("next", .null),
        ])
        XCTAssertEqual(try TvChannel.read(.object(channel)).accessChangeAt, "2026-12-17T11:00:00.000Z")
        XCTAssertEqual(try TvChannel.read(.object(channel.setting("accessChangeAt", "2026-12-17T12:00:00+01:00"))).accessChangeAt,
                       "2026-12-17T12:00:00+01:00")
        XCTAssertNil(try TvChannel.read(.object(channel.setting("accessChangeAt", .null))).accessChangeAt)
        XCTAssertNil(try TvChannel.read(.object(channel.removing("accessChangeAt"))).accessChangeAt)
        let rejected: [JSONValue] = [
            1_797_505_200_000, 0, "", " ", "tomorrow", "2026-12-17", "2026-12-17T11:00:00", "2026-13-17T11:00:00Z",
            "1797505200000", true, false, .array([]), .array(["2026-12-17T11:00:00Z"]),
            .object(JSONObject([("time", "2026-12-17T11:00:00Z")])),
        ]
        for value in rejected {
            XCTAssertThrowsError(try TvChannel.read(.object(channel.setting("accessChangeAt", value))), "\(value)") { error in
                XCTAssertEqual(error as? LanternError, .unreadable)
            }
        }
        let guide = JSONObject([
            ("channels", .array([.object(channel), .object(channel.setting("id", "ch2").setting("accessChangeAt", 5))])),
            ("total", 2), ("more", false), ("warning", .null),
        ])
        XCTAssertThrowsError(try TvGuide.read(.object(guide)))
        XCTAssertEqual(try TvGuide.read(.object(guide.setting("channels.1.accessChangeAt", .null))).channels.map(\.accessChangeAt),
                       ["2026-12-17T11:00:00.000Z", nil])
    }

    func testAcceptedAccessDeadlineAlwaysBoundsLiveAccess() throws {
        let channel = try TvChannel.read(.object(JSONObject([
            ("id", "ch1"), ("name", "Channel"), ("available", true), ("playbackAllowed", true),
            ("accessChangeAt", "2026-12-17T10:30:10Z"), ("serverTime", "2026-12-17T10:30:00Z"), ("now", .null), ("next", .null),
        ])))
        let clock = try XCTUnwrap(GuideClock(serverTime: channel.serverTime, receivedAt: 100))
        let deadline = try XCTUnwrap(channel.accessChangeAt)
        XCTAssertEqual(clock.remainingAccessDelay(accessChangeAt: deadline, at: 104), 6)
        XCTAssertFalse(clock.isAccessExpired(accessChangeAt: deadline, at: 109))
        XCTAssertTrue(clock.isAccessExpired(accessChangeAt: deadline, at: 110))
    }
}
