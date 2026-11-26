package local.lantern.client.playback

import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.DataReader
import androidx.media3.common.Format
import androidx.media3.common.util.ExperimentalApi
import androidx.media3.common.util.ParsableByteArray
import androidx.media3.common.util.TimestampAdjuster
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.UriUtil
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.TransferListener
import androidx.media3.exoplayer.analytics.PlayerId
import androidx.media3.exoplayer.hls.HlsExtractorFactory
import androidx.media3.exoplayer.hls.HlsMediaChunkExtractor
import androidx.media3.exoplayer.hls.playlist.HlsMediaPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsMultivariantPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsPlaylistParserFactory
import androidx.media3.exoplayer.upstream.ParsingLoadable
import androidx.media3.extractor.ExtractorInput
import androidx.media3.extractor.ExtractorOutput
import androidx.media3.extractor.SeekMap
import androidx.media3.extractor.TrackOutput
import androidx.media3.extractor.text.SubtitleParser

/**
 * Which media load produced each video sample of one buffered-snapshot
 * instance, in memory only and bounded.
 *
 * Media3 1.11.1 `HlsMediaChunk.load` opens the chunk's DataSource (DataSpec URI
 * `UriUtil.resolveToUri(playlist.baseUri, segment.url)`, position = the
 * segment's byte-range offset), feeds every read of that chunk to its
 * extractor and closes the source, all on the chunk's loader thread. A reused
 * extractor keeps its track outputs, so a sample's metadata can arrive while
 * the NEXT chunk is open (a TS access unit is committed only when the next one
 * starts). Each video sample is therefore attributed by its first byte: the
 * bytes a track output received before an open began belong to earlier loads.
 * The first sample a load owns is that segment's first sample, at its exact
 * Media3 time (the HLS video sample offset is 0, so it equals the renderer's
 * sample time).
 *
 * URIs carry sealed capabilities: they are compared in memory and never
 * logged, persisted or exposed.
 */
class SourceProvenance {
    /** One media load: its first own video sample and the range of its samples (period µs). */
    data class Load(
        val seq: Long,
        val uri: String,
        val position: Long,
        val firstUs: Long,
        val firstKey: Boolean,
        val minUs: Long,
        val maxUs: Long,
    ) {
        /** Never print the capability URI. */
        override fun toString() = "Load(seq=$seq, firstUs=$firstUs, firstKey=$firstKey, minUs=$minUs, maxUs=$maxUs)"
    }

    /** A DataSource open on the current loader thread. Compared by identity. */
    class Open internal constructor(val uri: String, val position: Long, val end: Long?)

    private val current = ThreadLocal<Open?>()
    private val lock = Any()
    private val loads = ArrayDeque<Load>()
    private var next = 0L
    @Volatile private var cleared = false

    /** Loader thread, after a DataSource opened [uri] at byte [position]. */
    fun opened(uri: String, position: Long, length: Long = -1L) {
        val end = if (position >= 0 && length >= 0 && length <= Long.MAX_VALUE - position) position + length else null
        if (!cleared) current.set(Open(uri, position, end))
    }

    /** Loader thread, when that DataSource closed. */
    fun closed() = current.remove()

    fun currentOpen(): Open? = current.get()

    internal fun begin(open: Open, firstUs: Long, key: Boolean): Long = synchronized(lock) {
        val load = Load(++next, open.uri, open.position, firstUs, key, firstUs, firstUs)
        if (!cleared) {
            loads.addLast(load)
            while (loads.size > MAX_LOADS) loads.removeFirst()
        }
        load.seq
    }

    internal fun extend(seq: Long, us: Long) = synchronized(lock) {
        val i = loads.indexOfLast { it.seq == seq }
        if (i >= 0) {
            val l = loads[i]
            if (us < l.minUs || us > l.maxUs) loads[i] = l.copy(minUs = minOf(l.minUs, us), maxUs = maxOf(l.maxUs, us))
        }
    }

