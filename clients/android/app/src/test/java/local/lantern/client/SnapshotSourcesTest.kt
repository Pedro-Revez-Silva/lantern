package local.lantern.client

import androidx.media3.common.C
import androidx.media3.common.DataReader
import androidx.media3.common.Format
import androidx.media3.common.util.ParsableByteArray
import androidx.media3.exoplayer.hls.HlsMediaChunkExtractor
import androidx.media3.extractor.ExtractorInput
import androidx.media3.extractor.ExtractorOutput
import androidx.media3.extractor.SeekMap
import androidx.media3.extractor.TrackOutput
import local.lantern.client.playback.SourceChunkExtractor
import local.lantern.client.playback.SourceOutput
import local.lantern.client.playback.SourceProvenance
import local.lantern.client.playback.VideoTap
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The source observers forward everything unchanged and attribute each
 * video sample to the media load in which its first byte arrived.
 */
class SnapshotSourcesTest {
    @Test fun distinctByteRangesOfOneUriStartDistinctLogicalLoads() {
        val sources = SourceProvenance()
        val tap = VideoTap(Queue(), sources)
        sources.opened("shared", 64, 188)
        bytes(tap, 8)
        tap.sampleMetadata(3_080_000, C.BUFFER_FLAG_KEY_FRAME, 8, 0, null)
        sources.closed()
        sources.opened("shared", 252, 188)
        bytes(tap, 8)
        tap.sampleMetadata(4_080_000, C.BUFFER_FLAG_KEY_FRAME, 8, 0, null)
        sources.closed()
        val first = sources.newestContaining(3_080_000)!!
        val next = sources.newestContaining(4_080_000)!!
        assertTrue(first != next)
        assertEquals(64L, sources.load(first)!!.position)
        assertEquals(252L, sources.load(next)!!.position)
        assertEquals(4_080_000L, sources.load(next)!!.firstUs)
    }

    @Test fun reopeningTheOriginalRangeBeforeFirstMetadataKeepsItsFirstAccessUnit() {
        val sources = SourceProvenance()
        val tap = VideoTap(Queue(), sources)
        sources.opened("segment", 64, 1000)
        bytes(tap, 10)
        sources.closed()
        sources.opened("segment", 64, 1000)
        bytes(tap, 10)
        tap.sampleMetadata(3_080_000, C.BUFFER_FLAG_KEY_FRAME, 20, 0, null)
        bytes(tap, 8)
        tap.sampleMetadata(3_120_000, C.BUFFER_FLAG_KEY_FRAME, 8, 0, null)
        sources.closed()
        val first = sources.newestContaining(3_080_000)
        assertNotNull(first)
        assertEquals(first, sources.newestContaining(3_120_000))
        assertEquals(3_080_000L, sources.load(first!!)!!.firstUs)
    }

    @Test fun aRetryBeforeFirstMetadataKeepsTheOriginalSegmentAndFirstSample() {
        fun collect(retry: Boolean): SourceProvenance {
            val sources = SourceProvenance()
            val tap = VideoTap(Queue(), sources)
            sources.opened("segment", 64)
            bytes(tap, 10) // first access unit has not been committed yet
            if (retry) {
                sources.closed()
                sources.opened("segment", 252) // original range offset + network retry position
            }
            bytes(tap, 10)
            tap.sampleMetadata(3_080_000, C.BUFFER_FLAG_KEY_FRAME, 20, 0, null)
            bytes(tap, 8)
            tap.sampleMetadata(3_120_000, C.BUFFER_FLAG_KEY_FRAME, 8, 0, null)
            sources.closed()
            return sources
        }
        for (retry in listOf(false, true)) {
            val sources = collect(retry)
            val first = sources.newestContaining(3_080_000)
            assertNotNull("The original first sample must survive retry=$retry", first)
            val load = sources.load(first!!)!!
            assertEquals(64L, load.position)
            assertEquals(3_080_000L, load.firstUs)
            assertEquals(first, sources.newestContaining(3_120_000))
            val playlist = local.lantern.client.playback.SnapshotClock.Playlist(
                listOf(3_000_000L), false, true, 0,
                mapOf(local.lantern.client.playback.SnapshotClock.SegmentKey("segment", 64) to 3_000_000L),
            )
            assertEquals(80_000L, local.lantern.client.playback.SnapshotClock.leadOf(load, playlist))
        }
    }

