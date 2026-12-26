import Foundation
@testable import LanternCore
import XCTest

final class CatalogueTests: XCTestCase {
    func cardObject(_ id: String) -> JSONObject {
        JSONObject([
            ("id", .string(id)), ("name", .string("Name \(id)")), ("kind", "movie"), ("year", 2024),
            ("genres", ["Drama"]), ("poster", .string("/art/\(id).jpg")), ("backdrop", .string("/art/\(id)-wide.jpg")),
            ("available", true), ("requested", false), ("reason", .string("Because you liked this title")),
            ("resumeProgress", .number(0.25)), ("library", "complete"),
        ])
    }

    func pageValue(ids: [String], total: Int, offset: Int, limit: Int) -> JSONValue {
        .object(JSONObject([
            ("items", .array(ids.map { .object(cardObject($0)) })), ("total", .number(Double(total))),
            ("offset", .number(Double(offset))), ("limit", .number(Double(limit))),
        ]))
    }

    func page(_ ids: [String], total: Int, offset: Int, limit: Int) throws -> CataloguePage {
        try CataloguePage.read(pageValue(ids: ids, total: total, offset: offset, limit: limit))
    }

    func testCriteriaConstructsExactQuery() throws {
        var criteria = CatalogueCriteria()
        XCTAssertEqual(criteria.path(offset: 0), "catalogue/page?library=true&offset=0&limit=48&sort=newest")
        XCTAssertEqual(CatalogueCriteria.facetsPath, "catalogue/facets")
        XCTAssertFalse(criteria.isSearching)
        XCTAssertEqual(criteria.activeFilterCount, 0)
        criteria.search = "   "
        XCTAssertFalse(criteria.isSearching)
        XCTAssertEqual(criteria.q, "   ")
        XCTAssertEqual(criteria.query(offset: 0), "library=true&offset=0&limit=48&sort=newest")
        let term = "  a+b & c/d é 😀  "
        criteria = CatalogueCriteria(search: term)
        XCTAssertTrue(criteria.isSearching)
        XCTAssertEqual(criteria.trimmedSearch, "a+b & c/d é 😀")
        let searchOnly = criteria.query(offset: 0, limit: 48)
        XCTAssertEqual(searchOnly, "library=any&q=" + URIEncoding.component("a+b & c/d é 😀") + "&offset=0&limit=48&sort=newest")
        let components = URLComponents(string: "https://x.invalid/" + criteria.path(offset: 0, limit: 48))
        XCTAssertEqual(components?.queryItems?.first { $0.name == "q" }?.value, "a+b & c/d é 😀")
        XCTAssertEqual(components?.queryItems?.first { $0.name == "library" }?.value, "any")
        criteria = CatalogueCriteria(search: "  film  ", kind: .series, availableOnly: true, likedOnly: true, watched: .progress,
                                    genre: "Sci Fi & /+", year: 2024, sourceLibrary: "Lib/1+é", sort: .name)
        XCTAssertEqual(criteria.activeFilterCount, 7)
        XCTAssertEqual(criteria.path(offset: 48, limit: 60),
                       "catalogue/page?library=any&q=film&kind=series&available=true&liked=true&watched=progress&genre="
                           + URIEncoding.component("Sci Fi & /+") + "&year=2024&sourceLibrary="
                           + URIEncoding.component("Lib/1+é") + "&offset=48&limit=60&sort=name")
        let full = try XCTUnwrap(URLComponents(string: "https://x.invalid/" + criteria.path(offset: 48, limit: 60)))
        let keys = (full.queryItems ?? []).map(\.name)
        XCTAssertEqual(keys, ["library", "q", "kind", "available", "liked", "watched", "genre", "year", "sourceLibrary", "offset", "limit", "sort"])
        XCTAssertEqual(full.queryItems?.first { $0.name == "genre" }?.value, "Sci Fi & /+")
        XCTAssertEqual(full.queryItems?.first { $0.name == "sourceLibrary" }?.value, "Lib/1+é")
        XCTAssertEqual(Set(keys).count, keys.count)
        let kindOnly = CatalogueCriteria(kind: .movie)
        XCTAssertEqual(kindOnly.activeFilterCount, 0)
        XCTAssertEqual(kindOnly.query(offset: 0), "library=true&kind=movie&offset=0&limit=48&sort=newest")
        let defaults = CatalogueCriteria(availableOnly: true, likedOnly: true, watched: .watched, genre: "Drama", year: 2020,
                                         sourceLibrary: "lib", sort: .oldest)
        XCTAssertEqual(defaults.activeFilterCount, 7)
        XCTAssertEqual(CatalogueCriteria().activeFilterCount, 0)
    }