    fun load(seq: Long): Load? = synchronized(lock) { loads.lastOrNull { it.seq == seq } }

    /**
     * The newest load whose samples span [us]; with [among], only those loads.
     * A full reload after a reset is newer than the discarded loads it replaces.
     */
    fun newestContaining(us: Long, among: Collection<Long>? = null): Long? = synchronized(lock) {
        for (i in loads.indices.reversed()) {
            val l = loads[i]
            if (us >= l.minUs && us <= l.maxUs && (among == null || l.seq in among)) return l.seq
        }
        null
    }

    /** Replacement, clearing or teardown: forget everything; later loader callbacks record nothing. */
    fun clear() = synchronized(lock) {
        cleared = true
        loads.clear()
    }

    companion object {
        /** Loads kept per instance (Media3 buffers at most about 50 s ahead). */
        const val MAX_LOADS = 96
    }
}

/** Passes every call through; records only which media URI is open on this thread. */
@OptIn(UnstableApi::class)
class SourceDataSource(private val inner: DataSource, private val sources: SourceProvenance) : DataSource {
    class Factory(private val inner: DataSource.Factory, private val sources: SourceProvenance) : DataSource.Factory {
        override fun createDataSource(): DataSource = SourceDataSource(inner.createDataSource(), sources)
    }

    override fun addTransferListener(transferListener: TransferListener) = inner.addTransferListener(transferListener)

    override fun open(dataSpec: DataSpec): Long {
        val length = inner.open(dataSpec)
        sources.opened(dataSpec.uri.toString(), dataSpec.position, dataSpec.length)
        return length
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int = inner.read(buffer, offset, length)
    override fun getUri(): android.net.Uri? = inner.uri
    override fun getResponseHeaders(): Map<String, List<String>> = inner.responseHeaders

    override fun close() {
        try {
            inner.close()
        } finally {
            sources.closed()
        }
    }
}

/**
 * Wraps the unchanged snapshot extractor factory: every setting is forwarded,
 * every extractor it creates (or recreates) gets observed video outputs.
 */
@OptIn(UnstableApi::class, ExperimentalApi::class)
class SourceExtractorFactory(private var inner: HlsExtractorFactory, private val sources: SourceProvenance) : HlsExtractorFactory {
    override fun createExtractor(
        uri: android.net.Uri,
        format: Format,
        muxedCaptionFormats: List<Format>?,
        timestampAdjuster: TimestampAdjuster,
        responseHeaders: Map<String, List<String>>,
        sniffingExtractorInput: ExtractorInput,
        playerId: PlayerId,
    ): HlsMediaChunkExtractor = SourceChunkExtractor(
        inner.createExtractor(uri, format, muxedCaptionFormats, timestampAdjuster, responseHeaders, sniffingExtractorInput, playerId), sources,
    )

    override fun setSubtitleParserFactory(subtitleParserFactory: SubtitleParser.Factory): HlsExtractorFactory {
        inner = inner.setSubtitleParserFactory(subtitleParserFactory)
        return this
    }

    override fun experimentalParseSubtitlesDuringExtraction(parseSubtitlesDuringExtraction: Boolean): HlsExtractorFactory {
        inner = inner.experimentalParseSubtitlesDuringExtraction(parseSubtitlesDuringExtraction)
        return this
    }

    override fun experimentalSetCodecsToParseWithinGopSampleDependencies(codecsToParseWithinGopSampleDependencies: Int): HlsExtractorFactory {
        inner = inner.experimentalSetCodecsToParseWithinGopSampleDependencies(codecsToParseWithinGopSampleDependencies)
        return this
    }

