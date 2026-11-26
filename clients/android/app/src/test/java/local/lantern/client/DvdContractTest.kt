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
 * DVD (dvd_subtitle) burn-in against real production replies recorded by
 * fixtures/dvd-samples.mts (docs/dvd-bitmap-captions.md). Not Media3 or device proof.
 */
class DvdContractTest {
    private fun obj(name: String) = JSONObject(sample(name))
    private val versions get() = MediaVersionList.read(obj("dvd-versions"))
    private val rangeVersions get() = MediaVersionList.read(obj("range-dvd-versions"))
    private fun request(burn: Int?, mode: String = "all", list: MediaVersionList = versions, episode: String? = null) =
        VodRequest(list.titleId, episode, list.preferred()!!, false, null, null, 3.0, burn, mode)

    @Test fun dvdMenuNamesTheFormatAndOffersExactlyTheServerCapability() {
        val offer = PlaybackSession.read(obj("dvd-offer"))
        assertNull(offer.burnInSubtitleTrack)
        val choices = BurnInMenu.choices(offer, null, "all")
        assertEquals(
            listOf(
                "English · DVD · burned in · all captions",
                "English · DVD · burned in · forced captions only",
                "PT · dvd_subtitle · burned in · all captions",
                "PT · dvd_subtitle · burned in · forced captions only",
                "UND · hdmv_pgs_subtitle · unavailable",
            ),
            choices.map { it.label },
        )
        assertEquals(listOf(3, 3, 4, 4, 5), choices.map { it.track })
        // The PGS track of the same anamorphic file keeps its server reason.
        assertEquals("Burned-in captions are not available for non-square pixels yet.", choices.last().reason)
        assertTrue(choices.none { it.selected })
        val burning = BurnInMenu.choices(PlaybackSession.read(obj("dvd-forced")), 3, "forced-only")
        assertEquals(listOf(false, true, false, false, false), burning.map { it.selected })
    }

    @Test fun realDvdSessionsPassOnlyTheirOwnEcho() {
        val all = PlaybackSession.read(obj("dvd-all"))
        val forced = PlaybackSession.read(obj("dvd-forced"))
        assertNull(SessionCheck.echoProblem(request(3), all))
        assertNull(SessionCheck.echoProblem(request(3), PlaybackSession.read(obj("dvd-all-owned"))))
        assertNull(SessionCheck.echoProblem(request(3, "forced-only"), forced))
        assertEquals(SessionCheck.BURN_IN_FORCED_UNCONFIRMED, SessionCheck.echoProblem(request(3, "forced-only"), all))
        assertEquals(SessionCheck.BURN_IN_DISPLAY_MISMATCH, SessionCheck.echoProblem(request(3), forced))
        assertEquals(SessionCheck.BURN_IN_UNSUPPORTED, SessionCheck.echoProblem(request(4), all))
        assertEquals(SessionCheck.BURN_IN_DISPLAY_MISMATCH, SessionCheck.echoProblem(request(null), all))
        val raw = obj("dvd-forced")
        fun echo(mutate: (JSONObject) -> Unit) =
            SessionCheck.echoProblem(request(3, "forced-only"), PlaybackSession.read(JSONObject(raw.toString()).also(mutate)))
        assertEquals(SessionCheck.BURN_IN_UNSUPPORTED, echo { it.put("burnInSubtitleTrack", JSONObject.NULL) })
        assertEquals(SessionCheck.BURN_IN_UNSUPPORTED, echo { it.put("burnInSubtitleTrack", 4) })
        assertEquals(SessionCheck.BURN_IN_FORCED_UNCONFIRMED, echo { it.remove("burnInSubtitleMode") })
        for (mutate in listOf<(JSONObject) -> Unit>({ it.put("fileId", "other") }, { it.put("mode", "direct") }))
            assertNotNull(echo(mutate))
        // The request names the exact stream; All keeps the older shape.
        val body = request(3).body()
        assertEquals(3, body.getInt("burnInSubtitleTrack"))
        assertFalse(body.has("burnInSubtitleMode"))
        assertEquals("auto", body.getString("mode"))
    }

    @Test fun dvdRangeSessionsKeepTheRangeGrantAndTrackIdentity() {
        val offer = PlaybackSession.read(obj("range-dvd-offer"))
        assertEquals(listOf(3, 3, 4, 4), BurnInMenu.choices(offer, null, "all").map { it.track })
        val all = PlaybackSession.read(obj("range-dvd-all"))
        val forced = PlaybackSession.read(obj("range-dvd-forced"))
        val r = { burn: Int?, mode: String -> request(burn, mode, rangeVersions, "show-e1") }
        assertEquals(rangeVersions.preferred()!!.segmentId, r(3, "all").body().getString("segmentId"))
        assertNull(SessionCheck.echoProblem(r(3, "all"), all))
        assertNull(SessionCheck.echoProblem(r(3, "forced-only"), forced))
        val raw = obj("range-dvd-forced")
        for (mutate in listOf<(JSONObject) -> Unit>(
            { it.remove("progressGrant") },
            { it.put("segmentId", "b".repeat(32)) },
            { it.put("timeline", "source") },
            { it.remove("burnInSubtitleMode") },
            { it.put("burnInSubtitleTrack", 4) },
        )) assertNotNull(SessionCheck.echoProblem(r(3, "forced-only"), PlaybackSession.read(JSONObject(raw.toString()).also(mutate))))
    }

    @Test fun realForcedEmptyRefusalsAreViewerTextWithAWayBack() {
        for (name in listOf("dvd-refused-forced-empty", "range-dvd-refused-forced-empty")) {
            val refusal = obj(name)
            assertEquals(409, refusal.getInt("status"))
            val reason = refusal.getJSONObject("body").getString("error")
            assertTrue(reason.contains("Choose All captions or turn captions off"))
            assertFalse(Regex("stream|index|/api/|segment|dvd_subtitle", RegexOption.IGNORE_CASE).containsMatchIn(reason))
        }
    }
}
