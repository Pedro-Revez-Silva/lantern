package local.lantern.client

import local.lantern.client.model.Recording
import local.lantern.client.model.RecordingViewer
import local.lantern.client.net.NetworkException
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.fail
import org.junit.Test

/** Receipt shape of src/lib/recording-viewers.ts / src/server/recording-viewers.ts `dto`. */
class RecordingViewerTest {
    private val recording = "a".repeat(32)
    private val profile = "b".repeat(32)
    private val id = "c".repeat(32)
    private fun receipt() = JSONObject()
        .put("protocol", 1).put("id", id).put("recordingId", recording).put("profileId", profile)
        .put("expiresAt", 1_800_000_000_000).put("heartbeatSeconds", 15)
        .put("masterUrl", "/api/recordings/$recording/master.m3u8?profile=$profile&viewer=$id")

    @Test fun acceptsTheExactReceipt() {
        val viewer = RecordingViewer.read(receipt(), recording, profile)
        assertEquals(id, viewer.id)
        assertEquals("/api/recordings/$recording/master.m3u8?profile=$profile&viewer=$id", viewer.masterUrl)
        assertEquals(id, RecordingViewer.read(receipt(), recording, profile, expectedId = id).id)
    }

    @Test fun refusesAnythingElse() {
        val bad = listOf<(JSONObject) -> Unit>(
            { it.put("protocol", 2) },
            { it.remove("protocol") },
            { it.put("heartbeatSeconds", 30) },
            { it.put("id", "short") },
            { it.put("recordingId", "d".repeat(32)) },
            { it.put("profileId", "e".repeat(32)) },
            { it.remove("expiresAt") },
            { it.put("masterUrl", "https://elsewhere.example/api/recordings/$recording/master.m3u8?profile=$profile&viewer=$id") },
            { it.put("masterUrl", "/api/recordings/$recording/master.m3u8?profile=$profile") },
            { it.put("masterUrl", "/api/recordings/$recording/master.m3u8?profile=${"e".repeat(32)}&viewer=$id") },
        )
        for (mutate in bad) {
            try {
                RecordingViewer.read(receipt().also(mutate), recording, profile); fail(mutate.toString())
            } catch (_: NetworkException) {
            }
        }
        try {
            RecordingViewer.read(receipt(), recording, profile, expectedId = "f".repeat(32)); fail()
        } catch (_: NetworkException) {
        }
    }

    @Test fun protocolAdvertisementIsOptional() {
        val base = JSONObject().put("id", recording).put("title", "T").put("startsAt", 1).put("endsAt", 2)
            .put("state", "complete").put("available", true)
        assertNull(Recording.read(base).viewerProtocol)
        assertEquals(1, Recording.read(JSONObject(base.toString()).put("viewerProtocol", 1)).viewerProtocol)
        assertEquals("unknown advertised protocol is never treated as legacy", 2, Recording.read(JSONObject(base.toString()).put("viewerProtocol", 2)).viewerProtocol)
    }

    @Test fun explicitNullFractionAndOverflowNeverBecomeLegacyOrProtocolOne() {
        val base = JSONObject().put("id", recording).put("title", "T").put("startsAt", 1).put("endsAt", 2)
            .put("state", "complete").put("available", true)
        for (value in listOf(JSONObject.NULL, 1.5, 4_294_967_297L, -4_294_967_295L, "1", true)) {
            val actual = Recording.read(JSONObject(base.toString()).put("viewerProtocol", value)).viewerProtocol
            if (actual == null || actual == 1) fail("Malformed advertisement was accepted: $value")
        }
        assertEquals(1, Recording.read(JSONObject(base.toString()).put("viewerProtocol", 1.0)).viewerProtocol)
    }

    @Test fun malformedReceiptNumbersAreNeverRoundedOrWrapped() {
        val bad = listOf(
            "protocol" to 1.5,
            "protocol" to 4_294_967_297L,
            "heartbeatSeconds" to 15.9,
            "heartbeatSeconds" to 4_294_967_311L,
            "expiresAt" to 0,
            "expiresAt" to -1,
            "expiresAt" to "1800000000000",
        )
        for ((key, value) in bad) {
            try {
                RecordingViewer.read(receipt().put(key, value), recording, profile)
                fail("Malformed receipt was accepted: $key=$value")
            } catch (_: NetworkException) { }
        }
        // The shared checker accepts finite positive server-clock values; it
        // never compares them with this device's clock or truncates them.
        assertEquals(0.5, RecordingViewer.read(receipt().put("expiresAt", 0.5), recording, profile).expiresAt.toDouble(), 0.0)
    }
}
