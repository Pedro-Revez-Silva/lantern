package local.lantern.client

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.yield
import local.lantern.client.playback.ProgressSaves
import local.lantern.client.playback.ProgressSaves.Outcome
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Same-attempt progress ordering (android-progress-ordering/source-trace.md).
 * Every case runs on runBlocking's single thread with explicit gates, so the
 * interleaving is deterministic: nothing here depends on wall-clock timing
 * except the explicit bounded-deadline cases.
 */
class ProgressSavesTest {
    private val path = "media-versions/film/progress"
    private fun body(position: Double, completed: Boolean = false) = JSONObject()
        .put("itemId", "film").put("fileId", "film-a").put("position", position).put("duration", 40)
        .put("completed", completed).put("sessionKey", "android-" + "a".repeat(32))

    /** A fake server: each request waits on its own gate; the order of starts is recorded. */
    private class Server {
        val started = mutableListOf<ProgressSaves.Save>()
        val events = mutableListOf<String>()
        val gates = ArrayDeque<CompletableDeferred<Boolean>>()
        var inFlight = 0
        var maxInFlight = 0
        var holdAll = true
        suspend fun send(save: ProgressSaves.Save) {
            started += save
            events += "save:" + save.body.getDouble("position") + (if (save.body.getBoolean("completed")) ":completed" else "")
            inFlight++
            maxInFlight = maxOf(maxInFlight, inFlight)
            try {
                val gate = CompletableDeferred<Boolean>().also { gates.addLast(it) }
                val ok = if (holdAll) gate.await() else true
                if (!ok) throw java.io.IOException("refused")
            } finally {
                inFlight--
            }
        }

        fun release(ok: Boolean = true) = gates.removeFirst().complete(ok)
    }

    private suspend fun settle() = repeat(50) { yield() }
    private fun CoroutineScope.saves(server: Server) = ProgressSaves(this) { server.send(it) }

    @Test fun heldPartialIsSentBeforeTheCompletionNeverAfterIt() = runBlocking {
        val server = Server()
        val saves = saves(server)
        assertTrue(saves.partial(path, body(5.0)))          // A: held before the handler
        settle()
        val completion = async { saves.terminal(path, body(40.0, completed = true), 60_000) }
        settle()
        assertEquals("completion waits for A", 1, server.started.size)
        assertFalse("no partial after the terminal fence", saves.partial(path, body(6.0)))
        server.release()                                    // A arrives first …
        settle()
        assertEquals(2, server.started.size)                // … then B, so B is applied last
        assertTrue(server.started[1].body.getBoolean("completed"))
        server.release()
        assertTrue("saved only when its own body was acknowledged", completion.await())
        assertEquals(Outcome.Saved, saves.drainAndClose(null, 1_000))
        assertEquals(listOf("save:5.0", "save:40.0:completed"), server.events)
        assertEquals(1, server.maxInFlight)
    }

    @Test fun newestPendingPartialReplacesOlderUnsentOnes() = runBlocking {
        val server = Server()
        val saves = saves(server)
        saves.partial(path, body(1.0))
        settle()
        saves.partial(path, body(2.0))
        saves.partial(path, body(3.0))
        saves.partial(path, body(4.0))
        server.release()
        settle()
        server.release()
        settle()
        assertEquals(listOf("save:1.0", "save:4.0"), server.events)
        assertEquals(1, server.maxInFlight)
        assertNull(saves.unsaved)
    }

    @Test fun anOlderFailureNeverReplacesANewerBody() = runBlocking {
        val server = Server()
        val saves = saves(server)
        saves.partial(path, body(1.0))
        settle()
        saves.partial(path, body(2.0))
        server.release(ok = false)                          // stale failure of 1.0
        settle()
        server.release()                                    // 2.0 acknowledged
        settle()
        assertNull("acknowledged newer body: nothing unsaved", saves.unsaved)
        assertFalse(saves.unsavedPartial)

        val other = Server()
        val second = saves(other)
        second.partial(path, body(1.0))
        settle()
        second.partial(path, body(2.0))
        other.release()                                     // 1.0 acknowledged
        settle()
        other.release(ok = false)                           // 2.0 refused
        settle()
        assertEquals(2.0, second.unsaved!!.body.getDouble("position"), 0.0)
        assertTrue("a failed newest partial may be offered again while open", second.unsavedPartial)
    }

    @Test fun aTerminalFailureKeepsItsExactBodyAndIsNeverRetried() = runBlocking {
        val server = Server()
        val saves = saves(server)
        val completion = async { saves.terminal(path, body(40.0, completed = true), 60_000) }
        settle()
        server.release(ok = false)
        assertFalse(completion.await())
        assertFalse(saves.partial(path, body(39.0)))
        assertFalse(saves.unsavedPartial)
        settle()
        val outcome = saves.drainAndClose(ProgressSaves.Save(path, body(39.0), terminal = true), 1_000)
        assertTrue(outcome is Outcome.Unsaved)
        val left = (outcome as Outcome.Unsaved).save
        assertTrue(left.body.getBoolean("completed"))
        assertEquals(40.0, left.body.getDouble("position"), 0.0)
        assertEquals("no automatic retry, no later final", 1, server.started.size)
    }

    @Test fun completionIsSavedOnlyForItsOwnAcknowledgement() = runBlocking {
        val server = Server()
        val saves = saves(server)
        saves.partial(path, body(10.0))
        settle()
        val completion = async { saves.terminal(path, body(40.0, completed = true), 60_000) }
        server.release()                                    // the partial succeeds
        settle()
        server.release(ok = false)                          // the completion fails
        assertFalse(completion.await())
        assertTrue(saves.unsaved!!.body.getBoolean("completed"))
    }

