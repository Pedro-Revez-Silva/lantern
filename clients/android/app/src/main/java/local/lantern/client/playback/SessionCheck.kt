package local.lantern.client.playback

import local.lantern.client.model.MediaVersion
import local.lantern.client.model.PlaybackSession
import local.lantern.client.model.exactIntOrNull
import org.json.JSONObject

/** One explicit movie/episode playback request: exactly what is sent and what must be echoed. */
data class VodRequest(
    val titleId: String,
    val episodeId: String?,
    val version: MediaVersion,
    val direct: Boolean,
    val audioTrack: Int?,
    val cap: Int?,
    val startTime: Double,
    val burnInTrack: Int?,
    val burnInMode: String,
) {
    init {
        require(burnInMode == "all" || burnInMode == "forced-only")
    }

    /** `POST media-versions/:titleId/playback` body (`mediaVersionPlaybackSchema`, strict). */
    fun body(): JSONObject = JSONObject().apply {
        put("episodeId", episodeId ?: JSONObject.NULL)
        put("fileId", version.fileId)
        put("mode", if (direct) "direct" else "auto")
        if (audioTrack != null) put("audioTrack", audioTrack)
        put("cap", cap ?: JSONObject.NULL)
        put("startTime", startTime)
        // `burnInRequest`: All omits the mode so strict older servers still accept it.
        if (burnInTrack != null) {
            put("burnInSubtitleTrack", burnInTrack)
            if (burnInMode == "forced-only") put("burnInSubtitleMode", burnInMode)
        }
        if (version.segmentId != null) put("segmentId", version.segmentId)
        // A joined episode always names itself and its contract (docs/episode-parts.md).
        if (version.isParts) {
            put("partsId", version.partsId ?: JSONObject.NULL)
            put("partsContract", SessionCheck.PARTS_CONTRACT)
        }
    }
}

object SessionCheck {
    const val SEGMENT_MODE_REASON =
        "Reviewed episode ranges play in Auto only: Original and Remux would expose the whole combined file."
    const val BURN_IN_MODE_NOTICE = "Turn off burned-in captions to use Original or Remux."
    const val BURN_IN_FORCED_UNCONFIRMED = "This server did not confirm Forced captions only, so nothing was opened."
    const val BURN_IN_DISPLAY_MISMATCH =
        "The server opened a different caption display than the one chosen, so nothing was opened."
    const val BURN_IN_UNSUPPORTED = "This server cannot burn these captions into the video."
    const val PARTS_CONTRACT = 1
    const val PARTS_MODE_REASON =
        "This episode is joined from separate files and plays in Auto only: Original and Remux would open just one file."
    const val PARTS_UNSUPPORTED_CLIENT =
        "This episode is joined from separate files, which this server or app version cannot play as one episode."
    const val PARTS_REFUSED = "The server did not open this exact joined episode. Reopen playback."
    private val PARTS_ID = Regex("^[a-f0-9]{32}$")
    private val PARTS_DIGEST = Regex("^[a-f0-9]{8,64}$")
    private val GRANT = Regex("^[a-f0-9]{48}$")

    /** `partsOfferProblem`: an omitted, unknown or malformed offer is never a whole file. */
    fun partsOfferProblem(v: MediaVersion): String? {
        val id = v.partsId
        val count = v.partsCount
        if (v.sourceKind != "parts" || id == null || !PARTS_ID.matches(id) || v.versionKey != "parts:$id" ||
            v.partsContract != PARTS_CONTRACT || count == null || count < 2 || count > 8 ||
            v.partsDigest == null || !PARTS_DIGEST.matches(v.partsDigest) || v.allowedModes != listOf("auto")
        ) return PARTS_UNSUPPORTED_CLIENT
        return null
    }

    /** `partsEchoProblem`: exactly the requested joined episode, or exactly not one. */
    fun partsEchoProblem(r: VodRequest, s: PlaybackSession): String? {
        val parts = s.parts
        if (!r.version.isParts)
            return if (s.partsId == null && s.sourceKind != "parts" && s.timeline != "episode-parts" && parts == null) null else PARTS_REFUSED
        val modes = s.raw.optJSONArray("allowedModes")
        if (s.sourceKind != "parts" || s.partsId != r.version.partsId || s.versionKey != r.version.versionKey ||
            s.timeline != "episode-parts" || s.mode != "adaptive" || s.startTime != 0.0 ||
            modes == null || modes.length() != 1 || modes.opt(0) != "auto" ||
            !s.duration.isFinite() || s.duration <= 0 || s.progressGrant == null || !GRANT.matches(s.progressGrant) ||
            parts == null || parts.exactIntOrNull("contract") != PARTS_CONTRACT ||
            parts.exactIntOrNull("count") != r.version.partsCount || parts.opt("digest") != r.version.partsDigest
        ) return PARTS_REFUSED
        val members = parts.optJSONArray("members") ?: return PARTS_REFUSED
        if (members.length() != r.version.partsCount) return PARTS_REFUSED
        var at = 0.0
        for (i in 0 until members.length()) {
            val m = members.optJSONObject(i) ?: return PARTS_REFUSED
            val start = (m.opt("start") as? Number)?.toDouble() ?: return PARTS_REFUSED
            val length = (m.opt("duration") as? Number)?.toDouble() ?: return PARTS_REFUSED
            if (m.exactIntOrNull("ordinal") != i + 1 || !start.isFinite() || !length.isFinite() || length <= 0 ||
                kotlin.math.abs(start - at) > 0.001
            ) return PARTS_REFUSED
            at = start + length
        }
        return if (kotlin.math.abs(at - s.duration) > 0.001) PARTS_REFUSED else null
    }

