package local.lantern.client

import androidx.media3.exoplayer.DecoderCounters
import local.lantern.client.playback.EpochTracker
import local.lantern.client.playback.PlayerClock
import local.lantern.client.playback.SnapshotClock
import local.lantern.client.playback.SnapshotSeeks
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlinx.coroutines.runBlocking

/**
 * The exact snapshot clock: playback-thread epochs (EpochTracker) paired with
 * main-thread seek requests (SnapshotSeeks). Each test scripts the order in
 * which Media3 1.11.1 delivers real calls: renderer enable/reset with renderer
 * time = period time + offset, sample reads in decode order, the frame callback
 * just before a release, and the PRE/POST bracket messages around a seek.
 */
class SnapshotClockTest {
    private val second = 1_000_000L
    private val offset = 1_000_000_000_000L // Media3's initial renderer offset

    private inner class Rig(independent: Boolean, startsUs: List<Long> = (0..30).map { it * second }, ended: Boolean = true, windowOffsetUs: Long = 0) {
        val events = mutableListOf<EpochTracker.Event>()
        val tracker = EpochTracker { events += it }
        val seeks = SnapshotSeeks()
        val playlist = SnapshotClock.Playlist(startsUs, independent, ended, windowOffsetUs)
        val counters = DecoderCounters()
        val steps = mutableListOf<SnapshotSeeks.Step>()

        /** Prepare at [positionUs]: the enable epoch, then Media3 announces this enable's counters on the main thread. */
        fun enable(positionUs: Long) {
            tracker.onEnable(positionUs + offset, offset)
            tracker.publishCounters(counters)
        }

        fun reset(periodUs: Long) = tracker.onReset(periodUs + offset, true)
        fun sample(us: Long, key: Boolean = false) = tracker.onSample(us, key)
        fun frame(us: Long) = tracker.onFrame(us)

        /** Main thread: deliver everything the playback thread posted, in order. */
        fun deliver(): List<SnapshotSeeks.Step> {
            val posted = events.toList()
            events.clear()
            val out = posted.flatMap { seeks.onEvent(it) }
            steps += out
            return out
        }

        fun request(kind: SnapshotSeeks.Kind, targetUs: Long, ambiguous: Boolean = false, playlist: SnapshotClock.Playlist? = this.playlist) =
            seeks.request(kind, playlist, targetUs, ambiguous)

        /** A seek Media3 adjusts to [segmentUs]: PRE, the real reset, then POST. */
        fun seek(t: SnapshotSeeks.Ticket, segmentUs: Long, between: () -> Unit = {}) {
            tracker.before(t.id)
            reset(segmentUs)
            between()
            tracker.after(t.id)
        }

        fun settled() = steps.filterIsInstance<SnapshotSeeks.Step.Settled>()
        fun exact() = settled().last().verdict as SnapshotClock.Verdict.Exact
    }

    /** A settled request's result (asserting it is settled). */
    private fun SnapshotSeeks.Ticket.result(): Boolean {
        assertTrue(done.isCompleted)
        return runBlocking { done.await() }
    }

    private fun gop(rig: Rig, keyUs: Long, frames: Int, frameUs: Long = 40_000) {
        rig.sample(keyUs, key = true)
        for (i in 1 until frames) rig.sample(keyUs + i * frameUs)
    }

    // ------------------------------------------------------- request millisecond

    @Test fun aTargetJustBeforeAWholeSecondBoundaryStaysInItsSegment() {
        val starts = (0..10).map { it * second }
        // 31.079 s shown, 80 ms lead, minus 30 s: 0.9990000000000023 s.
        val target = 31.079 - 0.08 - 30
        assertEquals(1000L, Math.floor(target * 1000).toLong() + 1) // the old request crossed into segment 1
        val us = SnapshotClock.playlistUs(target)
        assertEquals(999_000L, us)
        assertEquals(0L, SnapshotClock.segmentStartUs(starts, us))
        assertEquals(0L, SnapshotClock.requestMs(starts, us))
    }

