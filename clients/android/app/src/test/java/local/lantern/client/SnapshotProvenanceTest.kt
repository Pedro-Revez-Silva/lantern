package local.lantern.client

import androidx.media3.common.C
import androidx.media3.common.DataReader
import androidx.media3.common.Format
import androidx.media3.common.util.ParsableByteArray
import androidx.media3.exoplayer.DecoderCounters
import androidx.media3.extractor.TrackOutput
import kotlinx.coroutines.runBlocking
import local.lantern.client.playback.EpochTracker
import local.lantern.client.playback.PlayerClock
import local.lantern.client.playback.SnapshotClock
import local.lantern.client.playback.SnapshotSeeks
import local.lantern.client.playback.SourceProvenance
import local.lantern.client.playback.VideoTap
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The clock proven from source provenance: which load (playlist segment) each
 * sample the renderer reads came from. Loads are fed through the real
 * [VideoTap] in loader order; renderer reads and releases through the real
 * [EpochTracker]; pairing and the shown clock through the real [SnapshotSeeks].
 * Copy-style playlists here have NO independent-segments tag.
 */
class SnapshotProvenanceTest {
    private val second = 1_000_000L
    private val offset = 1_000_000_000_000L
    private val frame = 40_000L

    private inner class Rig(independent: Boolean = false) {
        val events = mutableListOf<EpochTracker.Event>()
        val sources = SourceProvenance()
        val tracker = EpochTracker(sources) { events += it }
        val seeks = SnapshotSeeks().also { it.sources = sources }
        val counters = DecoderCounters()
        val steps = mutableListOf<SnapshotSeeks.Step>()
        val playlist = SnapshotClock.Playlist(
            (0..90).map { it * second }, independent, true, 0,
            (0..90).associate { SnapshotClock.SegmentKey("seg/$it", 0) to it * second },
        )
        private val sink = object : TrackOutput {
            override fun format(format: Format) = Unit
            override fun sampleData(input: DataReader, length: Int, allowEndOfInput: Boolean, sampleDataPart: Int): Int = length
            override fun sampleData(data: ParsableByteArray, length: Int, sampleDataPart: Int) = Unit
            override fun sampleMetadata(timeUs: Long, flags: Int, size: Int, offset: Int, cryptoData: TrackOutput.CryptoData?) = Unit
        }
        /** One extractor chain (reused across consecutive chunks). */
        var tap = VideoTap(sink, sources)

        /** A fresh extractor (after a full reset Media3 creates a new one). */
        fun newExtractor() { tap = VideoTap(sink, sources) }

        /** The loader reads segment [n] whole; [times] are its samples in decode order (first = keyframe unless [keys] says). */
        fun load(n: Int, times: List<Long>, keys: (Int) -> Boolean = { it == 0 }) {
            sources.opened("seg/$n", 0)
            times.forEachIndexed { i, t ->
                tap.sampleData(ParsableByteArray(8), 8, TrackOutput.SAMPLE_DATA_PART_MAIN)
                tap.sampleMetadata(t, if (keys(i)) C.BUFFER_FLAG_KEY_FRAME else 0, 8, 0, null)
            }
            sources.closed()
        }

        fun grid(firstUs: Long, count: Int) = (0 until count).map { firstUs + it * frame }

        fun enable(positionUs: Long) {
            tracker.onEnable(positionUs + offset, offset)
            tracker.publishCounters(counters)
        }

        fun request(kind: SnapshotSeeks.Kind, targetUs: Long) = seeks.request(kind, playlist, targetUs, false)

        fun seek(t: SnapshotSeeks.Ticket, resetUs: Long) {
            tracker.before(t.id)
            tracker.onReset(resetUs + offset, true)
            tracker.after(t.id)
        }

        fun read(us: Long, key: Boolean = false) = tracker.onSample(us, key)
        fun frame(us: Long) = tracker.onFrame(us)

        fun deliver(): List<SnapshotSeeks.Step> {
            val posted = events.toList()
            events.clear()
            return posted.flatMap { seeks.onEvent(it) }.also { steps += it }
        }

        fun settled() = steps.filterIsInstance<SnapshotSeeks.Step.Settled>()
        fun clock() = seeks.clock(tracker.latestFrame)
    }

