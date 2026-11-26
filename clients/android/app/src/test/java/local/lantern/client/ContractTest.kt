package local.lantern.client

import local.lantern.client.model.Bootstrap
import local.lantern.client.model.MediaVersionList
import local.lantern.client.model.PlaybackSession
import local.lantern.client.model.Title
import local.lantern.client.net.NetworkException
import local.lantern.client.playback.BurnInMenu
import local.lantern.client.playback.Capabilities
import local.lantern.client.playback.SessionCheck
import local.lantern.client.playback.VodRequest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** Replies recorded from the production handler by fixtures/contract-samples.mts. */
fun sample(name: String): String =
    ContractTest::class.java.getResource("/contract/$name.json")!!.readText()

class ContractTest {
    private fun obj(name: String) = JSONObject(sample(name))

    private val filmVersions get() = MediaVersionList.read(obj("versions-film"))
    private val rangeVersions get() = MediaVersionList.read(obj("versions-range"))

    private fun request(
        versions: MediaVersionList = filmVersions,
        direct: Boolean = false,
        audio: Int? = null,
        cap: Int? = null,
        burn: Int? = null,
        mode: String = "all",
        episode: String? = null,
    ) = VodRequest(versions.titleId, episode, versions.preferred()!!, direct, audio, cap, 3.0, burn, mode)

    @Test fun readsRealServerDtos() {
        val boot = Bootstrap.read(obj("bootstrap"))
        assertTrue(boot.profiles.isNotEmpty())
        val series = Title.read(obj("title-series"))
        assertTrue(series.isSeries)
        assertTrue(series.episodes.any { it.playable?.segmentId != null })
        assertTrue(series.episodes.any { !it.isPlayable })
        assertTrue(Title.readList(JSONArray(sample("catalogue"))).isNotEmpty())
        val range = rangeVersions.preferred()!!
        assertTrue(range.isRange)
        assertEquals(listOf("auto"), range.allowedModes)
    }

    @Test fun oneUnreadableEntryMakesTheWholeListUnreadable() {
        val list = JSONArray(sample("catalogue"))
        list.put(JSONObject().put("id", "x").put("name", "Broken").put("kind", "podcast").put("year", 1))
        try {
            Title.readList(list); fail()
        } catch (_: NetworkException) {
        }
    }

    @Test fun strictRequestBodies() {
        val body = request(audio = 1, cap = 720).body()
        assertEquals(setOf("episodeId", "fileId", "mode", "audioTrack", "cap", "startTime"), body.keys().asSequence().toSet())
        assertEquals(JSONObject.NULL, body.get("episodeId"))
        val all = request(burn = 3).body()
        assertTrue(all.has("burnInSubtitleTrack"))
        assertFalse("All omits the mode for older strict servers", all.has("burnInSubtitleMode"))
        assertEquals("forced-only", request(burn = 3, mode = "forced-only").body().getString("burnInSubtitleMode"))
        val range = request(rangeVersions, episode = "show-e1").body()
        assertEquals(rangeVersions.preferred()!!.segmentId, range.getString("segmentId"))
    }

    @Test fun requestRefusalsBeforeSending() {
        assertEquals(SessionCheck.SEGMENT_MODE_REASON, SessionCheck.requestProblem(request(rangeVersions, direct = true)))
        // A reviewed range sends a chosen PGS track; only the server decides (docs/range-pgs-captions.md).
        assertNull(SessionCheck.requestProblem(request(rangeVersions, burn = 3)))
        assertNull(SessionCheck.requestProblem(request(rangeVersions, burn = 3, mode = "forced-only")))
        assertEquals(SessionCheck.SEGMENT_MODE_REASON, SessionCheck.requestProblem(request(rangeVersions, direct = true, burn = 3)))
        assertEquals(SessionCheck.BURN_IN_MODE_NOTICE, SessionCheck.requestProblem(request(direct = true, burn = 3)))
        assertNull(SessionCheck.requestProblem(request()))
    }

