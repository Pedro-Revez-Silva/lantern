package local.lantern.client

import local.lantern.client.model.MediaVersionList
import local.lantern.client.model.PlaybackSession
import local.lantern.client.playback.SessionCheck
import local.lantern.client.playback.VodRequest
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Real production replies, with only the integer under test changed. */
class PartsExactNumbersTest {
    private fun versions() = MediaVersionList.read(JSONObject(sample("versions-parts")))
    private fun request() = versions().let {
        VodRequest(it.titleId, it.episodeId, it.preferred()!!, false, null, null, 0.0, null, "all")
    }

    @Test fun offersRequireExactProtocolAndCount() {
        assertNull(SessionCheck.partsOfferProblem(versions().preferred()!!))
        for (field in listOf("contract", "count")) {
            val expected = if (field == "contract") 1 else 2
            for (value in listOf<Any>(expected + 0.5, 4294967296L + expected, -1, "$expected", JSONObject.NULL)) {
                val raw = JSONObject(sample("versions-parts"))
                raw.getJSONArray("versions").getJSONObject(0).getJSONObject("parts").put(field, value)
                assertEquals("$field=$value", SessionCheck.PARTS_UNSUPPORTED_CLIENT,
                    SessionCheck.partsOfferProblem(MediaVersionList.read(raw).preferred()!!))
            }
        }
    }

    @Test fun echoesRequireExactProtocolCountAndEveryOrdinal() {
        val good = JSONObject(sample("session-parts"))
        assertNull(SessionCheck.echoProblem(request(), PlaybackSession.read(good)))
        for (field in listOf("contract", "count", "ordinal")) {
            val members = good.getJSONObject("parts").getJSONArray("members").length()
            for (index in 0 until (if (field == "ordinal") members else 1)) {
                val expected = if (field == "count") 2 else if (field == "ordinal") index + 1 else 1
                for (value in listOf<Any>(expected + 0.5, 4294967296L + expected, -1, "$expected", JSONObject.NULL)) {
                    val raw = JSONObject(good.toString())
                    val parts = raw.getJSONObject("parts")
                    if (field == "ordinal") parts.getJSONArray("members").getJSONObject(index).put(field, value)
                    else parts.put(field, value)
                    assertEquals("$field[$index]=$value", SessionCheck.PARTS_REFUSED,
                        SessionCheck.echoProblem(request(), PlaybackSession.read(raw)))
                }
            }
        }
    }
}
