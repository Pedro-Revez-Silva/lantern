package local.lantern.client.playback

import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DecoderCounters
import kotlinx.coroutines.CompletableDeferred

/**
 * The exact presentation clock of one buffered-snapshot Media3 instance.
 *
 * A snapshot playlist starts at `view.start` and its EXTINF durations are
 * pipeline durations, so segment i begins at playlist time S_i. Media3 maps the
 * first PES timestamp it reads to a chunk start, so a picture with pipeline
 * time p appears at Media3 time `p - view.start + lead`, where the lead is
 * that anchor's distance from the first PES timestamp to the segment's first
 * picture (80 ms on native adaptive, 0 or 21.3 ms on native copy, the reported
 * delay on providers). The lead is a VIDEO presentation-time offset, measured,
 * never assumed:
 *
 * - [SourceProvenance] records, for every media load, which playlist segment
 *   it is (its exact DataSpec URI and byte position) and its first own video
 *   sample. That sample is the segment's first picture, so
 *   `lead = firstSample - S_i` is proven for that load's anchor, for any GOP
 *   structure (short GOPs, all-I) and with or without independent segments.
 * - Every real video renderer reset (and enable) starts an epoch on the
 *   playback thread ([EpochTracker], fed by [EpochRenderer]). Each sample the
 *   renderer reads, and each picture it releases, is tagged with that epoch and
 *   with the load that produced it, so a picture is always mapped through its
 *   own load, never through a target or another epoch's picture.
 * - Every seek of a snapshot instance is bracketed by two playback-looper
 *   messages, which report the epoch before and after the seek ([EpochTracker.Event.Ack]).
 *   Equal epochs prove Media3 performed no reset (a same-millisecond no-op).
 * - Without provenance for a picture (an unmatched rendition), [verify] falls
 *   back to the reset-position proofs: the reset must be exactly the requested
 *   segment start, then the first sample (independent segments) or the single
 *   window keyframe (otherwise) gives the lead. These refuse rather than guess.
 *
 * Nothing here guesses a lead or falls back to a reported delay.
 */
object SnapshotClock {
    /** Contract 1: a segment's first picture is at most this far after its playlist start. */
    const val LEAD_BOUND_US = 500_000L

    /**
     * The segment start PREVIOUS_SYNC selects for [positionUs]: Media3 1.11.1
     * `HlsChunkSource.getAdjustedSeekPositionUs` uses
     * `Util.binarySearchFloor(segments, position, inclusive = true, stayInBounds = true)`.
     */
    fun segmentStartUs(startsUs: List<Long>, positionUs: Long): Long? = segmentIndex(startsUs, positionUs)?.let { startsUs[it] }

    private fun segmentIndex(startsUs: List<Long>, positionUs: Long): Int? {
        if (startsUs.isEmpty()) return null
        var lo = 0
        var hi = startsUs.size - 1
        var found = -1
        while (lo <= hi) {
            val mid = (lo + hi) ushr 1
            if (startsUs[mid] <= positionUs) {
                found = mid
                lo = mid + 1
            } else hi = mid - 1
        }
        return maxOf(found, 0)
    }

    /** A playlist-clock point in seconds on the exact microsecond grid (nearest µs). */
    fun playlistUs(seconds: Double): Long = Math.round(seconds * 1_000_000.0)

    /**
     * The `seekTo` millisecond that makes PREVIOUS_SYNC select exactly the
     * segment containing [targetUs]. The segment is resolved on the µs grid
     * first; the request is the first whole millisecond at or after its start
     * (`Util.msToUs(ms) = ms * 1000`), and it must precede the next start, or
     * there is no such millisecond (null). Flooring the point could fall before
     * a fractional start, and adding 1 ms could cross the segment's end.
     */
    fun requestMs(startsUs: List<Long>, targetUs: Long): Long? {
        val i = segmentIndex(startsUs, targetUs) ?: return null
        val start = startsUs[i]
        if (start < 0) return null
        val ms = (start + 999) / 1000
        val next = startsUs.getOrNull(i + 1)
        if (next != null && ms * 1000 >= next) return null
        return ms
    }

