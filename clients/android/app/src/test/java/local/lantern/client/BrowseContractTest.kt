package local.lantern.client

import local.lantern.client.model.CatalogueCard
import local.lantern.client.model.CatalogueCriteria
import local.lantern.client.model.CatalogueFacets
import local.lantern.client.model.CatalogueOutcome
import local.lantern.client.model.CataloguePage
import local.lantern.client.model.CataloguePager
import local.lantern.client.model.CatalogueRequest
import local.lantern.client.model.Episode
import local.lantern.client.model.Feed
import local.lantern.client.model.PlaceAnchor
import local.lantern.client.model.PlaceCache
import local.lantern.client.model.PlaceIdentity
import local.lantern.client.model.Season
import local.lantern.client.model.SeasonPresentation
import local.lantern.client.model.SeriesReview
import local.lantern.client.model.Title
import local.lantern.client.model.TitlePresentation
import local.lantern.client.model.WatchedRules
import local.lantern.client.net.NetworkException
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class BrowseContractTest {
    private fun title(id: String, name: String = id, kind: String = "movie") = JSONObject(sample("title-film")).apply {
        put("id", id)
        put("name", name)
        put("kind", kind)
    }

    private fun titleList(vararg ids: String) = JSONArray().apply {
        ids.forEach { put(title(it)) }
    }

    private fun feedJson(watchLater: JSONArray? = titleList("saved1")) = JSONObject().apply {
        put("featured", title("featured", "Featured"))
        put("continuing", titleList("c", "c", "c2"))
        put("nextUp", titleList("n", "n2"))
        put("ready", JSONArray())
        put("recommended", JSONArray().apply {
            put(title("rec", "Recommended").put("reason", "Because you liked this title"))
            put(title("rec", "Duplicate"))
        })
        put("family", titleList("fam"))
        put("recent", titleList("recent", "recent"))
        if (watchLater != null) put("watchLater", watchLater)
    }

    @Test fun feedReadsRailsAndDedupesEachRailFirstOccurrence() {
        val feed = Feed.read(feedJson())
        assertEquals("featured", feed.featured?.id)
        assertEquals(listOf("c", "c2"), feed.continuing.map { it.id })
        assertEquals(listOf("n", "n2"), feed.nextUp.map { it.id })
        assertTrue(feed.ready.isEmpty())
        assertEquals(listOf("rec"), feed.recommended.map { it.id })
        assertEquals("Because you liked this title", feed.recommended.single().reason)
        assertEquals(listOf("fam"), feed.family.map { it.id })
        assertEquals(listOf("recent"), feed.recent.map { it.id })
        assertEquals(listOf("saved1"), feed.watchLater?.map { it.id })
    }

    @Test fun feedDistinguishesMissingWatchLaterFromAnAuthoritativeEmptyList() {
        val missing = feedJson(watchLater = null)
        assertNull(Feed.read(missing).watchLater)
        val empty = Feed.read(feedJson(watchLater = JSONArray()))
        assertEquals(emptyList<String>(), empty.watchLater?.map { it.id })
    }

    @Test fun feedRejectsUnreadableReplies() {
        try {
            Feed.read(feedJson().put("featured", "not an object"))
            fail()
        } catch (_: NetworkException) {
        }
        try {
            Feed.read(feedJson().put("continuing", JSONArray().put(JSONObject().put("id", "x").put("name", "x").put("kind", "podcast").put("year", 1))))
            fail()
        } catch (_: NetworkException) {
        }
        try {
            Feed.read(feedJson().put("watchLater", JSONObject()))
            fail()
        } catch (_: NetworkException) {
        }
    }

    @Test fun titleOptionalsAreBackwardsCompatibleWithoutChangingPlayableChecks() {
        val raw = title("old")
        raw.remove("backdrop")
        raw.remove("inList")
        raw.remove("progress")
        raw.remove("reason")
        raw.remove("playSeason")
        raw.remove("requested")
        val old = Title.read(raw)
        assertEquals("", old.backdrop)
        assertFalse(old.inList)
        assertEquals(0.0, old.progress, 0.0)
        assertNull(old.reason)
        assertNull(old.playSeason)
        assertFalse(old.requested)
        assertTrue(old.isPlayable)

        val full = Title.read(
            raw.put("backdrop", "/api/artwork/film/backdrop/${"a".repeat(32)}")
                .put("inList", true).put("progress", 0.42).put("reason", "Saved to watch later")
                .put("playSeason", 2).put("requested", true),
        )
        assertEquals("/api/artwork/film/backdrop/${"a".repeat(32)}", full.backdrop)
        assertTrue(full.inList)
        assertEquals(0.42, full.progress, 0.0)
        assertEquals("Saved to watch later", full.reason)
        assertEquals(2, full.playSeason)
        assertTrue(full.requested)

        val unplayable = Title.read(title("lost").put("fileId", JSONObject.NULL).put("playable", JSONObject.NULL))
        assertFalse(unplayable.isPlayable)
        val series = Title.read(title("show", kind = "series"))
        assertTrue(series.isSeries)
    }

    private fun card(id: String, name: String = id, available: Boolean = true) = JSONObject().apply {
        put("id", id)
        put("name", name)
        put("kind", "movie")
        put("year", 2024)
        put("genres", JSONArray(listOf("Drama")))
        put("poster", "/poster.jpg")
        put("backdrop", "/backdrop.jpg")
        put("available", available)
        put("requested", false)
        put("resumeProgress", JSONObject.NULL)
        put("library", "complete")
    }

    private fun pageJson(items: List<JSONObject>, total: Int = items.size, offset: Int = 0, limit: Int = 48) = JSONObject().apply {
        put("items", JSONArray(items))
        put("total", total)
        put("offset", offset)
        put("limit", limit)
    }

    @Test fun catalogueCardPageAndFacetsReadStrictShapes() {
        val parsedCard = CatalogueCard.read(
            card("film").put("resumeProgress", 0.25).put("reason", "Because you requested it").put("requested", true),
        )
        assertEquals("film", parsedCard.id)
        assertEquals(listOf("Drama"), parsedCard.genres)
        assertTrue(parsedCard.available)
        assertTrue(parsedCard.requested)
        assertEquals("Because you requested it", parsedCard.reason)
        assertEquals(0.25, parsedCard.resumeProgress ?: -1.0, 0.0)
        assertEquals("complete", parsedCard.library)
        val unavailable = CatalogueCard.read(card("missing", available = false).also { it.remove("resumeProgress") })
        assertFalse(unavailable.available)
        assertNull(unavailable.resumeProgress)
        assertNull(unavailable.reason)

        val page = CataloguePage.read(pageJson(listOf(card("a"), card("b")), total = 10, offset = 48, limit = 48))
        assertEquals(2, page.items.size)
        assertEquals(10, page.total)
        assertEquals(48, page.offset)
        assertEquals(48, page.limit)

        for (mutate in listOf<(JSONObject) -> Unit>(
            { it.put("offset", -1) },
            { it.put("offset", 1_000_001) },
            { it.put("limit", 0) },
            { it.put("limit", 61) },
            { it.put("total", -1) },
            { it.put("total", 1.5) },
            { it.put("items", JSONObject()) },
        )) {
            try {
                CataloguePage.read(pageJson(listOf(card("a"))).also(mutate))
                fail()
            } catch (_: NetworkException) {
            }
        }
        for (mutate in listOf<(JSONObject) -> Unit>(
            { it.put("kind", "podcast") },
            { it.put("available", "yes") },
            { it.put("resumeProgress", "half") },
            { it.put("genres", JSONArray().put(3)) },
        )) {
            try {
                CatalogueCard.read(card("bad").also(mutate))
                fail()
            } catch (_: NetworkException) {
            }
        }

        val facets = CatalogueFacets.read(
            JSONObject()
                .put("genres", JSONArray(listOf("Drama", "Comedy")))
                .put("years", JSONArray(listOf(2024, 1999)))
                .put("libraries", JSONArray(listOf(
                    JSONObject().put("id", "films").put("name", "Films").put("kind", "movie").put("available", true),
                    JSONObject().put("id", "tv").put("name", "TV").put("kind", "series").put("available", false),
                ))),
        )
        assertEquals(listOf("Drama", "Comedy"), facets.genres)
        assertEquals(listOf(2024, 1999), facets.years)
        assertEquals(listOf(true, false), facets.libraries.map { it.available })
        try {
            CatalogueFacets.read(JSONObject().put("genres", JSONArray()).put("years", JSONArray().put(2024.5)).put("libraries", JSONArray()))
            fail()
        } catch (_: NetworkException) {
        }
    }

    @Test fun catalogueCriteriaBuildsStrictQueryAndValidatesBounds() {
        assertEquals("catalogue/page?sort=newest&offset=0&limit=48", CatalogueCriteria().queryPath(0, 48))
        val full = CatalogueCriteria(
            q = " Harbour Show & more ",
            kind = CatalogueCriteria.KIND_SERIES,
            available = true,
            genre = "Sci Fi",
            sort = CatalogueCriteria.SORT_OLDEST,
            year = 2020,
            watched = CatalogueCriteria.WATCHED_PROGRESS,
            liked = true,
            sourceLibrary = "living room",
            library = "any",
        )
        assertEquals(
            "catalogue/page?q=Harbour%20Show%20%26%20more&kind=series&available=true&genre=Sci%20Fi&liked=true" +
                "&watched=progress&sort=oldest&year=2020&library=any&sourceLibrary=living%20room&offset=96&limit=60",
            full.queryPath(96, 60),
        )
        assertEquals(6, full.secondaryFilterCount())
        assertEquals(
            CatalogueCriteria(q = " Harbour Show & more ", kind = CatalogueCriteria.KIND_SERIES, library = "any"),
            full.withoutSecondaryFilters(),
        )
        for ((offset, limit) in listOf(0 to 0, 0 to 61, -1 to 48, 1_000_001 to 48)) {
            try {
                CatalogueCriteria().queryPath(offset, limit)
                fail("$offset/$limit")
            } catch (_: IllegalArgumentException) {
            }
        }
        for (invalid in listOf(
            CatalogueCriteria(kind = "podcast"),
            CatalogueCriteria(sort = "random"),
            CatalogueCriteria(watched = "unknown"),
        )) {
            try {
                invalid.queryPath(0, 48)
                fail()
            } catch (_: IllegalArgumentException) {
            }
        }
    }

    private fun cardList(ids: List<String>) = ids.map { card(it) }

    @Test fun pagerAdvancesByRawCountDedupesAndStopsAtTheEnd() {
        val pager = CataloguePager(limit = 2)
        val firstRequest = pager.nextRequest()!!
        assertEquals(CatalogueRequest(0, 0, 2), firstRequest)
        val first = pager.accept(firstRequest, CataloguePage.read(pageJson(cardList(listOf("a", "b")), total = 5, offset = 0, limit = 2)))
        assertTrue(first is CatalogueOutcome.Accepted)
        first as CatalogueOutcome.Accepted
        assertEquals(listOf("a", "b"), first.added.map { it.id })
        assertFalse(first.exhausted)
        assertEquals(listOf("a", "b"), pager.loaded.map { it.id })
        assertEquals(2, pager.nextOffsetValue)
        assertEquals(2, pager.nextRequest()!!.offset)

        val second = pager.accept(
            pager.nextRequest()!!,
            CataloguePage.read(pageJson(cardList(listOf("b", "c")), total = 5, offset = 2, limit = 2)),
        ) as CatalogueOutcome.Accepted
        assertEquals(listOf("c"), second.added.map { it.id })
        assertEquals(4, pager.nextOffsetValue)
        assertEquals(listOf("a", "b", "c"), pager.loaded.map { it.id })

        val third = pager.accept(
            pager.nextRequest()!!,
            CataloguePage.read(pageJson(cardList(listOf("d")), total = 5, offset = 4, limit = 2)),
        ) as CatalogueOutcome.Accepted
        assertTrue(third.exhausted)
        assertEquals(listOf("a", "b", "c", "d"), pager.loaded.map { it.id })
        assertNull(pager.nextRequest())
    }

    @Test fun pagerRejectsMismatchedEchoesOutOfOrderBoundsAndStaleRevisions() {
        try {
            CataloguePager(limit = 61)
            fail()
        } catch (_: IllegalArgumentException) {
        }
        val pager = CataloguePager(limit = 2)
        val request = pager.nextRequest()!!
        val wrongOffset = pager.accept(request, CataloguePage(items = emptyList(), total = 0, offset = 2, limit = 2))
        assertTrue(wrongOffset is CatalogueOutcome.Rejected)
        val wrongLimit = pager.accept(request, CataloguePage(items = emptyList(), total = 0, offset = 0, limit = 3))
        assertTrue(wrongLimit is CatalogueOutcome.Rejected)
        val tooMany = pager.accept(
            request,
            CataloguePage(
                items = listOf(
                    CatalogueCard.read(card("a")), CatalogueCard.read(card("b")), CatalogueCard.read(card("c")),
                ),
                total = 3, offset = 0, limit = 2,
            ),
        )
        assertTrue(tooMany is CatalogueOutcome.Rejected)
        val wrongLimitRequest = pager.accept(CatalogueRequest(request.revision, 0, 3), CataloguePage(emptyList(), 0, 0, 3))
        assertTrue(wrongLimitRequest is CatalogueOutcome.Rejected)
        val negativeOffset = pager.accept(CatalogueRequest(request.revision, -1, 2), CataloguePage(emptyList(), 0, 0, 2))
        assertTrue(negativeOffset is CatalogueOutcome.Rejected)
        val tooLargeOffset = pager.accept(
            CatalogueRequest(request.revision, CatalogueCriteria.MAX_OFFSET + 1, 2),
            CataloguePage(emptyList(), 0, 0, 2),
        )
        assertTrue(tooLargeOffset is CatalogueOutcome.Rejected)
        assertTrue(pager.loaded.isEmpty())

        val accepted = pager.accept(request, CataloguePage.read(pageJson(cardList(listOf("a", "b")), total = 10, offset = 0, limit = 2)))
        assertTrue(accepted is CatalogueOutcome.Accepted)
        val outOfOrder = pager.accept(request, CataloguePage.read(pageJson(cardList(listOf("a", "b")), total = 10, offset = 0, limit = 2)))
        assertTrue(outOfOrder is CatalogueOutcome.Rejected)

        val oldRequest = pager.nextRequest()!!
        val newRevision = pager.reset()
        assertEquals(1, newRevision)
        assertTrue(pager.loaded.isEmpty())
        assertEquals(0, pager.nextOffsetValue)
        val stale = pager.accept(oldRequest, CataloguePage.read(pageJson(cardList(listOf("c", "d")), total = 10, offset = 2, limit = 2)))
        assertEquals(CatalogueOutcome.Stale(oldRequest.revision), stale)
        assertTrue(pager.loaded.isEmpty())
        assertEquals(CatalogueRequest(1, 0, 2), pager.nextRequest())
    }

    @Test fun pagerStopsOnEmptyPageEvenWhenTotalIsNonZero() {
        val pager = CataloguePager(limit = 2)
        val request = pager.nextRequest()!!
        val outcome = pager.accept(request, CataloguePage(emptyList(), total = 10, offset = 0, limit = 2)) as CatalogueOutcome.Accepted
        assertTrue(outcome.exhausted)
        assertTrue(pager.loaded.isEmpty())
        assertNull(pager.nextRequest())
    }

    @Test fun titlePresentationReadsFactsPeopleAndLocalRelatedOnly() {
        val raw = JSONObject()
            .put("state", "ready")
            .put("message", "")
            .put("facts", JSONObject()
                .put("overview", "A synopsis")
                .put("tagline", "A tagline")
                .put("genres", JSONArray(listOf("Drama")))
                .put("released", "2024-05-01")
                .put("runtime", 112)
                .put("languages", JSONArray(listOf("English")))
                .put("studios", JSONArray(listOf("Lantern Pictures")))
                .put("certification", "12")
                .put("backdrop", "/backdrop/2"))
            .put("cast", JSONArray(listOf(
                JSONObject().put("name", "Ada Lovelace").put("role", "Narrator").put("image", "/person/1"),
            )))
            .put("crew", JSONArray(listOf(
                JSONObject().put("name", "Grace Hopper").put("role", "Director").put("image", ""),
            )))
            .put("related", JSONArray(listOf(
                JSONObject().put("providerId", 1).put("kind", "movie").put("name", "Local Choice").put("year", 2020).put("titleId", "local-1").put("poster", "/p.jpg"),
                JSONObject().put("providerId", 2).put("kind", "series").put("name", "Provider Only").put("year", 2021).put("titleId", JSONObject.NULL),
                JSONObject().put("providerId", 3).put("kind", "movie").put("name", "Blank").put("year", 2019).put("titleId", " "),
            )))
        val presentation = TitlePresentation.read(raw)
        assertEquals("ready", presentation.state)
        val facts = presentation.facts!!
        assertEquals("A tagline", facts.tagline)
        assertEquals("A synopsis", facts.overview)
        assertEquals("2024-05-01", facts.released)
        assertEquals(112, facts.runtime)
        assertEquals(listOf("Drama"), facts.genres)
        assertEquals(listOf("Lantern Pictures"), facts.studios)
        assertEquals(listOf("English"), facts.languages)
        assertEquals("12", facts.certification)
        assertEquals("/backdrop/2", facts.backdrop)
        assertEquals("Ada Lovelace", presentation.cast.single().name)
        assertEquals("Narrator", presentation.cast.single().role)
        assertEquals("/person/1", presentation.cast.single().image)
        assertEquals("AL", presentation.cast.single().initials())
        assertEquals("GH", presentation.crew.single().initials())
        assertEquals(listOf("local-1"), presentation.related.map { it.titleId })

        val unavailable = TitlePresentation.read(JSONObject().put("state", "unavailable").put("message", "Unavailable now").put("facts", JSONObject.NULL))
        assertNull(unavailable.facts)
        assertTrue(unavailable.cast.isEmpty())
        try {
            TitlePresentation.read(JSONObject().put("state", "confused"))
            fail()
        } catch (_: NetworkException) {
        }
    }

    @Test fun seasonPresentationReadsStateAndEpisodes() {
        val season = SeasonPresentation.read(
            JSONObject()
                .put("state", "ready")
                .put("episodes", JSONArray(listOf(
                    JSONObject().put("episodeId", "show-e1").put("name", "Pilot").put("overview", "Starts here")
                        .put("still", "/still.jpg").put("runtime", 42),
                    JSONObject().put("episodeId", "show-e2").put("name", "Second").put("overview", "")
                        .put("still", "").put("runtime", JSONObject.NULL),
                ))),
        )
        assertEquals("ready", season.state)
        assertEquals(listOf("show-e1", "show-e2"), season.episodes.map { it.episodeId })
        assertEquals(42, season.episodes.first().runtime)
        assertNull(season.episodes.last().runtime)
        assertEquals("Pilot", season.episodes.associateBy { it.episodeId }["show-e1"]?.name)
        for (state in listOf("unmapped", "unidentified", "unavailable")) {
            assertEquals(state, SeasonPresentation.read(JSONObject().put("state", state).put("episodes", JSONArray())).state)
        }
        try {
            SeasonPresentation.read(JSONObject().put("state", "broken").put("episodes", JSONArray()))
            fail()
        } catch (_: NetworkException) {
        }
        try {
            SeasonPresentation.read(JSONObject().put("state", "ready").put("episodes", JSONObject()))
            fail()
        } catch (_: NetworkException) {
        }
    }

    private fun episode(id: String, season: Int = 1, number: Int = 1) = Episode(
        id, id, season, number, null, null, 30.0, 0.0, false,
    )

    @Test fun watchedRulesValidateReviewsAndWholeSeriesDetails() {
        assertNull(WatchedRules.reviewedProblem(null, null))
        assertNull(WatchedRules.reviewedProblem("e1", null))
        assertNull(WatchedRules.reviewedProblem(null, listOf("e1", "e2")))
        val bad = listOf(
            listOf<String>(),
            (1..1001).map { "e$it" },
            listOf("e1", "e1"),
            listOf(""),
            listOf("x".repeat(201)),
        )
        for (ids in bad) {
            assertEquals(WatchedRules.MESSAGE_REVIEWED_ONCE, WatchedRules.reviewedProblem(null, ids))
        }
        assertEquals(WatchedRules.MESSAGE_REVIEWED_ONCE, WatchedRules.reviewedProblem("e1", listOf("e1")))
        assertEquals(1000, WatchedRules.MAX_REVIEWED)
        assertNull(WatchedRules.reviewedProblem(null, (1..1000).map { "e$it" }))

        val film = Title.read(title("film"))
        assertEquals(WatchedRules.MESSAGE_REVIEWED_ONCE, WatchedRules.review(film, "e1", listOf("e1")))
        assertEquals(WatchedRules.MESSAGE_REVIEWED_SERIES, WatchedRules.review(film, null, listOf("film")))
        assertNull(WatchedRules.review(film, null, null))

        fun series(seasons: List<Season>, episodes: List<Episode>) = Title(
            "show", "Show", "series", 2020, "", emptyList(), 12, 0.0, "", true, null, null, null,
            "e1", "next", 0.0, false, false, episodes, seasons,
        )
        val notLoaded = series(listOf(Season(1, "Season 1", 2, false)), listOf(episode("e1"), episode("e2", number = 2)))
        assertEquals(SeriesReview.Blocked(WatchedRules.MESSAGE_SEASONS_LOADING), WatchedRules.seriesReview(notLoaded))
        val missingEpisodes = series(listOf(Season(1, "Season 1", 3, true)), listOf(episode("e1"), episode("e2", number = 2)))
        assertEquals(SeriesReview.Blocked(WatchedRules.MESSAGE_SEASONS_LOADING), WatchedRules.seriesReview(missingEpisodes))
        val duplicate = series(listOf(Season(1, "Season 1", 2, true)), listOf(episode("e1"), episode("e1", number = 2)))
        assertEquals(SeriesReview.Blocked(WatchedRules.MESSAGE_REVIEWED_ONCE), WatchedRules.seriesReview(duplicate))
        val empty = series(listOf(Season(1, "Season 1", 0, true)), emptyList())
        assertEquals(SeriesReview.Blocked(WatchedRules.MESSAGE_REVIEWED_ONCE), WatchedRules.seriesReview(empty))
        val ready = series(
            listOf(Season(1, "Season 1", 2, true), Season(0, "Specials", 1, true)),
            listOf(episode("e1"), episode("e2", number = 2), episode("s0", season = 0)),
        )
        assertEquals(SeriesReview.Ready(listOf("e1", "e2", "s0")), WatchedRules.seriesReview(ready))
        assertEquals(
            SeriesReview.Blocked(WatchedRules.MESSAGE_REVIEWED_SERIES),
            WatchedRules.seriesReview(
                series(listOf(Season(1, "Season 1", 1, true)), listOf(episode("e1"))).copy(kind = "movie"),
            ),
        )
    }
}

