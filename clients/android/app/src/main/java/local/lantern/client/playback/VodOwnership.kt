package local.lantern.client.playback

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import local.lantern.client.net.ApiException
import org.json.JSONArray
import org.json.JSONObject

/**
 * Client side of VOD source-lifetime ownership, protocol 1
 * (docs/playback-ownership.md; Kotlin port of src/lib/vod-ownership.ts).
 *
 * A started movie/episode session may offer `mediaOwnership`. The offer is
 * confirmed with `POST playback/:id/ownership {}` before Media3 sees any URL,
 * then renewed with `POST playback/:id/heartbeat {}` every 15 s while the
 * player exists, playing or paused. Heartbeats write no progress or history.
 * Only an *omitted* field selects the older-server path; anything else that is
 * not the exact offer is refused without media and without fallback.
 */
object VodOwnership {
    const val UNSUPPORTED =
        "This title needs a newer version of Lantern on this device. Update or reload Lantern, then try again."
    const val LOST =
        "Playback stopped because Lantern could not confirm this player is still open. Retry to continue from the same position."
    const val INVALID =
        "Playback stopped because the server sent an unexpected playback response. Retry to continue."

    const val HEARTBEAT_SECONDS = 15
    private val TOKEN = Regex("^[a-f0-9]{32}$")
    private val SIDECAR = Regex("^[a-zA-Z0-9_-]{1,64}$")

    enum class Mode { LEGACY, TRACKED, UNSUPPORTED }

    fun confirmPath(id: String) = "playback/$id/ownership"
    fun heartbeatPath(id: String) = "playback/$id/heartbeat"
    fun stopPath(id: String) = "playback/$id/stop"

    /** A JSON number equal to an exact integer value (`1.0` is 1; `1.5`, `"1"`, `true` and 2^32+1 are not). */
    private fun exactly(value: Any?, expected: Int): Boolean =
        value is Number && value !is Float && value.toDouble().let { it.isFinite() && it == expected.toDouble() } &&
            (value !is Double || value % 1.0 == 0.0)

    /** `{protocol:1,state,heartbeatSeconds:15}` with no other key. */
    private fun exactOwnership(value: Any?, state: String): Boolean {
        val o = value as? JSONObject ?: return false
        return o.length() == 3 && exactly(o.opt("protocol"), 1) && o.opt("state") == state &&
            exactly(o.opt("heartbeatSeconds"), HEARTBEAT_SECONDS)
    }

    /** Presence matters: an explicit `null` is unsupported, only an omitted key is legacy. */
    fun mode(session: JSONObject): Mode = when {
        !session.has("mediaOwnership") -> Mode.LEGACY
        exactOwnership(session.opt("mediaOwnership"), "offered") -> Mode.TRACKED
        else -> Mode.UNSUPPORTED
    }

    /** `encodeURIComponent`, so the expected URLs match what the server builds byte for byte. */
    fun encodeUriComponent(value: String): String {
        val out = StringBuilder()
        for (byte in value.toByteArray(Charsets.UTF_8)) {
            val c = byte.toInt() and 0xff
            val ch = c.toChar()
            if (c < 0x80 && (ch.isLetterOrDigit() || ch in "-_.!~*'()")) out.append(ch)
            else out.append('%').append("0123456789ABCDEF"[c shr 4]).append("0123456789ABCDEF"[c and 15])
        }
        return out.toString()
    }

    private fun resourceOf(mode: String) = when (mode) {
        "adaptive" -> "master.m3u8"
        "remux" -> "remux.mp4"
        else -> "original"
    }

    /**
     * The only media URLs a tracked session may open: this exact session id, its
     * mode's resource and the captured profile on the configured origin.
     */
    fun urlProblem(session: JSONObject, profile: String): String? {
        val id = session.opt("id") as? String ?: return INVALID
        if (!TOKEN.matches(id)) return INVALID
        val query = "?profile=" + encodeUriComponent(profile)
        val base = "/api/playback/$id/"
        val mode = session.opt("mode") as? String ?: return INVALID
        if (session.opt("url") != "$base${resourceOf(mode)}$query") return INVALID
        val subtitles = session.opt("subtitles")
        if (subtitles != null && subtitles != JSONObject.NULL) {
            val list = subtitles as? JSONArray ?: return INVALID
            for (i in 0 until list.length()) {
                val track = list.opt(i) as? JSONObject ?: return INVALID
                val url = track.opt("url")
                if (url != null && url != JSONObject.NULL && url != "${base}subtitle/${track.opt("index")}.vtt$query") return INVALID
            }
        }
        val sidecars = session.opt("sidecars")
        if (sidecars != null && sidecars != JSONObject.NULL) {
            val list = sidecars as? JSONArray ?: return INVALID
            for (i in 0 until list.length()) {
                val sidecar = list.opt(i) as? JSONObject ?: return INVALID
                val sid = sidecar.opt("id") as? String ?: return INVALID
                if (!SIDECAR.matches(sid) || sidecar.opt("url") != "${base}sidecar/$sid.vtt$query") return INVALID
            }
        }
        return null
    }