    /** A media segment as its DataSource opens it: resolved URI and byte-range offset. */
    data class SegmentKey(val uri: String, val position: Long) {
        /** Never print the capability URI. */
        override fun toString() = "SegmentKey(position=$position)"
    }

    /** The instance's media playlists as Media3 reports them (main thread). */
    data class Playlist(
        /** `HlsMediaPlaylist.Segment.relativeStartTimeUs` of every segment of the primary playlist, in order. */
        val startsUs: List<Long>,
        /** EXT-X-INDEPENDENT-SEGMENTS: Media3 seeks to a chunk's first sample. */
        val independent: Boolean,
        /** EXT-X-ENDLIST: a fixed snapshot whose timeline is the playlist itself. */
        val ended: Boolean,
        /** `Timeline.Period.positionInWindowUs`; 0 for an on-demand HLS timeline. */
        val windowOffsetUs: Long,
        /**
         * Exact start of every segment by its key: the primary playlist and every
         * video rendition parsed with exactly its grid ([Renditions.map]);
         * ambiguous or conflicting keys removed.
         */
        val segments: Map<SegmentKey, Long> = emptyMap(),
        /**
         * The reset-position proofs may be used: no parsed video rendition is
         * misaligned with the primary grid and no key conflicts. A seek's reset
         * follows the selected rendition's grid, so a misaligned one proves nothing.
         */
        val fallback: Boolean = true,
    ) {
        /** Never print the capability URIs. */
        override fun toString() = "Playlist(segments=${startsUs.size}, independent=$independent, ended=$ended, windowOffsetUs=$windowOffsetUs, keys=${segments.size}, fallback=$fallback)"
    }

    /**
     * The proven lead of [load]'s anchor: its first own video sample is a
     * keyframe and the earliest picture of the load (closed GOP), the load is
     * a whole segment of a fixed playlist, and the lead is within contract 1.
     */
    fun leadOf(load: SourceProvenance.Load?, playlist: Playlist?): Long? {
        if (load == null || playlist == null || !playlist.ended || playlist.windowOffsetUs != 0L) return null
        if (!load.firstKey || load.minUs != load.firstUs) return null
        val start = playlist.segments[SegmentKey(load.uri, load.position)] ?: return null
        val lead = load.firstUs - start
        return lead.takeIf { it in 0..LEAD_BOUND_US }
    }

    data class Sample(val us: Long, val key: Boolean)

    enum class Cause { ENABLE, RESET }

    /** Playback-thread facts of one renderer epoch, in period microseconds. */
    data class Facts(
        val epoch: Int,
        val cause: Cause,
        /** The renderer's reset position minus its stream offset; null when that offset is not trusted. */
        val resetUs: Long?,
        /** The first sample the renderer read after this reset (decode order). */
        val firstSample: Sample?,
        /** Keyframe samples read with times in [resetUs, resetUs + LEAD_BOUND_US] (at most three kept). */
        val windowKeysUs: List<Long>,
        /** Samples read with times before [resetUs] (decode-only pre-roll). */
        val preRoll: Int,
        /** Samples the renderer skipped without reading them. */
        val skippedData: Int,
        /** A sample after the window, or the end of the stream, was read. */
        val covered: Boolean,
        /** The first picture rendered in this epoch. */
        val firstPictureUs: Long?,
        /** The DecoderCounters of this very enable were known at the reset and at the first picture. */
        val counted: Boolean,
        /** Skipped input plus output buffers from the reset to the first picture. */
        val skips: Int,
        /** Dropped buffers, dropped inputs and drops to keyframe from the reset to the first picture. */
        val drops: Int,
        /** Another reset (epoch [endedBy]) or a disable (0) closed this epoch before it was covered. */
        val ended: Boolean = false,
        val endedBy: Int = 0,
        /** The load ([SourceProvenance]) whose sample the first picture is; null when unknown. */
        val firstPictureLoad: Long? = null,
    )

