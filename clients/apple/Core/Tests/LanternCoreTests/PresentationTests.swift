import Foundation
@testable import LanternCore
import XCTest

final class PresentationTests: XCTestCase {
    func person(_ name: String) -> JSONValue {
        .object(JSONObject([("name", .string(name)), ("role", "Role"), ("image", .string("/art/\(name).jpg"))]))
    }

    func facts() -> JSONValue {
        .object(JSONObject([
            ("overview", "Overview"), ("tagline", "Tagline"), ("genres", ["Drama", "Mystery"]),
            ("released", "2026-01-02"), ("lastAired", ""), ("runtime", .number(120)),
            ("seasons", .null), ("episodes", .null), ("status", "Released"),
            ("originalName", "Original"), ("originalLanguage", "en"), ("languages", ["English"]),
            ("countries", ["US"]), ("studios", ["Studio"]), ("networks", []),
            ("certification", .string("PG-13")), ("certificationCountry", "US"),
            ("backdrop", "/api/artwork/id/backdrop/0123456789abcdef0123456789abcdef"),
        ]))
    }

    func related(_ titleId: JSONValue) -> JSONValue {
        .object(JSONObject([
            ("providerId", 42), ("kind", "movie"), ("name", "Related"), ("year", 2024),
            ("overview", "Related overview"), ("poster", "/art/r.jpg"), ("backdrop", .null),
            ("titleId", titleId), ("library", "none"), ("requested", false),
        ]))
    }

    func testTitlePresentationParsesReadyAndLocalRelatedOnly() throws {
        let value: JSONValue = .object(JSONObject([
            ("state", "ready"), ("source", "tmdb"),
            ("identity", .object(JSONObject([
                ("provider", "tmdb"), ("kind", "movie"), ("providerId", 603), ("source", "linked"),
            ]))),
            ("message", ""), ("facts", facts()), ("cast", .array([person("Actor")])),
            ("crew", .array([person("Director")])),
            ("related", .array([related(.string("local-title")), related(.null), related(.string(""))])),
        ]))
        let presentation = try TitlePresentation.read(value)
        XCTAssertEqual(presentation.state, .ready)
        XCTAssertEqual(presentation.source, .tmdb)
        XCTAssertEqual(presentation.identity?.provider, "tmdb")
        XCTAssertEqual(presentation.identity?.kind, "movie")
        XCTAssertEqual(presentation.identity?.providerId, 603)
        XCTAssertEqual(presentation.identity?.source, "linked")
        XCTAssertEqual(presentation.message, "")
        let facts = try XCTUnwrap(presentation.facts)
        XCTAssertEqual(facts.overview, "Overview")
        XCTAssertEqual(facts.tagline, "Tagline")
        XCTAssertEqual(facts.genres, ["Drama", "Mystery"])
        XCTAssertEqual(facts.released, "2026-01-02")
        XCTAssertEqual(facts.lastAired, "")
        XCTAssertEqual(facts.runtime, 120)
        XCTAssertNil(facts.seasons)
        XCTAssertNil(facts.episodes)
        XCTAssertEqual(facts.status, "Released")
        XCTAssertEqual(facts.originalName, "Original")
        XCTAssertEqual(facts.originalLanguage, "en")
        XCTAssertEqual(facts.languages, ["English"])
        XCTAssertEqual(facts.countries, ["US"])
        XCTAssertEqual(facts.studios, ["Studio"])
        XCTAssertEqual(facts.networks, [])
        XCTAssertEqual(facts.certification, "PG-13")
        XCTAssertEqual(facts.certificationCountry, "US")
        XCTAssertEqual(facts.backdrop, "/api/artwork/id/backdrop/0123456789abcdef0123456789abcdef")
        XCTAssertEqual(presentation.cast.map(\.name), ["Actor"])
        XCTAssertEqual(presentation.crew.map(\.name), ["Director"])
        XCTAssertEqual(presentation.related.count, 3)
        XCTAssertEqual(presentation.localRelated.map(\.titleId), ["local-title"])
        XCTAssertEqual(presentation.related[0].id, "local-title")
        XCTAssertEqual(presentation.related[1].id, "movie:42")
        XCTAssertNil(presentation.related[1].titleId)
        XCTAssertEqual(presentation.related[0].library?.rawValue, "none")
        XCTAssertEqual(presentation.related[0].backdrop, nil)
    }

