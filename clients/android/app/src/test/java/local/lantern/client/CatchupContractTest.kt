package local.lantern.client

import kotlinx.coroutines.runBlocking
import local.lantern.client.model.Catchup
import local.lantern.client.model.CatchupException
import local.lantern.client.model.CatchupLease
import local.lantern.client.model.CatchupPage
import local.lantern.client.model.CatchupProgramme
import local.lantern.client.model.CatchupVisit
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * Provider catch-up protocol 1 against replies recorded from the production
 * handler (fixtures/catchup-samples.mts). Every malformed case is a real reply
 * with one field changed; nothing unverified is ever handed to Media3.
 */
class CatchupContractTest {
    private fun obj(name: String) = JSONObject(sample("catchup-$name"))
    private fun copy(o: JSONObject, mutate: (JSONObject) -> Unit = {}) = JSONObject(o.toString()).also(mutate)
    private data class Ask(val channel: String, val programme: CatchupProgramme, val profile: String)
    private fun ask(name: String): Ask {
        val o = obj(name)
        return Ask(o.getString("channelId"), CatchupProgramme.read(o.getJSONObject("programme")), o.getString("profileId"))
    }
    private fun refuses(o: JSONObject, a: Ask, expected: String = Catchup.INVALID) {
        try {
            CatchupLease.read(o, a.channel, a.programme, a.profile)
            fail("accepted: $o")
        } catch (e: CatchupException) {
            assertEquals(expected, e.message)
        }
    }

    @Test
    fun pagesAreReadStrictlyAndMaskedForLimitedProfiles() {
        val owner = obj("page-owner")
        val channel = owner.getString("channelId")
        val page = CatchupPage.read(owner, channel)
        assertTrue(page.status.available)
        assertEquals(1, page.status.windowHours)
        assertEquals(4, page.programmes.size)
        assertNotNull(page.next)
        assertEquals("Family past", page.programmes[0].title)
        assertTrue(page.programmes.all { it.playable })
        val child = CatchupPage.read(obj("page-child"), channel)
        val shown = child.programmes.map { it.title }
        assertTrue("Family past" in shown)
        assertFalse(shown.any { it == "Adult past" || it == "Unrated past" || it == "Custom label past" })
        val masked = child.programmes.filter { it.restricted }
        assertTrue(masked.size >= 5)
        assertTrue(masked.all { !it.playable && it.title == "Restricted programme" && it.description.isEmpty() && it.message != null })
        val off = CatchupPage.read(obj("page-off"), channel)
        assertFalse(off.status.available)
        assertEquals("off", off.status.reason)
        assertTrue(off.programmes.isEmpty())
        // Another channel, protocol or status protocol: an update is needed, nothing is shown.
        for (bad in listOf(copy(owner) { it.put("protocol", 2) }, copy(owner) { it.getJSONObject("status").put("protocol", 2) })) {
            try {
                CatchupPage.read(bad, channel)
                fail("accepted")
            } catch (e: CatchupException) {
                assertEquals(Catchup.UPDATE, e.message)
            }
        }
        try {
            CatchupPage.read(owner, "tv-000000000000000000000000")
            fail("accepted another channel")
        } catch (_: CatchupException) {
        }
    }

    @Test
    fun leasesMustEchoTheExactRequestAndUrl() {
        val a = ask("lease-request")
        val recorded = obj("lease")
        val lease = CatchupLease.read(recorded, a.channel, a.programme, a.profile)
        assertEquals("verified", lease.alignment)
        assertEquals(4.0, lease.duration, 0.0)
        assertEquals("/api/tv/catchup/stream/${lease.id}?profile=${a.profile}", lease.streamUrl)
        val provider = ask("lease-provider-request")
        assertEquals("provider", CatchupLease.read(obj("lease-provider"), provider.channel, provider.programme, provider.profile).alignment)
        refuses(copy(recorded) { it.put("protocol", 2) }, a, Catchup.UPDATE)
        refuses(copy(recorded) { it.put("extra", true) }, a)
        refuses(copy(recorded) { it.remove("qualityCap") }, a)
        refuses(copy(recorded) { it.put("qualityCap", 480) }, a)
        refuses(copy(recorded) { it.put("id", "not-a-token") }, a)
        refuses(copy(recorded) { it.put("programmeId", "another") }, a)
        refuses(copy(recorded) { it.put("channelId", "tv-000000000000000000000000") }, a)
        refuses(copy(recorded) { it.put("profileId", "f".repeat(32)) }, a)
        refuses(copy(recorded) { it.put("start", "2000-01-01T00:00:00.000Z") }, a)
        refuses(copy(recorded) { it.put("end", "2000-01-01T00:00:00.000Z") }, a)
        refuses(copy(recorded) { it.put("leaseSeconds", 60) }, a)
        refuses(copy(recorded) { it.put("heartbeatSeconds", 30) }, a)
        refuses(copy(recorded) { it.put("alignment", "exact") }, a)
        refuses(copy(recorded) { it.put("duration", 0) }, a)
        refuses(copy(recorded) { it.put("streamUrl", it.getString("streamUrl") + "&url=x") }, a)
        refuses(copy(recorded) { it.put("streamUrl", "https://elsewhere.example" + it.getString("streamUrl")) }, a)
        refuses(recorded, a.copy(profile = "f".repeat(32)))
    }

    @Test
    fun aVisitRenewsTheSameLeaseAndClosesExactlyOnce() = runBlocking {
        val a = ask("lease-request")
        val lease = CatchupLease.read(obj("lease"), a.channel, a.programme, a.profile)
        val sent = mutableListOf<String>()
        var reply: JSONObject = obj("renewal")
        val visit = CatchupVisit(lease, a.programme) { path, method ->
            sent += "$method $path"
            if (method == "POST") reply else null
        }
        assertEquals(lease, visit.renew())
        reply = copy(obj("renewal")) { it.put("alignment", "provider") }
        try {
            visit.renew()
            fail("a changed renewal was accepted")
        } catch (_: CatchupException) {
        }
        visit.close()
        visit.close()
        assertEquals(listOf("POST tv/catchup/session/${lease.id}", "POST tv/catchup/session/${lease.id}", "DELETE tv/catchup/session/${lease.id}"), sent)
        assertTrue(visit.closed)
        assertEquals(410, obj("after-close").getInt("status"))
        assertEquals(403, obj("refused-child").getInt("status"))
    }
}