    sealed class Verdict {
        object Pending : Verdict()
        /**
         * [leadUs] is a VIDEO presentation-time offset: it maps a picture's
         * presentation time, not Media3's playback position. [pictureUs] is the
         * epoch's first picture. [tail]: pictures from just before the
         * requested segment were shown first. [sourced]: proven by the
         * picture's own load rather than the reset position.
         */
        data class Exact(val epoch: Int, val leadUs: Long, val tail: Boolean, val pictureUs: Long, val sourced: Boolean = false) : Verdict()
        data class Unprovable(val reason: String) : Verdict()
    }

    /**
     * Whether [f] proves the clock of the epoch's first picture, for a seek or
     * open to [segmentUs] (null: an unrequested reset, provable only by source).
     *
     * 1. Source provenance: the first picture's own [load] gives its anchor's
     *    lead. An open must show exactly the requested segment's first sample.
     * 2. Otherwise the reset must be exactly the requested segment start. The
     *    segment's first keyframe K has playlist time S + lead with
     *    0 <= lead <= LEAD_BOUND_US, and a previous-segment keyframe is below
     *    S + lead. With independent segments Media3 seeks to (or reloads from)
     *    the chunk's first sample, so a first sample read that is a keyframe at
     *    or after S is K. Without them the renderer may start at the previous
     *    segment's keyframe: once samples beyond S + LEAD_BOUND_US were read, K
     *    is accepted only as the single keyframe in that window.
     */
    fun verify(playlist: Playlist?, segmentUs: Long?, open: Boolean, f: Facts, load: SourceProvenance.Load? = null): Verdict {
        if (playlist == null) return Verdict.Unprovable("no playlist")
        if (!playlist.ended) return Verdict.Unprovable("playlist not ended")
        if (playlist.windowOffsetUs != 0L) return Verdict.Unprovable("period offset ${playlist.windowOffsetUs}")
        val picture = f.firstPictureUs ?: return if (f.ended) Verdict.Unprovable("no picture") else Verdict.Pending
        val sourced = leadOf(load, playlist)
        if (load != null && sourced != null) {
            val start = load.firstUs - sourced
            if (open && (start != segmentUs || picture != load.firstUs)) {
                return Verdict.Unprovable("first picture $picture is not the first sample of segment $segmentUs")
            }
            return Verdict.Exact(f.epoch, sourced, segmentUs != null && start < segmentUs, picture, sourced = true)
        }
        if (segmentUs == null) return Verdict.Unprovable("no source for picture $picture")
        if (!playlist.fallback) return Verdict.Unprovable("a video rendition is not aligned with the primary playlist")
        val reset = f.resetUs ?: return Verdict.Unprovable("renderer offset unknown")
        if (reset != segmentUs) return Verdict.Unprovable("reset $reset is not segment $segmentUs")
        if (!f.counted) return Verdict.Unprovable("decoder counters unknown")
        if (f.drops > 0) return Verdict.Unprovable("dropped before the first picture")
        if (f.skippedData > 0) return Verdict.Unprovable("samples skipped unread")
        if (f.skips > f.preRoll) return Verdict.Unprovable("skips ${f.skips} exceed pre-roll ${f.preRoll}")
        val first = f.firstSample ?: return Verdict.Unprovable("no sample")
        val key = if (playlist.independent && first.key && first.us >= reset) first.us else {
            if (!f.covered) return if (f.ended) Verdict.Unprovable("window not covered") else Verdict.Pending
            if (f.windowKeysUs.size != 1) return Verdict.Unprovable("${f.windowKeysUs.size} keyframes in the window without source provenance")
            f.windowKeysUs[0]
        }
        val lead = key - reset
        if (lead < 0 || lead > LEAD_BOUND_US) return Verdict.Unprovable("lead $lead out of bounds")
        if (picture < reset || picture > key) return Verdict.Unprovable("first picture $picture outside [$reset, $key]")
        if (open && picture != key) return Verdict.Unprovable("first picture $picture is not keyframe $key")
        return Verdict.Exact(f.epoch, lead, picture < key, picture)
    }
}

