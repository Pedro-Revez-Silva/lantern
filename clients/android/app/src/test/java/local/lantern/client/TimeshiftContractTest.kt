package local.lantern.client

import local.lantern.client.model.LiveLease
import local.lantern.client.model.Timeshift
import local.lantern.client.model.TimeshiftException
import local.lantern.client.model.TimeshiftOffer
import local.lantern.client.model.TvTimeshift
import local.lantern.client.model.TvTimeshiftView
import local.lantern.client.model.ViewRequest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * Live leases and pause/rewind against replies recorded from the production
 * handler (fixtures/timeshift-samples.mts): a real FFmpeg native pipeline,
 * provider HLS with B-frames (with and without `clock=1`) and normalized fMP4.
 * Every malformed case below is a real reply with one field changed.
 */
class TimeshiftContractTest {
    private fun obj(name: String) = JSONObject(sample("timeshift-$name"))
    private fun copy(o: JSONObject, mutate: (JSONObject) -> Unit = {}) = JSONObject(o.toString()).also(mutate)
    private fun profileOf(url: String) = Regex("profile=([a-f0-9]{32})").find(url)!!.groupValues[1]

    /** The lease a recorded view belongs to: its own URL without `&view=…`. */
    private fun leaseFor(view: JSONObject): LiveLease {
        val url = view.getString("streamUrl").substringBefore("&view=")
        val channel = Regex("^/api/tv/stream/([^?]+)\\?").find(url)!!.groupValues[1]
        val id = Regex("session=([a-f0-9]{32})$").find(url)!!.groupValues[1]
        return LiveLease.read(JSONObject().put("id", id).put("channelId", channel).put("streamUrl", url).put("leaseSeconds", 45), channel, profileOf(url))
    }

    private fun refusesLease(o: JSONObject, channel: String, profile: String) {
        try {
            LiveLease.read(o, channel, profile)
            fail("accepted $o")
        } catch (_: TimeshiftException) {
        }
    }

    private fun refusesStatus(o: JSONObject) {
        try {
            TvTimeshift.read(o)
            fail("accepted $o")
        } catch (_: TimeshiftException) {
        }
    }

    private fun refusesView(o: JSONObject, lease: LiveLease, request: ViewRequest) {
        try {
            TvTimeshiftView.read(o, lease, request)
            fail("accepted $o")
        } catch (_: TimeshiftException) {
        }
    }

    // ------------------------------------------------------------------ lease

    @Test fun realLeaseRepliesAreExactAndCarryTheirCapability() {
        val start = obj("native-start")
        val channel = start.getString("channelId")
        val profile = profileOf(start.getString("streamUrl"))
        val lease = LiveLease.read(start, channel, profile)
        assertEquals(start.getString("id"), lease.id)
        assertEquals("/api/tv/stream/$channel?profile=$profile&session=${lease.id}", lease.streamUrl)
        val offer = lease.timeshift as TimeshiftOffer.Present
        assertFalse(offer.value.available)
        assertEquals("starting", offer.value.reason)
        // The same lease's renewal keeps its identity and reports the current capability.
        val restricted = obj("native-start-restricted")
        val child = LiveLease.read(restricted, restricted.getString("channelId"), profileOf(restricted.getString("streamUrl")))
        assertEquals("restricted", child.timeshift.capability().reason)
        val off = obj("native-heartbeat-off")
        val joined = LiveLease.read(obj("native-start-joined"), off.getString("channelId"), profileOf(off.getString("streamUrl")))
        val renewed = LiveLease.renewal(off, joined, profileOf(off.getString("streamUrl")))
        assertEquals("off", renewed.timeshift.capability().reason)
        assertEquals(0, renewed.timeshift.capability().maximumSeconds)
        // A renewal for another lease of the same channel is not this visit.
        try {
            LiveLease.renewal(off, lease.copy(id = lease.id), profile)
            fail("accepted another lease's renewal")
        } catch (_: TimeshiftException) {
        }
        for (name in listOf("bframes-start", "bframes-start-legacy")) {
            val o = obj(name)
            LiveLease.read(o, o.getString("channelId"), profileOf(o.getString("streamUrl")))
        }
    }

    @Test fun leaseIdentityAndUrlMustBeExactlyTheOnesTheClientBuilds() {
        val start = obj("native-start")
        val channel = start.getString("channelId")
        val profile = profileOf(start.getString("streamUrl"))
        refusesLease(start, "tv-other", profile)
        refusesLease(start, channel, "a".repeat(32))
        val bad = listOf<(JSONObject) -> Unit>(
            { it.put("id", it.getString("id").uppercase()) },
            { it.put("id", it.getString("id").dropLast(1)) },
            { it.put("id", 7) },
            { it.remove("id") },
            { it.put("channelId", "tv-other") },
            { it.put("streamUrl", it.getString("streamUrl") + "&cap=720") },
            { it.put("streamUrl", "https://elsewhere.example" + it.getString("streamUrl")) },
            { it.put("streamUrl", it.getString("streamUrl").replace("session=", "session=0")) },
            { it.remove("streamUrl") },
            { it.put("leaseSeconds", 45.5) },
            { it.put("leaseSeconds", "45") },
            { it.put("leaseSeconds", 0) },
            { it.put("leaseSeconds", 4294967341L) },
            { it.put("leaseSeconds", JSONObject.NULL) },
        )
        for (mutate in bad) refusesLease(copy(start, mutate), channel, profile)
    }