    func testTitlePresentationSparseAndStates() throws {
        let minimal: JSONValue = .object(JSONObject([
            ("state", "unidentified"), ("identity", .null), ("message", "Not identified"), ("facts", .null),
            ("cast", []), ("crew", []), ("related", []),
        ]))
        let unidentified = try TitlePresentation.read(minimal)
        XCTAssertEqual(unidentified.state, .unidentified)
        XCTAssertNil(unidentified.source)
        XCTAssertNil(unidentified.identity)
        XCTAssertNil(unidentified.facts)
        XCTAssertEqual(unidentified.message, "Not identified")
        XCTAssertEqual(unidentified.cast, [])
        let sparseFacts = try PresentationFacts.read(.object(JSONObject([("overview", .null)])))
        XCTAssertEqual(sparseFacts.overview, "")
        XCTAssertEqual(sparseFacts.languages, [])
        XCTAssertNil(sparseFacts.backdrop)
        XCTAssertNil(sparseFacts.certification)
        XCTAssertNil(sparseFacts.runtime)
        let jellyfin = try TitlePresentation.read(.object(JSONObject([
            ("state", "ready"), ("source", "jellyfin"), ("identity", .null), ("message", ""),
            ("facts", .object(JSONObject([("overview", "From Jellyfin")]))), ("cast", []), ("crew", []),
            ("related", []),
        ])))
        XCTAssertEqual(jellyfin.source, .jellyfin)
        XCTAssertEqual(jellyfin.facts?.overview, "From Jellyfin")
        for broken in [
            JSONValue.object(JSONObject([("state", "unknown"), ("message", ""), ("identity", .null), ("facts", .null), ("cast", []), ("crew", []), ("related", [])])),
            .object(JSONObject([("state", "ready"), ("source", "other"), ("message", ""), ("identity", .null), ("facts", .null), ("cast", []), ("crew", []), ("related", [])])),
            .object(JSONObject([("state", "ready"), ("message", ""), ("identity", .object(JSONObject([("provider", "tmdb"), ("kind", "movie"), ("providerId", 0), ("source", "linked")]))), ("facts", .null), ("cast", []), ("crew", []), ("related", [])])),
            .object(JSONObject([("state", "ready"), ("message", ""), ("identity", .object(JSONObject([("provider", "tvdb"), ("kind", "movie"), ("providerId", 1), ("source", "linked")]))), ("facts", .null), ("cast", []), ("crew", []), ("related", [])])),
            .object(JSONObject([("state", "ready"), ("message", ""), ("identity", .object(JSONObject([("provider", "tmdb"), ("kind", "movie"), ("providerId", 1), ("source", "other")]))), ("facts", .null), ("cast", []), ("crew", []), ("related", [])])),
            .object(JSONObject([("state", "ready"), ("message", ""), ("identity", .null), ("facts", .object(JSONObject([("genres", [1])]))), ("cast", []), ("crew", []), ("related", [])])),
            .object(JSONObject([("state", "ready"), ("message", ""), ("identity", .null), ("facts", .null), ("cast", [.number(1)]), ("crew", []), ("related", [])])),
            .object(JSONObject([("state", "ready"), ("message", ""), ("identity", .null), ("facts", .null), ("cast", []), ("crew", []), ("related", [.object(JSONObject([("providerId", 1), ("kind", "show"), ("name", "x"), ("year", 0)]))])])),
            .object(JSONObject([("state", "ready"), ("message", ""), ("identity", .null), ("facts", .null), ("cast", []), ("crew", []), ("related", [.object(JSONObject([("providerId", 1), ("kind", "movie"), ("name", "x"), ("year", 0), ("titleId", 1)]))])])),
        ] {
            XCTAssertThrowsError(try TitlePresentation.read(broken), JSON.serialize(broken))
        }
    }

