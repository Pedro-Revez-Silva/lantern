package local.lantern.client

import kotlinx.coroutines.runBlocking
import local.lantern.client.model.CatalogueCriteria
import local.lantern.client.net.ApiException
import local.lantern.client.net.LanternApi
import local.lantern.client.net.NetworkException
import local.lantern.client.net.ServerOrigin
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test

class LanternApiBrowseTest {
    private lateinit var server: MockWebServer
    private lateinit var api: LanternApi

    @Before fun start() {
        server = MockWebServer()
        server.start()
        api = LanternApi(ServerOrigin.parse("http://127.0.0.1:${server.port}", true).origin!!)
        api.deviceToken = "a".repeat(64)
    }

    @After fun stop() = server.shutdown()

    private fun titleJson(id: String) = JSONObject(sample("title-film")).apply {
        put("id", id)
        put("name", id)
        put("reason", "Because you liked this title")
    }

    private fun titleArray(vararg ids: String) = JSONArray().apply { ids.forEach { put(titleJson(it)) } }

    private fun feedResponse() = JSONObject()
        .put("featured", JSONObject.NULL)
        .put("continuing", titleArray("c"))
        .put("nextUp", titleArray())
        .put("ready", titleArray())
        .put("recommended", titleArray("rec"))
        .put("family", titleArray())
        .put("recent", titleArray("recent"))
        .put("watchLater", titleArray("saved"))

    private fun cardJson(id: String) = JSONObject()
        .put("id", id)
        .put("name", id)
        .put("kind", "movie")
        .put("year", 2024)
        .put("genres", JSONArray(listOf("Drama")))
        .put("poster", "")
        .put("backdrop", "")
        .put("available", true)
        .put("requested", false)
        .put("resumeProgress", JSONObject.NULL)
        .put("library", "complete")

    private fun pageResponse(offset: Int, limit: Int, total: Int, vararg ids: String) = JSONObject()
        .put("items", JSONArray().apply { ids.forEach { put(cardJson(it)) } })
        .put("total", total)
        .put("offset", offset)
        .put("limit", limit)

    private fun recordingJson(id: String) = JSONObject()
        .put("id", id)
        .put("title", "Recording $id")
        .put("description", "")
        .put("channelName", "Fixture One")
        .put("ownerName", "Owner")
        .put("own", true)
        .put("restricted", false)
        .put("startsAt", 1000)
        .put("endsAt", 2000)
        .put("state", "complete")
        .put("message", "")
        .put("duration", 60.0)
        .put("position", 12.0)
        .put("completed", false)
        .put("available", true)

    private fun recordingsResponse(vararg ids: String, more: Boolean = false, nextCursor: String? = null, configured: Boolean = true) = JSONObject()
        .put("configured", configured)
        .put("items", JSONArray().apply { ids.forEach { put(recordingJson(it)) } })
        .put("more", more)
        .put("nextCursor", nextCursor ?: JSONObject.NULL)

    private fun body(response: String) = MockResponse().setResponseCode(200).setBody(response)

    @Test fun feedUsesNativeHeadersAndParsesRails() = runBlocking {
        server.enqueue(body(feedResponse().toString()))
        val feed = api.feed("kids")
        assertEquals(listOf("c"), feed.continuing.map { it.id })
        assertEquals(listOf("rec"), feed.recommended.map { it.id })
        assertEquals("Because you liked this title", feed.recommended.single().reason)
        assertEquals(listOf("saved"), feed.watchLater?.map { it.id })
        val sent = server.takeRequest()
        assertEquals("/api/feed", sent.path)
        assertEquals("LanternDevice ${"a".repeat(64)}", sent.getHeader("Authorization"))
        assertEquals("1", sent.getHeader("X-Lantern-Request"))
        assertEquals("kids", sent.getHeader("X-Lantern-Profile"))
    }

