package local.lantern.client.model

import local.lantern.client.net.NetworkException
import org.json.JSONArray
import org.json.JSONObject

/**
 * Readers for the existing Lantern DTOs (src/lib/types.ts,
 * src/lib/media-versions.ts). Required fields are type-checked: an unreadable
 * reply is an error, never a shorter list or an invented default. Optional
 * fields that older servers omit stay null.
 */
internal fun unreadable(): Nothing = throw NetworkException("Lantern sent a reply this app cannot read.")

internal fun JSONObject.str(key: String): String = (opt(key) as? String) ?: unreadable()
internal fun JSONObject.strOrNull(key: String): String? = opt(key) as? String
internal fun JSONObject.num(key: String): Double = (opt(key) as? Number)?.toDouble()?.takeIf { it.isFinite() } ?: unreadable()
internal fun JSONObject.numOrNull(key: String): Double? = (opt(key) as? Number)?.toDouble()?.takeIf { it.isFinite() }
internal fun JSONObject.int(key: String): Int = (opt(key) as? Number)?.toInt() ?: unreadable()
internal fun JSONObject.intOrNull(key: String): Int? = (opt(key) as? Number)?.toInt()
/** Protocol integers must not round fractions or wrap a wider JSON number. */
internal fun JSONObject.exactIntOrNull(key: String): Int? = numOrNull(key)?.takeIf {
    it >= Int.MIN_VALUE.toDouble() && it <= Int.MAX_VALUE.toDouble() && it % 1.0 == 0.0
}?.toInt()
internal fun JSONObject.bool(key: String): Boolean = (opt(key) as? Boolean) ?: unreadable()
internal fun JSONObject.boolOr(key: String, default: Boolean): Boolean = (opt(key) as? Boolean) ?: default
internal fun JSONObject.arr(key: String): JSONArray = (opt(key) as? JSONArray) ?: unreadable()
internal fun JSONObject.objOrNull(key: String): JSONObject? = opt(key) as? JSONObject
internal inline fun <T> JSONArray.mapObjects(read: (JSONObject) -> T): List<T> =
    (0 until length()).map { read(opt(it) as? JSONObject ?: unreadable()) }

data class Profile(
    val id: String,
    val accountId: String,
    val accountName: String,
    val name: String,
    val avatar: String,
    val ageLimit: Int?,
    val canRecord: Boolean,
    val locked: Boolean,
    val isManager: Boolean,
) {
    companion object {
        fun read(o: JSONObject) = Profile(
            o.str("id"), o.str("accountId"), o.optString("accountName"), o.str("name"), o.optString("avatar"),
            o.intOrNull("ageLimit"), o.boolOr("canRecord", false), o.bool("locked"), o.boolOr("isManager", false),
        )
    }
}

data class Bootstrap(val profiles: List<Profile>, val activeProfile: Profile?, val recordingsConfigured: Boolean) {
    companion object {
        fun read(o: JSONObject) = Bootstrap(
            o.arr("profiles").mapObjects(Profile::read),
            o.objOrNull("activeProfile")?.let(Profile::read),
            o.boolOr("recordingsConfigured", false),
        )
    }
}

data class Preferences(
    val subtitleLanguage: String,
    val audioLanguage: String,
    val audioRole: String?,
    val qualityCap: Int?,
    /** False when the server reply had no `qualityCap` key (older servers cannot store it). */
    val qualityCapStored: Boolean,
) {
    companion object {
        fun read(o: JSONObject) = Preferences(
            o.optString("subtitleLanguage", "off").ifEmpty { "off" },
            o.optString("audioLanguage", "original").ifEmpty { "original" },
            o.strOrNull("audioRole"),
            o.intOrNull("qualityCap"),
            o.has("qualityCap"),
        )
    }
}

data class SubtitleRef(val id: String, val language: String, val label: String) {
    companion object {
        fun read(o: JSONObject) = SubtitleRef(o.str("id"), o.optString("language"), o.optString("label"))
    }
}