    private fun SnapshotSeeks.Ticket.result(): Boolean {
        assertTrue(done.isCompleted)
        return runBlocking { done.await() }
    }

    /** Its pipeline point, view.start 0. */
    private fun PlayerClock.point() = (this as PlayerClock.Exact).let { it.seconds - it.lead }

    // ------------------------------------------- all-I and short GOPs (copy)

    @Test fun anAllIntraCopyOpenIsProvenAtItsBoundaryWithoutTheIndependentTag() {
        val rig = Rig()
        rig.enable(4 * second + 1_000)
        rig.load(3, rig.grid(3 * second, 25)) { true }
        rig.load(4, rig.grid(4 * second, 25)) { true }
        val t = rig.request(SnapshotSeeks.Kind.OPEN, 4 * second)
        rig.seek(t, 4 * second)
        // Every picture is a keyframe: 4.00, 4.04, 4.08 ... all lie in the first 0.5 s.
        for (us in rig.grid(4 * second, 14)) rig.read(us, key = true)
        rig.frame(4 * second)
        val steps = rig.deliver()
        assertTrue(steps.first() is SnapshotSeeks.Step.Started)
        val exact = rig.settled().single().verdict as SnapshotClock.Verdict.Exact
        assertEquals(0L, exact.leadUs)
        assertTrue(exact.sourced)
        assertTrue(t.result())
        assertEquals(4.0, rig.clock().point(), 1e-9)
    }

    /**
     * The shape root reproduced on the phone (android-clock-short-gop-20261111):
     * a native-copy snapshot whose first served segment is all-I, 20 keyframes in
     * 0.8 s, opened at segment 0 and paused until its first picture. APK 781
     * played it; 163-v3 refused it with "3 keyframes in the window".
     */
    @Test fun theReproducedAllIntraNativeCopyOpenAtSegmentZeroIsProvenWhilePaused() {
        val rig = Rig()
        rig.enable(1_000) // prepared at the unaligned 1 ms
        rig.load(0, rig.grid(0, 20)) { true }
        val t = rig.request(SnapshotSeeks.Kind.OPEN, 0)
        assertEquals(0L, t.requestMs)
        rig.seek(t, 0)
        // Paused at the open: the renderer reads what its decoder accepts, all keyframes in the window.
        for (us in rig.grid(0, 8)) rig.read(us, key = true)
        rig.frame(0)
        val steps = rig.deliver()
        assertTrue(steps.first() is SnapshotSeeks.Step.Started)
        val exact = rig.settled().single().verdict as SnapshotClock.Verdict.Exact
        assertEquals(0L, exact.leadUs)
        assertTrue(t.result())
        assertEquals(0.0, rig.clock().point(), 1e-9)
    }

    @Test fun theSameAllIntraFactsWithoutSourceProvenanceAreStillRefused() {
        // Control: the uniqueness guard remains for pictures without a known load.
        val facts = SnapshotClock.Facts(
            1, SnapshotClock.Cause.RESET, 4 * second, SnapshotClock.Sample(4 * second, true),
            listOf(4 * second, 4_040_000L, 4_080_000L), 0, 0, true, 4 * second, true, 0, 0,
        )
        val playlist = SnapshotClock.Playlist(listOf(0L, 4 * second, 6 * second), false, true, 0)
        assertTrue(SnapshotClock.verify(playlist, 4 * second, true, facts) is SnapshotClock.Verdict.Unprovable)
        // With independent segments the first sample is the chunk's own.
        assertTrue(SnapshotClock.verify(playlist.copy(independent = true), 4 * second, true, facts) is SnapshotClock.Verdict.Exact)
    }