    @Test fun onlyAnOmittedCapabilityIsAnOlderServerAndNothingUnknownIsTrusted() {
        val start = obj("native-start")
        val channel = start.getString("channelId")
        val profile = profileOf(start.getString("streamUrl"))
        val older = LiveLease.read(copy(start) { it.remove("timeshift") }, channel, profile)
        assertEquals(TimeshiftOffer.Absent, older.timeshift)
        assertFalse(older.timeshift.capability().available)
        assertEquals(Timeshift.OLDER_SERVER, older.timeshift.capability().message)
        // An unknown lease field keeps ordinary live with a reason; never an older-server fallback.
        val extra = LiveLease.read(copy(start) { it.put("archive", true) }, channel, profile)
        assertEquals(TimeshiftOffer.Invalid(Timeshift.UNKNOWN_FIELDS), extra.timeshift)
        val malformed = listOf<(JSONObject) -> Unit>(
            { it.put("timeshift", JSONObject.NULL) },
            { it.put("timeshift", JSONArray()) },
            { it.put("timeshift", "available") },
            { it.getJSONObject("timeshift").put("reason", "rewinding") },
            { it.getJSONObject("timeshift").put("available", "false") },
            { it.getJSONObject("timeshift").put("maximumSeconds", 60.5) },
            { it.getJSONObject("timeshift").put("maximumSeconds", 1860) },
            { it.getJSONObject("timeshift").put("maximumSeconds", 90) },
            { it.getJSONObject("timeshift").put("message", "") },
            { it.getJSONObject("timeshift").put("message", JSONObject.NULL) },
            { it.getJSONObject("timeshift").put("window", JSONObject().put("oldest", 0).put("live", 30)) },
            { it.getJSONObject("timeshift").remove("view") },
            { it.getJSONObject("timeshift").put("extra", 1) },
        )
        for (mutate in malformed) {
            val lease = LiveLease.read(copy(start, mutate), channel, profile)
            assertTrue(lease.timeshift is TimeshiftOffer.Invalid)
            assertFalse(lease.timeshift.capability().available)
        }
    }

    // ----------------------------------------------------------------- status

    @Test fun realStatusRepliesParseExactly() {
        val available = TvTimeshift.read(obj("native-status"))
        assertTrue(available.available)
        assertNull(available.reason)
        assertEquals(60, available.maximumSeconds)
        assertTrue(available.window!!.live - available.window!!.oldest >= 36)
        val withView = TvTimeshift.read(obj("native-status-view"))
        assertEquals(obj("native-view-behind").getString("id"), withView.view!!.id)
        assertEquals("off", TvTimeshift.read(obj("native-status-off")).reason)
        val update = TvTimeshift.read(obj("bframes-status-legacy"))
        assertEquals("update", update.reason)
        assertTrue(update.message!!.contains("updated Lantern app"))
        assertTrue(TvTimeshift.read(obj("bframes-status")).available)
        assertTrue(TvTimeshift.read(obj("fmp4-status")).available)
    }

    @Test fun malformedStatusIsRefusedNeverRounded() {
        val s = obj("native-status")
        val bad = listOf<(JSONObject) -> Unit>(
            { it.put("reason", "off") },
            { it.put("message", "fine") },
            { it.put("available", 1) },
            { it.put("maximumSeconds", 0) },
            { it.getJSONObject("window").put("oldest", it.getJSONObject("window").getDouble("live")) },
            { it.getJSONObject("window").put("oldest", -0.5) },
            { it.getJSONObject("window").put("live", 1e7 + 1) },
            { it.getJSONObject("window").put("live", "36") },
            { it.getJSONObject("window").put("spare", 1) },
            { it.put("view", JSONObject().put("id", "x").put("start", 0).put("end", 1)) },
            { it.put("view", JSONObject().put("id", "a".repeat(32)).put("start", 2).put("end", 2)) },
            { it.remove("window") },
            { it.put("clock", 1) },
        )
        for (mutate in bad) refusesStatus(copy(s, mutate))
        // A blocked lease never carries a window or a view.
        refusesStatus(copy(obj("native-status-off")) { it.put("window", JSONObject().put("oldest", 0).put("live", 30)) })
    }

    // ------------------------------------------------------------------- view

