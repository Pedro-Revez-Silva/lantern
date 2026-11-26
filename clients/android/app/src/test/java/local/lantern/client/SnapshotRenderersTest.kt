package local.lantern.client

import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.Timeline
import androidx.media3.common.util.Clock
import androidx.media3.decoder.DecoderInputBuffer
import androidx.media3.exoplayer.DecoderCounters
import androidx.media3.exoplayer.FormatHolder
import androidx.media3.exoplayer.MediaClock
import androidx.media3.exoplayer.Renderer
import androidx.media3.exoplayer.RendererCapabilities
import androidx.media3.exoplayer.RendererConfiguration
import androidx.media3.exoplayer.analytics.PlayerId
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.source.SampleStream
import androidx.media3.exoplayer.video.VideoFrameMetadataListener
import local.lantern.client.playback.EpochRenderer
import local.lantern.client.playback.EpochTracker
import local.lantern.client.playback.FrameTag
import local.lantern.client.playback.ObservedStream
import local.lantern.client.playback.SnapshotClock
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The video-renderer wrapper forwards every call unchanged, keeps the period's
 * stream identity visible to Media3, and records epochs only after the inner
 * renderer really reset.
 */
class SnapshotRenderersTest {
    private val offset = 1_000_000_000_000L

    /** Samples a fake stream hands out, in decode order. */
    private class FakeStream(val samples: ArrayDeque<Pair<Long, Int>>) : SampleStream {
        var skipped = 0
        override fun isReady() = true
        override fun maybeThrowError() = Unit
        override fun readData(formatHolder: FormatHolder, buffer: DecoderInputBuffer, readFlags: Int): Int {
            val next = samples.firstOrNull() ?: return C.RESULT_NOTHING_READ
            if (readFlags and SampleStream.FLAG_PEEK == 0) samples.removeFirst()
            buffer.timeUs = next.first
            buffer.setFlags(next.second)
            return C.RESULT_BUFFER_READ
        }
        override fun skipData(positionUs: Long): Int = skipped
        override fun getFlags(): Int = SampleStream.FLAG_STRICT_DURATION
    }

    /** Records the calls the wrapper forwards; reads its stream like BaseRenderer.readSource. */
    private class FakeRenderer(val log: MutableList<String>) : Renderer {
        /** What the renderer was given (a Kotlin `stream` property would clash with getStream()). */
        var current: SampleStream? = null
        var frameListener: VideoFrameMetadataListener? = null
        val messages = mutableListOf<Pair<Int, Any?>>()

        fun read(flags: Int = 0): Long? {
            val b = DecoderInputBuffer(DecoderInputBuffer.BUFFER_REPLACEMENT_MODE_DISABLED)
            return if (current!!.readData(FormatHolder(), b, flags) == C.RESULT_BUFFER_READ) b.timeUs else null
        }

