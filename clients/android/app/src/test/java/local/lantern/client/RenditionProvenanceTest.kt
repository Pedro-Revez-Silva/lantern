package local.lantern.client

import androidx.media3.common.C
import androidx.media3.common.DataReader
import androidx.media3.common.Format
import androidx.media3.common.util.ParsableByteArray
import androidx.media3.exoplayer.DecoderCounters
import androidx.media3.exoplayer.hls.playlist.HlsMediaPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsMultivariantPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsPlaylistParserFactory
import androidx.media3.exoplayer.upstream.ParsingLoadable
import androidx.media3.extractor.TrackOutput
import local.lantern.client.playback.EpochTracker
import local.lantern.client.playback.PlayerClock
import local.lantern.client.playback.PlaylistShape
import local.lantern.client.playback.RenditionRegistry
import local.lantern.client.playback.Renditions
import local.lantern.client.playback.SegmentShape
import local.lantern.client.playback.SnapshotClock
import local.lantern.client.playback.SnapshotSeeks
import local.lantern.client.playback.SourcePlaylistParserFactory
import local.lantern.client.playback.SourceProvenance
import local.lantern.client.playback.VideoTap
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URI

/**
 * Video renditions of a finite snapshot. Media3 never makes another rendition
 * the primary playlist after the first one is complete, so every rendition's
 * segments are known only from its parse. Playlist shapes here are built with
 * Explicit fixture grids and keys test mapping independently of Android.
 * URI strings here are assembled with java.net.URI; real Media3 resolution
 * and parser behavior require the device runtime (UriUtil uses TextUtils).
 */
class RenditionProvenanceTest {
    private fun fixtureUri(base: String, relative: String) = URI(base).resolve(relative).toString()
    private val second = 1_000_000L
    private val master = "https://media.example/view/master.m3u8?cap=SEALED"
    private val v1 = fixtureUri(master, "v1/index.m3u8?cap=SEALED")
    private val v2 = fixtureUri(master, "v2/index.m3u8?cap=SEALED")
    private val audio = fixtureUri(master, "a/index.m3u8?cap=SEALED")

    private fun shape(
        url: String, count: Int = 10, startTimeUs: Long = 0, durations: (Int) -> Long = { second }, ended: Boolean = true,
        independent: Boolean = false, uri: (Int) -> String = { "seg$it.ts" },
    ): PlaylistShape {
        var start = 0L
        val segments = (0 until count).map { i ->
            SegmentShape(SnapshotClock.SegmentKey(fixtureUri(url, uri(i)), 0), start, durations(i), 0).also { start += durations(i) }
        }
        return PlaylistShape(url, startTimeUs, false, ended, independent, 0, segments)
    }

    private fun key(url: String, i: Int) = SnapshotClock.SegmentKey(fixtureUri(url, "seg$i.ts"), 0)

    // ------------------------------------------------------ alignment and keys

    @Test fun twoAlignedVideoRenditionsWithAFixedPrimaryBothMap() {
        val primary = shape(v1)
        val mapping = Renditions.map(primary, listOf(shape(v1), shape(v2)), setOf(v1, v2), overflow = false)
        assertTrue(mapping.compatible)
        assertEquals(3 * second, mapping.keys[key(v1, 3)])
        assertEquals(3 * second, mapping.keys[key(v2, 3)])
        assertEquals(20, mapping.keys.size)
        // This fixture key has the explicit expected path; production URI resolution is device-checked.
        assertTrue(key(v2, 3).uri.endsWith("/view/v2/seg3.ts"))
        assertFalse(mapping.toString().contains("SEALED"))
        assertFalse(shape(v2).toString().contains("SEALED"))
    }

