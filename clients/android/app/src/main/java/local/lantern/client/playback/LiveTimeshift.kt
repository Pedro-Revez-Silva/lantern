package local.lantern.client.playback

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import local.lantern.client.model.LiveLease
import local.lantern.client.model.TimeshiftException
import local.lantern.client.model.TimeshiftWindow
import local.lantern.client.model.TvTimeshift
import local.lantern.client.model.TvTimeshiftView
import local.lantern.client.model.ViewRequest
import local.lantern.client.net.ApiException
import kotlin.math.roundToLong

/**
 * Pause/rewind planning (a Kotlin port of src/lib/live-timeshift.ts).
 * Positions are seconds on the channel pipeline's clock; never wall,
 * broadcast or guide time.
 */
object Shift {
    const val STEP = 30.0
    /** Closer than this to the newest complete segment counts as live. */
    const val LIVE_GUARD = 4.0
    /** Used only when Media3 cannot report how far behind the live edge it plays. */
    const val ASSUMED_LIVE_LATENCY = 6.0

    private fun clock(seconds: Double): String {
        val s = maxOf(0L, seconds.roundToLong())
        val h = s / 3600
        val m = (s % 3600) / 60
        val r = (s % 60).toString().padStart(2, '0')
        return if (h > 0) "$h:${m.toString().padStart(2, '0')}:$r" else "$m:$r"
    }

    fun behindLabel(position: Double, live: Double): String =
        if (live - position < LIVE_GUARD) "Live" else "${clock(live - position)} behind live"

    fun availableLabel(window: TimeshiftWindow): String = "${clock(window.live - window.oldest)} available to rewind"

    /** True when a held position is no longer inside the retained window. */
    fun expiredAt(position: Double, window: TimeshiftWindow?): Boolean = window != null && position < window.oldest - 0.001

    sealed class Plan {
        /** Move within the current snapshot: player-relative seconds from `view.start`. */
        data class Seek(val offset: Double) : Plan()
        /** Ask the server for a new snapshot at a pipeline-clock point. */
        data class View(val at: Double) : Plan()
        /** Earlier than anything retained: the oldest point is offered explicitly. */
        object Oldest : Plan()
        object Live : Plan()
    }

    fun plan(position: Double, delta: Double, window: TimeshiftWindow, view: TvTimeshiftView?): Plan {
        val target = position + delta
        if (target >= window.live - LIVE_GUARD) return Plan.Live
        if (target < window.oldest) return Plan.Oldest
        if (view != null && target >= view.start && target <= view.end - 1) return Plan.Seek(target - view.start)
        return Plan.View(target)
    }

    /**
     * Seconds by which Media3's snapshot time runs ahead of the playlist time.
     * Media3 1.11 anchors each HLS chunk sequence at the first PES timestamp it
     * reads (the first video decode timestamp; TimestampAdjuster/PesReader),
     * like hls.js, so a picture appears `presentationDelay` later. Measured on
     * the emulator (docs/android.md). Only labels and expiry checks use it:
     * snapshot opens are aligned to Media3's own segment start, and
     * continuations use the snapshot's own end.
     */
    fun lead(view: TvTimeshiftView): Double = view.presentationDelay.takeIf { it.isFinite() && it > 0 } ?: 0.0

    /**
     * Pipeline-clock point of the picture presented at Media3 time [seconds]
     * with presentation [lead], kept within the snapshot. A snapshot passes its
     * shown picture's video presentation time and the lead measured for that
     * renderer epoch (SnapshotClock), never Media3's playback position or the
     * reported delay.
     */
    fun snapshotPosition(view: TvTimeshiftView, seconds: Double, lead: Double = lead(view)): Double =
        minOf(view.end, maxOf(view.start, view.start + seconds - lead))

    /** Media3 time at which a pipeline-clock point of the snapshot is shown. */
    fun snapshotTime(view: TvTimeshiftView, position: Double): Double = position - view.start + lead(view)