    func testCardAndPageReading() throws {
        let card = try CatalogueCard.read(.object(cardObject("a")))
        XCTAssertEqual(card.id, "a")
        XCTAssertEqual(card.name, "Name a")
        XCTAssertEqual(card.kind, "movie")
        XCTAssertEqual(card.year, 2024)
        XCTAssertEqual(card.genres, ["Drama"])
        XCTAssertEqual(card.poster, "/art/a.jpg")
        XCTAssertEqual(card.backdrop, "/art/a-wide.jpg")
        XCTAssertTrue(card.available)
        XCTAssertFalse(card.requested)
        XCTAssertEqual(card.reason, "Because you liked this title")
        XCTAssertEqual(card.resumeProgress, 0.25)
        XCTAssertEqual(card.library, .complete)
        let sparse = try CatalogueCard.read(.object(JSONObject([
            ("id", "b"), ("name", "B"), ("kind", "series"), ("year", 0), ("genres", []), ("poster", ""),
            ("backdrop", ""), ("available", false), ("requested", true), ("resumeProgress", .null),
        ])))
        XCTAssertNil(sparse.reason)
        XCTAssertNil(sparse.resumeProgress)
        XCTAssertNil(sparse.library)
        for path in ["id", "name", "kind", "year", "genres", "poster", "backdrop", "available", "requested"] {
            let broken = cardObject("a").setting(path, nil)
            XCTAssertThrowsError(try CatalogueCard.read(.object(broken)), path)
        }
        XCTAssertThrowsError(try CatalogueCard.read(.object(cardObject("a").setting("kind", "book"))))
        XCTAssertThrowsError(try CatalogueCard.read(.object(cardObject("a").setting("year", -1))))
        XCTAssertThrowsError(try CatalogueCard.read(.object(cardObject("a").setting("genres", .array([.number(1)])))))
        XCTAssertThrowsError(try CatalogueCard.read(.object(cardObject("a").setting("library", "unknown"))))
        XCTAssertThrowsError(try CatalogueCard.read(.object(cardObject("a").setting("resumeProgress", 1.5))))
        XCTAssertThrowsError(try CatalogueCard.read(.object(cardObject("a").setting("reason", 1))))
        let page = try page(["a", "b"], total: 2, offset: 0, limit: 48)
        XCTAssertEqual(page.items.map(\.id), ["a", "b"])
        XCTAssertEqual(page.total, 2)
        XCTAssertEqual(page.offset, 0)
        XCTAssertEqual(page.limit, 48)
        for broken in [pageValue(ids: ["a"], total: -1, offset: 0, limit: 48),
                       pageValue(ids: ["a"], total: 1, offset: -1, limit: 48),
                       pageValue(ids: ["a"], total: 1, offset: 1_000_001, limit: 48),
                       pageValue(ids: ["a"], total: 1, offset: 0, limit: 0),
                       pageValue(ids: ["a"], total: 1, offset: 0, limit: 61),
                       pageValue(ids: ["a", "b"], total: 2, offset: 0, limit: 1),
                       .object(JSONObject([("total", 0), ("offset", 0), ("limit", 48)])),
                       .object(JSONObject([("items", [.number(1)]), ("total", 1), ("offset", 0), ("limit", 48)]))]
        {
            XCTAssertThrowsError(try CataloguePage.read(broken), JSON.serialize(broken))
        }
        XCTAssertNoThrow(try CataloguePage.read(.object(JSONObject([("items", []), ("total", 0), ("offset", 0), ("limit", 48), ("extra", true)]))))
    }

