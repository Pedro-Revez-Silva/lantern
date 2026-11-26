package local.lantern.client

import kotlinx.coroutines.runBlocking
import local.lantern.client.net.ApiException
import local.lantern.client.net.LanternApi
import local.lantern.client.net.NetworkException
import local.lantern.client.net.OriginException
import local.lantern.client.net.ServerOrigin
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test

class LanternApiTest {
    private lateinit var server: MockWebServer
    private lateinit var api: LanternApi

    @Before fun start() {
        server = MockWebServer()
        server.start()
        api = LanternApi(ServerOrigin.parse("http://127.0.0.1:${server.port}", true).origin!!)
    }

    @After fun stop() = server.shutdown()

    @Test fun sendsNativeHeadersAndCapturedProfileOnly() = runBlocking {
        val token = "a".repeat(64)
        api.deviceToken = token
        server.enqueue(MockResponse().setBody("{\"ok\":true}"))
        api.obj("preferences", "POST", JSONObject().put("qualityCap", 720), profile = "p1")
        val sent = server.takeRequest()
        assertEquals("/api/preferences", sent.path)
        assertEquals("LanternDevice $token", sent.getHeader("Authorization"))
        assertEquals("1", sent.getHeader("X-Lantern-Request"))
        assertEquals("p1", sent.getHeader("X-Lantern-Profile"))
        assertNull(sent.getHeader("Cookie"))
        assertNull(sent.getHeader("Origin"))
        assertEquals("{\"qualityCap\":720}", sent.body.readUtf8())
    }

    @Test fun pairingAuthorizationReplacesDeviceToken() = runBlocking {
        api.deviceToken = "b".repeat(64)
        server.enqueue(MockResponse().setBody("{\"state\":\"pending\"}"))
        api.obj("tv-pairing/status", authorization = "LanternPair " + "c".repeat(64))
        assertEquals("LanternPair " + "c".repeat(64), server.takeRequest().getHeader("Authorization"))
    }

    @Test fun redirectsAreRefusedNotFollowed() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "https://elsewhere.example/api/x"))
        try {
            api.obj("bootstrap"); fail()
        } catch (e: NetworkException) {
            assertTrue(e.message!!.contains("redirect"))
        }
        assertEquals(1, server.requestCount)
    }

    @Test fun refusesPathsOutsideTheApiAndOtherOrigins() {
        for (path in listOf("/art/x.jpg", "//elsewhere.example/api/x", "/api/../etc")) {
            try {
                api.url(path); fail(path)
            } catch (_: OriginException) {
            }
        }
        assertEquals("http://127.0.0.1:${server.port}/api/playback/x", api.url("/api/playback/x").toString())
    }

    @Test fun serverErrorsKeepSafeTextAndCode() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(410).setBody("{\"error\":\"Live stopped.\",\"code\":\"tuner-preempted\"}"))
        try {
            api.obj("tv/session/x", "POST", JSONObject()); fail()
        } catch (e: ApiException) {
            assertEquals(410, e.status)
            assertEquals("Live stopped.", e.message)
            assertEquals("tuner-preempted", e.code)
        }
        server.enqueue(MockResponse().setResponseCode(500).setBody("<html>stack</html>"))
        try {
            api.obj("bootstrap"); fail()
        } catch (e: ApiException) {
            assertFalse(e.message!!.contains("stack"))
        }
    }

    @Test fun unreachableServerIsNetworkUncertaintyNotRefusal() = runBlocking {
        server.shutdown()
        try {
            api.obj("bootstrap"); fail()
        } catch (e: NetworkException) {
            assertFalse(e.message!!.contains("127.0.0.1"))
        }
    }

    @Test fun oversizedRepliesAreRejected() = runBlocking {
        server.enqueue(MockResponse().setBody("[" + "1,".repeat(5_000_000) + "1]"))
        try {
            api.json("catalogue"); fail()
        } catch (e: NetworkException) {
            assertTrue(e.message!!.contains("too large"))
        }
    }
}