    /** HLS seeks select a segment on its playlist clock, before presentation delay. */
    fun playlistTime(view: TvTimeshiftView, position: Double): Double = position - view.start

    /**
     * Where an ended snapshot continues: exactly its own end on the pipeline
     * clock, never a decoder-reported time, so nothing is repeated or skipped.
     */
    fun continuation(view: TvTimeshiftView, window: TimeshiftWindow): Plan = plan(view.end, 0.0, window, null)

    /** Bound of one in-snapshot seek: its first picture and clock proof, or the action ends. */
    const val SEEK_BOUND_MS = 8_000L

    const val CLAMPED = "That point is too close to live; showing the nearest earlier point."
    const val OLDEST_NOTE = "Showing the oldest point still in the pause buffer."
    const val EXPIRED = "Your paused point is no longer in the pause buffer. Continue from the oldest point still available, or return to live."
    const val ENDED = "This paused range ended. Return to live to keep watching."
    const val OPEN_FAILED = "This paused range could not be opened. Return to live to keep watching."
    const val COULD_NOT_CONTINUE = "This paused range could not continue. Return to live to keep watching."
    const val WAIT = "Please wait…"
    const val INEXACT = "Lantern could not confirm which point of the pause buffer is shown."
    /** Shown instead of a number while the picture's point is not proven. */
    const val FINDING = "Finding the point shown…"
    const val STARTING = "Pause and rewind become available a few seconds after the channel starts playing."
    const val AT_LIVE = "You are watching live."
    const val CHOOSE = "Choose Oldest available or Return to live."
    const val UNAVAILABLE = "Pause and rewind are unavailable for this channel. Live TV still works."
}

/** What the screen may say about the current snapshot picture (SnapshotSeeks). */
sealed class PlayerClock {
    /**
     * No picture whose point is proven is on screen: a seek target, a new
     * renderer epoch not proven yet, or no picture at all. Never a number.
     */
    object Unknown : PlayerClock()
    /**
     * The picture shown: its VIDEO presentation time [seconds] on Media3's
     * clock (not the playback position) and the video [lead] its renderer
     * epoch proved. Its pipeline point is `view.start + seconds - lead`.
     */
    data class Exact(val seconds: Double, val lead: Double) : PlayerClock()
}

/** What the live player needs from its screen. Every call runs on the main thread. */
interface LiveShiftHost {
    /** False once Back, hiding, a profile switch or teardown replaced this visit. */
    val current: Boolean
    /** `GET tv/timeshift/:lease`, strictly read. */
    suspend fun status(): TvTimeshift
    /** `POST tv/timeshift/:lease`, verified against the lease and the request before return. */
    suspend fun createView(request: ViewRequest): TvTimeshiftView
    /** `DELETE tv/timeshift/:lease`: this lease's snapshot only; the lease is kept. */
    suspend fun dropView()
    /**
     * A new Media3 instance on [view] at Media3 time [seconds]; true once it
     * rendered its first picture there. False on error, timeout or when a newer
     * open or teardown replaced it (that instance is then already released).
     */
    suspend fun openView(view: TvTimeshiftView, seconds: Double): Boolean
    /** A new Media3 instance on the ordinary live URL of the same lease. */
    fun openLive()
    /** Stops the current instance and really removes its last picture from the screen. */
    fun clearPicture()
    fun pausePlayer()
    fun playPlayer()
    /**
     * Seeks the current snapshot instance to the segment containing playlist
     * time [seconds], now. The result completes true once that seek's picture
     * and clock are proven, false when unprovable (the host then reports
     * [LiveShift.failed]), replaced, cleared, torn down or abandoned.
     */
    fun seekPlayer(seconds: Double): Deferred<Boolean>
    /** The caller stopped waiting for [seek] at its bound: end exactly that request, with no further report. */
    fun abandonSeek(seek: Deferred<Boolean>)
    /** The current snapshot instance's clock; null without a snapshot instance. */
    fun playerClock(): PlayerClock?
    /** How far behind its live edge the ordinary live instance plays, if Media3 knows. */
    fun liveLatency(): Double?
    /** Re-render labels, buttons, message and recovery choices. */
    fun changed()
    /** The lease, source, access or tuner authority ended: stop this visit (never re-tune). */
    fun leaseLost(error: ApiException)
}