    /** Records what reaches the real sample queue. */
    private class Queue : TrackOutput {
        val calls = mutableListOf<String>()
        override fun format(format: Format) { calls += "format" }
        override fun durationUs(durationUs: Long) { calls += "duration:$durationUs" }
        override fun sampleData(input: DataReader, length: Int, allowEndOfInput: Boolean, sampleDataPart: Int): Int {
            calls += "data:$length:$sampleDataPart"
            return length
        }
        override fun sampleData(data: ParsableByteArray, length: Int, sampleDataPart: Int) { calls += "bytes:$length:$sampleDataPart" }
        override fun sampleMetadata(timeUs: Long, flags: Int, size: Int, offset: Int, cryptoData: TrackOutput.CryptoData?) {
            calls += "meta:$timeUs:$flags:$size:$offset"
        }
    }

    private fun bytes(tap: TrackOutput, n: Int) = tap.sampleData(ParsableByteArray(n), n, TrackOutput.SAMPLE_DATA_PART_MAIN)

    @Test fun everyCallReachesTheQueueUnchanged() {
        val sources = SourceProvenance()
        val queue = Queue()
        val tap = VideoTap(queue, sources)
        sources.opened("seg/1", 0)
        tap.format(Format.Builder().build())
        tap.durationUs(5)
        bytes(tap, 10)
        tap.sampleData(ParsableByteArray(3), 3, TrackOutput.SAMPLE_DATA_PART_SUPPLEMENTAL)
        tap.sampleMetadata(1_000_000, C.BUFFER_FLAG_KEY_FRAME, 13, 0, null)
        sources.closed()
        assertEquals(
            listOf("format", "duration:5", "bytes:10:${TrackOutput.SAMPLE_DATA_PART_MAIN}", "bytes:3:${TrackOutput.SAMPLE_DATA_PART_SUPPLEMENTAL}", "meta:1000000:${C.BUFFER_FLAG_KEY_FRAME}:13:0"),
            queue.calls,
        )
        val load = sources.load(sources.newestContaining(1_000_000)!!)!!
        assertEquals(1_000_000L, load.firstUs)
        assertTrue(load.firstKey)
    }

    @Test fun aSampleCommittedDuringTheNextChunkBelongsToTheChunkItsBytesCameFrom() {
        // A TS access unit is committed when the next one starts: segment 1's last picture
        // (all-I, a keyframe) is reported while segment 2 is already open.
        val sources = SourceProvenance()
        val tap = VideoTap(Queue(), sources)
        sources.opened("seg/1", 0)
        bytes(tap, 10)
        tap.sampleMetadata(1_000_000, C.BUFFER_FLAG_KEY_FRAME, 10, 0, null)
        bytes(tap, 10) // segment 1's last picture, pending
        sources.closed()
        sources.opened("seg/2", 0)
        bytes(tap, 10) // segment 2's first picture
        tap.sampleMetadata(1_960_000, C.BUFFER_FLAG_KEY_FRAME, 10, 10, null) // the pending one, from segment 1
        tap.sampleMetadata(2_000_000, C.BUFFER_FLAG_KEY_FRAME, 10, 0, null)
        sources.closed()
        val first = sources.load(sources.newestContaining(1_000_000)!!)!!
        val second = sources.load(sources.newestContaining(2_000_000)!!)!!
        assertEquals("seg/1", first.uri)
        assertEquals(1_960_000L, first.maxUs)
        assertEquals("seg/2", second.uri)
        assertEquals(2_000_000L, second.firstUs)
        assertEquals(2_000_000L, second.minUs)
    }