/**
 * Playback-thread record of the video renderer's epochs. Every method except
 * [publishCounters] runs on the playback thread (renderer calls, sample reads,
 * frame callbacks and the seek bracket messages); results leave it only through
 * [emit] as immutable values and through [latestFrame].
 */
@OptIn(UnstableApi::class)
class EpochTracker(private val sources: SourceProvenance? = null, private val emit: (Event) -> Unit) {
    sealed class Event {
        /** Seek [request] was bracketed by renderer epochs [before] and [after]. */
        data class Ack(val request: Int, val before: Int, val after: Int) : Event()
        data class Epoch(val facts: SnapshotClock.Facts) : Event()
    }

    private class Published(val ordinal: Int, val counters: DecoderCounters)

    /** A picture about to be released, tagged with its renderer epoch and the load whose sample it is. */
    data class Frame(val epoch: Int, val us: Long, val load: Long? = null)

    /**
     * The latest picture released (written on the playback thread, read on the
     * main thread). While paused it is exactly the picture on screen; while
     * playing it may lead the screen by Media3's early-release scheduling.
     */
    @Volatile var latestFrame: Frame? = null
        private set

    /** Set on the main thread from `onVideoEnabled`, in enable order. */
    @Volatile private var published: Published? = null
    private var mainEnables = 0

    /** Main thread: the counters Media3 announced for its next video enable. */
    fun publishCounters(counters: DecoderCounters) {
        published = Published(++mainEnables, counters)
    }

    // ---- playback thread only ----
    private var epochs = 0
    private var enables = 0
    private var offsetUs = 0L
    private var offsetTrusted = false
    private var open: Open? = null
    private val brackets = HashMap<Int, Int>()

    private class Open(
        val epoch: Int,
        val cause: SnapshotClock.Cause,
        val resetUs: Long?,
        val counters: DecoderCounters?,
        val base: IntArray?,
    ) {
        var firstSample: SnapshotClock.Sample? = null
        val keys = ArrayList<Long>(3)
        var preRoll = 0
        var skippedData = 0
        var covered = false
        var firstPictureUs: Long? = null
        var firstPictureLoad: Long? = null
        var counted = false
        var skips = 0
        var drops = 0
        var settled = false
        /** Loads whose samples this epoch read (bounded, newest last). */
        val reads = LinkedHashSet<Long>()

        fun facts(ended: Boolean = false, endedBy: Int = 0) = SnapshotClock.Facts(
            epoch, cause, resetUs, firstSample, keys.toList(), preRoll, skippedData, covered,
            firstPictureUs, counted, skips, drops, ended, endedBy, firstPictureLoad,
        )
    }

    private fun counts(c: DecoderCounters) = intArrayOf(
        c.skippedInputBufferCount + c.skippedOutputBufferCount,
        c.droppedBufferCount + c.droppedInputBufferCount + c.droppedToKeyframeCount,
    )

    private fun begin(cause: SnapshotClock.Cause, resetUs: Long?) {
        val next = ++epochs
        open?.let { if (!it.settled) emit(Event.Epoch(it.facts(ended = true, endedBy = next))) }
        val pub = published
        val counters = if (pub != null && pub.ordinal == enables) pub.counters else null
        open = Open(next, cause, resetUs, counters, counters?.let { counts(it) })
    }

    fun onEnable(positionUs: Long, offsetUs: Long) {
        enables++
        this.offsetUs = offsetUs
        offsetTrusted = true
        begin(SnapshotClock.Cause.ENABLE, positionUs - offsetUs)
    }

    /** A replaced stream may belong to another period: later resets are not mapped. */
    fun onReplaceStream(offsetUs: Long) {
        this.offsetUs = offsetUs
        offsetTrusted = false
    }

