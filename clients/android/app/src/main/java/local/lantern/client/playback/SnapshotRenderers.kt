package local.lantern.client.playback

import android.content.Context
import android.media.MediaFormat
import android.os.Handler
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.util.UnstableApi
import androidx.media3.decoder.DecoderInputBuffer
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.FormatHolder
import androidx.media3.exoplayer.Renderer
import androidx.media3.exoplayer.RendererConfiguration
import androidx.media3.exoplayer.audio.AudioRendererEventListener
import androidx.media3.exoplayer.metadata.MetadataOutput
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.source.SampleStream
import androidx.media3.exoplayer.text.TextOutput
import androidx.media3.exoplayer.video.VideoFrameMetadataListener
import androidx.media3.exoplayer.video.VideoRendererEventListener

/**
 * Buffered-snapshot renderers: exactly [DefaultRenderersFactory]'s renderers
 * and decoder configuration, with the video renderer observed by an
 * [EpochRenderer]. Ordinary live, VOD, recording and catch-up players never
 * use this factory.
 */
@OptIn(UnstableApi::class)
class SnapshotRenderersFactory(context: Context, private val tracker: EpochTracker) : DefaultRenderersFactory(context) {
    /** More than one video renderer, or a prewarming secondary one: epochs could not be attributed. */
    @Volatile var ambiguous = false
        private set

    override fun createRenderers(
        eventHandler: Handler,
        videoRendererEventListener: VideoRendererEventListener,
        audioRendererEventListener: AudioRendererEventListener,
        textRendererOutput: TextOutput,
        metadataRendererOutput: MetadataOutput,
    ): Array<Renderer> {
        var wrapped = false
        return super.createRenderers(eventHandler, videoRendererEventListener, audioRendererEventListener, textRendererOutput, metadataRendererOutput)
            .map { r ->
                if (r.trackType != C.TRACK_TYPE_VIDEO) r
                else if (!wrapped) EpochRenderer(r, tracker).also { wrapped = true }
                else r.also { ambiguous = true }
            }.toTypedArray()
    }

    /**
     * The default factory builds a prewarming twin only for an exact
     * MediaCodecVideoRenderer class (and only when prewarming is enabled, which
     * Lantern never does), so it is asked with the unwrapped renderer.
     */
    override fun createSecondaryRenderer(
        renderer: Renderer,
        eventHandler: Handler,
        videoRendererEventListener: VideoRendererEventListener,
        audioRendererEventListener: AudioRendererEventListener,
        textRendererOutput: TextOutput,
        metadataRendererOutput: MetadataOutput,
    ): Renderer? {
        val primary = (renderer as? EpochRenderer)?.inner ?: renderer
        val secondary = super.createSecondaryRenderer(primary, eventHandler, videoRendererEventListener, audioRendererEventListener, textRendererOutput, metadataRendererOutput)
        if (secondary != null && renderer is EpochRenderer) ambiguous = true
        return secondary
    }
}

/**
 * Forwards every [Renderer] call to [inner] unchanged and records, on the
 * playback thread, the facts [EpochTracker] needs: enable and reset positions
 * with their stream offsets (renderer time = period time + offset:
 * `MediaPeriodHolder.toRendererTime`, the same offset `enable` receives), the
 * samples the renderer reads (through [ObservedStream]) and each picture about
 * to be released (through the player's own frame-metadata listener, which
 * Media3 installs once per player with message 7).
 *
 * [getStream] returns the original stream: `RendererHolder` compares it with
 * the period's streams by identity.
 */
@OptIn(UnstableApi::class)
class EpochRenderer(val inner: Renderer, private val tracker: EpochTracker) : Renderer by inner {
    override fun enable(
        configuration: RendererConfiguration,
        formats: Array<Format>,
        stream: SampleStream,
        positionUs: Long,
        joining: Boolean,
        mayRenderStartOfStream: Boolean,
        startPositionUs: Long,
        offsetUs: Long,
        mediaPeriodId: MediaSource.MediaPeriodId,
    ) {
        inner.enable(configuration, formats, ObservedStream(stream, tracker), positionUs, joining, mayRenderStartOfStream, startPositionUs, offsetUs, mediaPeriodId)
        tracker.onEnable(positionUs, offsetUs)
    }

