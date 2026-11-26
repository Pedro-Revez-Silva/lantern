package local.lantern.client

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import local.lantern.client.net.ApiException
import local.lantern.client.net.LanternApi
import local.lantern.client.net.ServerOrigin
import local.lantern.client.playback.OwnershipException
import local.lantern.client.playback.VodLease
import local.lantern.client.playback.VodOwnership
import local.lantern.client.playback.VodOwnership.Mode
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.util.Collections
import java.util.concurrent.atomic.AtomicInteger

/**
 * VOD source ownership (docs/playback-ownership.md) against replies recorded
 * from the production handler by fixtures/contract-samples.mts.
 */
class VodOwnershipTest {
    private fun obj(name: String) = JSONObject(sample(name))
    private fun copy(o: JSONObject, mutate: (JSONObject) -> Unit = {}) = JSONObject(o.toString()).also(mutate)
    private val profile get() = Regex("profile=([a-f0-9]{32})").find(obj("session-negotiated").getString("url"))!!.groupValues[1]

    // ------------------------------------------------------------- offer mode

    @Test fun onlyAnOmittedOfferIsLegacy() {
        val offered = obj("session-negotiated")
        assertEquals(Mode.TRACKED, VodOwnership.mode(offered))
        assertEquals(Mode.LEGACY, VodOwnership.mode(copy(offered) { it.remove("mediaOwnership") }))
        val refused = listOf<(JSONObject) -> Unit>(
            { it.put("mediaOwnership", JSONObject.NULL) },
            { it.getJSONObject("mediaOwnership").put("protocol", 1.5) },
            { it.getJSONObject("mediaOwnership").put("protocol", 4294967297L) },
            { it.getJSONObject("mediaOwnership").put("protocol", "1") },
            { it.getJSONObject("mediaOwnership").put("protocol", true) },
            { it.getJSONObject("mediaOwnership").put("protocol", 2) },
            { it.getJSONObject("mediaOwnership").put("heartbeatSeconds", 15.5) },
            { it.getJSONObject("mediaOwnership").put("heartbeatSeconds", 4294967311L) },
            { it.getJSONObject("mediaOwnership").put("heartbeatSeconds", 30) },
            { it.getJSONObject("mediaOwnership").put("state", "tracked") },
            { it.getJSONObject("mediaOwnership").put("state", "unknown") },
            { it.getJSONObject("mediaOwnership").put("extra", 1) },
            { it.getJSONObject("mediaOwnership").remove("heartbeatSeconds") },
            { it.put("mediaOwnership", JSONArray()) },
            { it.put("mediaOwnership", "offered") },
        )
        for (mutate in refused) assertEquals(Mode.UNSUPPORTED, VodOwnership.mode(copy(offered, mutate)))
        // JSON has one number type: 1.0 is the integer 1, as in the shared TypeScript check.
        assertEquals(Mode.TRACKED, VodOwnership.mode(JSONObject(offered.toString().replace("\"protocol\":1", "\"protocol\":1.0"))))
    }

    @Test fun realOfferUrlsAreExactlyTheOnesTheClientBuilds() {
        for (name in listOf("session-negotiated", "session-range", "session-burn-forced", "session-owned"))
            assertNull(name, VodOwnership.urlProblem(obj(name), profile))
        val s = obj("session-negotiated")
        assertNotNull(VodOwnership.urlProblem(copy(s) { it.put("url", it.getString("url") + "&x=1") }, profile))
        assertNotNull(VodOwnership.urlProblem(copy(s) { it.put("url", "https://elsewhere.example" + it.getString("url")) }, profile))
        assertNotNull(VodOwnership.urlProblem(s, "a".repeat(32)))
        val range = obj("session-range")
        assertNotNull(VodOwnership.urlProblem(copy(range) { it.getJSONArray("sidecars").getJSONObject(0).put("url", "/api/subtitles/x") }, profile))
    }

    // ------------------------------------------------------------ owned echo

    @Test fun realOwnershipAndHeartbeatAnswersVerify() {
        val owned = VodOwnership.checkOwned(obj("session-negotiated"), obj("session-owned"), profile)
        assertEquals("tracked", owned.getJSONObject("mediaOwnership").getString("state"))
        VodOwnership.checkOwned(owned, obj("session-owned-repeat"), profile)
        VodOwnership.checkOwned(owned, obj("session-heartbeat"), profile)
        VodOwnership.checkOwned(obj("session-range"), obj("session-range-owned"), profile)
        VodOwnership.checkOwned(obj("session-burn-forced"), obj("session-burn-forced-owned"), profile)
    }

