package local.lantern.client.ui

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PlayerHudTest {
    @Test
    fun scrubPointerKeyStaysStableAsRecordingDurationGrows() {
        val initial = scrubPointerKey(canSeek = true, durationSeconds = 120.0)
        val grown = scrubPointerKey(canSeek = true, durationSeconds = 180.0)
        assertEquals(initial, grown)
        assertNotEquals(initial, scrubPointerKey(canSeek = true, durationSeconds = 0.0))
        assertNotEquals(initial, scrubPointerKey(canSeek = false, durationSeconds = 120.0))
    }

    @Test
    fun scrubPositionUsesLatestDurationAcrossGrowingRecording() {
        assertNull(scrubPositionFor(xPx = 50f, widthPx = 0, durationSeconds = 120.0))
        assertNull(scrubPositionFor(xPx = 50f, widthPx = 100, durationSeconds = 0.0))
        assertEquals(60.0, scrubPositionFor(xPx = 50f, widthPx = 100, durationSeconds = 120.0)!!, 0.001)
        assertEquals(90.0, scrubPositionFor(xPx = 50f, widthPx = 100, durationSeconds = 180.0)!!, 0.001)
        assertEquals(0.0, scrubPositionFor(xPx = -20f, widthPx = 100, durationSeconds = 180.0)!!, 0.001)
        assertEquals(180.0, scrubPositionFor(xPx = 200f, widthPx = 100, durationSeconds = 180.0)!!, 0.001)
    }

    @Test
    fun cancelledScrubScopeClearsActiveDragAndLeavesIdleScopeUntouched() = runBlocking {
        var dragging = false
        var preview: Double? = null
        val dragEvents = mutableListOf<Boolean>()
        val started = CompletableDeferred<Unit>()
        val gate = CompletableDeferred<Unit>()

        val activeJob = launch {
            runScrubDragScope(
                isDragging = { dragging },
                cancelDrag = {
                    dragging = false
                    preview = null
                    dragEvents += false
                },
            ) {
                dragging = true
                preview = 45.0
                dragEvents += true
                started.complete(Unit)
                gate.await()
            }
        }
        started.await()
        activeJob.cancel()
        activeJob.join()

        assertFalse(dragging)
        assertNull(preview)
        assertEquals(listOf(true, false), dragEvents)

        val idleStarted = CompletableDeferred<Unit>()
        val idleGate = CompletableDeferred<Unit>()
        var idleCancelled = false
        val idleJob = launch {
            runScrubDragScope(
                isDragging = { false },
                cancelDrag = { idleCancelled = true },
            ) {
                idleStarted.complete(Unit)
                idleGate.await()
            }
        }
        idleStarted.await()
        idleJob.cancel()
        idleJob.join()
        assertFalse(idleCancelled)
        assertTrue(dragEvents.size == 2)
    }
}