    /** Refusals before anything is sent. */
    fun requestProblem(r: VodRequest): String? {
        if (r.version.isParts) {
            partsOfferProblem(r.version)?.let { return it }
            if (r.direct) return PARTS_MODE_REASON
        }
        if (r.version.isRange && r.direct) return SEGMENT_MODE_REASON
        if (r.burnInTrack != null && r.direct) return BURN_IN_MODE_NOTICE
        if (r.direct && r.audioTrack != null) return "Original plays the file’s own audio. Choose Auto to pick an audio track."
        if (r.direct && "direct" !in r.version.allowedModes) return SEGMENT_MODE_REASON
        return null
    }

    /**
     * Verifies the server opened exactly the requested file/range/mode/audio/
     * captions/cap before any media is attached. Returns viewer text or null.
     */
    fun echoProblem(r: VodRequest, s: PlaybackSession): String? {
        if (s.fileId != r.version.fileId) return "The server opened a different file. Reopen playback."
        val expectedMode = if (r.direct) "direct" else "adaptive"
        if (s.mode != expectedMode) return "The server opened a different playback mode. Reopen playback."
        if (s.burnInSubtitleTrack != r.burnInTrack) return if (r.burnInTrack != null) BURN_IN_UNSUPPORTED else BURN_IN_DISPLAY_MISMATCH
        burnInModeProblem(r.burnInTrack, r.burnInMode, s)?.let { return it }
        if (r.audioTrack != null && s.selectedAudio != r.audioTrack)
            return "The server opened a different audio track. Reopen playback."
        if (r.version.isRange) {
            val offset = s.mediaTimeOffset
            val echoed = s.segmentId == r.version.segmentId && s.versionKey == r.version.versionKey &&
                s.timeline == "episode-relative" && s.mode == "adaptive" && s.startTime == 0.0 &&
                offset != null && offset >= 0 && offset <= 0.1 && s.duration > 0
            if (!echoed) return "The server did not open this exact episode range. Reopen playback."
            if (s.progressGrant == null || !Regex("^[a-f0-9]{48}$").matches(s.progressGrant))
                return "The server did not open this exact episode range. Reopen playback."
        } else if (s.segmentId != null) return "The server did not open this exact version. Reopen playback."
        partsEchoProblem(r, s)?.let { return it }
        if (!r.direct && s.startTime != 0.0) return "The server opened playback at an unexpected point. Reopen playback."
        if (!r.direct && r.cap != null) {
            val levels = s.raw.optJSONArray("levels")
            if (levels == null || levels.length() == 0) return "The server opened no quality within your cap. Reopen playback."
            for (i in 0 until levels.length()) if (levels.getJSONObject(i).optInt("height", Int.MAX_VALUE) > r.cap)
                return "The server opened a quality above your cap. Reopen playback."
        }
        if (!s.duration.isFinite() || s.duration <= 0) return "The server opened playback without a duration. Reopen playback."
        if (!s.url.startsWith("/api/playback/${s.id}/")) return "The server opened an unexpected media address. Reopen playback."
        return null
    }

    /** `burnInModeProblem`: an older server omits the mode and can only draw All. */
    fun burnInModeProblem(track: Int?, mode: String, s: PlaybackSession): String? {
        val echoed = if (s.burnInModeKey) s.burnInSubtitleMode else null
        if (track == null) return if (echoed == null) null else BURN_IN_DISPLAY_MISMATCH
        if (mode == "forced-only") return if (echoed == "forced-only") null else BURN_IN_FORCED_UNCONFIRMED
        return if (!s.burnInModeKey || echoed == "all") null else BURN_IN_DISPLAY_MISMATCH
    }
}

/** One bitmap caption entry: a burn-in choice ([mode] set) or an unavailable track ([reason]). */
data class BurnInChoice(val label: String, val track: Int, val mode: String?, val selected: Boolean, val reason: String?)

/**
 * Caption-menu entries for embedded bitmap tracks, from the session's exact
 * server capability for this whole file or reviewed range: never assumed from
 * the version kind. An older server's refusal stays an unavailable entry.
 */
object BurnInMenu {
    fun choices(s: PlaybackSession, burnIn: Int?, burnInMode: String): List<BurnInChoice> =
        s.subtitles.filter { !it.supported && it.burnInAvailable != null }.flatMap { t ->
            val label = t.label.ifEmpty { t.language.ifEmpty { "Track ${t.index}" } }
            // `bitmapFormatTag` (web/Samsung): DVD and DVB tracks name their format unless the label does.
            val name = when {
                t.codec == "dvd_subtitle" && !label.contains("dvd", ignoreCase = true) -> "$label · DVD"
                t.codec == "dvb_subtitle" && !label.contains("dvb", ignoreCase = true) -> "$label · DVB"
                else -> label
            }
            if (t.burnInAvailable == true) listOf(
                BurnInChoice("$name · burned in · all captions", t.index, "all", burnIn == t.index && burnInMode == "all", null),
                BurnInChoice("$name · burned in · forced captions only", t.index, "forced-only", burnIn == t.index && burnInMode == "forced-only", null),
            ) else listOf(BurnInChoice("$name · unavailable", t.index, null, false, t.burnInReason ?: "This caption track cannot be shown."))
        }
}