    @Test fun anyIdentityChangeIsRefused() {
        val expected = obj("session-negotiated")
        val owned = obj("session-owned")
        val changes = listOf<(JSONObject) -> Unit>(
            { it.put("id", "f".repeat(32)) },
            { it.put("fileId", "film-b") },
            { it.put("mode", "direct") },
            { it.put("startTime", 3) },
            { it.put("duration", 19) },
            { it.put("selectedAudio", 2) },
            { it.put("burnInSubtitleTrack", 3) },
            { it.put("burnInSubtitleMode", "forced-only") },
            { it.put("url", it.getString("url").replace("master.m3u8", "original")) },
            { it.getJSONArray("levels").remove(0) },
            { it.getJSONObject("capabilities").getJSONObject("decision").put("state", "bounded") },
            { it.put("segmentId", "a".repeat(32)) },
            { it.put("extra", true) },
            { it.remove("audio") },
            { it.put("mediaOwnership", JSONObject.NULL) },
            { it.getJSONObject("mediaOwnership").put("state", "offered") },
            { it.getJSONObject("mediaOwnership").put("heartbeatSeconds", 15.5) },
            { it.getJSONObject("mediaOwnership").put("protocol", 4294967297L) },
            { it.remove("expiresAt") },
            { it.put("expiresAt", 0) },
            { it.put("expiresAt", -1) },
            { it.put("expiresAt", "1794254812654") },
        )
        for (mutate in changes) {
            try {
                VodOwnership.checkOwned(expected, copy(owned, mutate), profile); fail(mutate.toString())
            } catch (_: OwnershipException) {
            }
        }
        val range = obj("session-range")
        for (mutate in listOf<(JSONObject) -> Unit>({ it.put("progressGrant", "0".repeat(48)) }, { it.put("mediaTimeOffset", 0.05) }, { it.remove("segmentId") }))
            try {
                VodOwnership.checkOwned(range, copy(obj("session-range-owned"), mutate), profile); fail()
            } catch (_: OwnershipException) {
            }
        try {
            VodOwnership.checkOwned(expected, JSONArray(), profile); fail()
        } catch (_: OwnershipException) {
        }
    }

    // ---------------------------------------------------------------- lease

    private class FakeServer(val reply: suspend (String, Int) -> Any?) {
        val calls: MutableList<String> = Collections.synchronizedList(mutableListOf())
        val inFlight = AtomicInteger()
        var maxInFlight = 0
        suspend fun send(path: String): Any? {
            calls += path
            val n = inFlight.incrementAndGet()
            maxInFlight = maxOf(maxInFlight, n)
            try {
                return reply(path, calls.size)
            } finally {
                inFlight.decrementAndGet()
            }
        }
    }

    private fun scope() = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    @Test fun oneOwnerPerAttemptRenewedWithoutAnyPlayer() = runBlocking {
        val offered = obj("session-negotiated")
        val id = offered.getString("id")
        val server = FakeServer { path, _ -> if (path.endsWith("/ownership")) obj("session-owned") else obj("session-heartbeat") }
        val lease = VodLease(offered, profile, server::send, intervalMs = 40)
        val tracked = lease.confirm()!!
        assertEquals("tracked", tracked.getJSONObject("mediaOwnership").getString("state"))
        try {
            lease.confirm(); fail("confirmed twice")
        } catch (_: IllegalStateException) {
        }
        val scope = scope()
        var lost = 0
        // No player exists here at all: renewal is independent of playing or paused.
        lease.startHeartbeats(scope) { lost++ }
        lease.startHeartbeats(scope) { lost++ } // a second start is ignored
        delay(330)
        lease.close()
        val after = server.calls.size
        delay(150)
        scope.cancel()
        assertEquals(0, lost)
        assertEquals(after, server.calls.size)
        assertTrue("renewed at least 4 times", lease.heartbeats >= 4)
        assertEquals(listOf("playback/$id/ownership"), server.calls.filter { it.endsWith("/ownership") })
        assertTrue(server.calls.all { it == "playback/$id/ownership" || it == "playback/$id/heartbeat" })
        assertEquals("heartbeats never overlap", 1, server.maxInFlight)
    }

    @Test fun slowRenewalsNeverOverlap() = runBlocking {
        val server = FakeServer { path, _ ->
            if (path.endsWith("/heartbeat")) delay(120)
            if (path.endsWith("/ownership")) obj("session-owned") else obj("session-heartbeat")
        }
        val lease = VodLease(obj("session-negotiated"), profile, server::send, intervalMs = 20)
        lease.confirm()
        val scope = scope()
        lease.startHeartbeats(scope) { }
        delay(500)
        lease.close()
        scope.cancel()
        assertEquals(1, server.maxInFlight)
    }

