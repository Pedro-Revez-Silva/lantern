package local.lantern.client

import local.lantern.client.model.MediaVersionList
import local.lantern.client.model.PlaybackSession
import local.lantern.client.model.Title
import local.lantern.client.playback.SessionCheck
import local.lantern.client.playback.VodRequest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Reviewed joined episodes (docs/episode-parts.md) against replies recorded
 * from the production handler by fixtures/parts-samples.mts.
 */
class PartsContractTest {
    private fun obj(name: String) = JSONObject(sample(name))
    private val versions get() = MediaVersionList.read(obj("versions-parts"))
    private fun request(list: MediaVersionList = versions, direct: Boolean = false, audio: Int? = null, burn: Int? = null) =
        VodRequest(list.titleId, list.episodeId, list.preferred()!!, direct, audio, null, 0.0, burn, "all")

    @Test fun readsTheOneJoinedVersionAndPlayable() {
        val list = versions
        assertEquals(1, list.versions.size)
        val v = list.preferred()!!
        assertTrue(v.isParts)
        assertFalse(v.isRange)
        assertEquals("parts:${v.partsId}", v.versionKey)
        assertEquals(1, v.partsContract)
        assertEquals(2, v.partsCount)
        assertEquals(listOf("auto"), v.allowedModes)
        assertEquals(8.0, v.duration, 1e-9)
        assertTrue(v.summary().contains("Joined from 2 files"))
        val title = Title.read(obj("title-parts"))
        val episode = title.episodes.first { it.playable?.partsId != null }
        assertNull("no member file stands in for the episode", episode.fileId)
        assertEquals(v.partsId, episode.playable!!.partsId)
    }

    @Test fun startAlwaysCarriesTheContractAndOnlyAuto() {
        val body = request().body()
        assertEquals(versions.preferred()!!.partsId, body.getString("partsId"))
        assertEquals(1, body.getInt("partsContract"))
        assertEquals(versions.preferred()!!.fileId, body.getString("fileId"))
        assertEquals("auto", body.getString("mode"))
        assertNull(SessionCheck.requestProblem(request()))
        assertEquals(SessionCheck.PARTS_MODE_REASON, SessionCheck.requestProblem(request(direct = true)))
    }

    @Test fun malformedOrUnknownOffersAreNeverAWholeFile() {
        for (change in listOf<(JSONObject) -> Unit>(
            { it.getJSONObject("parts").put("contract", 2) },
            { it.remove("parts") },
            { it.getJSONObject("parts").put("count", 9) },
            { it.getJSONObject("parts").put("digest", "x") },
            { it.put("versionKey", "file:${it.getString("fileId")}") },
            { it.put("allowedModes", JSONArray(listOf("auto", "direct"))) },
            { it.put("partsId", "not-an-id") },
        )) {
            val raw = obj("versions-parts")
            change(raw.getJSONArray("versions").getJSONObject(0))
            val list = MediaVersionList.read(raw)
            assertEquals(SessionCheck.PARTS_UNSUPPORTED_CLIENT, SessionCheck.requestProblem(request(list)))
        }
    }

    @Test fun echoMustBeExactlyThisJoinedEpisode() {
        val session = obj("session-parts")
        assertNull(SessionCheck.echoProblem(request(), PlaybackSession.read(session)))
        for (change in listOf<(JSONObject) -> Unit>(
            { it.remove("partsId") },
            { it.put("sourceKind", "file") },
            { it.put("timeline", "episode-relative") },
            { it.remove("progressGrant") },
            { it.put("versionKey", "file:x") },
            { it.getJSONObject("parts").put("contract", 2) },
            { it.getJSONObject("parts").put("count", 3) },
            { it.getJSONObject("parts").put("digest", "0".repeat(32)) },
            { it.getJSONObject("parts").getJSONArray("members").getJSONObject(1).put("start", 2.5) },
            { it.getJSONObject("parts").getJSONArray("members").remove(1) },
            { it.put("duration", 7.0) },
            { it.put("allowedModes", JSONArray(listOf("auto", "direct"))) },
        )) {
            val forged = JSONObject(session.toString())
            change(forged)
            assertEquals(SessionCheck.PARTS_REFUSED, SessionCheck.echoProblem(request(), PlaybackSession.read(forged)))
        }
    }

    @Test fun anOrdinaryVersionNeverAcceptsAJoinedSession() {
        val film = MediaVersionList.read(JSONObject(sample("versions-film")))
        val r = VodRequest(film.titleId, null, film.preferred()!!, false, null, null, 0.0, null, "all")
        val s = JSONObject(sample("session-parts")).put("fileId", film.preferred()!!.fileId)
        assertEquals(SessionCheck.PARTS_REFUSED, SessionCheck.echoProblem(r, PlaybackSession.read(s)))
    }
}