    @Test fun aRenditionOnADifferentTimestampOrGridIsNeverMappedAndDisablesTheFallback() {
        val primary = shape(v1)
        val variants = listOf(
            shape(v2, startTimeUs = 40_000), // another timestamp origin
            shape(v2, durations = { if (it == 4) 999_000 else second }), // one segment shorter
            shape(v2, count = 9), // a different segment count
            shape(v2, ended = false), // not a fixed playlist
            shape(v2, independent = true), // a different seek rule
        )
        for (v in variants) {
            val mapping = Renditions.map(primary, listOf(v), setOf(v1, v2), overflow = false)
            assertFalse(mapping.compatible)
            assertNull(mapping.keys[key(v2, 0)])
            assertEquals(0L, mapping.keys[key(v1, 0)]) // the primary still maps
            val playlist = SnapshotClock.Playlist(primary.segments.map { it.startUs }, false, true, 0, mapping.keys, mapping.compatible)
            // A misaligned rendition never becomes a reset-position proof.
            val facts = SnapshotClock.Facts(
                1, SnapshotClock.Cause.RESET, 4 * second, SnapshotClock.Sample(4 * second, true), listOf(4 * second),
                0, 0, true, 4 * second, true, 0, 0,
            )
            val verdict = SnapshotClock.verify(playlist, 4 * second, false, facts) as SnapshotClock.Verdict.Unprovable
            assertTrue(verdict.reason.contains("not aligned"))
        }
    }

    @Test fun aConflictStaysInvalidAfterAnotherPlaylistIsParsed() {
        val primary = shape(v1)
        // v2 parsed twice with different grids: its keys sit at two starts.
        val first = shape(v2)
        val reparse = shape(v2, durations = { if (it == 0) 1_500_000 else second })
        val v3 = fixtureUri(master, "v3/index.m3u8?cap=SEALED")
        var mapping = Renditions.map(primary, listOf(first, reparse), setOf(v1, v2, v3), overflow = false)
        assertFalse(mapping.compatible)
        assertNull(mapping.keys[key(v2, 0)])
        mapping = Renditions.map(primary, listOf(first, reparse, shape(v3)), setOf(v1, v2, v3), overflow = false)
        assertFalse(mapping.compatible)
        assertNull(mapping.keys[key(v2, 0)])
        assertEquals(0L, mapping.keys[key(v3, 0)])
        // A key twice in one playlist is ambiguous too.
        val twice = shape(v2, uri = { if (it < 2) "same.ts" else "seg$it.ts" })
        mapping = Renditions.map(primary, listOf(twice), setOf(v1, v2), overflow = false)
        assertFalse(mapping.compatible)
        assertNull(mapping.keys[SnapshotClock.SegmentKey(fixtureUri(v2, "same.ts"), 0)])
    }

    @Test fun audioRenditionsAreIgnoredAndAPrimaryParseThatDisagreesIsRefused() {
        val primary = shape(v1)
        val audioGrid = shape(audio, count = 5, durations = { 2 * second })
        assertTrue(Renditions.map(primary, listOf(audioGrid, shape(v2)), setOf(v1, v2), overflow = false).compatible)
        val otherPrimary = shape(v1, durations = { if (it == 2) 900_000 else second })
        val mapping = Renditions.map(primary, listOf(otherPrimary), setOf(v1), overflow = false)
        assertFalse(mapping.compatible)
        assertNull(mapping.keys[key(v1, 5)])
    }

    @Test fun theRegistryIsBoundedClearedAndVersioned() {
        val registry = RenditionRegistry()
        val v0 = registry.version
        registry.record(shape(v2))
        assertTrue(registry.version > v0)
        assertEquals(1, registry.snapshot().size)
        repeat(RenditionRegistry.MAX_PLAYLISTS) { registry.record(shape(v2)) }
        assertTrue(registry.overflow)
        assertFalse(Renditions.map(shape(v1), registry.snapshot(), setOf(v1, v2), registry.overflow).compatible)
        registry.clear()
        assertTrue(registry.snapshot().isEmpty())
        registry.record(shape(v2)) // a late parse of a cleared instance
        assertTrue(registry.snapshot().isEmpty())
    }

    // --------------------------------------------- a load of another rendition

