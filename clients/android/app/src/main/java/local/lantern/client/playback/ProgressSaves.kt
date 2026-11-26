package local.lantern.client.playback

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject

/**
 * The progress-save stream of ONE playback attempt (docs/android.md,
 * "Progress ordering").
 *
 * The server replaces a row's position/completed with whatever accepted
 * request arrives last, so this attempt must never have two of its own saves
 * in flight. Guarantees, all local to this attempt:
 *
 * - At most one request in flight; the next starts only after the previous
 *   one has finished (acknowledged, refused, lost or cancelled).
 * - Each save captures its exact path and a deep copy of its body (profile and
 *   grants are fixed by the attempt's [send]) when offered.
 * - A newer partial replaces a pending, not yet started partial (coalescing).
 * - A terminal save (completion, or the final teardown body) is a fence: it
 *   replaces a pending partial, and no later partial or terminal is accepted.
 * - An older request's failure never replaces a newer body: [unsaved] is the
 *   newest offered body, and only while no request at least as new was
 *   acknowledged.
 * - After [drainAndClose] or [abandon] no request starts again, and a request
 *   still in flight at the deadline is cancelled and never followed by another.
 * - Nothing is retried automatically after a terminal failure; the exact
 *   unsaved terminal body is kept for an explicit retry.
 *
 * Not promised: once a request has been handed to the network, its arrival
 * order relative to other attempts, other clients, or even this attempt after
 * a cancelled/timed-out send cannot be controlled here. That needs a server
 * write fence, which the current API does not have.
 */
class ProgressSaves(
    private val scope: CoroutineScope,
    private val send: suspend (Save) -> Unit,
) {
    /** One exact save: path plus a private deep copy of its body. */
    class Save(val path: String, body: JSONObject, val terminal: Boolean) {
        private val text = body.toString()
        val body: JSONObject get() = JSONObject(text)
        fun sameAs(other: Save) = path == other.path && text == other.text && terminal == other.terminal
        internal var seq = 0L
        internal val result = CompletableDeferred<Boolean>()
    }

    sealed class Outcome {
        /** Everything offered was acknowledged (or there was nothing to save). */
        object Saved : Outcome()

        /** The newest body was refused or lost; it is kept for an explicit retry. */
        data class Unsaved(val save: Save) : Outcome()

        /** The deadline passed with work outstanding; the newest body is unconfirmed. */
        data class TimedOut(val save: Save?) : Outcome()
    }

    private val lock = Any()
    private var nextSeq = 0L
    private var pending: Save? = null
    private var inFlight: Save? = null
    private var newest: Save? = null
    private var ackedSeq = 0L
    private var fenced = false // a terminal was accepted: no more offers
    private var closed = false // no request may start any more
    private var worker: Job? = null
    private var running = false // set and cleared under [lock]: an offer never waits on an exiting worker
    var started = 0
        private set

    /** True while the newest offered body is a partial that failed (eligible for a resend). */
    val unsavedPartial: Boolean
        get() = synchronized(lock) {
            val n = newest
            n != null && !n.terminal && n.seq > ackedSeq && pending == null && inFlight == null && n.result.isCompleted
        }

    /** The newest offered body if it is not known to be saved; never an older one. */
    val unsaved: Save?
        get() = synchronized(lock) { newest?.takeIf { it.seq > ackedSeq } }

    val isClosed: Boolean get() = synchronized(lock) { closed }

    /** Queues a partial save. False when fenced/closed (the save is dropped, never sent). */
    fun partial(path: String, body: JSONObject): Boolean = offer(Save(path, body, terminal = false))

    /**
     * Queues a terminal save and waits up to [timeoutMs] for ITS OWN result,
     * then seals the stream before the caller closes its server session.
     * A timed-out body stays unsaved; it must not start after that close.
     * Cancelling the caller leaves draining to the attempt's close path.
     * True only when this exact body was acknowledged.
     */
    suspend fun terminal(path: String, body: JSONObject, timeoutMs: Long): Boolean {
        val save = Save(path, body, terminal = true)
        if (!offer(save)) return false
        val saved = withTimeoutOrNull(timeoutMs) { save.result.await() } ?: false
        drainAndClose(null, 0)
        return saved
    }

    private fun offer(save: Save): Boolean {
        val replaced: Save?
        synchronized(lock) {
            if (fenced || closed) return false
            save.seq = ++nextSeq
            newest = save
            replaced = pending
            pending = save
            if (save.terminal) fenced = true
            ensureWorker()
        }
        replaced?.result?.complete(false) // superseded before it started: never sent
        return true
    }

    /** Called with [lock] held. */
    private fun ensureWorker() {
        if (running || closed) return
        running = true
        val job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                drain()
            } finally {
                // Only the current worker may clear the flag (a successor may already run).
                synchronized(lock) { if (worker === coroutineContext[Job]) running = false }
            }
        }
        worker = job
        job.start()
    }

    private suspend fun drain() {
        while (true) {
            val next = synchronized(lock) {
                val taken = if (closed) null else pending
                if (taken == null) {
                    running = false // decided under the lock: the next offer launches a new worker
                    null
                } else {
                    pending = null
                    inFlight = taken
                    started++
                    taken
                }
            } ?: return
            val ok = try {
                send(next)
                true
            } catch (e: CancellationException) {
                synchronized(lock) { if (inFlight === next) inFlight = null }
                next.result.complete(false)
                throw e
            } catch (_: Exception) {
                false
            }
            synchronized(lock) {
                if (inFlight === next) inFlight = null
                if (ok && next.seq > ackedSeq) ackedSeq = next.seq
            }
            next.result.complete(ok)
        }
    }

    /**
     * Fences the stream with [finalSave] (unless a terminal was already accepted),
     * waits up to [timeoutMs] for everything to finish, then closes it: nothing
     * starts afterwards, and work still outstanding at the deadline is cancelled
     * (an already-issued request may still reach the server).
     */
    suspend fun drainAndClose(finalSave: Save?, timeoutMs: Long): Outcome = withContext(NonCancellable) {
        val job: Job?
        synchronized(lock) {
            if (!closed && !fenced && finalSave != null) {
                finalSave.seq = ++nextSeq
                newest = finalSave
                pending?.result?.complete(false)
                pending = finalSave
                ensureWorker()
            }
            fenced = true
            job = worker
        }
        val finished = job == null || withTimeoutOrNull(timeoutMs) { job.join() } != null
        val dropped: Save?
        synchronized(lock) {
            closed = true
            dropped = pending
            pending = null
        }
        dropped?.result?.complete(false)
        if (!finished) {
            job?.cancel()
            // The sender may ignore cancellation. Waiting for it here would
            // defeat the deadline and prevent the original session's stop.
            // closed is already set, so it cannot start another request.
        }
        val left = unsaved
        when {
            left == null -> Outcome.Saved
            !finished -> Outcome.TimedOut(left)
            else -> Outcome.Unsaved(left)
        }
    }

    /** Ownership lost: drop everything unsent, start nothing again, keep no unsaved body. */
    fun abandon() {
        val dropped: Save?
        val job: Job?
        synchronized(lock) {
            closed = true
            fenced = true
            dropped = pending
            pending = null
            newest = null
            job = worker
        }
        dropped?.result?.complete(false)
        job?.cancel()
    }
}