    @Test fun aResumedLoadOfTheSameChunkContinuesItsLoad() {
        val sources = SourceProvenance()
        val tap = VideoTap(Queue(), sources)
        sources.opened("seg/3", 0)
        bytes(tap, 10)
        tap.sampleMetadata(3_000_000, C.BUFFER_FLAG_KEY_FRAME, 10, 0, null)
        sources.closed()
        sources.opened("seg/3", 10) // resumed after a cancelled load
        bytes(tap, 10)
        tap.sampleMetadata(3_040_000, 0, 10, 0, null)
        sources.closed()
        val seq = sources.newestContaining(3_040_000)!!
        assertEquals(seq, sources.newestContaining(3_000_000))
        assertEquals(3_000_000L, sources.load(seq)!!.firstUs)
    }

    @Test fun samplesOutsideAnyMediaLoadAndAfterClearingAreNotRecorded() {
        val sources = SourceProvenance()
        val tap = VideoTap(Queue(), sources)
        bytes(tap, 10)
        tap.sampleMetadata(1_000_000, C.BUFFER_FLAG_KEY_FRAME, 10, 0, null)
        assertNull(sources.newestContaining(1_000_000))
        sources.clear()
        sources.opened("seg/1", 0)
        bytes(tap, 10)
        tap.sampleMetadata(1_000_000, C.BUFFER_FLAG_KEY_FRAME, 10, 0, null)
        assertNull(sources.newestContaining(1_000_000))
    }

    @Test fun loadsAreBounded() {
        val sources = SourceProvenance()
        val tap = VideoTap(Queue(), sources)
        for (n in 0 until SourceProvenance.MAX_LOADS + 10) {
            sources.opened("seg/$n", 0)
            bytes(tap, 10)
            tap.sampleMetadata(n * 1_000_000L, C.BUFFER_FLAG_KEY_FRAME, 10, 0, null)
            sources.closed()
        }
        assertNull(sources.newestContaining(0))
        assertTrue(sources.newestContaining((SourceProvenance.MAX_LOADS + 9) * 1_000_000L) != null)
    }

    @Test fun theOutputObservesVideoTracksOnlyAndTheExtractorForwardsEverything() {
        val sources = SourceProvenance()
        val video = Queue()
        val audio = Queue()
        val log = mutableListOf<String>()
        val output = object : ExtractorOutput {
            override fun track(id: Int, type: Int): TrackOutput = if (type == C.TRACK_TYPE_VIDEO) video else audio
            override fun endTracks() { log += "end" }
            override fun seekMap(seekMap: SeekMap) { log += "seekMap" }
        }
        var initialized: ExtractorOutput? = null
        val inner = object : HlsMediaChunkExtractor {
            override fun init(extractorOutput: ExtractorOutput) { initialized = extractorOutput }
            override fun read(extractorInput: ExtractorInput): Boolean = true.also { log += "read" }
            override fun isPackedAudioExtractor() = false
            override fun isReusable() = true
            override fun recreate(): HlsMediaChunkExtractor = this
            override fun onTruncatedSegmentParsed() { log += "truncated" }
        }
        val extractor = SourceChunkExtractor(inner, sources)
        extractor.init(output)
        val seen = initialized as SourceOutput
        assertSame(audio, seen.track(1, C.TRACK_TYPE_AUDIO))
        val tap = seen.track(0, C.TRACK_TYPE_VIDEO)
        assertTrue(tap is VideoTap)
        assertSame(tap, seen.track(0, C.TRACK_TYPE_VIDEO))
        seen.endTracks()
        seen.seekMap(SeekMap.Unseekable(1))
        extractor.onTruncatedSegmentParsed()
        assertTrue(extractor.isReusable())
        assertTrue(!extractor.isPackedAudioExtractor())
        assertTrue(extractor.recreate() is SourceChunkExtractor)
        assertEquals(listOf("end", "seekMap", "truncated"), log)
    }
}