    @Test fun realViewsAreVerifiedAgainstTheirLeaseAndRequest() {
        val behind = obj("native-view-behind")
        val lease = leaseFor(behind)
        val v = TvTimeshiftView.read(behind, lease, ViewRequest.Behind(6.0))
        assertEquals(0.0, v.presentationDelay, 0.0)
        assertTrue(v.position <= v.live - 6 + 0.001)
        val at = obj("native-view-at")
        val atLease = leaseFor(at)
        val status = TvTimeshift.read(obj("native-status"))
        val asked = status.window!!.live - 20.5
        // The recorded request was `live - 20.5` against the then-current live point.
        val view = TvTimeshiftView.read(at, atLease, ViewRequest.At(at.getDouble("live") - 20.5))
        assertTrue(view.position <= at.getDouble("live") - 20.5)
        assertTrue(asked.isFinite())
        assertEquals(view.start, TvTimeshiftView.read(obj("native-view-oldest"), leaseFor(obj("native-view-oldest")), ViewRequest.Oldest).position, 0.0)
        val clamped = TvTimeshiftView.read(obj("native-view-clamped"), leaseFor(obj("native-view-clamped")), ViewRequest.At(obj("native-view-clamped").getDouble("live")))
        assertTrue(clamped.clamped)
        // Snapshot clock contract 1: reordered provider video reports its own presentation delay.
        val b = obj("bframes-view")
        assertEquals(0.08, TvTimeshiftView.read(b, leaseFor(b), ViewRequest.Behind(8.0)).presentationDelay, 1e-9)
        val m = obj("fmp4-view")
        assertEquals(0.04, TvTimeshiftView.read(m, leaseFor(m), ViewRequest.Behind(8.0)).presentationDelay, 1e-9)
        // Older servers omit the delay: no reordered snapshots, delay 0.
        assertEquals(0.0, TvTimeshiftView.read(copy(b) { it.remove("presentationDelay") }, leaseFor(b), ViewRequest.Behind(8.0)).presentationDelay, 0.0)
    }

    @Test fun aViewIsNeverAttachedUnlessItIsExactlyThisLeasesOwn() {
        val b = obj("bframes-view")
        val lease = leaseFor(b)
        val request = ViewRequest.Behind(8.0)
        val other = leaseFor(obj("fmp4-view"))
        refusesView(b, other, request)
        // A later point than asked is never accepted silently.
        refusesView(b, lease, ViewRequest.At(b.getDouble("position") - 1))
        refusesView(b, lease, ViewRequest.Behind(b.getDouble("live") - b.getDouble("position") + 1))
        refusesView(b, lease, ViewRequest.Oldest)
        val bad = listOf<(JSONObject) -> Unit>(
            { it.put("id", "f".repeat(32)) },
            { it.put("streamUrl", it.getString("streamUrl") + "&native=master.m3u8") },
            { it.put("streamUrl", "https://elsewhere.example" + it.getString("streamUrl")) },
            { it.put("streamUrl", it.getString("streamUrl").replace("view=", "view=0")) },
            { it.put("presentationDelay", 0.6) },
            { it.put("presentationDelay", -0.04) },
            { it.put("presentationDelay", "0.08") },
            { it.put("presentationDelay", JSONObject.NULL) },
            { it.put("position", it.getDouble("end")) },
            { it.put("start", it.getDouble("position") + 1) },
            { it.put("end", it.getDouble("live") + 1) },
            { it.put("oldest", it.getDouble("start") + 0.5) },
            { it.put("position", 1e300) },
            { it.put("clamped", "false") },
            { it.put("leaseSeconds", 45.5) },
            { it.remove("leaseSeconds") },
            { it.put("expires", 1) },
        )
        for (mutate in bad) refusesView(copy(b, mutate), lease, request)
    }

    @Test fun snapshotRequestsAreExactlyOneStrictChoice() {
        assertEquals("{\"at\":21.04}", ViewRequest.At(21.04).body().toString())
        assertEquals("{\"behind\":6}", ViewRequest.Behind(6.0).body().toString().replace("6.0", "6"))
        assertEquals("{\"oldest\":true}", ViewRequest.Oldest.body().toString())
        // The real server refuses anything else with 400 (recorded).
        assertEquals(400, obj("native-refused-strict-body").getInt("status"))
    }

    @Test fun recordedRefusalsKeepTheirServerMeaning() {
        // 410 for a pruned point, 403 for a restricted profile, 409 for a lease without the clock.
        assertEquals(410, obj("native-view-expired").getInt("status"))
        assertTrue(obj("native-view-expired").getJSONObject("body").getString("error").contains("no longer in the pause buffer"))
        assertEquals(403, obj("native-view-restricted").getInt("status"))
        assertEquals(409, obj("bframes-view-legacy").getInt("status"))
        // The lease routes themselves answer 410 once the lease is gone (Back, switch, expiry).
        assertEquals(410, obj("native-status-released").getInt("status"))
        assertEquals(410, obj("native-status-after-switch").getInt("status"))
        assertEquals(403, obj("native-status-restricted-other-profile").getInt("status"))
        assertEquals(true, obj("native-delete").getBoolean("ok"))
    }
}