    @Test fun realSessionsPassTheirOwnEcho() {
        assertNull(SessionCheck.echoProblem(request(), PlaybackSession.read(obj("session-offered"))))
        assertNull(SessionCheck.echoProblem(request(cap = 240, audio = 1), PlaybackSession.read(obj("session-capped-audio"))))
        assertNull(SessionCheck.echoProblem(request(direct = true), PlaybackSession.read(obj("session-direct"))))
        val pgs = PlaybackSession.read(obj("session-burn-forced"))
        val pgsVersion = MediaVersionList.read(JSONObject(sample("versions-film")).put("titleId", "pgs").also {
            it.getJSONArray("versions").getJSONObject(0).put("fileId", "pgs-a").put("versionKey", "file:pgs-a")
        })
        assertNull(SessionCheck.echoProblem(request(pgsVersion, burn = pgs.burnInSubtitleTrack, mode = "forced-only"), pgs))
        assertNull(SessionCheck.echoProblem(request(rangeVersions, episode = "show-e2").copy(version = rangeVersions.versions.first()).let {
            // Range sample opened show-e2; use its own version identity.
            val range = PlaybackSession.read(obj("session-range"))
            it.copy(version = it.version.copy(fileId = range.fileId, segmentId = range.segmentId, versionKey = range.versionKey!!))
        }, PlaybackSession.read(obj("session-range"))))
    }

    @Test fun mismatchedEchoesAreRefused() {
        val offered = obj("session-offered")
        fun check(mutate: (JSONObject) -> Unit, r: VodRequest = request()): String? {
            val copy = JSONObject(offered.toString()).also(mutate)
            return SessionCheck.echoProblem(r, PlaybackSession.read(copy))
        }
        assertNotNull(check({ it.put("fileId", "film-b") }))
        assertNotNull(check({ it.put("mode", "direct") }))
        assertNotNull(check({ it.put("startTime", 4) }))
        assertNotNull(check({ it.put("selectedAudio", 2) }, request(audio = 1)))
        assertEquals(SessionCheck.BURN_IN_UNSUPPORTED, check({ it.put("burnInSubtitleTrack", JSONObject.NULL) }, request(burn = 3)))
        assertEquals(SessionCheck.BURN_IN_FORCED_UNCONFIRMED, check({ it.put("burnInSubtitleTrack", 3).remove("burnInSubtitleMode") }, request(burn = 3, mode = "forced-only")))
        assertEquals(SessionCheck.BURN_IN_FORCED_UNCONFIRMED, check({ it.put("burnInSubtitleTrack", 3).put("burnInSubtitleMode", "all") }, request(burn = 3, mode = "forced-only")))
        assertNull("older server omitting the mode can draw All", check({ it.put("burnInSubtitleTrack", 3).remove("burnInSubtitleMode") }, request(burn = 3)))
        assertNotNull(check({ it.put("segmentId", "a".repeat(32)) }))
        assertNotNull("levels above the cap", check({ }, request(cap = 144)))
        assertNotNull(check({ it.put("url", "https://elsewhere.example/master.m3u8") }))
    }

    @Test fun rangeEchoRequiresClockGrantAndIdentity() {
        val range = obj("session-range")
        val base = request(rangeVersions, episode = "show-e2").let {
            val s = PlaybackSession.read(range)
            it.copy(version = it.version.copy(fileId = s.fileId, segmentId = s.segmentId, versionKey = s.versionKey!!))
        }
        assertNull(SessionCheck.echoProblem(base, PlaybackSession.read(range)))
        for (mutate in listOf<(JSONObject) -> Unit>(
            { it.remove("progressGrant") },
            { it.put("timeline", "source") },
            { it.put("mediaTimeOffset", 0.5) },
            { it.remove("mediaTimeOffset") },
            { it.put("segmentId", "b".repeat(32)) },
            { it.put("versionKey", "file:x") },
        )) assertNotNull(SessionCheck.echoProblem(base, PlaybackSession.read(JSONObject(range.toString()).also(mutate))))
    }

    @Test fun realNegotiatedAnswerMatchesOurDecision() {
        val offered = obj("session-offered")
        val evidence = Capabilities.notChecked(offered.getJSONObject("capabilities"))
        assertEquals(JSONObject(sample("evidence-not-checked")).toString().let { JSONObject(it) }.let { expected ->
            local.lantern.client.playback.Json.same(expected, evidence.toJson())
        }, true)
        assertNull(Capabilities.negotiatedProblem(offered, evidence, obj("session-negotiated")))
        assertTrue(Capabilities.notice(obj("session-negotiated").getJSONObject("capabilities")).startsWith("Device decoding was not checked"))
    }