data class Playable(
    val kind: String,
    val fileId: String,
    val segmentId: String?,
    val versionKey: String,
    val duration: Double,
    /** A reviewed joined episode (docs/episode-parts.md): `fileId` is then only its first member. */
    val partsId: String? = null,
) {
    companion object {
        fun read(o: JSONObject?) = o?.let {
            Playable(
                it.str("kind"), it.str("fileId"), it.strOrNull("segmentId"), it.str("versionKey"), it.numOrNull("duration") ?: 0.0,
                it.strOrNull("partsId"),
            )
        }
    }
}

data class Episode(
    val id: String,
    val name: String,
    val season: Int,
    val number: Int,
    val fileId: String?,
    val playable: Playable?,
    val duration: Double,
    val position: Double,
    val completed: Boolean,
) {
    /** A valid whole file or a valid reviewed range; otherwise shown as unavailable. */
    val isPlayable get() = fileId != null || playable != null

    companion object {
        fun read(o: JSONObject) = Episode(
            o.str("id"), o.str("name"), o.int("season"), o.int("number"), o.strOrNull("fileId"),
            Playable.read(o.objOrNull("playable")), o.numOrNull("duration") ?: 0.0, o.numOrNull("position") ?: 0.0,
            o.boolOr("completed", false),
        )
    }
}

data class Season(val number: Int, val name: String, val episodeCount: Int, val loaded: Boolean) {
    companion object {
        fun read(o: JSONObject) = Season(o.int("number"), o.optString("name"), o.optInt("episodeCount"), o.boolOr("loaded", false))
    }
}

data class Title(
    val id: String,
    val name: String,
    val kind: String,
    val year: Int,
    val overview: String,
    val genres: List<String>,
    val ageRating: Int?,
    val duration: Double,
    val poster: String,
    val available: Boolean,
    val fileId: String?,
    val playable: Playable?,
    val resolution: String?,
    val playEpisodeId: String?,
    val playbackAction: String,
    val position: Double,
    val completed: Boolean,
    val sample: Boolean,
    val episodes: List<Episode>,
    val seasons: List<Season>,
    val backdrop: String = "",
    val inList: Boolean = false,
    val progress: Double = 0.0,
    val reason: String? = null,
    val playSeason: Int? = null,
    val requested: Boolean = false,
) {
    val isSeries get() = kind == "series"
    val isPlayable get() = fileId != null || playable != null

    companion object {
        fun read(o: JSONObject): Title {
            val kind = o.str("kind")
            if (kind != "movie" && kind != "series") unreadable()
            val genres = o.optJSONArray("genres")?.let { a -> (0 until a.length()).mapNotNull { a.opt(it) as? String } } ?: emptyList()
            return Title(
                o.str("id"), o.str("name"), kind, o.int("year"), o.optString("overview"), genres, o.intOrNull("ageRating"),
                o.numOrNull("duration") ?: 0.0, o.optString("poster"), o.boolOr("available", false), o.strOrNull("fileId"),
                Playable.read(o.objOrNull("playable")), o.strOrNull("resolution"), o.strOrNull("playEpisodeId"),
                o.optString("playbackAction", "start"), o.numOrNull("position") ?: 0.0, o.boolOr("completed", false),
                o.boolOr("sample", false),
                o.optJSONArray("episodes")?.mapObjects(Episode::read) ?: emptyList(),
                o.optJSONArray("seasons")?.mapObjects(Season::read) ?: emptyList(),
                o.optString("backdrop"), o.boolOr("inList", false), o.numOrNull("progress") ?: 0.0,
                o.strOrNull("reason"), o.intOrNull("playSeason"), o.boolOr("requested", false),
            )
        }

        fun readList(a: JSONArray) = a.mapObjects(::read)
    }
}

data class VersionResume(val position: Double, val duration: Double, val completed: Boolean, val basis: String)