    @Test fun anInBufferShortGopSeekMapsPreviousSegmentTailPicturesToTheirOwnSegment() {
        val rig = Rig()
        rig.enable(0)
        // 80 ms lead, a keyframe every 4 pictures (short closed GOPs): segment 3's last
        // keyframe 3.88 and pictures up to 4.04 lie at or after 4.0 in Media3 time.
        rig.load(3, rig.grid(3_080_000, 25)) { it % 4 == 0 }
        rig.load(4, rig.grid(4_080_000, 25)) { it % 4 == 0 }
        rig.deliver()
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 4 * second)
        rig.seek(t, 4 * second)
        // Time-based in-buffer seek: decoding starts at segment 3's keyframe 3.88.
        rig.read(3_880_000, key = true)
        for (us in listOf(3_920_000L, 3_960_000L, 4_000_000L, 4_040_000L)) rig.read(us)
        rig.read(4_080_000, key = true)
        rig.counters.skippedOutputBufferCount += 3 // 3.88, 3.92, 3.96 decode-only
        rig.frame(4_000_000) // segment 3's picture at pipeline 3.92
        rig.deliver()
        val exact = rig.settled().single().verdict as SnapshotClock.Verdict.Exact
        assertEquals(80_000L, exact.leadUs)
        assertTrue(exact.tail)
        // Never identified as segment 4's first picture: it is shown as 3.92.
        assertEquals(3.92, rig.clock().point(), 1e-9)
        rig.frame(4_080_000)
        assertEquals(4.0, rig.clock().point(), 1e-9)
    }

    @Test fun anOpenWhoseFirstPictureIsAPreviousSegmentTailIsRefused() {
        val rig = Rig()
        rig.enable(4 * second + 1_000)
        rig.load(3, rig.grid(3_080_000, 25)) { it % 4 == 0 }
        rig.load(4, rig.grid(4_080_000, 25)) { it % 4 == 0 }
        val t = rig.request(SnapshotSeeks.Kind.OPEN, 4 * second)
        rig.seek(t, 4 * second)
        rig.read(3_880_000, key = true)
        for (us in listOf(3_920_000L, 3_960_000L, 4_000_000L)) rig.read(us)
        rig.frame(4_000_000)
        rig.deliver()
        assertTrue(rig.settled().last().verdict is SnapshotClock.Verdict.Unprovable)
        assertFalse(t.result())
    }

    // --------------------------------------------- anchors, reloads, epochs

    @Test fun aReloadReAnchorsAndAnOldEpochPictureStillMapsThroughItsOwnLoad() {
        val rig = Rig()
        rig.enable(0)
        rig.load(10, rig.grid(10 * second, 25))
        val a = rig.request(SnapshotSeeks.Kind.SEEK, 10 * second)
        rig.seek(a, 10 * second)
        rig.read(10 * second, key = true)
        rig.read(10_040_000)
        rig.frame(10 * second)
        rig.frame(10_040_000)
        rig.deliver()
        assertEquals(10.04, rig.clock().point(), 1e-9)
        val b = rig.request(SnapshotSeeks.Kind.SEEK, 10 * second)
        // Media3 discards the buffer and reloads segment 10 with a new extractor; the
        // anchor moved by one AAC frame (21.3 ms). Its samples overlap the old load's times.
        rig.newExtractor()
        rig.load(10, rig.grid(10_021_300, 25))
        // The old picture (old epoch, old load) is still the one shown: still 10.04.
        assertEquals(10.04, rig.clock().point(), 1e-9)
        rig.seek(b, 10 * second)
        rig.read(10_021_300, key = true)
        rig.frame(10_021_300)
        rig.deliver()
        val exact = rig.settled().last().verdict as SnapshotClock.Verdict.Exact
        assertEquals(21_300L, exact.leadUs)
        assertEquals(10.0, rig.clock().point(), 1e-9)
        assertTrue(b.result())
    }

    @Test fun aNewEpochPictureWithoutAMappedLoadIsUnknownNotTheOldNumber() {
        val rig = Rig()
        rig.enable(0)
        rig.load(5, rig.grid(5 * second, 25))
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 5 * second)
        rig.seek(t, 5 * second)
        rig.read(5 * second, key = true)
        rig.frame(5 * second)
        rig.deliver()
        assertEquals(5.0, rig.clock().point(), 1e-9)
        // An unrequested reset; its picture's load is from a rendition whose playlist was never seen.
        rig.tracker.onReset(offset + 5_400_000, true)
        rig.sources.opened("other/5", 0)
        rig.tap.sampleData(ParsableByteArray(8), 8, TrackOutput.SAMPLE_DATA_PART_MAIN)
        rig.tap.sampleMetadata(5_400_000, C.BUFFER_FLAG_KEY_FRAME, 8, 0, null)
        rig.sources.closed()
        rig.read(5_400_000, key = true)
        rig.frame(5_400_000)
        assertEquals(PlayerClock.Unknown, rig.clock())
        val step = rig.deliver().single() as SnapshotSeeks.Step.Settled
        assertEquals(SnapshotSeeks.Kind.IMPLICIT, step.ticket.kind)
        assertTrue(step.verdict is SnapshotClock.Verdict.Unprovable)
    }

    @Test fun anUnrequestedMidSegmentResetIsProvenAtItsActualPointNeverRewound() {
        val rig = Rig()
        rig.enable(0)
        rig.load(4, rig.grid(4 * second, 25))
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 4 * second)
        rig.seek(t, 4 * second)
        rig.read(4 * second, key = true)
        rig.frame(4 * second)
        rig.deliver()
        // Retained-stream reset at 4.4 s (HLS reselection); decoding restarts at 4.0.
        rig.tracker.onReset(offset + 4_400_000, true)
        for (us in rig.grid(4 * second, 11)) rig.read(us, key = us == 4 * second)
        rig.frame(4_400_000)
        val steps = rig.deliver()
        val settled = steps.single() as SnapshotSeeks.Step.Settled
        assertEquals(SnapshotSeeks.Kind.IMPLICIT, settled.ticket.kind)
        assertTrue(settled.verdict is SnapshotClock.Verdict.Exact)
        assertEquals(4.4, rig.clock().point(), 1e-9)
    }

    @Test fun anUnrequestedResetAtAnActualSegmentStartIsProvenToo() {
        val rig = Rig()
        rig.enable(0)
        rig.load(4, rig.grid(4 * second, 25))
        rig.load(6, rig.grid(6 * second, 25))
        val t = rig.request(SnapshotSeeks.Kind.SEEK, 4 * second)
        rig.seek(t, 4 * second)
        rig.read(4 * second, key = true)
        rig.frame(4 * second)
        rig.deliver()
        rig.tracker.onReset(offset + 6 * second, true)
        rig.read(6 * second, key = true)
        rig.frame(6 * second)
        val settled = rig.deliver().single() as SnapshotSeeks.Step.Settled
        assertTrue(settled.verdict is SnapshotClock.Verdict.Exact)
        assertEquals(6.0, rig.clock().point(), 1e-9)
    }

    @Test fun aSeventySecondPictureStaysShownWhileAFortySecondTargetIsQueuedResetAndUnrendered() {
        val rig = Rig(independent = true)
        rig.enable(0)
        rig.load(70, rig.grid(70_080_000, 25))
        rig.load(40, rig.grid(40_080_000, 25))
        val a = rig.request(SnapshotSeeks.Kind.SEEK, 70 * second)
        rig.seek(a, 70 * second)
        rig.read(70_080_000, key = true)
        rig.frame(70_080_000)
        rig.deliver()
        assertEquals(70.0, rig.clock().point(), 1e-9)
        val b = rig.request(SnapshotSeeks.Kind.SEEK, 40 * second)
        assertEquals(70.0, rig.clock().point(), 1e-9) // queued, before PRE
        rig.tracker.before(b.id)
        assertEquals(70.0, rig.clock().point(), 1e-9) // after PRE
        rig.tracker.onReset(offset + 40 * second, true)
        rig.tracker.after(b.id)
        rig.deliver()
        assertEquals(70.0, rig.clock().point(), 1e-9) // reset, no new picture
        rig.read(40_080_000, key = true)
        rig.frame(40_080_000)
        rig.deliver()
        assertEquals(40.0, rig.clock().point(), 1e-9)
        assertTrue(b.result())
    }

    // --------------------------------------------- held audio, stale, no-op

    @Test fun aHeldOpenWithoutProofStaysUnknownAndIsRefusedAtItsBound() {
        // A copy open whose loads were not observed (no provenance): the fallback must
        // read beyond the window, which a viewer held for an audio choice never plays.
        val rig = Rig()
        rig.seeks.sources = null
        rig.enable(4 * second + 1_000)
        val t = rig.request(SnapshotSeeks.Kind.OPEN, 4 * second)
        rig.seek(t, 4 * second)
        rig.read(4 * second, key = true)
        rig.frame(4 * second)
        val steps = rig.deliver()
        assertTrue(steps.single() is SnapshotSeeks.Step.Started) // shown, not proven
        assertEquals(PlayerClock.Unknown, rig.clock())
        // The host's bound expires (PlayerScreen posts it when it releases a held open).
        val refused = rig.seeks.refuse(t, "held open not proven in time").single() as SnapshotSeeks.Step.Settled
        assertTrue(refused.verdict is SnapshotClock.Verdict.Unprovable)
        assertFalse(t.result())
        // Its late proof settles nothing.
        for (us in rig.grid(4_040_000, 14)) rig.read(us)
        assertTrue(rig.deliver().isEmpty())
        assertNull(rig.seeks.pending)
    }

    @Test fun aHeldOpenWithProvenanceIsProvenAtItsFirstPictureWithoutPlaying() {
        val rig = Rig()
        rig.enable(4 * second + 1_000)
        rig.load(4, rig.grid(4 * second, 25))
        val t = rig.request(SnapshotSeeks.Kind.OPEN, 4 * second)
        rig.seek(t, 4 * second)
        rig.read(4 * second, key = true)
        rig.frame(4 * second) // paused: nothing beyond the window is ever read
        val steps = rig.deliver()
        assertTrue(steps[0] is SnapshotSeeks.Step.Started)
        assertTrue((steps[1] as SnapshotSeeks.Step.Settled).verdict is SnapshotClock.Verdict.Exact)
        assertTrue(t.result())
    }

    @Test fun aStaleAckAndANoOpNeverMapAPictureOfAnotherEpoch() {
        val rig = Rig()
        rig.enable(0)
        rig.load(4, rig.grid(4 * second, 25))
        val first = rig.request(SnapshotSeeks.Kind.SEEK, 4 * second)
        rig.seek(first, 4 * second)
        val next = rig.request(SnapshotSeeks.Kind.SEEK, 4 * second) // replaces the first
        rig.read(4 * second, key = true)
        rig.frame(4 * second)
        rig.deliver() // the first request's ack is stale; its epoch is not the second's
        assertFalse(first.result())
        assertFalse(next.done.isCompleted)
        // The second resolves to the current millisecond: Media3 resets nothing.
        rig.tracker.before(next.id)
        rig.tracker.after(next.id)
        rig.deliver()
        // No proven picture of that epoch existed yet: refused, not borrowed.
        assertFalse(next.result())
    }

    // --------------------------------------------------------- lead rules

    @Test fun aLoadIsAProofOnlyWhenItsFirstSampleIsItsEarliestKeyframeInAFixedPlaylist() {
        val playlist = SnapshotClock.Playlist(listOf(0L, 4 * second), false, true, 0, mapOf(SnapshotClock.SegmentKey("seg/4", 0) to 4 * second))
        fun load(first: Long, key: Boolean = true, min: Long = first, uri: String = "seg/4", position: Long = 0) =
            SourceProvenance.Load(1, uri, position, first, key, min, first + 960_000)
        assertEquals(80_000L, SnapshotClock.leadOf(load(4_080_000), playlist))
        assertNull(SnapshotClock.leadOf(load(4_080_000, key = false), playlist))
        assertNull(SnapshotClock.leadOf(load(4_080_000, min = 4_000_000), playlist)) // open GOP
        assertNull(SnapshotClock.leadOf(load(4_600_000), playlist)) // beyond contract 1
        assertNull(SnapshotClock.leadOf(load(3_990_000), playlist)) // before its segment
        assertNull(SnapshotClock.leadOf(load(4_080_000, uri = "seg/5"), playlist))
        assertNull(SnapshotClock.leadOf(load(4_080_000, position = 188), playlist)) // a resumed or other byte range
        assertNull(SnapshotClock.leadOf(load(4_080_000), playlist.copy(ended = false)))
        assertNull(SnapshotClock.leadOf(load(4_080_000), playlist.copy(windowOffsetUs = 5)))
    }

    @Test fun noPlaylistOrKeyTextCarriesACapabilityUri() {
        val playlist = SnapshotClock.Playlist(listOf(0L), false, true, 0, mapOf(SnapshotClock.SegmentKey("v1/0", 0) to 0L))
        assertFalse(playlist.toString().contains("v1/0"))
        assertFalse(SnapshotClock.SegmentKey("secret", 0).toString().contains("secret"))
        assertFalse(SourceProvenance.Load(1, "secret", 0, 0, true, 0, 0).toString().contains("secret"))
    }
}