/**
 * One live visit's pause/rewind state machine (docs/live-timeshift.md).
 *
 * - One action at a time; repeated presses while busy say "Please wait…".
 *   Return to live and the recovery choices pre-empt a pending action.
 * - Every action owns an operation number: a reply that arrives after a newer
 *   action, a restriction, an expiry, Back, a profile switch or hiding is
 *   discarded, and a snapshot it created on the server is dropped again.
 * - Server snapshot requests and drops are serialized, so a late grant is
 *   always closed before any newer request is sent.
 * - Recovery (expired point, revoked buffer, failed snapshot) clears the
 *   picture and offers explicit choices that survive later status replies
 *   until an explicit reopen succeeds. Nothing resumes by itself.
 * - It never writes progress or history and never touches the lease itself.
 */
class LiveShift(
    private val host: LiveShiftHost,
    initial: TvTimeshift,
    private val launch: (suspend () -> Unit) -> Job,
    private val seekBoundMs: Long = Shift.SEEK_BOUND_MS,
) {
    data class Recovery(val text: String, val oldest: Boolean)

    var capability: TvTimeshift = initial
        private set
    /** Snapshot reserved by a pause from live; opened on Resume. */
    var held: TvTimeshiftView? = null
        private set
    /** Snapshot the current Media3 instance plays. */
    var view: TvTimeshiftView? = null
        private set
    var paused = false
        private set
    var busy = false
        private set
    var message = ""
        private set
    var recovery: Recovery? = null
        private set
    var operation = 0
        private set
    /** The snapshot whose natural end arrived while paused or busy; continued later, never auto-resumed. */
    private var finished: TvTimeshiftView? = null
    private val serial = Mutex()

    /** Current point on the pipeline clock, when a snapshot is held or playing. */
    fun position(): Double? {
        view?.let { v ->
            return when (val c = host.playerClock()) {
                null -> v.position
                // A target or an unproven picture is never the current point.
                PlayerClock.Unknown -> null
                is PlayerClock.Exact -> Shift.snapshotPosition(v, c.seconds, c.lead)
            }
        }
        return held?.position
    }

    /** True while the viewer is anywhere but plain live. */
    val shifted get() = view != null || held != null || paused || recovery != null

    fun label(): String {
        recovery?.let { return "Paused point unavailable" }
        val cap = capability
        if (!cap.available) return if (paused) "Paused" else "Live"
        val p = position() ?: return if (view != null) (if (paused) "Paused · " else "") + Shift.FINDING else if (paused) "Paused" else "Live"
        val w = cap.window
        return (if (paused) "Paused · " else "") + Shift.behindLabel(p, w?.live ?: p) + (w?.let { " · " + Shift.availableLabel(it) } ?: "")
    }

    private fun say(text: String) {
        message = text
        host.changed()
    }

    private fun exclusive(preempt: Boolean = false, work: suspend (mine: () -> Boolean) -> Unit): Job? {
        if (!host.current) return null
        if (busy && !preempt) {
            say(Shift.WAIT)
            return null
        }
        busy = true
        val mine = ++operation
        val valid = { host.current && operation == mine }
        host.changed()
        return launch {
            try {
                work(valid)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (valid()) say(e.message ?: "Lantern could not complete this request.")
            } finally {
                // An invalidated request may finish while a newer action is busy.
                if (operation == mine) {
                    busy = false
                    host.changed()
                    // An end that arrived during this action continues only if the
                    // action left that same snapshot playing at its end.
                    val end = finished
                    if (end != null && end === view && !paused && host.current) ended()
                }
            }
        }
    }

    /** Pause/rewind is unavailable or recovery owns the screen: explain instead of acting. */
    private fun refusedNow(): Boolean {
        recovery?.let { say(Shift.CHOOSE); return true }
        if (capability.available) return false
        say(capability.message ?: Shift.UNAVAILABLE)
        return true
    }

    private suspend fun status(mine: () -> Boolean): TvTimeshift? {
        val next = try {
            host.status()
        } catch (e: ApiException) {
            // The status route fails only when the lease itself is gone or not ours.
            if (mine()) host.leaseLost(e)
            return null
        }
        if (!mine()) return null
        update(next)
        return if (mine()) next else null
    }

    /** One snapshot request at a time; a reply nobody wants any more is dropped at once. */
    private suspend fun post(request: ViewRequest, mine: () -> Boolean): TvTimeshiftView? = serial.withLock {
        val result = try {
            host.createView(request)
        } catch (e: TimeshiftException) {
            // An unverifiable grant is never attached: drop it on the server.
            withContext(NonCancellable) { runCatching { host.dropView() } }
            throw e
        }
        if (!mine()) {
            withContext(NonCancellable) { runCatching { host.dropView() } }
            null
        } else result
    }

    private fun drop() {
        launch {
            withContext(NonCancellable) {
                serial.withLock { withTimeoutOrNull(10_000) { runCatching { host.dropView() } } }
            }
        }
    }

    /** A refused snapshot request: re-read the lease's real state before explaining it. */
    private suspend fun refused(e: ApiException, mine: () -> Boolean) {
        val now = status(mine) ?: return
        if (!mine() || !now.available) return
        if (e.status == 410 && paused) {
            // The frozen point fell out of the window between the check and the request.
            reset()
            host.clearPicture()
            recover(Shift.EXPIRED, true)
        } else say(e.message ?: Shift.OPEN_FAILED)
    }

    private fun reset() {
        view = null
        held = null
        paused = false
        finished = null
    }

    private fun recover(text: String, oldest: Boolean) {
        recovery = Recovery(text, oldest && capability.available)
        message = ""
        host.changed()
    }

    private suspend fun open(mine: () -> Boolean, request: ViewRequest): Boolean {
        val next = try {
            post(request, mine)
        } catch (e: ApiException) {
            refused(e, mine)
            return false
        } ?: return false
        reset()
        view = next
        message = if (next.clamped) Shift.CLAMPED else ""
        host.changed()
        val previous = recovery
        val shown = host.openView(next, Shift.playlistTime(next, next.position))
        if (!mine()) return false
        if (!shown) {
            // Never leave a half-open snapshot: clear it and offer explicit choices.
            // Recovery choices that were already offered survive a failed reopen.
            reset()
            host.clearPicture()
            if (previous != null) recover(previous.text, previous.oldest) else recover(Shift.OPEN_FAILED, false)
            return false
        }
        recovery = null
        host.changed()
        return true
    }

    private suspend fun toLive(mine: () -> Boolean, note: String) {
        reset()
        recovery = null
        message = note
        host.openLive()
        host.changed()
        if (mine()) drop()
    }

    fun toggle(): Job? = if (paused) resume() else pause()

    fun pause(): Job? {
        if (!host.current || paused || refusedNow()) return null
        if (busy) return run { say(Shift.WAIT); null }
        // The picture freezes now, before any request; a pause inside a snapshot needs none.
        host.pausePlayer()
        paused = true
        host.changed()
        if (view != null) return null
        return exclusive { mine ->
            // A pause from live reserves the matching retained point, opened on Resume.
            val behind = host.liveLatency()?.takeIf { it.isFinite() && it in 0.0..120.0 } ?: Shift.ASSUMED_LIVE_LATENCY
            val reserved = try {
                post(ViewRequest.Behind(behind), mine)
            } catch (e: ApiException) {
                refused(e, mine)
                return@exclusive
            } ?: return@exclusive
            held = reserved
        }
    }

    fun resume(): Job? {
        if (recovery != null) return run { say(Shift.CHOOSE); null }
        if (!paused) return null
        return exclusive { mine ->
            if (view == null && held == null) {
                // Paused live without a reserved point: rejoin the live edge, never a stale buffer.
                reset()
                host.openLive()
                return@exclusive
            }
            val now = status(mine) ?: return@exclusive
            if (!now.available) return@exclusive
            // Without a proven point there is no expiry decision, so no resume either.
            val position = position() ?: return@exclusive say(Shift.WAIT)
            if (Shift.expiredAt(position, now.window)) return@exclusive expire()
            val reserved = held
            val end = finished
            when {
                reserved != null -> open(mine, ViewRequest.At(reserved.position))
                // Paused at (or reaching) the snapshot's end: continue from exactly that end.
                end != null && end === view -> {
                    paused = false
                    finished = null
                    continueFrom(end, now.window ?: return@exclusive, mine)
                }
                else -> {
                    paused = false
                    host.playPlayer()
                }
            }
        }
    }

    fun move(delta: Double): Job? {
        if (refusedNow()) return null
        return exclusive { mine ->
            val now = status(mine) ?: return@exclusive
            if (!now.available) return@exclusive
            val window = now.window ?: return@exclusive say(Shift.STARTING)
            val from = position()
            // A move is planned only from a point actually shown, never from a target.
            if (from == null && view != null) return@exclusive say(Shift.WAIT)
            if (from == null && delta > 0) return@exclusive say(Shift.AT_LIVE)
            val plan = Shift.plan(from ?: (window.live - latency()), delta, window, view)
            when (plan) {
                Shift.Plan.Live -> if (!shifted) say(Shift.AT_LIVE) else toLive(mine, if (delta > 0) "Back to live." else "")
                is Shift.Plan.Seek -> {
                    finished = null
                    val shown = host.seekPlayer(plan.offset)
                    // An unprovable request already handed the screen to recovery.
                    if (!mine()) return@exclusive
                    if (paused) {
                        paused = false
                        host.playPlayer()
                    }
                    message = ""
                    host.changed()
                    // One action at a time until the seek's picture is proven, bounded.
                    // A replaced or cleared instance ends the wait; nothing plays later.
                    if (withTimeoutOrNull(seekBoundMs) { shown.await() } == null && mine()) {
                        // Out of time: end exactly this request and recover explicitly; its late
                        // result can neither settle a newer action nor leave a usable target behind.
                        host.abandonSeek(shown)
                        failHere(mine, Shift.INEXACT)
                    }
                }
                Shift.Plan.Oldest -> if (open(mine, ViewRequest.Oldest) && mine()) say(Shift.OLDEST_NOTE)
                is Shift.Plan.View -> open(mine, ViewRequest.At(plan.at))
            }
        }
    }

    private fun latency() = host.liveLatency()?.takeIf { it.isFinite() && it in 0.0..120.0 } ?: Shift.ASSUMED_LIVE_LATENCY

    /** Return to live: drops the snapshot and reattaches the ordinary lease URL. Pre-empts. */
    fun live(): Job? = exclusive(preempt = true) { mine -> toLive(mine, "") }

    /** Explicit recovery choice. Pre-empts. */
    fun oldest(): Job? = exclusive(preempt = true) { mine ->
        if (open(mine, ViewRequest.Oldest) && mine()) say(Shift.OLDEST_NOTE)
    }

    /**
     * The snapshot played to its end: continue from exactly its own end, or
     * reach live. While paused or busy the end is only remembered: a later
     * Resume continues from it, and a seek or reopen forgets it.
     */
    fun ended(): Job? {
        val end = view ?: return null
        finished = end
        if (busy || paused || !host.current) return null
        return exclusive { mine ->
            val now = status(mine) ?: return@exclusive
            if (!now.available || view !== end || finished !== end) return@exclusive
            finished = null
            continueFrom(end, now.window ?: return@exclusive, mine)
        }
    }

    private suspend fun continueFrom(end: TvTimeshiftView, window: TimeshiftWindow, mine: () -> Boolean) {
        when (val plan = Shift.continuation(end, window)) {
            Shift.Plan.Live -> toLive(mine, "")
            Shift.Plan.Oldest -> if (open(mine, ViewRequest.Oldest) && mine()) say(Shift.OLDEST_NOTE)
            is Shift.Plan.View -> open(mine, ViewRequest.At(plan.at))
            is Shift.Plan.Seek -> Unit
        }
    }

    /** A snapshot instance failed: never resume elsewhere silently. Pre-empts. */
    fun failed(reason: String): Job? = exclusive(preempt = true) { mine -> failHere(mine, reason) }

    private suspend fun failHere(mine: () -> Boolean, reason: String) {
        val position = position()
        reset()
        host.clearPicture()
        val now = try {
            host.status()
        } catch (e: ApiException) {
            if (mine()) host.leaseLost(e)
            return
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
        if (!mine()) return
        if (now != null) capability = now
        if (now?.available == true && position != null && Shift.expiredAt(position, now.window)) recover(Shift.EXPIRED, true)
        else recover(if (now?.available == false) now.message ?: Shift.ENDED else "$reason ${Shift.COULD_NOT_CONTINUE}", false)
    }

    /** Heartbeat/status capability. Revocation or expiry clears buffered pictures at once. */
    fun update(next: TvTimeshift) {
        if (!host.current) return
        capability = next
        if (!next.available) {
            val current = recovery
            if (current != null) {
                if (current.oldest || current.text != next.message) recover(next.message ?: Shift.ENDED, false)
                return
            }
            if (!shifted && !busy) return host.changed()
            // A restriction also invalidates a Pause response still in flight.
            operation++
            busy = false
            reset()
            host.clearPicture()
            recover(next.message ?: Shift.ENDED, false)
            return
        }
        if (recovery == null && paused) {
            val p = position()
            if (p != null && Shift.expiredAt(p, next.window)) return expire()
        }
        host.changed()
    }

    private fun expire() {
        operation++
        busy = false
        reset()
        host.clearPicture()
        recover(Shift.EXPIRED, true)
    }

}

/**
 * The single owner of one live visit's lease, separate from the Media3
 * instances that reopen on it: an old instance has no way to renew or
 * release it, and release happens exactly once, for the original profile.
 */
class LiveVisit(
    val lease: LiveLease,
    val profileId: String,
    private val send: suspend (path: String, method: String) -> Any?,
) {
    var released = false
        private set

    suspend fun renew(): Any? {
        if (released) throw IllegalStateException("released")
        return send("tv/session/${lease.id}", "POST")
    }

    /** Bounded best-effort release; later calls do nothing. */
    suspend fun release(timeoutMs: Long = 5000): Boolean {
        if (released) return false
        released = true
        return withContext(NonCancellable) {
            withTimeoutOrNull(timeoutMs) {
                try {
                    send("tv/session/${lease.id}", "DELETE")
                    true
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    false
                }
            } ?: false
        }
    }
}

/**
 * Exact audio-track choice across reopens. The snapshot master keeps the
 * pipeline's renditions in the same order, so a choice carries over only to
 * an identical layout; any other layout must be chosen again explicitly.
 */
data class TrackKey(val language: String?, val label: String?, val roleFlags: Int, val channels: Int, val mime: String?) {
    fun sameTrack(other: TrackKey): Boolean =
        language == other.language && label == other.label && roleFlags == other.roleFlags && mime == other.mime &&
            (channels == other.channels || channels < 0 || other.channels < 0)
}

object TrackCarry {
    fun carry(previous: List<TrackKey>, chosen: Int?, next: List<TrackKey>): Carry = when {
        chosen == null -> Carry.Default
        chosen !in previous.indices -> Carry.Ask
        previous.size == next.size && previous.indices.all { previous[it].sameTrack(next[it]) } -> Carry.Keep(chosen)
        else -> Carry.Ask
    }

    sealed class Carry {
        /** The viewer never chose: Media3's default for this layout. */
        object Default : Carry()
        data class Keep(val index: Int) : Carry()
        /** The layout changed: hold playback and ask; never pick another language silently. */
        object Ask : Carry()
    }
}