    @Test fun aLoadOfANonPrimaryRenditionIsMappedOnceItsParseIsSeen() {
        val sources = SourceProvenance()
        val registry = RenditionRegistry()
        val events = mutableListOf<EpochTracker.Event>()
        val tracker = EpochTracker(sources) { events += it }
        val primary = shape(v1)
        val seeks = SnapshotSeeks().also {
            it.sources = sources
            it.renditions = registry
            it.refresh = {
                val m = Renditions.map(primary, registry.snapshot(), setOf(v1, v2), registry.overflow)
                SnapshotClock.Playlist(primary.segments.map { s -> s.startUs }, false, true, 0, m.keys, m.compatible)
            }
        }
        val tap = VideoTap(object : TrackOutput {
            override fun format(format: Format) = Unit
            override fun sampleData(input: DataReader, length: Int, allowEndOfInput: Boolean, sampleDataPart: Int): Int = length
            override fun sampleData(data: ParsableByteArray, length: Int, sampleDataPart: Int) = Unit
            override fun sampleMetadata(timeUs: Long, flags: Int, size: Int, offset: Int, cryptoData: TrackOutput.CryptoData?) = Unit
        }, sources)
        // ABR selected v2; its segment 4 is loaded (80 ms lead).
        sources.opened(key(v2, 4).uri, 0)
        for (i in 0 until 25) {
            tap.sampleData(ParsableByteArray(8), 8, TrackOutput.SAMPLE_DATA_PART_MAIN)
            tap.sampleMetadata(4_080_000L + i * 40_000, if (i == 0) C.BUFFER_FLAG_KEY_FRAME else 0, 8, 0, null)
        }
        sources.closed()
        tracker.onEnable(1_000_000_000_000L, 1_000_000_000_000L)
        tracker.publishCounters(DecoderCounters())
        tracker.onReset(1_000_000_000_000L + 4 * second + 400_000, true) // an unrequested mid-segment reset
        tracker.onSample(4_080_000, true)
        tracker.onFrame(4_480_000)
        // v2's parse not seen yet: its picture has no number.
        assertEquals(PlayerClock.Unknown, seeks.clock(tracker.latestFrame))
        registry.record(shape(v2))
        val c = seeks.clock(tracker.latestFrame) as PlayerClock.Exact
        assertEquals(4.4, c.seconds - c.lead, 1e-9)
        // A misaligned parse of a third rendition withdraws nothing already aligned, but turns the fallback off.
        val v3 = fixtureUri(master, "v3/index.m3u8?cap=SEALED")
        seeks.refresh = {
            val m = Renditions.map(primary, registry.snapshot(), setOf(v1, v2, v3), registry.overflow)
            SnapshotClock.Playlist(primary.segments.map { s -> s.startUs }, false, true, 0, m.keys, m.compatible)
        }
        registry.record(shape(v3, startTimeUs = 21_333))
        assertEquals(4.4, (seeks.clock(tracker.latestFrame) as PlayerClock.Exact).let { it.seconds - it.lead }, 1e-9)
        assertTrue(events.isNotEmpty())
    }

    private fun switchedPicture(aligned: Boolean): PlayerClock {
        val sources = SourceProvenance()
        val registry = RenditionRegistry()
        val primary = shape(v1)
        registry.record(primary)
        registry.record(shape(v2, durations = { if (!aligned && it == 0) 1_010_000 else second }))
        val events = mutableListOf<EpochTracker.Event>()
        val tracker = EpochTracker(sources) { events += it }
        val seeks = SnapshotSeeks().also {
            it.sources = sources
            it.renditions = registry
            it.refresh = {
                val m = Renditions.map(primary, registry.snapshot(), setOf(v1, v2), registry.overflow)
                SnapshotClock.Playlist(primary.segments.map { s -> s.startUs }, false, true, 0, m.keys, m.compatible)
            }
        }
        val tap = VideoTap(object : TrackOutput {
            override fun format(format: Format) = Unit
            override fun sampleData(input: DataReader, length: Int, allowEndOfInput: Boolean, sampleDataPart: Int): Int = length
            override fun sampleData(data: ParsableByteArray, length: Int, sampleDataPart: Int) = Unit
            override fun sampleMetadata(timeUs: Long, flags: Int, size: Int, offset: Int, cryptoData: TrackOutput.CryptoData?) = Unit
        }, sources)
        fun load(uri: String, first: Long) {
            sources.opened(uri, 0)
            for (i in 0..2) {
                tap.sampleData(ParsableByteArray(8), 8, TrackOutput.SAMPLE_DATA_PART_MAIN)
                tap.sampleMetadata(first + i * 40_000, C.BUFFER_FLAG_KEY_FRAME, 8, 0, null)
            }
            sources.closed()
        }
        load(key(v1, 0).uri, 80_000)
        tracker.onEnable(0, 0)
        tracker.publishCounters(DecoderCounters())
        val ticket = seeks.request(SnapshotSeeks.Kind.OPEN, seeks.refresh!!.invoke(), 0, false)
        tracker.before(ticket.id)
        tracker.onReset(0, true)
        tracker.after(ticket.id)
        tracker.onSample(80_000, true)
        tracker.onFrame(80_000)
        events.toList().forEach { seeks.onEvent(it) }
        assertTrue(seeks.shown!!.sourced)
        val old = tracker.latestFrame!!
        val oldClock = seeks.clock(old) as PlayerClock.Exact
        assertEquals(0.0, oldClock.seconds - oldClock.lead, 1e-9)
        // HLS adaptive reuse changes the queued format without resetting the renderer.
        load(key(v2, 1).uri, 1_120_000)
        tracker.onSample(1_120_000, true)
        tracker.onFrame(1_160_000)
        assertEquals(old.epoch, tracker.latestFrame!!.epoch)
        assertTrue(old.load != tracker.latestFrame!!.load)
        // Rejecting a new picture must not erase the still-valid retained old picture.
        assertEquals(oldClock, seeks.clock(old))
        return seeks.clock(tracker.latestFrame)
    }