    override fun getOutputTextFormat(sourceFormat: Format): Format = inner.getOutputTextFormat(sourceFormat)
}

/** Forwards every call; only its output's video tracks are observed. */
@OptIn(UnstableApi::class)
class SourceChunkExtractor(val inner: HlsMediaChunkExtractor, private val sources: SourceProvenance) : HlsMediaChunkExtractor {
    override fun init(extractorOutput: ExtractorOutput) = inner.init(SourceOutput(extractorOutput, sources))
    override fun read(extractorInput: ExtractorInput): Boolean = inner.read(extractorInput)
    override fun isPackedAudioExtractor(): Boolean = inner.isPackedAudioExtractor
    override fun isReusable(): Boolean = inner.isReusable
    override fun recreate(): HlsMediaChunkExtractor = SourceChunkExtractor(inner.recreate(), sources)
    override fun onTruncatedSegmentParsed() = inner.onTruncatedSegmentParsed()
}

/** One extractor's output: the same tracks, with each video track observed once. */
@OptIn(UnstableApi::class)
class SourceOutput(private val inner: ExtractorOutput, private val sources: SourceProvenance) : ExtractorOutput {
    private val taps = HashMap<Int, VideoTap>()

    override fun track(id: Int, type: Int): TrackOutput {
        val track = inner.track(id, type)
        if (type != C.TRACK_TYPE_VIDEO) return track
        val tap = taps[id]
        if (tap != null && tap.inner === track) return tap
        return VideoTap(track, sources).also { taps[id] = it }
    }

    override fun endTracks() = inner.endTracks()
    override fun seekMap(seekMap: SeekMap) = inner.seekMap(seekMap)
}

/**
 * A video track output that forwards every byte and call unchanged and
 * attributes each sample to the load in which its first byte arrived.
 * Loader-thread confined (one extractor reads on one thread at a time).
 */
@OptIn(UnstableApi::class)
class VideoTap(val inner: TrackOutput, private val sources: SourceProvenance) : TrackOutput {
    private var written = 0L
    private var open: SourceProvenance.Open? = null
    /** Logical segment origin, retained even if its first metadata has not arrived at retry. */
    private var origin: SourceProvenance.Open? = null
    private var openStart = 0L
    /** This open's first own sample; null until it arrives. */
    private var load: Long? = null
    private var previous: Long? = null

    /** A new DataSource open on this thread starts a new load at the bytes written so far. */
    private fun sync() {
        val now = sources.currentOpen() ?: return
        if (now === open) return
        val last = open
        open = now
        // Retrying before the first access unit is committed still continues
        // its original byte boundary and segment offset. A different byte
        // range (different end), or a rewind, starts a new logical load.
        if (last != null && last.uri == now.uri && now.position >= last.position && origin?.end == now.end) return
        if (load != null) previous = load
        load = null
        origin = now
        openStart = written
    }

    override fun format(format: Format) = inner.format(format)
    override fun durationUs(durationUs: Long) = inner.durationUs(durationUs)

    override fun sampleData(input: DataReader, length: Int, allowEndOfInput: Boolean, sampleDataPart: Int): Int {
        sync()
        val read = inner.sampleData(input, length, allowEndOfInput, sampleDataPart)
        if (read > 0) written += read
        return read
    }

    override fun sampleData(data: ParsableByteArray, length: Int, sampleDataPart: Int) {
        sync()
        inner.sampleData(data, length, sampleDataPart)
        written += length
    }

    override fun sampleMetadata(timeUs: Long, flags: Int, size: Int, offset: Int, cryptoData: TrackOutput.CryptoData?) {
        record(timeUs, flags and C.BUFFER_FLAG_KEY_FRAME != 0, size, offset)
        inner.sampleMetadata(timeUs, flags, size, offset, cryptoData)
    }