    @Test fun firstFailureIsReportedOnceAndRenewalStops() = runBlocking {
        for (failure in listOf<suspend () -> Any?>(
            { throw ApiException(404, "This playback session is no longer available. Reopen the player.") },
            { throw local.lantern.client.net.ConnectionException() },
            { copy(obj("session-heartbeat")) { it.put("selectedAudio", 2) } },
            { JSONObject("{\"ok\":true}") },
        )) {
            val server = FakeServer { path, n -> if (path.endsWith("/ownership")) obj("session-owned") else if (n >= 3) failure() else obj("session-heartbeat") }
            val lease = VodLease(obj("session-negotiated"), profile, server::send, intervalMs = 30)
            lease.confirm()
            val scope = scope()
            val reports = mutableListOf<OwnershipException>()
            lease.startHeartbeats(scope) { reports += it }
            delay(400)
            val calls = server.calls.size
            delay(150)
            scope.cancel()
            assertEquals(1, reports.size)
            assertTrue(lease.closed)
            assertEquals("no renewal after the first failure", calls, server.calls.size)
            assertEquals(3, calls)
        }
    }

    @Test fun refusedOrMalformedConfirmationNeverTracks() = runBlocking {
        val cases = listOf<suspend () -> Any?>(
            { throw ApiException(409, "Refused.") },
            { copy(obj("session-owned")) { it.put("fileId", "other") } },
            { obj("session-negotiated") }, // still `offered`
        )
        for (case in cases) {
            val lease = VodLease(obj("session-negotiated"), profile, { case() })
            try {
                lease.confirm(); fail()
            } catch (e: OwnershipException) {
                assertTrue(lease.closed)
            }
        }
        // A legacy or unsupported session is never sent to the ownership route.
        val server = FakeServer { _, _ -> fail("sent"); null }
        try {
            VodLease(copy(obj("session-negotiated")) { it.put("mediaOwnership", JSONObject.NULL) }, profile, server::send).confirm(); fail()
        } catch (_: OwnershipException) {
        }
        assertTrue(server.calls.isEmpty())
    }

    @Test fun lateConfirmationAfterAbandonmentIsNeverAttached() = runBlocking {
        val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
        val lease = VodLease(obj("session-negotiated"), profile, { gate.await(); obj("session-owned") })
        val scope = scope()
        val result = kotlinx.coroutines.CompletableDeferred<JSONObject?>()
        scope.launch { result.complete(lease.confirm()) }
        delay(50)
        lease.close() // Back / profile switch / hide while the confirmation is in flight
        gate.complete(Unit)
        assertNull(result.await())
        assertTrue(lease.closed)
        var lost = 0
        lease.startHeartbeats(scope) { lost++ }
        delay(50)
        scope.cancel()
        assertEquals(0, lost)
        assertEquals(0, lease.heartbeats)
    }

    @Test fun boundedStopOfTheOriginalSession() = runBlocking {
        val sent = mutableListOf<String>()
        assertTrue(VodLease.stop({ sent += it; JSONObject().put("ok", true) }, "a".repeat(32)))
        assertEquals(listOf("playback/${"a".repeat(32)}/stop"), sent)
        assertFalse(VodLease.stop({ throw ApiException(409, "x") }, "a".repeat(32)))
        val started = System.nanoTime()
        assertFalse(VodLease.stop({ delay(5_000); null }, "a".repeat(32), timeoutMs = 100))
        assertTrue((System.nanoTime() - started) / 1_000_000 < 2_000)
    }

    // ---------------------------------------------------- over real HTTP

    @Test fun strictEmptyPostsForTheCapturedProfileOnly() = runBlocking {
        val server = MockWebServer()
        server.start()
        try {
            val api = LanternApi(ServerOrigin.parse("http://127.0.0.1:${server.port}", true).origin!!)
            api.deviceToken = "d".repeat(64)
            val offered = obj("session-negotiated")
            val id = offered.getString("id")
            server.enqueue(MockResponse().setBody(sample("session-owned")))
            server.enqueue(MockResponse().setBody(sample("session-heartbeat")))
            server.enqueue(MockResponse().setResponseCode(404).setBody("{\"error\":\"This playback session is no longer available. Reopen the player.\"}"))
            server.enqueue(MockResponse().setBody("{\"ok\":true}"))
            val send: suspend (String) -> Any? = { path -> api.obj(path, "POST", JSONObject(), profile) }
            val lease = VodLease(offered, profile, send, intervalMs = 50)
            lease.confirm()
            val scope = scope()
            val lost = kotlinx.coroutines.CompletableDeferred<OwnershipException>()
            lease.startHeartbeats(scope) { lost.complete(it) }
            val failure = lost.await()
            assertEquals(404, failure.status)
            assertTrue(VodLease.stop(send, lease.sessionId))
            scope.cancel()
            val paths = (1..4).map { server.takeRequest() }
            assertEquals(listOf("/api/playback/$id/ownership", "/api/playback/$id/heartbeat", "/api/playback/$id/heartbeat", "/api/playback/$id/stop"), paths.map { it.path })
            for (r in paths) {
                assertEquals("POST", r.method)
                assertEquals("{}", r.body.readUtf8())
                assertEquals(profile, r.getHeader("X-Lantern-Profile"))
                assertEquals("1", r.getHeader("X-Lantern-Request"))
                assertEquals("LanternDevice " + "d".repeat(64), r.getHeader("Authorization"))
            }
        } finally {
            server.shutdown()
        }
    }
}
