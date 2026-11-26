package local.lantern.client.model

import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import local.lantern.client.playback.VodOwnership
import org.json.JSONArray
import org.json.JSONObject

/**
 * Provider catch-up protocol 1 (docs/provider-catchup.md, src/lib/tv-catchup.ts).
 * Every reply is read strictly: an unknown protocol, field or identity is
 * refused and nothing is played. Old servers without the route answer 404.
 */
object Catchup {
    const val PROTOCOL = 1
    const val HEARTBEAT_MS = 15_000L
    const val UNVERIFIED = "Lantern cannot verify that the provider’s archive matches this programme. Times are as the provider declares them."
    const val INVALID = "Lantern sent a catch-up session this app cannot verify, so nothing was played."
    const val LOST = "This catch-up programme stopped because its session ended or is no longer allowed. Nothing more was played."
    const val UPDATE = "This server offers catch-up in a version this app does not support. Update Lantern."
    private val TOKEN = Regex("^[a-f0-9]{32}$")
    fun token(value: Any?): String? = (value as? String)?.takeIf { TOKEN.matches(it) }
    fun streamUrl(leaseId: String, profileId: String) =
        "/api/tv/catchup/stream/$leaseId?profile=" + VodOwnership.encodeUriComponent(profileId)
}

class CatchupException(message: String) : Exception(message)

data class CatchupStatus(val available: Boolean, val reason: String?, val message: String?, val windowHours: Int) {
    companion object {
        fun read(o: JSONObject?): CatchupStatus {
            if (o == null || o.opt("protocol") != Catchup.PROTOCOL) throw CatchupException(Catchup.UPDATE)
            return CatchupStatus(
                o.opt("available") as? Boolean ?: throw CatchupException(Catchup.UPDATE),
                o.opt("reason") as? String,
                o.opt("message") as? String,
                (o.opt("windowHours") as? Number)?.toInt() ?: 0,
            )
        }
    }
}

data class CatchupProgramme(
    val id: String,
    val title: String,
    val description: String,
    val start: String,
    val end: String,
    val restricted: Boolean,
    val playable: Boolean,
    val message: String?,
) {
    companion object {
        fun read(o: JSONObject) = CatchupProgramme(
            o.str("id"), o.str("title"), o.optString("description"), o.str("start"), o.str("end"),
            o.bool("restricted"), o.bool("playable"), o.opt("message") as? String,
        )
    }
}

data class CatchupPage(val channelId: String, val status: CatchupStatus, val programmes: List<CatchupProgramme>, val next: String?) {
    companion object {
        fun read(o: JSONObject, channelId: String): CatchupPage {
            if (o.opt("protocol") != Catchup.PROTOCOL || o.opt("channelId") != channelId) throw CatchupException(Catchup.UPDATE)
            val list = o.opt("programmes") as? JSONArray ?: throw CatchupException(Catchup.UPDATE)
            return CatchupPage(channelId, CatchupStatus.read(o.objOrNull("status")), list.mapObjects(CatchupProgramme::read), o.opt("next") as? String)
        }
    }
}

/** What the past-programme page showed, kept for Back from the player (same profile only). */
data class CatchupView(
    val profileId: String,
    val channel: TvChannel,
    val status: CatchupStatus,
    val items: List<CatchupProgramme>,
    val next: String?,
    val focus: Int,
)

data class CatchupLease(
    val id: String,
    val channelId: String,
    val programmeId: String,
    val profileId: String,
    val start: String,
    val end: String,
    val duration: Double,
    val streamUrl: String,
    val alignment: String,
) {
    companion object {
        private val KEYS = setOf(
            "alignment", "channelId", "duration", "end", "heartbeatSeconds", "id", "leaseSeconds",
            "profileId", "programmeId", "protocol", "qualityCap", "start", "streamUrl",
        )

        /** The exact echo of this request, or nothing plays. */
        fun read(o: JSONObject, channelId: String, programme: CatchupProgramme, profileId: String): CatchupLease {
            if (o.keys().asSequence().toSet() != KEYS) throw CatchupException(Catchup.INVALID)
            if (o.opt("protocol") != Catchup.PROTOCOL) throw CatchupException(Catchup.UPDATE)
            val id = Catchup.token(o.opt("id")) ?: throw CatchupException(Catchup.INVALID)
            val duration = (o.opt("duration") as? Number)?.toDouble()?.takeIf { it.isFinite() && it > 0 }
                ?: throw CatchupException(Catchup.INVALID)
            val alignment = (o.opt("alignment") as? String)?.takeIf { it == "verified" || it == "provider" }
                ?: throw CatchupException(Catchup.INVALID)
            if (
                o.opt("channelId") != channelId || o.opt("programmeId") != programme.id ||
                o.opt("profileId") != profileId || o.opt("start") != programme.start || o.opt("end") != programme.end ||
                (o.opt("leaseSeconds") as? Number)?.toDouble() != 45.0 ||
                (o.opt("heartbeatSeconds") as? Number)?.toDouble() != 15.0 ||
                o.opt("qualityCap") != JSONObject.NULL ||
                o.opt("streamUrl") != Catchup.streamUrl(id, profileId)
            ) throw CatchupException(Catchup.INVALID)
            return CatchupLease(id, channelId, programme.id, profileId, programme.start, programme.end, duration, Catchup.streamUrl(id, profileId), alignment)
        }
    }
}

/**
 * One attempt's lease lifetime: renewed (playing or paused) by its owner,
 * closed exactly once, bounded, for the ORIGINAL profile only.
 */
class CatchupVisit(
    val lease: CatchupLease,
    private val programme: CatchupProgramme,
    private val send: suspend (path: String, method: String) -> Any?,
) {
    @Volatile
    var closed = false
        private set

    /** Renew once; a different, unreadable or refused answer throws. */
    suspend fun renew(): CatchupLease {
        val reply = send("tv/catchup/session/${lease.id}", "POST") as? JSONObject ?: throw CatchupException(Catchup.LOST)
        val again = CatchupLease.read(reply, lease.channelId, programme, lease.profileId)
        if (again != lease) throw CatchupException(Catchup.LOST)
        return again
    }

    /** Idempotent bounded close; later calls do nothing. */
    suspend fun close() {
        if (closed) return
        closed = true
        withContext(NonCancellable) {
            withTimeoutOrNull(5_000) { runCatching { send("tv/catchup/session/${lease.id}", "DELETE") } }
        }
    }
}