    @Test fun cataloguePageSendsEncodedCriteriaAndReadsStrictPage() = runBlocking {
        server.enqueue(body(pageResponse(0, 48, 100, "film", "pgs").toString()))
        val criteria = CatalogueCriteria(
            q = "Harbour Show",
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
        val page = api.cataloguePage("kids", criteria, 0, 48)
        assertEquals(listOf("film", "pgs"), page.items.map { it.id })
        assertEquals(100, page.total)
        val path = server.takeRequest().path!!
        assertTrue(path.startsWith("/api/catalogue/page?"))
        assertTrue(path.contains("q=Harbour%20Show"))
        assertTrue(path.contains("kind=series"))
        assertTrue(path.contains("available=true"))
        assertTrue(path.contains("genre=Sci%20Fi"))
        assertTrue(path.contains("liked=true"))
        assertTrue(path.contains("watched=progress"))
        assertTrue(path.contains("sort=oldest"))
        assertTrue(path.contains("year=2020"))
        assertTrue(path.contains("library=any"))
        assertTrue(path.contains("sourceLibrary=living%20room"))
        assertTrue(path.contains("offset=0&limit=48"))

        server.enqueue(body(pageResponse(0, 48, 0).toString()))
        api.cataloguePage("kids", CatalogueCriteria(), 0, 48)
        val minimal = server.takeRequest().path!!
        assertEquals("/api/catalogue/page?sort=newest&offset=0&limit=48", minimal)
        try {
            api.cataloguePage("kids", CatalogueCriteria(), 0, 61)
            fail()
        } catch (_: IllegalArgumentException) {
        }
        assertEquals(2, server.requestCount)
    }

    @Test fun facetsSavedListAndPresentationEndpoints() = runBlocking {
        server.enqueue(body(JSONObject()
            .put("genres", JSONArray(listOf("Drama")))
            .put("years", JSONArray(listOf(2024)))
            .put("libraries", JSONArray(listOf(JSONObject().put("id", "films").put("name", "Films").put("kind", "movie").put("available", false))))
            .toString()))
        val facets = api.catalogueFacets("kids")
        assertEquals(listOf("Drama"), facets.genres)
        assertTrue(facets.libraries.single().available.not())
        assertEquals("/api/catalogue/facets", server.takeRequest().path)

        server.enqueue(body(titleArray("saved").toString()))
        val saved = api.savedList("kids")
        assertEquals(listOf("saved"), saved.map { it.id })
        assertEquals("/api/list", server.takeRequest().path)

        server.enqueue(body(JSONObject()
            .put("state", "ready")
            .put("message", "")
            .put("facts", JSONObject().put("tagline", "Tag").put("overview", "Overview").put("runtime", 100)
                .put("genres", JSONArray()).put("studios", JSONArray()).put("languages", JSONArray()))
            .put("cast", JSONArray())
            .put("crew", JSONArray())
            .put("related", JSONArray().put(JSONObject().put("name", "Only provider").put("kind", "movie").put("year", 2020).put("titleId", JSONObject.NULL)))
            .toString()))
        val presentation = api.titlePresentation("show one", "kids")
        assertEquals("Tag", presentation.facts?.tagline)
        assertTrue(presentation.related.isEmpty())
        assertEquals("/api/titles/show%20one/presentation", server.takeRequest().path)

        server.enqueue(body(JSONObject()
            .put("state", "ready")
            .put("episodes", JSONArray(listOf(
                JSONObject().put("episodeId", "e1").put("name", "Pilot").put("overview", "").put("still", "").put("runtime", 42),
            )))
            .toString()))
        val season = api.seasonPresentation("show one", 2, "kids")
        assertEquals(listOf("e1"), season.episodes.map { it.episodeId })
        assertEquals("/api/titles/show%20one/presentation/seasons/2", server.takeRequest().path)
        try {
            api.seasonPresentation("show", 1000, "kids")
            fail()
        } catch (_: IllegalArgumentException) {
        }
    }

    @Test fun setWatchLaterRequiresExactEcho() = runBlocking {
        server.enqueue(body("{\"saved\":true}"))
        assertTrue(api.setWatchLater("film", true, "kids"))
        val sent = server.takeRequest()
        assertEquals("/api/titles/film/watch-later", sent.path)
        assertEquals("POST", sent.method)
        assertEquals("kids", sent.getHeader("X-Lantern-Profile"))
        assertEquals("{\"saved\":true}", sent.body.readUtf8())

        server.enqueue(body("{\"saved\":true}"))
        try {
            api.setWatchLater("film", false, "kids")
            fail()
        } catch (e: NetworkException) {
            assertTrue(e.message!!.contains("confirm"))
        }
        server.takeRequest()

        server.enqueue(body("{\"saved\":false}"))
        assertTrue(api.setWatchLater("film", false, "kids").not())
        server.takeRequest()
        Unit
    }

    @Test fun setWatchedBuildsExactBodiesAndValidatesBeforeSending() = runBlocking {
        server.enqueue(body("{\"ok\":true}"))
        assertTrue(api.setWatched("film", true, "kids"))
        var sent = server.takeRequest()
        assertEquals("/api/watched/film", sent.path)
        assertEquals("{\"watched\":true}", sent.body.readUtf8())

        server.enqueue(body("{\"ok\":true}"))
        api.setWatched("show", false, "kids", episodeId = "show-e1")
        sent = server.takeRequest()
        assertEquals("{\"watched\":false,\"episodeId\":\"show-e1\"}", sent.body.readUtf8())

        server.enqueue(body("{\"ok\":true}"))
        api.setWatched("show", true, "kids", reviewedEpisodeIds = listOf("show-e1", "show-e2"))
        sent = server.takeRequest()
        assertEquals("{\"watched\":true,\"reviewedEpisodeIds\":[\"show-e1\",\"show-e2\"]}", sent.body.readUtf8())

        val before = server.requestCount
        for (block in listOf<suspend () -> Boolean>(
            { api.setWatched("show", true, "kids", episodeId = "show-e1", reviewedEpisodeIds = listOf("show-e1")) },
            { api.setWatched("show", true, "kids", reviewedEpisodeIds = emptyList()) },
            { api.setWatched("show", true, "kids", reviewedEpisodeIds = listOf("show-e1", "show-e1")) },
            { api.setWatched("show", true, "kids", reviewedEpisodeIds = (1..1001).map { "e$it" }) },
            { api.setWatched("show", true, "kids", reviewedEpisodeIds = listOf("x".repeat(201))) },
        )) {
            try {
                block()
                fail()
            } catch (_: IllegalArgumentException) {
            }
        }
        assertEquals(before, server.requestCount)

        server.enqueue(MockResponse().setResponseCode(409).setBody("{\"error\":\"The episodes of this series changed. Review the latest list and try again.\",\"code\":\"stale\"}"))
        try {
            api.setWatched("show", true, "kids", reviewedEpisodeIds = listOf("show-e1"))
            fail()
        } catch (e: ApiException) {
            assertEquals(409, e.status)
            assertTrue(e.message!!.contains("Review the latest list"))
            assertEquals("stale", e.code)
        }
        server.takeRequest()

        server.enqueue(MockResponse().setResponseCode(200).setBody("{\"ok\":false}"))
        try {
            api.setWatched("film", true, "kids")
            fail()
        } catch (e: NetworkException) {
            assertTrue(e.message!!.contains("confirm"))
        }
        server.takeRequest()
        Unit
    }

    @Test fun recordingsContinueFollowsAdvancingCursorsForAtMostThreePages() = runBlocking {
        server.enqueue(body(recordingsResponse("r1", more = true, nextCursor = "cursor 1").toString()))
        server.enqueue(body(recordingsResponse("r2", more = true, nextCursor = "cursor2").toString()))
        server.enqueue(body(recordingsResponse("r3", more = true, nextCursor = "cursor3").toString()))
        val items = api.recordingsContinue("kids")
        assertEquals(listOf("r1", "r2", "r3"), items.map { it.id })
        assertEquals(3, server.requestCount)
        val first = server.takeRequest()
        assertEquals("kids", first.getHeader("X-Lantern-Profile"))
        assertEquals("/api/recordings?continue=true&limit=12", first.path)
        assertEquals("/api/recordings?continue=true&limit=12&cursor=cursor%201", server.takeRequest().path)
        assertEquals("/api/recordings?continue=true&limit=12&cursor=cursor2", server.takeRequest().path)

        server.enqueue(body(recordingsResponse("a", more = true, nextCursor = "same").toString()))
        server.enqueue(body(recordingsResponse("b", more = true, nextCursor = "same").toString()))
        assertEquals(listOf("a", "b"), api.recordingsContinue("kids", limit = 5).map { it.id })
        assertEquals("/api/recordings?continue=true&limit=5", server.takeRequest().path)
        assertEquals("/api/recordings?continue=true&limit=5&cursor=same", server.takeRequest().path)

        server.enqueue(body(recordingsResponse("only").toString()))
        assertEquals(listOf("only"), api.recordingsContinue("kids").map { it.id })
        server.takeRequest()

        server.enqueue(body(recordingsResponse(configured = false, more = true, nextCursor = "should-not-follow").toString()))
        assertTrue(api.recordingsContinue("kids").isEmpty())
        assertEquals(1, server.requestCount - 6)

        try {
            api.recordingsContinue("kids", limit = 0)
            fail()
        } catch (_: IllegalArgumentException) {
        }
        try {
            api.recordingsContinue("kids", limit = 101)
            fail()
        } catch (_: IllegalArgumentException) {
        }
    }
}