    func testFacetsReading() throws {
        let facets = try CatalogueFacets.read(.object(JSONObject([
            ("genres", ["Drama", "Sci Fi"]), ("years", [2024, 2020]),
            ("libraries", .array([.object(JSONObject([("id", "lib1"), ("name", "Library"), ("kind", "jellyfin"), ("available", true)]))])),
        ])))
        XCTAssertEqual(facets.genres, ["Drama", "Sci Fi"])
        XCTAssertEqual(facets.years, [2024, 2020])
        XCTAssertEqual(facets.libraries.map(\.id), ["lib1"])
        XCTAssertEqual(facets.libraries.first?.available, true)
        for broken in [JSONValue.object(JSONObject([("genres", [1]), ("years", []), ("libraries", [])])),
                       .object(JSONObject([("genres", []), ("years", [2024.5]), ("libraries", [])])),
                       .object(JSONObject([("genres", []), ("years", []), ("libraries", [.number(1)])])),
                       .object(JSONObject([("genres", []), ("years", []),
                                           ("libraries", [.object(JSONObject([("id", "x"), ("name", "y"), ("kind", "z")]))])]))]
        {
            XCTAssertThrowsError(try CatalogueFacets.read(broken), JSON.serialize(broken))
        }
    }

    func testPagerAppendsDeduplicatesAndStopsAtTotalOrEmptyPage() throws {
        var pager = CataloguePager()
        let criteria = CatalogueCriteria()
        let first = pager.start(criteria)
        XCTAssertEqual(first.revision, 1)
        XCTAssertEqual(first.offset, 0)
        XCTAssertEqual(first.limit, 48)
        XCTAssertEqual(first.path, criteria.path(offset: 0, limit: 48))
        XCTAssertEqual(pager.inFlight, first)
        XCTAssertFalse(pager.canLoadMore)
        XCTAssertNil(pager.next())
        XCTAssertEqual(pager.receive(try page(["a", "b"], total: 4, offset: 0, limit: 48), for: first),
                       .appended(added: 2, complete: false))
        XCTAssertEqual(pager.items.map(\.id), ["a", "b"])
        XCTAssertEqual(pager.nextOffset, 2)
        XCTAssertEqual(pager.total, 4)
        XCTAssertTrue(pager.canLoadMore)
        let second = try XCTUnwrap(pager.next())
        XCTAssertEqual(second.offset, 2)
        XCTAssertEqual(second.revision, 1)
        XCTAssertNotEqual(second.attempt, first.attempt)
        XCTAssertEqual(pager.receive(try page(["b", "c"], total: 4, offset: 2, limit: 48), for: second),
                       .appended(added: 1, complete: true))
        XCTAssertEqual(pager.items.map(\.id), ["a", "b", "c"])
        XCTAssertEqual(pager.nextOffset, 4)
        XCTAssertTrue(pager.isComplete)
        XCTAssertFalse(pager.canLoadMore)
        XCTAssertNil(pager.next())

        var empty = CataloguePager()
        let request = empty.start(criteria)
        XCTAssertEqual(empty.receive(try page([], total: 10, offset: 0, limit: 48), for: request), .appended(added: 0, complete: true))
        XCTAssertTrue(empty.reachedEnd)
        XCTAssertTrue(empty.isComplete)
        XCTAssertEqual(empty.nextOffset, 0)

        var ending = CataloguePager()
        let endRequest = ending.start(criteria)
        XCTAssertEqual(ending.receive(try page(["a"], total: 1, offset: 0, limit: 48), for: endRequest),
                       .appended(added: 1, complete: true))
    }

    func testPagerStaleRevisionAndStaleCallbacks() throws {
        var pager = CataloguePager()
        let old = pager.start(CatalogueCriteria(search: "old"))
        let fresh = pager.start(CatalogueCriteria(search: "new"))
        XCTAssertEqual(fresh.revision, 2)
        XCTAssertEqual(pager.items, [])
        XCTAssertEqual(pager.inFlight, fresh)
        XCTAssertEqual(pager.receive(try page(["old"], total: 1, offset: 0, limit: 48), for: old), .stale)
        XCTAssertEqual(pager.inFlight, fresh)
        XCTAssertFalse(pager.failed)
        XCTAssertEqual(pager.items, [])
        XCTAssertFalse(pager.fail(old))
        XCTAssertEqual(pager.inFlight, fresh)
        XCTAssertEqual(pager.receive(try page(["new"], total: 1, offset: 0, limit: 48), for: fresh),
                       .appended(added: 1, complete: true))
        XCTAssertEqual(pager.items.map(\.id), ["new"])
    }