    @Test fun aRejectedRenditionCannotInheritTheOldSameEpochClock() {
        assertEquals(PlayerClock.Unknown, switchedPicture(false))
    }

    @Test fun anAlignedRenditionUsesItsOwnAnchorWithinTheSameEpoch() {
        val clock = switchedPicture(true) as PlayerClock.Exact
        assertEquals(0.12, clock.lead, 1e-9)
        assertEquals(1.04, clock.seconds - clock.lead, 1e-9)
    }

    // ------------------------------------------------------ the parser wrapper

    // A real Uri cannot be constructed with the local JVM's Android stubs.
    // Parse/stream behavior is covered by the real HLS loader on the emulator;
    // these tests cover both factory overloads without an out-of-contract null Uri.
    @Test fun theInitialFactoryIsDelegatedOnceWithoutParsingOrObserving() {
        var created = 0
        var parses = 0
        val inner = object : HlsPlaylistParserFactory {
            override fun createPlaylistParser(): ParsingLoadable.Parser<HlsPlaylist> {
                created++
                return ParsingLoadable.Parser { _, _ -> parses++; error("must not parse during factory creation") }
            }
            override fun createPlaylistParser(multivariantPlaylist: HlsMultivariantPlaylist, previousMediaPlaylist: HlsMediaPlaylist?): ParsingLoadable.Parser<HlsPlaylist> =
                error("unused")
        }
        val observed = mutableListOf<HlsPlaylist>()
        val wrapper = SourcePlaylistParserFactory(inner) { observed += it }
        assertNotNull(wrapper.createPlaylistParser())
        assertEquals(1, created)
        assertEquals(0, parses)
        assertTrue(observed.isEmpty())
    }

    @Test fun theVariantFactoryReceivesTheExactMultivariantPlaylistAndNullablePrevious() {
        val multivariant = HlsMultivariantPlaylist.EMPTY
        var seen: HlsMultivariantPlaylist? = null
        var created = 0
        var parses = 0
        val inner = object : HlsPlaylistParserFactory {
            override fun createPlaylistParser(): ParsingLoadable.Parser<HlsPlaylist> = error("wrong overload")
            override fun createPlaylistParser(multivariantPlaylist: HlsMultivariantPlaylist, previousMediaPlaylist: HlsMediaPlaylist?): ParsingLoadable.Parser<HlsPlaylist> {
                created++
                seen = multivariantPlaylist
                assertNull(previousMediaPlaylist)
                return ParsingLoadable.Parser { _, _ -> parses++; error("must not parse during factory creation") }
            }
        }
        val observed = mutableListOf<HlsPlaylist>()
        val wrapper = SourcePlaylistParserFactory(inner) { observed += it }
        assertNotNull(wrapper.createPlaylistParser(multivariant, null))
        assertSame(multivariant, seen)
        assertEquals(1, created)
        assertEquals(0, parses)
        assertTrue(observed.isEmpty())
    }
}