class PlaceCacheTest {
    private val first = PlaceIdentity("https://one.example", "token-a", "kids")
    private val second = PlaceIdentity("https://two.example", "token-b", "partner")

    @Test fun storesVisitStateOnlyForTheActiveIdentity() {
        val cache = PlaceCache()
        val criteria = CatalogueCriteria(q = "harbour", kind = CatalogueCriteria.KIND_SERIES, available = true)
        assertFalse(cache.saveCatalogue(first, criteria))
        assertNull(cache.catalogue(first))
        cache.activate(first)
        assertTrue(cache.saveCatalogue(first, criteria))
        assertTrue(cache.saveSeason(first, "show", 2))
        assertTrue(cache.saveAnchor(first, "library:grid", PlaceAnchor("t-14", 14, 9)))
        assertEquals(criteria, cache.catalogue(first))
        assertEquals(2, cache.season(first, "show"))
        assertEquals(PlaceAnchor("t-14", 14, 9), cache.anchor(first, "library:grid"))
        assertNull(cache.catalogue(second))
        assertNull(cache.season(second, "show"))
        assertNull(cache.anchor(second, "library:grid"))
        assertFalse(cache.saveCatalogue(second, criteria))
        assertFalse(cache.saveSeason(second, "show", 3))
        assertFalse(cache.saveAnchor(second, "library:grid", PlaceAnchor("t-4", 4, 0)))
        assertTrue(cache.saveAnchor(first, "negative", PlaceAnchor(null, -5, -2)))
        assertEquals(PlaceAnchor(null, 0, 0), cache.anchor(first, "negative"))
    }

    @Test fun identityChangesAndClearWipeEverything() {
        val cache = PlaceCache()
        val criteria = CatalogueCriteria(q = "film")
        cache.activate(first)
        cache.saveCatalogue(first, criteria)
        cache.saveSeason(first, "show", 1)
        cache.saveAnchor(first, "home", PlaceAnchor("rail-recent", 7, 0))
        cache.activate(PlaceIdentity(first.origin, first.token, "other-profile"))
        assertNull(cache.catalogue(first))
        assertNull(cache.season(first, "show"))
        assertNull(cache.anchor(first, "home"))
        assertNull(cache.catalogue(PlaceIdentity(first.origin, first.token, "other-profile")))
        val other = PlaceIdentity(first.origin, first.token, "other-profile")
        cache.saveCatalogue(other, criteria)
        cache.activate(second)
        assertNull(cache.catalogue(other))
        assertEquals(second, cache.identity)
        cache.clear()
        assertNull(cache.identity)
        assertNull(cache.catalogue(second))
        assertFalse(cache.saveCatalogue(second, criteria))
    }
}