    @Test fun tamperedNegotiationIsRefused() {
        val offered = obj("session-offered")
        val evidence = Capabilities.notChecked(offered.getJSONObject("capabilities"))
        val answer = obj("session-negotiated")
        fun tampered(mutate: (JSONObject) -> Unit) =
            Capabilities.negotiatedProblem(offered, evidence, JSONObject(answer.toString()).also(mutate))
        assertEquals("url", tampered { it.put("url", "/api/playback/x/master.m3u8") })
        assertEquals("selectedAudio", tampered { it.put("selectedAudio", 2) })
        assertEquals("capabilities", tampered { it.getJSONObject("capabilities").getJSONArray("levels").getJSONObject(0).put("bitrate", 1) })
        assertEquals("decision", tampered { it.getJSONObject("capabilities").getJSONObject("decision").put("state", "unchanged") })
        assertEquals("levels", tampered { it.getJSONArray("levels").remove(0) })
        // Early contract-v1 servers without `unchecked` still verify.
        assertNull(tampered { it.getJSONObject("capabilities").getJSONObject("decision").remove("unchecked") })
    }

    @Test fun decisionPortMatchesSharedRules() {
        val offer = obj("session-offered").getJSONObject("capabilities")
        val levels = Capabilities.levels(offer)
        val ids = levels.map { it.id }
        fun ev(source: String, vararg obs: Triple<String, String, Boolean?>) =
            Capabilities.Evidence(source, null, ids.map { id -> obs.firstOrNull { it.first == id }?.let { Capabilities.Observation(id, it.second, it.third) } ?: Capabilities.Observation(id, "unknown", null) })
        val top = ids.last()
        val bounded = Capabilities.decideAuto(levels, ev("media-capabilities", Triple(top, "unsupported", null))) as Capabilities.Outcome.Allowed
        assertEquals("bounded", bounded.decision.state)
        assertFalse(top in bounded.decision.allowed)
        val refused = Capabilities.decideAuto(levels, ev("media-capabilities", *ids.map { Triple(it, "unsupported", null) }.toTypedArray()))
        assertTrue(refused is Capabilities.Outcome.Refused)
        val unknown = Capabilities.decideAuto(levels, Capabilities.notChecked(offer)) as Capabilities.Outcome.Allowed
        assertEquals("unknown", unknown.decision.state)
        assertEquals(ids, unknown.decision.allowed)
        assertEquals(ids, unknown.decision.unchecked)
    }

    @Test fun offerValidation() {
        val offer = obj("session-offered").getJSONObject("capabilities")
        assertTrue(Capabilities.isAdaptiveOffer(offer))
        assertFalse(Capabilities.isAdaptiveOffer(JSONObject(offer.toString()).put("contract", "x")))
        assertFalse(Capabilities.isAdaptiveOffer(JSONObject(offer.toString()).also { it.getJSONArray("levels").getJSONObject(0).put("videoCodec", "hvc1.1") }))
        assertFalse(Capabilities.isAdaptiveOffer(obj("session-direct").getJSONObject("capabilities")))
    }

    // ------------------------------------------------ PGS on reviewed ranges

    private val rangePgsVersions get() = MediaVersionList.read(obj("range-pgs-versions"))
    private fun rangePgs(burn: Int?, mode: String = "all", audio: Int? = null) =
        request(rangePgsVersions, episode = "show-e1", burn = burn, mode = mode, audio = audio)

    @Test fun rangeBurnRequestsCarryTheRangeTrackAndMode() {
        val all = rangePgs(3).body()
        assertEquals(rangePgsVersions.preferred()!!.segmentId, all.getString("segmentId"))
        assertEquals(3, all.getInt("burnInSubtitleTrack"))
        assertFalse(all.has("burnInSubtitleMode"))
        assertEquals("forced-only", rangePgs(3, "forced-only").body().getString("burnInSubtitleMode"))
        assertEquals("auto", all.getString("mode"))
    }