    fun onReset(positionUs: Long, toKeyFrame: Boolean) {
        begin(SnapshotClock.Cause.RESET, if (offsetTrusted && toKeyFrame) positionUs - offsetUs else null)
    }

    fun onDisable() {
        open?.let { if (!it.settled) emit(Event.Epoch(it.facts(ended = true))) }
        open = null
    }

    fun onSample(us: Long, key: Boolean) {
        val o = open ?: return
        sources?.newestContaining(us)?.let { seq ->
            if (o.reads.add(seq) && o.reads.size > MAX_READS) o.reads.remove(o.reads.first())
        }
        if (o.settled) return
        if (o.firstSample == null) o.firstSample = SnapshotClock.Sample(us, key)
        val reset = o.resetUs
        if (reset != null) {
            when {
                us < reset -> o.preRoll++
                us <= reset + SnapshotClock.LEAD_BOUND_US -> if (key && o.keys.size < 3) o.keys += us
                else -> o.covered = true
            }
        }
        maybeSettle(o)
    }

    fun onEndOfStream() {
        val o = open ?: return
        if (o.settled) return
        o.covered = true
        maybeSettle(o)
    }

    fun onSkipped(count: Int) {
        val o = open ?: return
        if (!o.settled) o.skippedData += count
    }

    /** The renderer is about to release a picture of the current epoch. */
    fun onFrame(presentationTimeUs: Long) {
        val o = open ?: return
        val load = sources?.newestContaining(presentationTimeUs, o.reads)
        latestFrame = Frame(o.epoch, presentationTimeUs, load)
        if (o.firstPictureUs != null) return
        o.firstPictureUs = presentationTimeUs
        o.firstPictureLoad = load
        val pub = published
        val now = o.counters?.let { counts(it) }
        o.counted = o.counters != null && pub?.counters === o.counters && now != null && o.base != null
        if (now != null && o.base != null) {
            o.skips = now[0] - o.base[0]
            o.drops = now[1] - o.base[1]
        }
        // The first picture is always reported; a covered epoch is also final.
        if (o.covered) o.settled = true
        emit(Event.Epoch(o.facts()))
    }

    private fun maybeSettle(o: Open) {
        if (o.covered && o.firstPictureUs != null && !o.settled) {
            o.settled = true
            emit(Event.Epoch(o.facts()))
        }
    }

    /** PRE message of a seek bracket. */
    fun before(request: Int) {
        brackets[request] = epochs
        if (brackets.size > 8) brackets.keys.minOrNull()?.let { brackets.remove(it) }
    }

    /** POST message of a seek bracket, delivered after the seek's own reset. */
    fun after(request: Int) {
        val start = brackets.remove(request) ?: return
        emit(Event.Ack(request, start, epochs))
    }

    private companion object {
        const val MAX_READS = 32
    }
}

/**
 * Main-thread pairing of seek requests with renderer epochs, and the clock of
 * the picture actually shown. Each request is a [Ticket]; a reply about any
 * other request or any older epoch never settles it, and a replaced, cleared or
 * abandoned ticket completes `false` at once.
 */
class SnapshotSeeks {
    enum class Kind { OPEN, SEEK, IMPLICIT }

    class Ticket internal constructor(
        val id: Int,
        val kind: Kind,
        val playlist: SnapshotClock.Playlist?,
        val segmentUs: Long?,
        val ambiguous: Boolean,
        val requestMs: Long? = null,
    ) {
        /** true once the clock is proven, false when unprovable, replaced, cleared or abandoned. */
        val done = CompletableDeferred<Boolean>()
        internal var target = -1
        internal var started = false
        /** Ended by its own caller (the seek bound): no further handling. */
        var abandoned = false
            internal set
        val open get() = kind == Kind.OPEN
    }

    sealed class Step {
        /** An open's first picture is at its requested segment start: it may play. */
        data class Started(val ticket: Ticket) : Step()
        /** An open's first picture followed a reset elsewhere (Media3 left the seek unadjusted). */
        data class Misaligned(val ticket: Ticket) : Step()
        data class Settled(val ticket: Ticket, val verdict: SnapshotClock.Verdict) : Step()
    }