    override fun replaceStream(formats: Array<Format>, stream: SampleStream, startPositionUs: Long, offsetUs: Long, mediaPeriodId: MediaSource.MediaPeriodId) {
        inner.replaceStream(formats, ObservedStream(stream, tracker), startPositionUs, offsetUs, mediaPeriodId)
        tracker.onReplaceStream(offsetUs)
    }

    override fun getStream(): SampleStream? = inner.stream.let { if (it is ObservedStream) it.inner else it }

    override fun resetPosition(positionUs: Long, sampleStreamIsResetToKeyFrame: Boolean) {
        inner.resetPosition(positionUs, sampleStreamIsResetToKeyFrame)
        // After the real flush: every later sample and picture belongs to the new epoch.
        tracker.onReset(positionUs, sampleStreamIsResetToKeyFrame)
    }

    override fun disable() {
        inner.disable()
        tracker.onDisable()
    }

    override fun handleMessage(messageType: Int, message: Any?) {
        if (messageType == Renderer.MSG_SET_VIDEO_FRAME_METADATA_LISTENER) {
            inner.handleMessage(messageType, FrameTag(message as VideoFrameMetadataListener?, tracker))
        } else inner.handleMessage(messageType, message)
    }

    // Java default methods, forwarded explicitly.
    override fun getDurationToProgressUs(positionUs: Long, elapsedRealtimeUs: Long): Long = inner.getDurationToProgressUs(positionUs, elapsedRealtimeUs)
    override fun supportsResetPositionWithoutKeyFrameReset(positionUs: Long): Boolean = inner.supportsResetPositionWithoutKeyFrameReset(positionUs)
    override fun setPlaybackSpeed(currentPlaybackSpeed: Float, targetPlaybackSpeed: Float) = inner.setPlaybackSpeed(currentPlaybackSpeed, targetPlaybackSpeed)
    override fun enableMayRenderStartOfStream() = inner.enableMayRenderStartOfStream()
    override fun release() = inner.release()
}

/** The player's frame-metadata listener, preceded by the epoch record of the same picture. */
@OptIn(UnstableApi::class)
class FrameTag(val original: VideoFrameMetadataListener?, private val tracker: EpochTracker) : VideoFrameMetadataListener {
    override fun onVideoFrameAboutToBeRendered(presentationTimeUs: Long, releaseTimeNs: Long, format: Format, mediaFormat: MediaFormat?) {
        tracker.onFrame(presentationTimeUs)
        original?.onVideoFrameAboutToBeRendered(presentationTimeUs, releaseTimeNs, format, mediaFormat)
    }
}

/**
 * A sample stream that reports each sample the renderer actually consumes
 * (peeks excluded) in period time, before `BaseRenderer.readSource` adds the
 * stream offset.
 */
@OptIn(UnstableApi::class)
class ObservedStream(val inner: SampleStream, private val tracker: EpochTracker) : SampleStream {
    override fun isReady(): Boolean = inner.isReady
    override fun maybeThrowError() = inner.maybeThrowError()

    override fun readData(formatHolder: FormatHolder, buffer: DecoderInputBuffer, readFlags: Int): Int {
        val result = inner.readData(formatHolder, buffer, readFlags)
        if (result == C.RESULT_BUFFER_READ && readFlags and SampleStream.FLAG_PEEK == 0) {
            if (buffer.isEndOfStream) tracker.onEndOfStream() else tracker.onSample(buffer.timeUs, buffer.isKeyFrame)
        }
        return result
    }

    override fun skipData(positionUs: Long): Int = inner.skipData(positionUs).also { if (it > 0) tracker.onSkipped(it) }
    override fun getFlags(): Int = inner.flags
}