    func testSeasonPresentationJoinsLocalEpisodesByID() throws {
        let title = try Title.read(Fixture.object("title-series"))
        let local = title.episodes
        let value: JSONValue = .object(JSONObject([
            ("state", "ready"), ("source", "tmdb"),
            ("episodes", .array([
                .object(JSONObject([("episodeId", "show-e1"), ("name", "Pilot From TMDB"), ("overview", "New overview"),
                                    ("still", "/api/jellyfin-migration/episode-art/e1/hash"), ("runtime", 42)])),
                .object(JSONObject([("episodeId", "show-e3"), ("name", ""), ("overview", ""), ("still", ""), ("runtime", .null)])),
                .object(JSONObject([("episodeId", "show-e1"), ("name", "Duplicate"), ("overview", ""), ("still", ""), ("runtime", .null)])),
            ])),
        ]))
        let season = try SeasonPresentation.read(value)
        XCTAssertEqual(season.state, .ready)
        XCTAssertEqual(season.source, .tmdb)
        XCTAssertEqual(season.episodes.map(\.episodeId), ["show-e1", "show-e3", "show-e1"])
        XCTAssertEqual(season.metadata(for: "show-e1")?.name, "Pilot From TMDB")
        XCTAssertNil(season.metadata(for: "show-e2"))
        let joined = season.joined(local)
        XCTAssertEqual(joined.map(\.id), local.map(\.id))
        let first = try XCTUnwrap(joined.first { $0.id == "show-e1" })
        XCTAssertEqual(first.name, "Pilot From TMDB")
        XCTAssertEqual(first.overview, "New overview")
        XCTAssertEqual(first.still, "/api/jellyfin-migration/episode-art/e1/hash")
        XCTAssertEqual(first.runtime, 42)
        let third = try XCTUnwrap(joined.first { $0.id == "show-e3" })
        XCTAssertEqual(third.name, local.first { $0.id == "show-e3" }?.name)
        XCTAssertEqual(third.overview, "")
        XCTAssertNil(third.still)
        XCTAssertNil(third.runtime)
        let fourth = try XCTUnwrap(joined.first { $0.id == "show-e4" })
        XCTAssertEqual(fourth.name, local.first { $0.id == "show-e4" }?.name)
        XCTAssertFalse(fourth.episode.isPlayable)
    }

    func testSeasonPresentationNonReadyStatesAndValidation() throws {
        let value: JSONValue = .object(JSONObject([
            ("state", "unmapped"), ("episodes", .array([
                .object(JSONObject([("episodeId", "show-e1"), ("name", "Ignored"), ("overview", ""), ("still", ""), ("runtime", 1)])),
            ])),
        ]))
        let unmapped = try SeasonPresentation.read(value)
        XCTAssertEqual(unmapped.state, .unmapped)
        XCTAssertNil(unmapped.source)
        XCTAssertNil(unmapped.metadata(for: "show-e1"))
        let joined = unmapped.joined(try Title.read(Fixture.object("title-series")).episodes)
        XCTAssertTrue(joined.allSatisfy { $0.metadata == nil })
        for state in ["unidentified", "unavailable"] {
            XCTAssertEqual(try SeasonPresentation.read(.object(JSONObject([("state", .string(state)), ("episodes", [])]))).state.rawValue, state)
        }
        for broken in [
            JSONValue.object(JSONObject([("state", "other"), ("episodes", [])])),
            .object(JSONObject([("state", "ready"), ("source", "x"), ("episodes", [])])),
            .object(JSONObject([("state", "ready"), ("episodes", [.object(JSONObject([("episodeId", "")]))])])),
            .object(JSONObject([("state", "ready"), ("episodes", [.number(1)])])),
            .object(JSONObject([("state", "ready"), ("episodes", .array([.object(JSONObject([("episodeId", "e"), ("runtime", 1.5)]))]))])),
        ] {
            XCTAssertThrowsError(try SeasonPresentation.read(broken), JSON.serialize(broken))
        }
    }
}