    /** This instance's source provenance (set when the instance is created). */
    var sources: SourceProvenance? = null
    /** Its parsed renditions; when they change, [refresh] rebuilds the playlist (main thread). */
    var renditions: RenditionRegistry? = null
    var refresh: (() -> SnapshotClock.Playlist?)? = null
    private var seenRenditions = -1

    private var requests = 0
    var pending: Ticket? = null
        private set
    /** The latest proven epoch of this instance. */
    var shown: SnapshotClock.Verdict.Exact? = null
        private set
    private var playlist: SnapshotClock.Playlist? = null
    /** Every epoch up to this one was already settled (proven or refused) once. */
    private var settledThrough = 0
    private val facts = LinkedHashMap<Int, SnapshotClock.Facts>()

    /** Main thread: the playlist facts as they are now (primary grid plus every parsed rendition). */
    fun observe(next: SnapshotClock.Playlist?) {
        if (next != null) playlist = next
    }

    /** The playlist facts, rebuilt once more renditions were parsed since the last look. */
    private fun current(): SnapshotClock.Playlist? {
        val version = renditions?.version ?: -1
        if (version != seenRenditions) {
            seenRenditions = version
            refresh?.invoke()?.let { playlist = it }
        }
        return playlist
    }

    /**
     * A new request for the segment containing playlist point [targetUs]. Its
     * [Ticket.requestMs] is the millisecond to pass to `seekTo`; null when the
     * playlist is unknown or no millisecond lies inside that segment (the
     * ticket then can only settle as unprovable). The picture shown so far
     * keeps its proven clock until a new picture is released.
     */
    fun request(kind: Kind, playlist: SnapshotClock.Playlist?, targetUs: Long, ambiguous: Boolean): Ticket {
        pending?.done?.complete(false)
        observe(playlist)
        val segment = playlist?.let { SnapshotClock.segmentStartUs(it.startsUs, targetUs) }
        val ms = playlist?.let { SnapshotClock.requestMs(it.startsUs, targetUs) }
        return Ticket(++requests, kind, this.playlist, segment.takeIf { ms != null }, ambiguous, ms).also { pending = it }
    }

    /** Settles [t] as unprovable now (no exact segment, renderer or player, or out of time). */
    fun refuse(t: Ticket, reason: String): List<Step> =
        if (pending === t) settle(t, SnapshotClock.Verdict.Unprovable(reason)) else emptyList()

    /** Its caller stopped waiting (the seek bound): end exactly that ticket. */
    fun abandon(t: Ticket): List<Step> {
        if (pending !== t) return emptyList()
        t.abandoned = true
        return settle(t, SnapshotClock.Verdict.Unprovable("abandoned at its bound"))
    }

    /** Replacement, clearing or teardown of the instance. */
    fun reset() {
        pending?.done?.complete(false)
        pending = null
        shown = null
        playlist = null
        sources = null
        renditions = null
        refresh = null
        seenRenditions = -1
        settledThrough = 0
        facts.clear()
    }

    /**
     * The clock of the picture actually shown ([latest], tagged on the playback
     * thread). It is mapped through the picture's own load, or through its
     * epoch's proven lead; a pending target, an unproven epoch or no picture at
     * all is [PlayerClock.Unknown]. Media3's playback position is never used.
     */
    fun clock(latest: EpochTracker.Frame?): PlayerClock {
        val f = latest ?: return PlayerClock.Unknown
        val load = f.load?.let { sources?.load(it) }
        SnapshotClock.leadOf(load, current())?.let { return PlayerClock.Exact(f.us / 1e6, it / 1e6) }
        val proven = shown
        // A sourced proof belongs to its own load. A rejected, evicted or
        // unknown new load cannot inherit that proof merely by sharing an epoch.
        if (f.load != null || playlist?.fallback == false || proven?.sourced == true) return PlayerClock.Unknown
        if (proven != null && proven.epoch == f.epoch) return PlayerClock.Exact(f.us / 1e6, proven.leadUs / 1e6)
        return PlayerClock.Unknown
    }