    private fun record(timeUs: Long, key: Boolean, size: Int, offset: Int) {
        sync()
        val o = origin ?: return
        val start = written - offset - size
        if (start < openStart) {
            // Its first byte arrived during an earlier load: that load's sample.
            previous?.let { sources.extend(it, timeUs) }
            return
        }
        val own = load
        if (own == null) load = sources.begin(o, timeUs, key) else sources.extend(own, timeUs)
    }
}


/** One parsed media playlist's segment grid; segment URIs resolved exactly as Media3 opens them. */
class PlaylistShape(
    /** The playlist URL (`HlsPlaylist.baseUri`). */
    val url: String,
    val startTimeUs: Long,
    val hasProgramDateTime: Boolean,
    val ended: Boolean,
    val independent: Boolean,
    val discontinuitySequence: Int,
    val segments: List<SegmentShape>,
) {
    /** Never print capability URIs. */
    override fun toString() = "PlaylistShape(segments=${segments.size}, ended=$ended)"
}

data class SegmentShape(val key: SnapshotClock.SegmentKey, val startUs: Long, val durationUs: Long, val discontinuity: Int)

/**
 * Which segment keys prove a source lead. A finite snapshot never changes
 * Media3's primary playlist on an ABR switch (`DefaultHlsPlaylistTracker.
 * maybeSetPrimaryUrl` returns at once when the primary snapshot has an end
 * tag), so the other video renditions are known only from their parses.
 */
@OptIn(UnstableApi::class)
object Renditions {
    /** `HlsMediaChunk.createInstance`: `UriUtil.resolveToUri(playlist.baseUri, segment.url)` at `byteRangeOffset`. */
    fun shape(playlist: HlsMediaPlaylist) = PlaylistShape(
        playlist.baseUri, playlist.startTimeUs, playlist.hasProgramDateTime, playlist.hasEndTag, playlist.hasIndependentSegments,
        playlist.discontinuitySequence,
        playlist.segments.map {
            SegmentShape(SnapshotClock.SegmentKey(UriUtil.resolve(playlist.baseUri, it.url), it.byteRangeOffset), it.relativeStartTimeUs, it.durationUs, it.relativeDiscontinuitySequence)
        },
    )

    /** The same fixed presentation grid: every segment starts, lasts and is discontinuous exactly alike. */
    fun aligned(a: PlaylistShape, b: PlaylistShape): Boolean {
        if (!a.ended || !b.ended || a.startTimeUs != b.startTimeUs || a.hasProgramDateTime != b.hasProgramDateTime) return false
        if (a.independent != b.independent || a.discontinuitySequence != b.discontinuitySequence || a.segments.size != b.segments.size) return false
        for (i in a.segments.indices) {
            val x = a.segments[i]
            val y = b.segments[i]
            if (x.startUs != y.startUs || x.durationUs != y.durationUs || x.discontinuity != y.discontinuity) return false
        }
        return true
    }

    data class Mapping(val keys: Map<SnapshotClock.SegmentKey, Long>, val compatible: Boolean) {
        override fun toString() = "Mapping(keys=${keys.size}, compatible=$compatible)"
    }

    /**
     * Keys of [primary] (Media3's own primary playlist, the seek coordinate)
     * and of every parsed video rendition ([videoUrls]) aligned with it.
     * A parse of the primary that differs from it, a misaligned video
     * rendition, a key occurring twice in one playlist or at two starts, or
     * an overflowing registry each make the mapping incompatible: their keys
     * are never mapped and the reset-position fallback is off. Recomputed from
     * every parse each time, so a conflict is never lost by a later playlist.
     * Audio and subtitle renditions carry no video samples and are ignored.
     */
    fun map(primary: PlaylistShape, parsed: List<PlaylistShape>, videoUrls: Set<String>, overflow: Boolean): Mapping {
        val keys = HashMap<SnapshotClock.SegmentKey, Long>()
        val conflicts = HashSet<SnapshotClock.SegmentKey>()
        var compatible = !overflow
        fun add(p: PlaylistShape) {
            val own = HashSet<SnapshotClock.SegmentKey>()
            for (s in p.segments) {
                if (!own.add(s.key)) conflicts += s.key
                val was = keys.put(s.key, s.startUs)
                if (was != null && was != s.startUs) conflicts += s.key
            }
        }
        add(primary)
        for (p in parsed) {
            if (p.url == primary.url) {
                // Media3's snapshot of the primary may be adjusted; its grid and keys must still agree.
                val same = p.segments.size == primary.segments.size && p.segments.indices.all { i ->
                    val x = p.segments[i]
                    val y = primary.segments[i]
                    x.key == y.key && x.startUs == y.startUs && x.durationUs == y.durationUs
                }
                if (!same) {
                    compatible = false
                    p.segments.forEach { conflicts += it.key }
                }
                continue
            }
            if (p.url !in videoUrls) continue
            val reference = parsed.lastOrNull { it.url == primary.url } ?: primary
            if (aligned(p, reference) && aligned(p, primary.copyGrid(reference))) add(p) else {
                compatible = false
                p.segments.forEach { conflicts += it.key }
            }
        }
        if (conflicts.isNotEmpty()) compatible = false
        conflicts.forEach { keys.remove(it) }
        return Mapping(keys, compatible)
    }

