package local.lantern.client.model

import local.lantern.client.playback.VodOwnership
import org.json.JSONObject

/**
 * Strict readers for live leases and pause/rewind (docs/live-timeshift.md,
 * src/lib/types.ts `TvPlayback`, `TvTimeshift`, `TvTimeshiftView`).
 *
 * Positions are seconds on the channel pipeline's own playback clock
 * (encoded media since this slot's buffer began). They are never wall,
 * guide or broadcast time. Nothing here rounds, wraps or accepts a field it
 * does not know: an unreadable answer disables pause and rewind (ordinary
 * live keeps working) and is never treated as an older server.
 */
class TimeshiftException(message: String) : IllegalStateException(message)

private fun refuse(): Nothing = throw TimeshiftException(Timeshift.UNREADABLE)

private val TOKEN = Regex("^[a-f0-9]{32}$")

/** Upper bound the server itself accepts for a pipeline point (`at`: 0–10,000,000). */
private const val MAX_POINT = 10_000_000.0

private fun JSONObject.exactKeys(required: Set<String>, optional: Set<String> = emptySet()) {
    val names = keys().asSequence().toSet()
    if (!names.containsAll(required) || !(required + optional).containsAll(names)) refuse()
}

/** A finite JSON number within [min, max]; strings, booleans and nulls are refused. */
private fun JSONObject.point(key: String, min: Double = 0.0, max: Double = MAX_POINT): Double {
    val value = opt(key)
    if (value !is Number) refuse()
    val d = value.toDouble()
    if (!d.isFinite() || d < min || d > max) refuse()
    return d
}

/** A JSON integer (no fraction, no wrap) within [min, max]. */
private fun JSONObject.whole(key: String, min: Long, max: Long): Int {
    val d = point(key, min.toDouble(), max.toDouble())
    if (d % 1.0 != 0.0) refuse()
    return d.toInt()
}

private fun JSONObject.flag(key: String): Boolean = opt(key) as? Boolean ?: refuse()

private fun JSONObject.nullAt(key: String) = opt(key) === JSONObject.NULL

data class TimeshiftWindow(val oldest: Double, val live: Double)

data class TimeshiftViewRef(val id: String, val start: Double, val end: Double)

/** `TvTimeshift`: this lease's pause/rewind capability now. */
data class TvTimeshift(
    val available: Boolean,
    val reason: String?,
    val message: String?,
    val maximumSeconds: Int,
    val window: TimeshiftWindow?,
    val view: TimeshiftViewRef?,
) {
    companion object {
        fun read(o: JSONObject): TvTimeshift {
            o.exactKeys(setOf("available", "reason", "message", "maximumSeconds", "window", "view"))
            val available = o.flag("available")
            // The configured maximum is whole minutes from 0 (off) to 30.
            val maximum = o.whole("maximumSeconds", 0, 1800)
            if (maximum % 60 != 0) refuse()
            val reason: String?
            val message: String?
            if (available) {
                if (!o.nullAt("reason") || !o.nullAt("message") || maximum == 0) refuse()
                reason = null
                message = null
            } else {
                reason = (o.opt("reason") as? String)?.takeIf { it in Timeshift.REASONS } ?: refuse()
                message = (o.opt("message") as? String)?.takeIf { it.isNotBlank() && it.length <= 500 } ?: refuse()
                // A blocked lease never carries a window or a snapshot.
                if (!o.nullAt("window") || !o.nullAt("view")) refuse()
            }
            val window = if (o.nullAt("window")) null else (o.opt("window") as? JSONObject ?: refuse()).let { w ->
                w.exactKeys(setOf("oldest", "live"))
                TimeshiftWindow(w.point("oldest"), w.point("live")).also { if (it.oldest >= it.live) refuse() }
            }
            val view = if (o.nullAt("view")) null else (o.opt("view") as? JSONObject ?: refuse()).let { v ->
                v.exactKeys(setOf("id", "start", "end"))
                val id = (v.opt("id") as? String)?.takeIf { TOKEN.matches(it) } ?: refuse()
                TimeshiftViewRef(id, v.point("start"), v.point("end")).also { if (it.start >= it.end) refuse() }
            }
            return TvTimeshift(available, reason, message, maximum, window, view)
        }

        /** What an app shows when the server's answer could not be verified. */
        fun unverified(message: String = Timeshift.UNREADABLE) = TvTimeshift(false, null, message, 0, null, null)
    }
}

/** What a snapshot request asks for: exactly one of `at`, `behind` or `oldest`. */
sealed class ViewRequest {
    data class At(val at: Double) : ViewRequest()
    data class Behind(val behind: Double) : ViewRequest()
    object Oldest : ViewRequest()

    fun body(): JSONObject = when (this) {
        is At -> JSONObject().put("at", at.coerceIn(0.0, MAX_POINT))
        is Behind -> JSONObject().put("behind", behind.coerceIn(0.0, 3600.0))
        Oldest -> JSONObject().put("oldest", true)
    }
}