    @Test fun aFractionalSegmentStartIsRequestedAtItsFirstWholeMillisecond() {
        val starts = listOf(0L, 10_021_300L, 12_021_300L, 14_000_000L)
        val us = SnapshotClock.playlistUs(10.0213)
        // Flooring would request 10 021 ms, which PREVIOUS_SYNC maps to the previous segment.
        assertEquals(0L, SnapshotClock.segmentStartUs(starts, 10_021_000L))
        assertEquals(10_022L, SnapshotClock.requestMs(starts, us))
        assertEquals(10_021_300L, SnapshotClock.segmentStartUs(starts, 10_022_000L))
        // Just before the next fractional start, the same segment and millisecond.
        assertEquals(10_022L, SnapshotClock.requestMs(starts, SnapshotClock.playlistUs(12.0212)))
        assertEquals(12_022L, SnapshotClock.requestMs(starts, 12_021_300L))
        // Before the first segment: Media3 stays in bounds.
        assertEquals(0L, SnapshotClock.requestMs(starts, -5L))
    }

    @Test fun aSegmentWithNoWholeMillisecondInsideHasNoRequest() {
        val starts = listOf(0L, 999_500L, 999_900L, 2 * second)
        assertNull(SnapshotClock.requestMs(starts, 999_600L))
        assertEquals(1000L, SnapshotClock.requestMs(starts, 999_950L))
        assertNull(SnapshotClock.requestMs(emptyList(), 0L))
    }

    // ----------------------------------------------------------- independent opens