    /** [this] grid with [raw]'s parse-time fields (Media3 may adjust the primary's start time). */
    private fun PlaylistShape.copyGrid(raw: PlaylistShape) =
        PlaylistShape(url, raw.startTimeUs, raw.hasProgramDateTime, ended, independent, discontinuitySequence, segments)
}

/**
 * Every media playlist parsed for one snapshot instance (loader threads),
 * bounded and in memory only; [version] tells the main thread to rebuild.
 */
@OptIn(UnstableApi::class)
class RenditionRegistry {
    private val lock = Any()
    private val parsed = ArrayList<PlaylistShape>()
    private var segments = 0
    @Volatile var version = 0
        private set
    /** More than the bound was parsed (or a parse could not be read): fail closed. */
    @Volatile var overflow = false
        private set
    @Volatile private var cleared = false

    /** Loader thread, synchronously inside the parse. Never throws into Media3. */
    fun observe(playlist: HlsMediaPlaylist) {
        val shape = try {
            Renditions.shape(playlist)
        } catch (e: RuntimeException) {
            synchronized(lock) { overflow = true; version++ }
            return
        }
        record(shape)
    }

    fun record(shape: PlaylistShape): Unit = synchronized(lock) {
        if (cleared) return
        if (parsed.size >= MAX_PLAYLISTS || segments + shape.segments.size > MAX_SEGMENTS) overflow = true
        else {
            parsed += shape
            segments += shape.segments.size
        }
        version++
    }

    fun snapshot(): List<PlaylistShape> = synchronized(lock) { parsed.toList() }

    fun clear() = synchronized(lock) {
        cleared = true
        parsed.clear()
        segments = 0
        version++
    }

    companion object {
        const val MAX_PLAYLISTS = 32
        const val MAX_SEGMENTS = 32_768
    }
}

/**
 * A pass-through playlist parser factory: the delegate parses exactly as
 * before, from the same stream, with no extra request; every parsed playlist
 * is handed to [parsed] synchronously, then returned unchanged.
 */
@OptIn(UnstableApi::class)
class SourcePlaylistParserFactory(
    private val inner: HlsPlaylistParserFactory,
    private val parsed: (HlsPlaylist) -> Unit,
) : HlsPlaylistParserFactory {
    override fun createPlaylistParser(): ParsingLoadable.Parser<HlsPlaylist> = observed(inner.createPlaylistParser())

    override fun createPlaylistParser(
        multivariantPlaylist: HlsMultivariantPlaylist,
        previousMediaPlaylist: HlsMediaPlaylist?,
    ): ParsingLoadable.Parser<HlsPlaylist> = observed(inner.createPlaylistParser(multivariantPlaylist, previousMediaPlaylist))

    private fun observed(parser: ParsingLoadable.Parser<HlsPlaylist>) =
        ParsingLoadable.Parser<HlsPlaylist> { uri, stream -> parser.parse(uri, stream).also(parsed) }
}