    func testPagerEchoAndProgressValidationAndRetry() throws {
        var pager = CataloguePager()
        let request = pager.start(CatalogueCriteria())
        let badOffset = try page([], total: 0, offset: 1, limit: 48)
        XCTAssertEqual(pager.receive(badOffset, for: request), .invalid(.echoOffset))
        XCTAssertTrue(pager.failed)
        XCTAssertNil(pager.inFlight)
        XCTAssertFalse(pager.canLoadMore)
        XCTAssertNil(pager.next())
        let retry = try XCTUnwrap(pager.retry())
        XCTAssertEqual(retry.offset, 0)
        XCTAssertEqual(retry.revision, 1)
        XCTAssertNotEqual(retry.attempt, request.attempt)
        XCTAssertFalse(pager.fail(request))
        XCTAssertEqual(pager.inFlight, retry)
        let badLimit = try page([], total: 0, offset: 0, limit: 47)
        XCTAssertEqual(pager.receive(badLimit, for: retry), .invalid(.echoLimit))
        let retry2 = try XCTUnwrap(pager.retry())
        let invalidProgress = try page(["a", "b"], total: 1, offset: 0, limit: 48)
        XCTAssertEqual(pager.receive(invalidProgress, for: retry2), .invalid(.invalidProgress))
        XCTAssertEqual(pager.items, [])
        let retry3 = try XCTUnwrap(pager.retry())
        XCTAssertEqual(pager.receive(try page(["a"], total: 2, offset: 0, limit: 48), for: retry3),
                       .appended(added: 1, complete: false))
        XCTAssertEqual(pager.items.map(\.id), ["a"])
        let next = try XCTUnwrap(pager.next())
        XCTAssertEqual(next.offset, 1)
        XCTAssertTrue(pager.fail(next))
        XCTAssertTrue(pager.failed)
        XCTAssertNil(pager.inFlight)
        XCTAssertEqual(pager.items.map(\.id), ["a"])
        XCTAssertEqual(pager.nextOffset, 1)
        XCTAssertNil(pager.next())
        let retried = try XCTUnwrap(pager.retry())
        XCTAssertEqual(retried.offset, 1)
        XCTAssertFalse(pager.failed)
        XCTAssertEqual(pager.receive(try page(["b"], total: 2, offset: 1, limit: 48), for: next), .stale)
        XCTAssertEqual(pager.inFlight, retried)
        XCTAssertEqual(pager.receive(try page(["b"], total: 2, offset: 1, limit: 48), for: retried),
                       .appended(added: 1, complete: true))
        XCTAssertEqual(pager.items.map(\.id), ["a", "b"])
    }

    func testPagerLimitClampAndOffsetCeiling() throws {
        XCTAssertEqual(CataloguePager(limit: 99).limit, 60)
        XCTAssertEqual(CataloguePager(limit: 0).limit, 1)
        var pager = CataloguePager(limit: 60)
        let request = pager.start(CatalogueCriteria())
        XCTAssertEqual(request.limit, 60)
        XCTAssertEqual(request.path, "catalogue/page?library=true&offset=0&limit=60&sort=newest")
        var atLimit = CataloguePager(limit: 60)
        let start = atLimit.start(CatalogueCriteria())
        let huge = (0 ..< 60).map { "t\($0)" }
        XCTAssertEqual(atLimit.receive(try page(huge, total: 1_000_002, offset: 0, limit: 60), for: start),
                       .appended(added: 60, complete: false))
        XCTAssertEqual(atLimit.nextOffset, 60)
        XCTAssertThrowsError(try page([], total: 0, offset: 1_000_001, limit: 48))
        let ceiling = try page(["x"], total: 1_000_002, offset: 1_000_000, limit: 60)
        XCTAssertEqual(ceiling.offset, 1_000_000)
        XCTAssertEqual(ceiling.limit, 60)
    }
}