        override fun getName() = "fake"
        override fun getTrackType() = C.TRACK_TYPE_VIDEO
        override fun getCapabilities(): RendererCapabilities = error("unused")
        override fun init(index: Int, playerId: PlayerId, clock: Clock) { log += "init" }
        override fun getMediaClock(): MediaClock? = null
        override fun getState() = Renderer.STATE_ENABLED
        override fun enable(configuration: RendererConfiguration, formats: Array<Format>, stream: SampleStream, positionUs: Long, joining: Boolean, mayRenderStartOfStream: Boolean, startPositionUs: Long, offsetUs: Long, mediaPeriodId: MediaSource.MediaPeriodId) {
            log += "enable:$positionUs:$offsetUs"
            current = stream
        }
        override fun start() { log += "start" }
        override fun replaceStream(formats: Array<Format>, stream: SampleStream, startPositionUs: Long, offsetUs: Long, mediaPeriodId: MediaSource.MediaPeriodId) {
            log += "replace:$offsetUs"
            current = stream
        }
        override fun getStream(): SampleStream? = current
        override fun hasReadStreamToEnd() = false
        override fun getReadingPositionUs() = 7L
        override fun getDurationToProgressUs(positionUs: Long, elapsedRealtimeUs: Long): Long = 42L.also { log += "progress" }
        override fun setCurrentStreamFinal() { log += "final" }
        override fun isCurrentStreamFinal() = false
        override fun maybeThrowStreamError() = Unit
        override fun resetPosition(positionUs: Long, sampleStreamIsResetToKeyFrame: Boolean) { log += "reset:$positionUs" }
        override fun supportsResetPositionWithoutKeyFrameReset(positionUs: Long) = true.also { log += "supports" }
        override fun setPlaybackSpeed(currentPlaybackSpeed: Float, targetPlaybackSpeed: Float) { log += "speed:$targetPlaybackSpeed" }
        override fun enableMayRenderStartOfStream() { log += "mayRender" }
        override fun setTimeline(timeline: Timeline) { log += "timeline" }
        override fun render(positionUs: Long, elapsedRealtimeUs: Long) { log += "render" }
        override fun isReady() = true
        override fun isEnded() = false
        override fun stop() { log += "stop" }
        override fun disable() { log += "disable"; current = null }
        override fun reset() { log += "resetRenderer" }
        override fun release() { log += "release" }
        override fun handleMessage(messageType: Int, message: Any?) {
            messages += messageType to message
            if (messageType == Renderer.MSG_SET_VIDEO_FRAME_METADATA_LISTENER) frameListener = message as VideoFrameMetadataListener?
        }
    }

    private class Rig {
        val log = mutableListOf<String>()
        val events = mutableListOf<EpochTracker.Event>()
        /** The inner renderer's log length when each tracker event was emitted. */
        val emittedAt = mutableListOf<Int>()
        val tracker = EpochTracker { events += it; emittedAt += log.size }
        val inner = FakeRenderer(log)
        val renderer = EpochRenderer(inner, tracker)
        val original = FakeStream(ArrayDeque())
        val counters = DecoderCounters()

        fun enable(positionUs: Long, offsetUs: Long) {
            renderer.enable(RendererConfiguration.DEFAULT, arrayOf(Format.Builder().build()), original, positionUs, false, true, positionUs, offsetUs, MediaSource.MediaPeriodId(Any()))
            tracker.publishCounters(counters)
        }

        fun facts() = events.filterIsInstance<EpochTracker.Event.Epoch>().map { it.facts }
    }

    @Test fun theInnerRendererReadsAnObservedStreamWhileMedia3SeesThePeriodsOwnStream() {
        val rig = Rig()
        rig.enable(offset + 5, offset)
        assertTrue(rig.inner.current is ObservedStream)
        assertSame(rig.original, rig.renderer.getStream())
        assertSame(rig.original, (rig.inner.current as ObservedStream).inner)
        assertEquals(SampleStream.FLAG_STRICT_DURATION, rig.inner.current!!.flags)
        rig.renderer.disable()
        assertNull(rig.renderer.getStream())
    }

    @Test fun anEpochStartsOnlyAfterTheInnerResetInPeriodTime() {
        val rig = Rig()
        rig.enable(offset + 1_000, offset)
        rig.renderer.resetPosition(offset + 4_000_000, true)
        assertEquals("reset:${offset + 4_000_000}", rig.log.last())
        // The enable epoch closes when the reset epoch begins: after the inner reset was logged.
        assertEquals(rig.log.size, rig.emittedAt.last())
        rig.original.samples.addAll(listOf(4_080_000L to C.BUFFER_FLAG_KEY_FRAME, 4_120_000L to 0))
        assertEquals(4_080_000L, rig.inner.read(SampleStream.FLAG_PEEK)) // peeks are not consumption
        assertEquals(4_080_000L, rig.inner.read())
        assertEquals(4_120_000L, rig.inner.read())
        rig.inner.frameListener?.onVideoFrameAboutToBeRendered(4_080_000L, 0L, Format.Builder().build(), null)
        assertNull(rig.inner.frameListener) // no listener installed yet: nothing reaches the tracker
        rig.renderer.handleMessage(Renderer.MSG_SET_VIDEO_FRAME_METADATA_LISTENER, null)
        val tag = rig.inner.frameListener as FrameTag
        tag.onVideoFrameAboutToBeRendered(4_080_000L, 0L, Format.Builder().build(), null)
        val f = rig.facts().last()
        assertEquals(SnapshotClock.Cause.RESET, f.cause)
        assertEquals(4_000_000L, f.resetUs)
        assertEquals(SnapshotClock.Sample(4_080_000L, true), f.firstSample)
        assertEquals(listOf(4_080_000L), f.windowKeysUs)
        assertEquals(4_080_000L, f.firstPictureUs)
        assertTrue(f.counted)
    }