    fun onEvent(event: EpochTracker.Event): List<Step> = when (event) {
        is EpochTracker.Event.Ack -> ack(event)
        is EpochTracker.Event.Epoch -> epoch(event.facts)
    }

    private fun ack(a: EpochTracker.Event.Ack): List<Step> {
        val t = pending ?: return emptyList()
        if (a.request != t.id || t.target >= 0) return emptyList()
        if (a.after == a.before) {
            // No reset happened: only the very same proven picture and anchor may stay.
            val same = shown?.takeIf { it.epoch == a.before }
            return settle(t, same ?: SnapshotClock.Verdict.Unprovable("no-op without a proven picture"))
        }
        t.target = a.after
        return facts[a.after]?.let { evaluate(t, it) } ?: emptyList()
    }

    private fun epoch(f: SnapshotClock.Facts): List<Step> {
        facts[f.epoch] = f
        while (facts.size > 16) facts.remove(facts.keys.first())
        val t = pending
        if (t != null) {
            if (t.target < 0 || f.epoch < t.target) return emptyList()
            if (f.epoch > t.target) t.target = f.epoch // a later reset re-targets the same request
            return evaluate(t, f)
        }
        // A reset nobody requested (a track reselection resetting a retained
        // stream, a renderer recovery), after a proven picture. It is proven at
        // the point it actually shows, from that picture's own source; nothing
        // moves the transport.
        val proven = shown ?: return emptyList()
        if (f.epoch <= maxOf(proven.epoch, settledThrough) || f.ended || f.firstPictureUs == null) return emptyList()
        // At an actual segment start the reset-position proofs also apply; mid-segment only the source does.
        val reset = f.resetUs
        val segment = current()?.let { p -> reset?.takeIf { SnapshotClock.segmentStartUs(p.startsUs, it) == it } }
        val t2 = Ticket(++requests, Kind.IMPLICIT, playlist, segment, false).also { it.target = f.epoch }
        pending = t2
        return evaluate(t2, f)
    }

    private fun verdict(t: Ticket, f: SnapshotClock.Facts): SnapshotClock.Verdict =
        if (t.ambiguous) SnapshotClock.Verdict.Unprovable("more than one video renderer")
        else SnapshotClock.verify(current() ?: t.playlist, t.segmentUs, t.open, f, f.firstPictureLoad?.let { sources?.load(it) })

    private fun evaluate(t: Ticket, f: SnapshotClock.Facts): List<Step> {
        if (f.epoch != t.target) return emptyList()
        if (f.ended && f.endedBy > 0) {
            t.target = f.endedBy
            return facts[f.endedBy]?.let { evaluate(t, it) } ?: emptyList()
        }
        val verdict = verdict(t, f)
        val steps = ArrayList<Step>(2)
        if (t.open && !t.started && f.firstPictureUs != null) {
            t.started = true
            if (verdict !is SnapshotClock.Verdict.Exact) {
                if (f.resetUs == null || f.resetUs != t.segmentUs) return listOf(Step.Misaligned(t))
            }
            steps += Step.Started(t)
        }
        if (verdict !is SnapshotClock.Verdict.Pending) steps += settle(t, verdict)
        return steps
    }

    private fun settle(t: Ticket, verdict: SnapshotClock.Verdict): List<Step> {
        if (pending === t) pending = null
        // An unprovable result leaves the older proof alone: it is keyed by its
        // epoch, so it maps only pictures of that epoch, which are still true.
        if (verdict is SnapshotClock.Verdict.Exact) shown = verdict
        settledThrough = maxOf(settledThrough, t.target)
        t.done.complete(verdict is SnapshotClock.Verdict.Exact)
        return listOf(Step.Settled(t, verdict))
    }
}