    @Test fun completionThenCloseSendsNoSecondFinal() = runBlocking {
        val server = Server().apply { holdAll = false }
        val saves = saves(server)
        assertTrue(saves.terminal(path, body(40.0, completed = true), 1_000))
        val outcome = saves.drainAndClose(ProgressSaves.Save(path, body(12.0), terminal = true), 1_000)
        assertEquals(Outcome.Saved, outcome)
        assertEquals(listOf("save:40.0:completed"), server.events)
    }

    @Test fun finalTeardownBodyIsSentAfterTheHeldPartialThenTheStreamCloses() = runBlocking {
        val server = Server()
        val saves = saves(server)
        saves.partial(path, body(5.0))
        settle()
        val close = async { saves.drainAndClose(ProgressSaves.Save(path, body(9.0), terminal = true), 60_000) }
        settle()
        assertEquals(1, server.started.size)
        server.release()
        settle()
        server.release()
        assertEquals(Outcome.Saved, close.await())
        server.events += "stop"                             // what PlayerScreen.close() sends next
        assertFalse(saves.partial(path, body(10.0)))
        settle()
        assertEquals(listOf("save:5.0", "save:9.0", "stop"), server.events)
    }

    @Test fun anUncooperativeSenderIsAbandonedAtTheDeadlineAndNothingStartsAfterTheStop() = runBlocking {
        val events = mutableListOf<String>()
        val owner = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val release = CompletableDeferred<Unit>()
        val entered = CompletableDeferred<Unit>()
        val saves = ProgressSaves(owner) { save ->
            events += "save:" + save.body.getDouble("position")
            entered.complete(Unit)
            withContext(NonCancellable) { release.await() } // genuinely ignores cancellation
        }
        try {
            saves.partial(path, body(5.0))
            entered.await()
            val result = CompletableDeferred<Outcome>()
            owner.launch { result.complete(saves.drainAndClose(ProgressSaves.Save(path, body(9.0), terminal = true), 150)) }
            // Independent watchdog: even a broken join can be cleaned up by finally.
            val outcome = withTimeoutOrNull(1_500) { result.await() }
            assertTrue("the caller returns while the sender still ignores cancellation", outcome is Outcome.TimedOut)
            assertEquals(9.0, (outcome as Outcome.TimedOut).save!!.body.getDouble("position"), 0.0)
            events += "stop"
            assertFalse(saves.partial(path, body(10.0)))
            assertFalse(saves.terminal(path, body(40.0, completed = true), 100))
            release.complete(Unit)
            settle()
            assertEquals(listOf("save:5.0", "stop"), events)
            assertTrue(saves.isClosed)
        } finally {
            release.complete(Unit)
            owner.cancel()
        }
    }

    @Test fun aCompletionDeadlineSealsTheUnsentBodyBeforeTheCallerStopsItsSession() = runBlocking {
        val server = Server()
        val saves = saves(server)
        saves.partial(path, body(5.0))
        settle()
        assertFalse(saves.terminal(path, body(40.0, completed = true), 100))
        server.events += "stop"
        server.release() // an old response arriving late must not send the completion now
        settle()
        assertEquals(listOf("save:5.0", "stop"), server.events)
        assertTrue("the completion caller can now stop without a later queued write", saves.isClosed)
        assertEquals(40.0, saves.unsaved!!.body.getDouble("position"), 0.0)
        assertTrue(saves.unsaved!!.body.getBoolean("completed"))
    }

    @Test fun cancellingACompletionCallerLeavesTheOwnedStreamForBoundedTeardown() = runBlocking {
        val server = Server()
        val saves = saves(server)
        saves.partial(path, body(5.0))
        settle()
        val caller = async { saves.terminal(path, body(40.0, completed = true), 60_000) }
        settle()
        caller.cancel()
        caller.join()
        assertFalse("caller cancellation does not lose the queued terminal body", saves.isClosed)
        val close = async { saves.drainAndClose(null, 1_000) }
        server.release()
        settle()
        assertEquals(2, server.started.size)
        server.release()
        assertEquals(Outcome.Saved, close.await())
        assertEquals(listOf("save:5.0", "save:40.0:completed"), server.events)
    }

    @Test fun ownershipLossDropsUnsentSavesAndKeepsNothing() = runBlocking {
        val server = Server()
        val saves = saves(server)
        saves.partial(path, body(5.0))
        settle()
        saves.partial(path, body(6.0))                      // pending, never started
        saves.abandon()
        settle()
        assertEquals(1, server.started.size)
        assertNull("no unsaved body to write later", saves.unsaved)
        assertFalse(saves.partial(path, body(7.0)))
        assertFalse(saves.terminal(path, body(40.0, completed = true), 100))
        settle()
        assertEquals(listOf("save:5.0"), server.events)
    }

    @Test fun theBodyIsCapturedWhenOffered() = runBlocking {
        val server = Server().apply { holdAll = false }
        val saves = saves(server)
        val live = body(5.0)
        saves.partial(path, live)
        live.put("position", 99.0).put("grant", "changed")
        settle()
        val sent = server.started.single()
        assertEquals(5.0, sent.body.getDouble("position"), 0.0)
        assertFalse(sent.body.has("grant"))
        assertEquals(path, sent.path)
    }

    @Test fun manyOffersNeverOverlap() = runBlocking {
        val server = Server()
        val saves = saves(server)
        for (i in 1..20) {
            saves.partial(path, body(i.toDouble()))
            settle()
            if (server.gates.isNotEmpty()) server.release()
            settle()
        }
        while (server.gates.isNotEmpty()) {
            server.release(); settle()
        }
        assertEquals(1, server.maxInFlight)
        assertEquals(20.0, server.started.last().body.getDouble("position"), 0.0)
    }
}