    @Test fun thePlayersFrameListenerStillReceivesEveryPicture() {
        val rig = Rig()
        rig.enable(offset, offset)
        val seen = mutableListOf<Long>()
        val player = VideoFrameMetadataListener { us, _, _, _ -> seen += us }
        rig.renderer.handleMessage(Renderer.MSG_SET_VIDEO_FRAME_METADATA_LISTENER, player)
        val tag = rig.inner.frameListener as FrameTag
        assertSame(player, tag.original)
        tag.onVideoFrameAboutToBeRendered(0L, 0L, Format.Builder().build(), null)
        tag.onVideoFrameAboutToBeRendered(40_000L, 0L, Format.Builder().build(), null)
        assertEquals(listOf(0L, 40_000L), seen)
        assertEquals(0L, rig.facts().last().firstPictureUs)
    }

    @Test fun otherCallsAndJavaDefaultMethodsAreForwardedUnchanged() {
        val rig = Rig()
        val payload = Any()
        rig.renderer.handleMessage(Renderer.MSG_SET_VIDEO_OUTPUT, payload)
        assertSame(payload, rig.inner.messages.last().second)
        assertEquals(42L, rig.renderer.getDurationToProgressUs(1, 2))
        assertTrue(rig.renderer.supportsResetPositionWithoutKeyFrameReset(3))
        rig.renderer.setPlaybackSpeed(1f, 1.5f)
        rig.renderer.enableMayRenderStartOfStream()
        rig.renderer.start()
        rig.renderer.render(0, 0)
        rig.renderer.stop()
        rig.renderer.reset()
        rig.renderer.release()
        assertEquals(listOf("progress", "supports", "speed:1.5", "mayRender", "start", "render", "stop", "resetRenderer", "release"), rig.log)
        assertEquals(7L, rig.renderer.getReadingPositionUs())
        assertEquals(C.TRACK_TYPE_VIDEO, rig.renderer.getTrackType())
    }

    @Test fun aReplacedStreamIsObservedButItsOffsetIsNotTrusted() {
        val rig = Rig()
        rig.enable(offset, offset)
        val next = FakeStream(ArrayDeque())
        rig.renderer.replaceStream(arrayOf(Format.Builder().build()), next, offset + 30_000_000, offset + 30_000_000, MediaSource.MediaPeriodId(Any()))
        assertSame(next, rig.renderer.getStream())
        rig.renderer.resetPosition(offset + 31_000_000, true)
        rig.renderer.handleMessage(Renderer.MSG_SET_VIDEO_FRAME_METADATA_LISTENER, null)
        (rig.inner.frameListener as FrameTag).onVideoFrameAboutToBeRendered(1_000_000L, 0L, Format.Builder().build(), null)
        assertNull(rig.facts().last().resetUs)
    }

    @Test fun unreadSkipsAndTheEndOfStreamAreRecorded() {
        val rig = Rig()
        rig.enable(offset, offset)
        rig.original.skipped = 3
        assertEquals(3, rig.inner.current!!.skipData(10))
        rig.original.samples.add(0L to C.BUFFER_FLAG_END_OF_STREAM)
        rig.inner.read()
        rig.renderer.handleMessage(Renderer.MSG_SET_VIDEO_FRAME_METADATA_LISTENER, null)
        (rig.inner.frameListener as FrameTag).onVideoFrameAboutToBeRendered(0L, 0L, Format.Builder().build(), null)
        val f = rig.facts().last()
        assertEquals(3, f.skippedData)
        assertTrue(f.covered)
        assertEquals(SnapshotClock.Cause.ENABLE, f.cause)
    }
}
