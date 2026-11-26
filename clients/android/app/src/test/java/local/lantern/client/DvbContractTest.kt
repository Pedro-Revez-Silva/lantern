package local.lantern.client

import local.lantern.client.model.MediaVersionList
import local.lantern.client.model.PlaybackSession
import local.lantern.client.playback.BurnInMenu
import local.lantern.client.playback.SessionCheck
import local.lantern.client.playback.VodRequest
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * DVB (dvb_subtitle) burn-in against real production replies recorded by
 * fixtures/dvb-samples.mts (docs/dvb-bitmap-captions.md). Not Media3 or device proof.
 */
class DvbContractTest {
    private fun obj(name: String) = JSONObject(sample(name))
    private val versions get() = MediaVersionList.read(obj("dvb-versions"))
    private val rangeVersions get() = MediaVersionList.read(obj("range-dvb-versions"))
    private fun request(burn: Int?, mode: String = "all", list: MediaVersionList = versions, episode: String? = null) =
        VodRequest(list.titleId, episode, list.preferred()!!, false, null, null, 3.0, burn, mode)

    @Test fun dvbMenuNamesTheFormatAndOffersExactlyTheServerCapability() {
        val offer = PlaybackSession.read(obj("dvb-offer"))
        assertNull(offer.burnInSubtitleTrack)
        val choices = BurnInMenu.choices(offer, null, "all")
        // Forced is offered like every bitmap choice; the server refuses it for DVB with viewer text.
        assertEquals(
            listOf(
                "English · DVB · burned in · all captions",
                "English · DVB · burned in · forced captions only",
                "PT · dvb_subtitle · burned in · all captions",
                "PT · dvb_subtitle · burned in · forced captions only",
            ),
            choices.map { it.label },
        )
        assertEquals(listOf(3, 3, 4, 4), choices.map { it.track })
        assertTrue(choices.none { it.selected })
        val burning = BurnInMenu.choices(PlaybackSession.read(obj("dvb-all")), 3, "all")
        assertEquals(listOf(true, false, false, false), burning.map { it.selected })
    }

    @Test fun realDvbSessionsPassOnlyTheirOwnEcho() {
        val all = PlaybackSession.read(obj("dvb-all"))
        assertNull(SessionCheck.echoProblem(request(3), all))
        assertNull(SessionCheck.echoProblem(request(3), PlaybackSession.read(obj("dvb-all-owned"))))
        // Forced is never satisfied by an All session (no silent downgrade).
        assertEquals(SessionCheck.BURN_IN_FORCED_UNCONFIRMED, SessionCheck.echoProblem(request(3, "forced-only"), all))
        assertEquals(SessionCheck.BURN_IN_UNSUPPORTED, SessionCheck.echoProblem(request(4), all))
        assertEquals(SessionCheck.BURN_IN_DISPLAY_MISMATCH, SessionCheck.echoProblem(request(null), all))
        val raw = obj("dvb-all")
        fun echo(mutate: (JSONObject) -> Unit) =
            SessionCheck.echoProblem(request(3), PlaybackSession.read(JSONObject(raw.toString()).also(mutate)))
        assertEquals(SessionCheck.BURN_IN_UNSUPPORTED, echo { it.put("burnInSubtitleTrack", JSONObject.NULL) })
        assertEquals(SessionCheck.BURN_IN_UNSUPPORTED, echo { it.put("burnInSubtitleTrack", 4) })
        assertEquals(SessionCheck.BURN_IN_DISPLAY_MISMATCH, echo { it.put("burnInSubtitleMode", "forced-only") })
        for (mutate in listOf<(JSONObject) -> Unit>({ it.put("fileId", "other") }, { it.put("mode", "direct") }))
            assertNotNull(echo(mutate))
        val body = request(3).body()
        assertEquals(3, body.getInt("burnInSubtitleTrack"))
        assertFalse(body.has("burnInSubtitleMode"))
        assertEquals("auto", body.getString("mode"))
    }

    @Test fun dvbRangeSessionsKeepTheRangeGrantAndTrackIdentity() {
        val offer = PlaybackSession.read(obj("range-dvb-offer"))
        assertEquals(listOf(3, 3), BurnInMenu.choices(offer, null, "all").map { it.track })
        // The default label already names the codec, so no format tag is added.
        assertEquals("EN · dvb_subtitle · burned in · all captions", BurnInMenu.choices(offer, null, "all").first().label)
        val all = PlaybackSession.read(obj("range-dvb-all"))
        val r = { burn: Int?, mode: String -> request(burn, mode, rangeVersions, "show-e1") }
        assertEquals(rangeVersions.preferred()!!.segmentId, r(3, "all").body().getString("segmentId"))
        assertNull(SessionCheck.echoProblem(r(3, "all"), all))
        val raw = obj("range-dvb-all")
        for (mutate in listOf<(JSONObject) -> Unit>(
            { it.remove("progressGrant") },
            { it.put("segmentId", "b".repeat(32)) },
            { it.put("timeline", "source") },
            { it.put("burnInSubtitleTrack", 4) },
        )) assertNotNull(SessionCheck.echoProblem(r(3, "all"), PlaybackSession.read(JSONObject(raw.toString()).also(mutate))))
    }

    @Test fun realDvbForcedRefusalsAreViewerTextWithAWayBack() {
        for (name in listOf("dvb-refused-forced", "range-dvb-refused-forced")) {
            val refusal = obj(name)
            assertEquals(409, refusal.getInt("status"))
            val reason = refusal.getJSONObject("body").getString("error")
            assertTrue(reason.contains("Choose All captions, another track, or turn captions off"))
            assertFalse(Regex("stream|index|/api/|segment|dvb_subtitle|page|CLUT|PES", RegexOption.IGNORE_CASE).containsMatchIn(reason))
        }
    }
}