    private fun identity(value: JSONObject): JSONObject {
        val copy = JSONObject(value.toString())
        copy.remove("mediaOwnership")
        copy.remove("expiresAt")
        return copy
    }

    /**
     * An ownership or heartbeat answer: the identical session (file, version,
     * range, mode, backend, audio, captions, PGS mode, start, levels, URLs and
     * capability state), now tracked, with a finite positive server-clock
     * expiry that is never compared with this device's clock.
     */
    fun checkOwned(expected: JSONObject, value: Any?, profile: String): JSONObject {
        val v = value as? JSONObject ?: throw OwnershipException(INVALID)
        val expiry = v.opt("expiresAt")
        if (!Json.same(identity(v), identity(expected)) ||
            !exactOwnership(v.opt("mediaOwnership"), "tracked") ||
            expiry !is Number || !expiry.toDouble().isFinite() || expiry.toDouble() <= 0 ||
            urlProblem(v, profile) != null
        ) throw OwnershipException(INVALID)
        return v
    }
}

class OwnershipException(message: String, val status: Int? = null) : Exception(message)

/**
 * The ownership of exactly one playback attempt. [confirm] runs at most once,
 * before any media opens; an answer that arrives after [close] (or after the
 * attempt was abandoned) is never attached. Heartbeats are sequential (never
 * overlap), independent of play/pause, and stop at the first refused,
 * malformed or lost answer with exactly one [onLost] report. The playback stop
 * itself is the caller's job, after its own local teardown.
 */
class VodLease(
    offered: JSONObject,
    val profile: String,
    private val send: suspend (path: String) -> Any?,
    private val intervalMs: Long = VodOwnership.HEARTBEAT_SECONDS * 1000L,
) {
    /** The original session id: the only id this attempt ever stops. */
    val sessionId: String = offered.optString("id")
    var session: JSONObject = offered
        private set
    private var state = State.NEW
    private var renewal: Job? = null
    var heartbeats = 0
        private set

    private enum class State { NEW, CONFIRMING, TRACKED, CLOSED }

    val closed get() = state == State.CLOSED

    /** Returns the tracked session, or null when the attempt was closed while waiting. */
    suspend fun confirm(): JSONObject? {
        check(state == State.NEW) { "Playback ownership is confirmed once per attempt." }
        if (VodOwnership.mode(session) != VodOwnership.Mode.TRACKED || VodOwnership.urlProblem(session, profile) != null) {
            state = State.CLOSED
            throw OwnershipException(VodOwnership.INVALID)
        }
        state = State.CONFIRMING
        val value = try {
            send(VodOwnership.confirmPath(sessionId))
        } catch (e: CancellationException) {
            state = State.CLOSED
            throw e
        } catch (e: Exception) {
            if (closed) return null
            state = State.CLOSED
            throw OwnershipException(e.message ?: VodOwnership.LOST, (e as? ApiException)?.status)
        }
        if (closed) return null
        session = try {
            VodOwnership.checkOwned(session, value, profile)
        } catch (e: OwnershipException) {
            state = State.CLOSED
            throw e
        }
        state = State.TRACKED
        return session
    }

    /** Starts renewal in [scope]; [onLost] runs at most once and never after [close]. */
    fun startHeartbeats(scope: CoroutineScope, onLost: (OwnershipException) -> Unit) {
        if (state != State.TRACKED || renewal != null) return
        val expected = session
        renewal = scope.launch {
            while (isActive && !closed) {
                delay(intervalMs)
                if (closed) return@launch
                val failure: OwnershipException? = try {
                    val value = send(VodOwnership.heartbeatPath(sessionId))
                    if (closed) return@launch
                    session = VodOwnership.checkOwned(expected, value, profile)
                    heartbeats++
                    null
                } catch (e: CancellationException) {
                    throw e
                } catch (e: OwnershipException) {
                    e
                } catch (e: Exception) {
                    OwnershipException(e.message ?: VodOwnership.LOST, (e as? ApiException)?.status)
                }
                if (failure != null) {
                    if (closed) return@launch
                    state = State.CLOSED
                    renewal = null
                    onLost(failure)
                    return@launch
                }
            }
        }
    }

    /** Stops renewal. Idempotent; later answers are ignored. */
    fun close() {
        state = State.CLOSED
        renewal?.cancel()
        renewal = null
    }

    companion object {
        /**
         * Best-effort, bounded close of the ORIGINAL session for its ORIGINAL
         * profile through the existing stop route. Never skipped because a save
         * failed; a lost reply is left to the server's own lease expiry.
         */
        suspend fun stop(send: suspend (path: String) -> Any?, sessionId: String, timeoutMs: Long = 5000): Boolean =
            withContext(NonCancellable) {
                withTimeoutOrNull(timeoutMs) {
                    try {
                        send(VodOwnership.stopPath(sessionId)); true
                    } catch (_: Exception) {
                        false
                    }
                } ?: false
            }
    }
}