data class MediaVersion(
    val fileId: String,
    val sourceKind: String,
    val segmentId: String?,
    val versionKey: String,
    val allowedModes: List<String>,
    val ordinal: Int,
    val displayName: String,
    val note: String?,
    val isDefault: Boolean,
    val selected: Boolean,
    val duration: Double,
    val resolution: String?,
    val container: String,
    val subtitles: List<SubtitleRef>,
    val resume: VersionResume,
    /** Joined episode offer (docs/episode-parts.md); every field is checked before a start. */
    val partsId: String? = null,
    val partsContract: Int? = null,
    val partsCount: Int? = null,
    val partsDigest: String? = null,
) {
    val isRange get() = segmentId != null
    /** Any sign of a joined episode: such a version never opens as its first member file. */
    val isParts get() = sourceKind == "parts" || partsId != null

    /** Same rule as `versionResumePoint`: a completed item replays, otherwise resume exactly. */
    fun resumePoint(): Double = if (resume.basis == "none" || resume.completed) 0.0 else maxOf(0.0, resume.position)

    fun summary(): String = listOfNotNull(
        displayName,
        if (isRange) "Reviewed episode range" else null,
        if (isParts && partsCount != null) "Joined from $partsCount files" else null,
        resolution,
        if (duration > 0) clock(duration) else null,
        container.ifEmpty { null },
    ).joinToString(" · ")

    companion object {
        fun read(o: JSONObject): MediaVersion {
            val fileId = o.str("fileId")
            val segmentId = o.strOrNull("segmentId")
            val resume = o.objOrNull("resume")
            val parts = o.objOrNull("parts")
            return MediaVersion(
                fileId,
                o.optString("sourceKind", "file").ifEmpty { "file" },
                segmentId,
                o.strOrNull("versionKey") ?: "file:$fileId",
                o.optJSONArray("allowedModes")?.let { a -> (0 until a.length()).mapNotNull { a.opt(it) as? String } }
                    ?: listOf("auto", "direct", "remux"),
                o.optInt("ordinal"),
                o.str("displayName"),
                o.strOrNull("note"),
                o.boolOr("isDefault", false),
                o.boolOr("selected", false),
                o.numOrNull("duration") ?: 0.0,
                o.strOrNull("resolution"),
                o.optString("container"),
                o.optJSONArray("subtitles")?.mapObjects(SubtitleRef::read) ?: emptyList(),
                VersionResume(
                    resume?.numOrNull("position") ?: 0.0, resume?.numOrNull("duration") ?: 0.0,
                    resume?.boolOr("completed", false) ?: false, resume?.optString("basis", "none") ?: "none",
                ),
                o.strOrNull("partsId"),
                parts?.exactIntOrNull("contract"),
                parts?.exactIntOrNull("count"),
                parts?.strOrNull("digest"),
            )
        }
    }
}

data class MediaVersionList(
    val titleId: String,
    val episodeId: String?,
    val itemId: String,
    val versions: List<MediaVersion>,
    val selectedVersionKey: String?,
    val selectedFileId: String?,
    val selectionUnavailable: Boolean,
) {
    /** The version this profile last watched, else the default; never a guess. */
    fun preferred(): MediaVersion? =
        versions.firstOrNull { it.versionKey == selectedVersionKey }
            ?: selectedFileId?.let { id -> versions.firstOrNull { it.fileId == id && it.segmentId == null && !it.isParts } }
            ?: versions.firstOrNull { it.selected }
            ?: versions.firstOrNull { it.isDefault }

    companion object {
        fun read(o: JSONObject) = MediaVersionList(
            o.str("titleId"), o.strOrNull("episodeId"), o.str("itemId"), o.arr("versions").mapObjects(MediaVersion::read),
            o.strOrNull("selectedVersionKey"), o.strOrNull("selectedFileId"), o.boolOr("selectionUnavailable", false),
        )
    }
}

data class TrackInfo(
    val id: String,
    val index: Int,
    val language: String,
    val label: String,
    val role: String,
    val codec: String,
    val supported: Boolean,
    val url: String?,
    val burnInAvailable: Boolean?,
    val burnInReason: String?,
) {
    companion object {
        fun read(o: JSONObject): TrackInfo {
            val burn = o.objOrNull("burnIn")
            return TrackInfo(
                o.optString("id"), o.int("index"), o.optString("language"), o.optString("label"), o.optString("role", "main"),
                o.optString("codec"), o.boolOr("supported", false), o.strOrNull("url"),
                burn?.let { it.opt("available") as? Boolean }, burn?.strOrNull("reason"),
            )
        }
    }
}