    @Test fun aNativeAdaptiveOpenMeasuresEightyMillisecondsFromItsRealReset() {
        val rig = Rig(independent = true)
        // Prepared at the unaligned 1 ms; a pre-alignment picture renders in the enable epoch.
        rig.enable(1_000)
        gop(rig, 80_000, 3)
        rig.frame(80_000)
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.OPEN, 0)
        assertEquals(0L, t.requestMs)
        rig.seek(t, 0)
        gop(rig, 80_000, 5)
        rig.frame(80_000)
        val steps = rig.deliver()
        assertTrue(steps.first() is SnapshotSeeks.Step.Started)
        assertEquals(80_000L, rig.exact().leadUs)
        assertFalse(rig.exact().tail)
        assertTrue(t.done.isCompleted)
        rig.frame(10_080_000)
        val clock = rig.seeks.clock(rig.tracker.latestFrame) as PlayerClock.Exact
        assertEquals(10.08, clock.seconds, 1e-9)
        assertEquals(0.08, clock.lead, 1e-9)
    }

    @Test fun aPictureRenderedBeforeTheResetIsNeverTheNewEpochsPicture() {
        val rig = Rig(independent = true)
        rig.enable(20 * second)
        rig.deliver()
        val t0 = rig.request(SnapshotSeeks.Kind.OPEN, 20 * second)
        rig.seek(t0, 20 * second)
        gop(rig, 20 * second, 5)
        rig.frame(20 * second)
        rig.deliver()
        // Playing at 20.2 s; a -30 s style seek to the same segment start.
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 20 * second)
        rig.tracker.before(t.id)
        rig.frame(20_200_000) // old picture released after PRE, before Media3's reset: old epoch
        rig.reset(20 * second)
        // Pictures of the new epoch may render before POST arrives: they still belong to it.
        gop(rig, 20_021_300, 3)
        rig.frame(20_021_300)
        rig.tracker.after(t.id)
        rig.deliver()
        assertEquals(21_300L, rig.exact().leadUs)
    }

    @Test fun epochFactsBeforeTheAckAreKeptAndPairedOnTheAck() {
        val rig = Rig(independent = true)
        rig.enable(0)
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.OPEN, 0)
        rig.tracker.before(t.id)
        rig.reset(0)
        gop(rig, 40_000, 2)
        rig.frame(40_000)
        // Deliver the epoch facts first, as a reordered main queue would.
        rig.deliver()
        assertTrue(rig.settled().isEmpty())
        rig.tracker.after(t.id)
        rig.deliver()
        assertEquals(40_000L, rig.exact().leadUs)
    }

    @Test fun anUnadjustedOpenIsMisalignedAndTheRealignmentIsProven() {
        val rig = Rig(independent = true)
        rig.enable(1_000)
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.OPEN, 0)
        rig.tracker.before(t.id)
        rig.reset(1_000) // Media3 did not know the video rendition yet
        rig.tracker.after(t.id)
        rig.sample(0, key = true)
        rig.sample(40_000)
        rig.frame(40_000)
        assertTrue(rig.deliver().single() is SnapshotSeeks.Step.Misaligned)
        val again = rig.request(SnapshotSeeks.Kind.OPEN, 0)
        assertTrue(t.done.isCompleted)
        assertFalse(t.result())
        rig.seek(again, 0)
        gop(rig, 0, 3)
        rig.frame(0)
        rig.deliver()
        assertEquals(0L, rig.exact().leadUs)
    }

    @Test fun anOpenWhoseFirstPictureIsNotItsKeyframeIsUnprovable() {
        val rig = Rig(independent = false)
        rig.enable(0)
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.OPEN, 4 * second)
        rig.seek(t, 4 * second)
        // Decoding started at the previous segment's keyframe (no independent segments).
        gop(rig, 3 * second, 25)
        rig.counters.skippedOutputBufferCount += 23
        rig.frame(4_000_000) // a picture of the previous segment within the 80 ms lead
        gop(rig, 4_080_000, 16)
        rig.deliver()
        val verdict = rig.settled().last().verdict
        assertTrue(verdict is SnapshotClock.Verdict.Unprovable)
        assertFalse(t.result())
    }

    // -------------------------------------------- native copy (no independent tag)

    @Test fun aCopySeekDecodedFromThePreviousKeyframeWaitsForTheWholeWindow() {
        val rig = Rig(independent = false)
        rig.enable(0)
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 4 * second + 500_000)
        assertEquals(4_000L, t.requestMs)
        rig.seek(t, 4 * second)
        gop(rig, 3 * second, 25) // pre-roll, decode-only
        rig.counters.skippedOutputBufferCount += 25
        rig.sample(4_021_300, key = true)
        rig.frame(4_021_300)
        assertTrue(rig.deliver().isEmpty()) // proven only once the window was read
        // Its first picture is released but not proven yet: no number for it.
        assertEquals(PlayerClock.Unknown, rig.seeks.clock(rig.tracker.latestFrame))
        for (i in 1..14) rig.sample(4_021_300 + i * 40_000L)
        rig.deliver()
        val exact = rig.exact()
        assertEquals(21_300L, exact.leadUs)
        assertFalse(exact.tail)
    }

    @Test fun twoKeyframesInsideTheWindowCannotBeToldApart() {
        val rig = Rig(independent = false)
        rig.enable(0)
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 4 * second)
        rig.seek(t, 4 * second)
        rig.sample(3_900_000, key = true)
        rig.counters.skippedOutputBufferCount += 1
        rig.sample(4_010_000, key = true)
        rig.frame(4_010_000)
        rig.sample(4_090_000, key = true)
        rig.sample(4_700_000)
        rig.deliver()
        val v = rig.settled().last().verdict as SnapshotClock.Verdict.Unprovable
        assertTrue(v.reason.contains("2 keyframes"))
    }

    @Test fun aSeekShowingPreviousSegmentPicturesStillProvesItsLead() {
        val rig = Rig(independent = false)
        rig.enable(0)
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 4 * second)
        rig.seek(t, 4 * second)
        // Previous GOP (pipeline 3.0-3.96 s) appears at 3.08-4.04 s: its last two pictures follow the reset.
        gop(rig, 3_080_000, 25)
        rig.counters.skippedOutputBufferCount += 23
        rig.frame(4_000_000)
        gop(rig, 4_080_000, 16)
        rig.deliver()
        val exact = rig.exact()
        assertEquals(80_000L, exact.leadUs)
        assertTrue(exact.tail)
    }

    @Test fun theEndOfTheStreamCoversTheWindow() {
        val rig = Rig(independent = false)
        rig.enable(0)
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 29 * second)
        rig.seek(t, 29 * second)
        rig.sample(29 * second, key = true)
        rig.frame(29 * second)
        rig.deliver()
        assertTrue(rig.settled().isEmpty())
        rig.tracker.onEndOfStream()
        rig.deliver()
        assertEquals(0L, rig.exact().leadUs)
    }

    @Test fun nativeCopyReAnchorsBetweenSeeksAndEachEpochKeepsItsOwnLead() {
        val rig = Rig(independent = true)
        rig.enable(0)
        rig.deliver()
        val a = rig.request(SnapshotSeeks.Kind.SEEK, 10 * second)
        rig.seek(a, 10 * second)
        gop(rig, 10 * second, 3)
        rig.frame(10 * second)
        rig.deliver()
        assertEquals(0.0, (rig.seeks.clock(rig.tracker.latestFrame) as PlayerClock.Exact).lead, 0.0)
        val b = rig.request(SnapshotSeeks.Kind.SEEK, 20 * second)
        // The queued target is not the picture: the proven 10 s picture is still the one shown.
        assertEquals(PlayerClock.Exact(10.0, 0.0), rig.seeks.clock(rig.tracker.latestFrame))
        rig.seek(b, 20 * second)
        gop(rig, 20_021_300, 3)
        rig.frame(20_021_300)
        rig.deliver()
        assertEquals(0.0213, (rig.seeks.clock(rig.tracker.latestFrame) as PlayerClock.Exact).lead, 1e-9)
    }

    // ------------------------------------------------------------- gates

    @Test fun moreSkipsThanPreRollSamplesOrAnyEarlyDropIsUnprovable() {
        for (drop in listOf(false, true)) {
            val rig = Rig(independent = true)
            rig.enable(0)
            rig.deliver()
            val t = rig.request(SnapshotSeeks.Kind.SEEK, 5 * second)
            rig.seek(t, 5 * second)
            gop(rig, 5 * second, 3)
            if (drop) rig.counters.droppedBufferCount += 1 else rig.counters.skippedOutputBufferCount += 1
            rig.frame(5 * second)
            rig.deliver()
            assertTrue(rig.settled().last().verdict is SnapshotClock.Verdict.Unprovable)
        }
    }

    @Test fun countersOfAnotherEnableNeverVouchForThisEpoch() {
        val rig = Rig(independent = true)
        rig.enable(0)
        rig.deliver()
        // A second announcement without a matching renderer enable.
        rig.tracker.publishCounters(DecoderCounters())
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 5 * second)
        rig.seek(t, 5 * second)
        gop(rig, 5 * second, 3)
        rig.frame(5 * second)
        rig.deliver()
        val v = rig.settled().last().verdict as SnapshotClock.Verdict.Unprovable
        assertTrue(v.reason.contains("counters"))
    }

    @Test fun samplesSkippedUnreadAreUnprovable() {
        val rig = Rig(independent = true)
        rig.enable(0)
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 5 * second)
        rig.seek(t, 5 * second)
        rig.tracker.onSkipped(4)
        gop(rig, 5 * second, 3)
        rig.frame(5 * second)
        rig.deliver()
        assertTrue(rig.settled().last().verdict is SnapshotClock.Verdict.Unprovable)
    }

    @Test fun aReplacedStreamOffsetIsNeverMapped() {
        val rig = Rig(independent = true)
        rig.enable(0)
        rig.deliver()
        rig.tracker.onReplaceStream(offset + 30 * second)
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 5 * second)
        rig.seek(t, 5 * second)
        gop(rig, 5 * second, 3)
        rig.frame(5 * second)
        rig.deliver()
        val v = rig.settled().last().verdict as SnapshotClock.Verdict.Unprovable
        assertTrue(v.reason.contains("offset"))
    }

    @Test fun anOpenPlaylistAWindowOffsetOrAnAmbiguousRendererAreUnprovable() {
        val cases = listOf(
            Rig(independent = true, ended = false) to false,
            Rig(independent = true, windowOffsetUs = 5) to false,
            Rig(independent = true) to true,
        )
        for ((rig, ambiguous) in cases) {
            rig.enable(0)
            rig.deliver()
            val t = rig.request(SnapshotSeeks.Kind.SEEK, 5 * second, ambiguous)
            rig.seek(t, 5 * second)
            gop(rig, 5 * second, 3)
            rig.frame(5 * second)
            rig.deliver()
            assertTrue(rig.settled().last().verdict is SnapshotClock.Verdict.Unprovable)
        }
        val rig = Rig(independent = true)
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 5 * second, playlist = null)
        assertNull(t.requestMs)
        assertTrue(rig.seeks.refuse(t, "no playlist").single() is SnapshotSeeks.Step.Settled)
        assertFalse(t.result())
    }

    // ------------------------------------------------- no-op, repeats, lifecycle

    @Test fun aSameMillisecondNoOpReusesOnlyTheSameProvenPicture() {
        val rig = Rig(independent = true)
        rig.enable(0)
        rig.deliver()
        // Clamped oldest at 0, paused: the first request is proven...
        val t = rig.request(SnapshotSeeks.Kind.OPEN, 0)
        rig.seek(t, 0)
        gop(rig, 0, 3)
        rig.frame(0)
        rig.deliver()
        // ...and a second one resolves to the current millisecond: Media3 resets nothing.
        val again = rig.request(SnapshotSeeks.Kind.SEEK, 0)
        rig.tracker.before(again.id)
        rig.tracker.after(again.id)
        rig.deliver()
        assertTrue(again.result())
        assertEquals(0L, rig.exact().leadUs)
    }

    @Test fun aNoOpWithoutAProvenPictureFailsPromptly() {
        val rig = Rig(independent = true)
        rig.enable(0)
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.OPEN, 0)
        rig.tracker.before(t.id)
        rig.tracker.after(t.id)
        rig.deliver()
        assertTrue(t.done.isCompleted)
        assertFalse(t.result())
    }

    @Test fun aReplacedRequestsLateAckAndEpochNeverSettleItsSuccessor() {
        val rig = Rig(independent = true)
        rig.enable(0)
        rig.deliver()
        val first = rig.request(SnapshotSeeks.Kind.SEEK, 5 * second)
        rig.seek(first, 5 * second)
        val successor = rig.request(SnapshotSeeks.Kind.SEEK, 9 * second)
        assertFalse(first.result())
        // The first request's picture and ack arrive late.
        gop(rig, 5 * second, 3)
        rig.frame(5 * second)
        rig.deliver()
        assertTrue(rig.settled().isEmpty())
        assertFalse(successor.done.isCompleted)
        rig.seek(successor, 9 * second)
        gop(rig, 9 * second, 3)
        rig.frame(9 * second)
        rig.deliver()
        assertEquals(successor.id, rig.settled().last().ticket.id)
    }

    @Test fun aLaterResetBeforeProofReTargetsTheSameRequest() {
        val rig = Rig(independent = false)
        rig.enable(0)
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.OPEN, 6 * second)
        rig.seek(t, 6 * second)
        // A carried audio choice resets every renderer at the same paused point.
        rig.reset(6 * second)
        gop(rig, 6 * second, 16)
        rig.frame(6 * second)
        rig.deliver()
        assertEquals(0L, rig.exact().leadUs)
        assertEquals(t.id, rig.settled().last().ticket.id)
    }

    @Test fun anUnrequestedMidSegmentResetWithoutSourceIsRefusedNeverRewound() {
        val rig = Rig(independent = true)
        rig.enable(0)
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 5 * second)
        rig.seek(t, 5 * second)
        gop(rig, 5 * second, 3)
        rig.frame(5 * second)
        rig.deliver()
        // A track change resets the renderer mid-segment.
        rig.reset(5_400_000)
        rig.sample(5 * second, key = true)
        rig.frame(5_400_000)
        // No transport action: without the picture's source it is refused (explicit recovery), and
        // the new picture never gets a number.
        val step = rig.deliver().single() as SnapshotSeeks.Step.Settled
        assertEquals(SnapshotSeeks.Kind.IMPLICIT, step.ticket.kind)
        assertTrue(step.verdict is SnapshotClock.Verdict.Unprovable)
        assertEquals(PlayerClock.Unknown, rig.seeks.clock(rig.tracker.latestFrame))
    }

    @Test fun anUnrequestedResetAtASegmentStartIsProvenLikeASeek() {
        val rig = Rig(independent = true)
        rig.enable(0)
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 5 * second)
        rig.seek(t, 5 * second)
        gop(rig, 5 * second, 3)
        rig.frame(5 * second)
        rig.deliver()
        rig.reset(7 * second)
        gop(rig, 7_080_000, 3)
        rig.frame(7_080_000)
        rig.deliver()
        val last = rig.settled().last()
        assertEquals(SnapshotSeeks.Kind.IMPLICIT, last.ticket.kind)
        assertEquals(80_000L, (last.verdict as SnapshotClock.Verdict.Exact).leadUs)
    }

    @Test fun clearingTheInstanceEndsAPendingRequestAndForgetsTheClock() {
        val rig = Rig(independent = true)
        rig.enable(0)
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 5 * second)
        rig.tracker.before(t.id)
        rig.seeks.reset()
        assertFalse(t.result())
        assertEquals(PlayerClock.Unknown, rig.seeks.clock(rig.tracker.latestFrame))
        // The cleared instance's late events change nothing.
        rig.reset(5 * second)
        rig.tracker.after(t.id)
        gop(rig, 5 * second, 3)
        rig.frame(5 * second)
        assertTrue(rig.deliver().isEmpty())
        assertEquals(PlayerClock.Unknown, rig.seeks.clock(rig.tracker.latestFrame))
    }

    @Test fun aDisableBeforeTheFirstPictureIsUnprovable() {
        val rig = Rig(independent = true)
        rig.enable(0)
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 5 * second)
        rig.seek(t, 5 * second)
        rig.tracker.onDisable()
        rig.deliver()
        assertNotNull(rig.settled().lastOrNull())
        assertFalse(t.result())
    }

    // ------------------------------------------ picture time, not playback position

    /**
     * Retained TV native-adaptive pauses (android-clock-integration-20261111/
     * video-time-versus-player-position.json): source pictures 1169 and 487 map
     * to pipeline 46.800 and 19.520 (view.start 0). Media3 reported playback
     * positions 46.834 and 19.575 and last video presentation times 46.880 and
     * 19.600, with an 80 ms video lead.
     */
    @Test fun aPausedPictureMapsFromItsVideoPresentationTimeNotThePlaybackPosition() {
        val rows = listOf(
            Triple(46_880_000L, 46.834, 46.800),
            Triple(19_600_000L, 19.575, 19.520),
        )
        for ((pictureUs, playerPosition, pipeline) in rows) {
            val rig = Rig(independent = true, startsUs = (0..60).map { it * second })
            rig.enable(0)
            rig.deliver()
            val segment = pictureUs / second * second
            val t = rig.request(SnapshotSeeks.Kind.SEEK, segment)
            rig.seek(t, segment)
            gop(rig, segment + 80_000, 25)
            rig.frame(segment + 80_000)
            rig.deliver()
            assertEquals(80_000L, rig.exact().leadUs)
            var us = segment + 80_000
            while (us < pictureUs) { us += 40_000; rig.frame(us) } // played on, then paused
            val clock = rig.seeks.clock(rig.tracker.latestFrame) as PlayerClock.Exact
            assertEquals(pictureUs / 1e6, clock.seconds, 1e-9)
            assertEquals(pipeline, clock.seconds - clock.lead, 1e-9)
            // The refuted mapping: the lead subtracted from the playback position misses by over 20 ms.
            assertTrue(Math.abs(playerPosition - 0.08 - pipeline) > 0.02)
        }
    }

    @Test fun aPictureOfANewerUnprovenEpochIsNeverMapped() {
        val rig = Rig(independent = true)
        rig.enable(0)
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 5 * second)
        rig.seek(t, 5 * second)
        gop(rig, 5_080_000, 3)
        rig.frame(5_080_000)
        rig.frame(5_120_000)
        rig.deliver()
        assertEquals(5.12, (rig.seeks.clock(rig.tracker.latestFrame) as PlayerClock.Exact).seconds, 1e-9)
        rig.reset(5 * second) // not yet delivered
        // Until the reset, the proven picture keeps its number...
        assertEquals(5.12, (rig.seeks.clock(rig.tracker.latestFrame) as PlayerClock.Exact).seconds, 1e-9)
        rig.frame(5_080_000)
        // ...and a picture of the new, unproven epoch supersedes it as unknown, never as the old number.
        assertEquals(PlayerClock.Unknown, rig.seeks.clock(rig.tracker.latestFrame))
    }
}