    @Test fun realRangeBurnSessionsPassOnlyTheirOwnEcho() {
        val all = PlaybackSession.read(obj("range-pgs-all"))
        val forced = PlaybackSession.read(obj("range-pgs-forced"))
        assertNull(SessionCheck.echoProblem(rangePgs(3), all))
        assertNull(SessionCheck.echoProblem(rangePgs(3), PlaybackSession.read(obj("range-pgs-all-owned"))))
        assertNull(SessionCheck.echoProblem(rangePgs(3, "forced-only"), forced))
        // A different choice never accepts this reply.
        assertEquals(SessionCheck.BURN_IN_FORCED_UNCONFIRMED, SessionCheck.echoProblem(rangePgs(3, "forced-only"), all))
        assertEquals(SessionCheck.BURN_IN_DISPLAY_MISMATCH, SessionCheck.echoProblem(rangePgs(3), forced))
        assertEquals(SessionCheck.BURN_IN_UNSUPPORTED, SessionCheck.echoProblem(rangePgs(4), all))
        assertEquals(SessionCheck.BURN_IN_DISPLAY_MISMATCH, SessionCheck.echoProblem(rangePgs(null), all))
        val raw = obj("range-pgs-forced")
        fun echo(mutate: (JSONObject) -> Unit, r: VodRequest = rangePgs(3, "forced-only")) =
            SessionCheck.echoProblem(r, PlaybackSession.read(JSONObject(raw.toString()).also(mutate)))
        // An older server ignoring the track, or omitting the mode, never plays captionless/All.
        assertEquals(SessionCheck.BURN_IN_UNSUPPORTED, echo({ it.put("burnInSubtitleTrack", JSONObject.NULL) }))
        assertEquals(SessionCheck.BURN_IN_UNSUPPORTED, echo({ it.remove("burnInSubtitleTrack") }))
        assertEquals(SessionCheck.BURN_IN_FORCED_UNCONFIRMED, echo({ it.remove("burnInSubtitleMode") }))
        // The same range, clock and grant are still required with captions.
        for (mutate in listOf<(JSONObject) -> Unit>(
            { it.remove("progressGrant") },
            { it.put("progressGrant", "x") },
            { it.put("timeline", "source") },
            { it.put("segmentId", "b".repeat(32)) },
            { it.put("versionKey", "file:${raw.getString("fileId")}") },
            { it.put("fileId", "other") },
            { it.put("mode", "direct") },
        )) assertNotNull(echo(mutate))
    }

    @Test fun rangeCaptionMenuOffersExactlyTheServerCapability() {
        val offer = PlaybackSession.read(obj("range-pgs-offer"))
        val choices = BurnInMenu.choices(offer, null, "all")
        assertEquals(listOf(3, 3, 4, 4), choices.map { it.track })
        assertEquals(listOf("all", "forced-only", "all", "forced-only"), choices.map { it.mode })
        assertTrue(choices.none { it.selected || it.reason != null })
        // The open session's own choice is the checked entry.
        val burning = BurnInMenu.choices(PlaybackSession.read(obj("range-pgs-forced")), 3, "forced-only")
        assertEquals(listOf(false, true, false, false), burning.map { it.selected })
        // An older server's range refusal stays visible as unavailable, with its own reason.
        val older = JSONObject(obj("range-pgs-offer").toString()).also { o ->
            val tracks = o.getJSONArray("subtitles")
            for (i in 0 until tracks.length())
                tracks.getJSONObject(i).put("burnIn", JSONObject().put("available", false).put("reason", "Not on this server."))
        }
        val refused = BurnInMenu.choices(PlaybackSession.read(older), null, "all")
        assertEquals(listOf(null, null), refused.map { it.mode })
        assertEquals(listOf("Not on this server.", "Not on this server."), refused.map { it.reason })
        // The real empty-forced refusal is viewer text with an explicit way back.
        val empty = obj("range-pgs-refused-forced-empty")
        assertEquals(409, empty.getInt("status"))
        val reason = empty.getJSONObject("body").getString("error")
        assertTrue(reason.contains("Choose All captions or turn captions off"))
        assertFalse(Regex("stream|index|/api/|segment", RegexOption.IGNORE_CASE).containsMatchIn(reason))
    }
}