data class Sidecar(val id: String, val language: String, val label: String, val url: String)

/** One server playback session; [raw] is kept for exact echo/negotiation checks. */
data class PlaybackSession(
    val raw: JSONObject,
    val id: String,
    val fileId: String,
    val startTime: Double,
    val mode: String,
    val url: String,
    val duration: Double,
    val audio: List<TrackInfo>,
    val selectedAudio: Int?,
    val subtitles: List<TrackInfo>,
    val burnInSubtitleTrack: Int?,
    /** Distinguishes an absent key (older server) from an explicit null. */
    val burnInModeKey: Boolean,
    val burnInSubtitleMode: String?,
    val segmentId: String?,
    val versionKey: String?,
    val timeline: String?,
    val mediaTimeOffset: Double?,
    val sidecars: List<Sidecar>,
    val progressGrant: String?,
    val capabilities: JSONObject?,
) {
    /** Joined-episode echo (docs/episode-parts.md); absent from every other session. */
    val sourceKind: String? get() = raw.strOrNull("sourceKind")
    val partsId: String? get() = raw.strOrNull("partsId")
    val parts: JSONObject? get() = raw.objOrNull("parts")

    companion object {
        private val ID = Regex("^[a-f0-9]{32}$")

        fun read(o: JSONObject): PlaybackSession {
            val id = o.str("id")
            if (!ID.matches(id)) unreadable()
            return PlaybackSession(
                o, id, o.str("fileId"), o.num("startTime"), o.str("mode"), o.str("url"), o.num("duration"),
                o.arr("audio").mapObjects(TrackInfo::read), o.intOrNull("selectedAudio"),
                o.arr("subtitles").mapObjects(TrackInfo::read), o.intOrNull("burnInSubtitleTrack"),
                o.has("burnInSubtitleMode"), o.strOrNull("burnInSubtitleMode"),
                o.strOrNull("segmentId"), o.strOrNull("versionKey"), o.strOrNull("timeline"), o.numOrNull("mediaTimeOffset"),
                o.optJSONArray("sidecars")?.mapObjects { Sidecar(it.str("id"), it.optString("language"), it.optString("label"), it.str("url")) }
                    ?: emptyList(),
                o.strOrNull("progressGrant"), o.objOrNull("capabilities"),
            )
        }
    }
}

data class TvProgramme(val id: String, val title: String, val description: String, val start: String, val end: String?, val restricted: Boolean) {
    companion object {
        fun read(o: JSONObject?) = o?.let {
            TvProgramme(it.optString("id"), it.optString("title"), it.optString("description"), it.optString("start"), it.strOrNull("end"), it.boolOr("restricted", false))
        }
    }
}

data class TvChannel(
    val id: String,
    val name: String,
    val number: Int,
    val group: String,
    val sample: Boolean,
    val available: Boolean,
    val playbackAllowed: Boolean,
    val accessChangeAt: String?,
    val serverTime: String,
    val format: String,
    val now: TvProgramme?,
    val next: TvProgramme?,
    val favorite: Boolean = false,
    val programmes: List<TvProgramme> = emptyList(),
) {
    companion object {
        fun read(o: JSONObject) = TvChannel(
            o.str("id"), o.str("name"), o.optInt("number"), o.optString("group"), o.boolOr("sample", false),
            o.bool("available"), o.bool("playbackAllowed"), o.strOrNull("accessChangeAt"), o.optString("serverTime"),
            o.optString("format"), TvProgramme.read(o.objOrNull("now")), TvProgramme.read(o.objOrNull("next")),
            o.boolOr("favorite", false),
            o.optJSONArray("programmes")?.mapObjects { TvProgramme.read(it) ?: unreadable() } ?: emptyList(),
        )
    }
}

