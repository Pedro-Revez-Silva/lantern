package local.lantern.client

import kotlinx.coroutines.runBlocking
import local.lantern.client.model.Profile
import local.lantern.client.model.TvChannel
import local.lantern.client.model.TvGuide
import local.lantern.client.net.LanternApi
import local.lantern.client.net.NetworkException
import local.lantern.client.net.ServerOrigin
import local.lantern.client.ui.profileLabel
import local.lantern.client.ui.profileMeta
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test

class TvGuideTest {
    private lateinit var server: MockWebServer
    private lateinit var api: LanternApi

    @Before fun start() {
        server = MockWebServer()
        server.start()
        api = LanternApi(ServerOrigin.parse("http://127.0.0.1:${server.port}", true).origin!!)
        api.deviceToken = "a".repeat(64)
    }

    @After fun stop() = server.shutdown()

    private fun programme(title: String, restricted: Boolean = false) = JSONObject()
        .put("id", "p-$title")
        .put("title", title)
        .put("description", "About $title")
        .put("start", "2026-12-17T11:00:00Z")
        .put("end", "2026-12-17T12:00:00Z")
        .put("restricted", restricted)

    private fun channelJson(favorite: Boolean = false, withProgrammes: Boolean = false) = JSONObject()
        .put("id", "ch-1")
        .put("name", "Harbour One")
        .put("number", 7)
        .put("group", "News")
        .put("sample", false)
        .put("favorite", favorite)
        .put("available", true)
        .put("playbackAllowed", true)
        .put("format", "hls")
        .put("serverTime", "2026-12-17T11:30:00Z")
        .put("now", programme("Noon Report"))
        .put("next", programme("Late Report"))
        .apply {
            if (withProgrammes) {
                put("programmes", JSONArray().apply {
                    put(programme("Noon Report"))
                    put(programme("Late Report"))
                    put(programme("Secret", restricted = true))
                })
            }
        }

    @Test fun guideReadsGroupsFavoritesAndProgrammes() {
        val json = JSONObject()
            .put("channels", JSONArray().apply { put(channelJson(favorite = true, withProgrammes = true)) })
            .put("groups", JSONArray().apply { put("News"); put("Sport") })
            .put("total", 1)
            .put("more", false)
            .put("source", "configured")
            .put("warning", JSONObject.NULL)
        val guide = TvGuide.read(json)
        assertEquals(listOf("News", "Sport"), guide.groups)
        val channel = guide.channels.single()
        assertTrue(channel.favorite)
        assertEquals(3, channel.programmes.size)
        assertEquals("Secret", channel.programmes.last().title)
        assertTrue(channel.programmes.last().restricted)
    }

    @Test fun olderGuidesMayOmitGroupsAndFavorite() {
        val channel = channelJson().apply { remove("favorite") }
        val json = JSONObject()
            .put("channels", JSONArray().apply { put(channel) })
            .put("total", 1)
            .put("source", "configured")
        val guide = TvGuide.read(json)
        assertEquals(emptyList<String>(), guide.groups)
        assertFalse(guide.channels.single().favorite)
        assertTrue(guide.channels.single().programmes.isEmpty())
    }

    @Test fun malformedGuideFieldsAreRefused() {
        val badGroup = JSONObject()
            .put("channels", JSONArray())
            .put("groups", JSONArray().apply { put(3) })
            .put("total", 0)
            .put("source", "configured")
        try {
            TvGuide.read(badGroup)
            fail()
        } catch (_: NetworkException) {
        }
        val missingChannelName = channelJson().apply { remove("name") }
        try {
            TvChannel.read(missingChannelName)
            fail()
        } catch (_: NetworkException) {
        }
    }

    @Test fun favoriteToggleVerifiesOkAndUsesEncodedPath() = runBlocking {
        server.enqueue(MockResponse().setBody("{\"ok\":true}"))
        api.setTvFavorite("ch 1/2", true, "kids")
        val sent = server.takeRequest()
        assertEquals("/api/tv/favorite/ch%201%2F2", sent.path)
        assertEquals("POST", sent.method)
        assertEquals("{\"favorite\":true}", sent.body.readUtf8())
        assertEquals("kids", sent.getHeader("X-Lantern-Profile"))

        server.enqueue(MockResponse().setBody("{\"ok\":false}"))
        try {
            api.setTvFavorite("ch-1", false, "kids")
            fail()
        } catch (e: NetworkException) {
            assertTrue(e.message!!.contains("favorite"))
        }
        server.enqueue(MockResponse().setBody("{}"))
        try {
            api.setTvFavorite("ch-1", false, "kids")
            fail()
        } catch (_: NetworkException) {
        }
    }

    @Test fun profileLabelsKeepPinAndHouseholdHints() {
        val kids = Profile("kids", "a1", "Family", "Kids", "sage", 12, false, locked = true, isManager = false)
        val partner = Profile("partner", "a1", "Family", "Partner", "rose", null, false, locked = false, isManager = false)
        val single = Profile("adult", "a2", "Household", "Adult", "amber", null, false, locked = false, isManager = true)
        assertEquals("Kids · PIN · up to age 12", profileLabel(kids, listOf("Family")))
        assertEquals("Partner", profileLabel(partner, listOf("Family")))
        assertEquals("Adult", profileLabel(single, listOf("Household")))
        assertEquals("Kids · PIN · up to age 12 · Family", profileLabel(kids, listOf("Family", "Household")))
        assertEquals("Ages 12 and under", profileMeta(kids, listOf("Family")))
        assertEquals("", profileMeta(partner, listOf("Family")))
        assertEquals("Family", profileMeta(partner, listOf("Family", "Household")))
    }
}