/** `TvTimeshiftView`: one immutable VOD snapshot of the retained window for this lease. */
data class TvTimeshiftView(
    val id: String,
    val streamUrl: String,
    val start: Double,
    val end: Double,
    val position: Double,
    val clamped: Boolean,
    val oldest: Double,
    val live: Double,
    val leaseSeconds: Int,
    /** Snapshot clock contract 1; 0 without reordered video. Absent from older servers (0). */
    val presentationDelay: Double,
) {
    companion object {
        /**
         * Verifies the reply against the lease it was asked for and the request
         * itself, before Media3 can see its URL: the exact lease-bound stream URL
         * with this view's id, ordered points, and a start no later than asked.
         */
        fun read(o: JSONObject, lease: LiveLease, request: ViewRequest): TvTimeshiftView {
            o.exactKeys(
                setOf("id", "streamUrl", "start", "end", "position", "clamped", "oldest", "live", "leaseSeconds"),
                setOf("presentationDelay"),
            )
            val id = (o.opt("id") as? String)?.takeIf { TOKEN.matches(it) } ?: refuse()
            val url = o.opt("streamUrl") as? String ?: refuse()
            if (url != lease.streamUrl + "&view=" + id) refuse()
            val delay = if (o.has("presentationDelay")) o.point("presentationDelay", 0.0, 0.5) else 0.0
            val view = TvTimeshiftView(
                id, url, o.point("start"), o.point("end"), o.point("position"), o.flag("clamped"),
                o.point("oldest"), o.point("live"), o.whole("leaseSeconds", 1, 3600), delay,
            )
            if (view.oldest > view.start || view.start > view.position || view.position >= view.end || view.end > view.live) refuse()
            // The server never moves a point later than asked; `oldest` means exactly the window start.
            when (request) {
                is ViewRequest.At -> if (view.position > request.at + 0.001) refuse()
                is ViewRequest.Behind -> if (view.position > view.live - request.behind + 0.001) refuse()
                ViewRequest.Oldest -> if (view.position - view.start > 0.001) refuse()
            }
            return view
        }
    }
}

/** Pause/rewind details of a lease reply: absent (older server), unverifiable, or a capability. */
sealed class TimeshiftOffer {
    object Absent : TimeshiftOffer()
    data class Invalid(val message: String) : TimeshiftOffer()
    data class Present(val value: TvTimeshift) : TimeshiftOffer()

    /** The capability the player acts on: absence and unreadable answers keep ordinary live only. */
    fun capability(): TvTimeshift = when (this) {
        Absent -> TvTimeshift.unverified(Timeshift.OLDER_SERVER)
        is Invalid -> TvTimeshift.unverified(message)
        is Present -> value
    }
}

/**
 * One explicit live lease (`POST tv/playback/:channel`, `POST tv/session/:id`):
 * the exact identity and URL the server builds for this channel and profile.
 */
data class LiveLease(val id: String, val channelId: String, val streamUrl: String, val leaseSeconds: Int, val timeshift: TimeshiftOffer) {
    companion object {
        private val CORE = setOf("id", "channelId", "streamUrl", "leaseSeconds")

        fun streamUrl(channelId: String, profileId: String, leaseId: String) =
            "/api/tv/stream/" + VodOwnership.encodeUriComponent(channelId) +
                "?profile=" + VodOwnership.encodeUriComponent(profileId) + "&session=" + leaseId

        /**
         * The lease core must be exact or nothing plays. A missing `timeshift` is
         * an older server; a malformed one, or any field this app does not know,
         * leaves ordinary live with an explicit reason and no buffered playback.
         */
        fun read(o: JSONObject, channelId: String, profileId: String): LiveLease {
            val names = o.keys().asSequence().toSet()
            if (!names.containsAll(CORE)) refuse()
            val id = (o.opt("id") as? String)?.takeIf { TOKEN.matches(it) } ?: refuse()
            if (o.opt("channelId") != channelId) refuse()
            val url = o.opt("streamUrl") as? String ?: refuse()
            if (url != streamUrl(channelId, profileId, id)) refuse()
            val seconds = o.whole("leaseSeconds", 1, 3600)
            val offer = when {
                !(CORE + "timeshift").containsAll(names) -> TimeshiftOffer.Invalid(Timeshift.UNKNOWN_FIELDS)
                !o.has("timeshift") -> TimeshiftOffer.Absent
                else -> try {
                    TimeshiftOffer.Present(TvTimeshift.read(o.opt("timeshift") as? JSONObject ?: refuse()))
                } catch (e: TimeshiftException) {
                    TimeshiftOffer.Invalid(Timeshift.UNREADABLE)
                }
            }
            return LiveLease(id, channelId, url, seconds, offer)
        }

        /** A renewal must name the same lease; anything else ends this visit. */
        fun renewal(o: JSONObject, lease: LiveLease, profileId: String): LiveLease {
            val next = read(o, lease.channelId, profileId)
            if (next.id != lease.id || next.streamUrl != lease.streamUrl) refuse()
            return next
        }
    }
}

object Timeshift {
    /** Every `TvTimeshiftReason` the server defines (src/lib/types.ts). */
    val REASONS = setOf("off", "invalid", "restricted", "provider", "starting", "capacity", "restart", "interrupted", "stopped", "update")
    const val UNREADABLE = "Lantern sent pause and rewind details this app cannot verify. Live TV still works."
    const val UNKNOWN_FIELDS = "This Lantern server offers live TV details this app does not know, so pause and rewind stay off. Live TV still works."
    const val OLDER_SERVER = "This Lantern server does not offer pause and rewind. Live TV still works."
}