data class TvGuide(
    val channels: List<TvChannel>,
    val groups: List<String>,
    val total: Int,
    val more: Boolean,
    val source: String,
    val warning: String?,
) {
    companion object {
        fun read(o: JSONObject) = TvGuide(
            o.arr("channels").mapObjects(TvChannel::read),
            if (o.has("groups")) o.strictStringList("groups") else emptyList(),
            o.optInt("total"), o.boolOr("more", false), o.optString("source"),
            o.strOrNull("warning"),
        )
    }
}

data class TvPlayback(val id: String, val channelId: String, val streamUrl: String, val leaseSeconds: Int) {
    companion object {
        fun read(o: JSONObject) = TvPlayback(o.str("id"), o.str("channelId"), o.str("streamUrl"), o.optInt("leaseSeconds"))
    }
}

data class Recording(
    val id: String,
    val title: String,
    val description: String,
    val channelName: String,
    val ownerName: String,
    val own: Boolean,
    val restricted: Boolean,
    val startsAt: Long,
    val endsAt: Long,
    val state: String,
    val message: String,
    val duration: Double,
    val position: Double,
    val completed: Boolean,
    val available: Boolean,
    /** Null means the field was absent. Explicit null/malformed values are unsupported. */
    val viewerProtocol: Int?,
) {
    companion object {
        fun read(o: JSONObject) = Recording(
            o.str("id"), o.str("title"), o.optString("description"), o.optString("channelName"), o.optString("ownerName"),
            o.boolOr("own", false), o.boolOr("restricted", false), o.num("startsAt").toLong(), o.num("endsAt").toLong(),
            o.str("state"), o.optString("message"), o.numOrNull("duration") ?: 0.0, o.numOrNull("position") ?: 0.0,
            o.boolOr("completed", false), o.bool("available"),
            if (!o.has("viewerProtocol")) null else o.exactIntOrNull("viewerProtocol") ?: -1,
        )
    }
}

/**
 * One recording viewer lifetime (src/lib/recording-viewers.ts). It proves
 * nothing about watching: heartbeats are never progress or history.
 */
data class RecordingViewer(val id: String, val recordingId: String, val profileId: String, val expiresAt: Double, val masterUrl: String) {
    companion object {
        private val ID = Regex("^[a-f0-9]{32}$")

        /** Reads a receipt and checks it is exactly this recording/profile's viewer, or throws. */
        fun read(o: JSONObject, recordingId: String, profileId: String, expectedId: String? = null): RecordingViewer {
            val protocol = o.exactIntOrNull("protocol")
            val heartbeat = o.exactIntOrNull("heartbeatSeconds")
            val id = o.opt("id") as? String
            val expires = o.numOrNull("expiresAt")?.takeIf { it > 0.0 }
            val url = o.opt("masterUrl") as? String
            val expectedUrl = id?.let {
                "/api/recordings/${java.net.URLEncoder.encode(recordingId, "UTF-8")}/master.m3u8?profile=" +
                    java.net.URLEncoder.encode(profileId, "UTF-8") + "&viewer=" + it
            }
            if (protocol != 1 || heartbeat != 15 || id == null || !ID.matches(id) || (expectedId != null && id != expectedId) ||
                o.opt("recordingId") != recordingId || o.opt("profileId") != profileId || expires == null || url == null ||
                url != expectedUrl
            ) throw NetworkException("Lantern sent a recording viewer this app cannot verify.")
            return RecordingViewer(id, recordingId, profileId, expires, url)
        }
    }
}

data class Recordings(val configured: Boolean, val items: List<Recording>, val more: Boolean, val nextCursor: String?) {
    companion object {
        fun read(o: JSONObject) = Recordings(
            o.bool("configured"), o.arr("items").mapObjects(Recording::read), o.boolOr("more", false), o.strOrNull("nextCursor"),
        )
    }
}

fun clock(seconds: Double): String {
    val total = maxOf(0L, seconds.toLong())
    val h = total / 3600
    val m = (total % 3600) / 60
    val s = total % 60
    return if (h > 0) "%d:%02d:%02d".format(h, m, s) else "%d:%02d".format(m, s)
}
