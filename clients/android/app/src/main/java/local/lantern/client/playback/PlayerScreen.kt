package local.lantern.client.playback

import androidx.annotation.OptIn
import android.graphics.Color
import android.os.Build
import android.os.SystemClock
import android.view.KeyEvent
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.widget.FrameLayout
import androidx.compose.ui.platform.ComposeView
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.SeekParameters
import androidx.media3.exoplayer.hls.HlsManifest
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.hls.playlist.DefaultHlsPlaylistParserFactory
import androidx.media3.exoplayer.hls.playlist.HlsMediaPlaylist
import androidx.media3.exoplayer.video.VideoFrameMetadataListener
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import local.lantern.client.model.Catchup
import local.lantern.client.model.CatchupException
import local.lantern.client.model.CatchupLease
import local.lantern.client.model.CatchupProgramme
import local.lantern.client.model.CatchupView
import local.lantern.client.model.CatchupVisit
import local.lantern.client.model.Episode
import local.lantern.client.model.MediaVersion
import local.lantern.client.model.MediaVersionList
import local.lantern.client.model.PlaybackSession
import local.lantern.client.model.Preferences
import local.lantern.client.model.Recording
import local.lantern.client.model.RecordingViewer
import local.lantern.client.model.Title
import local.lantern.client.model.TrackInfo
import local.lantern.client.model.TvChannel
import local.lantern.client.model.LiveLease
import local.lantern.client.model.TimeshiftException
import local.lantern.client.model.TvTimeshift
import local.lantern.client.model.TvTimeshiftView
import local.lantern.client.model.ViewRequest
import local.lantern.client.model.clock
import local.lantern.client.net.ApiException
import local.lantern.client.net.LanternApi
import local.lantern.client.net.ServerOrigin
import local.lantern.client.ui.GuideClock
import local.lantern.client.ui.HudAction
import local.lantern.client.ui.HudCallbacks
import local.lantern.client.ui.HudFocus
import local.lantern.client.ui.HudSheetButton
import local.lantern.client.ui.HudSheetEntry
import local.lantern.client.ui.HudSheetRow
import local.lantern.client.ui.HudSheetState
import local.lantern.client.ui.HudSheetText
import local.lantern.client.ui.HudTextKind
import local.lantern.client.ui.MainActivity
import local.lantern.client.ui.PlayerHudHost
import local.lantern.client.ui.PlayerHudState
import local.lantern.client.ui.catchup
import local.lantern.client.ui.catchupTime
import local.lantern.client.ui.channel
import local.lantern.client.ui.details
import local.lantern.client.ui.enc
import local.lantern.client.ui.episode
import local.lantern.client.ui.nextEpisode
import local.lantern.client.ui.recording
import org.json.JSONObject
import java.security.SecureRandom
import java.time.Instant
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.floor

/** Shared scope for saves/stops that must outlive the page that started them. */
object ProcessScope : CoroutineScope by CoroutineScope(SupervisorJob() + Dispatchers.Main)

internal sealed interface SeekTarget {
    data class Local(val playerMs: Long) : SeekTarget
    data class Reopen(val seconds: Double) : SeekTarget
    data object Ignored : SeekTarget
}

internal fun planSeek(targetSeconds: Double, duration: Double, mediaClockOffset: Double): SeekTarget {
    if (duration <= 0.0 || !targetSeconds.isFinite() || !mediaClockOffset.isFinite()) return SeekTarget.Ignored
    val clamped = targetSeconds.coerceIn(0.0, maxOf(0.0, duration - 1.0))
    val playerSeconds = clamped + mediaClockOffset
    if (playerSeconds < 0.0) return SeekTarget.Reopen(clamped)
    return SeekTarget.Local((playerSeconds * 1000.0).toLong())
}

internal fun keyRevealsControls(keyCode: Int): Boolean =
    keyCode != KeyEvent.KEYCODE_BACK && keyCode != KeyEvent.KEYCODE_ESCAPE

/** Choices that a reopen of the same movie/episode version keeps or changes. */
data class VodOptions(
    val direct: Boolean = false,
    val audio: Int? = null,
    val burnIn: Int? = null,
    val burnInMode: String = "all",
    /** `off`, a caption id, or null to follow the saved subtitle language. */
    val subtitle: String? = null,
)

/**
 * One playback on screen: a movie/episode version, a live lease or a
 * recording. Positions are saved only after this player instance has
 * actually reached READY at the requested point, so opening, reopening or
 * switching audio/cap/captions can never write a zero or stale clock.
 */
@OptIn(UnstableApi::class)
class PlayerScreen private constructor(
    private val activity: MainActivity,
    private val page: MainActivity.Page,
    private val holder: FrameLayout,
    private val api: LanternApi,
    private val profileId: String,
    private val target: Target,
) {
    sealed class Target {
        class Vod(
            val title: Title,
            val episode: Episode?,
            val version: MediaVersion,
            val list: MediaVersionList,
            val request: VodRequest,
            val session: PlaybackSession,
            val options: VodOptions,
            /** Protocol-1 source ownership of this attempt; null only when the server offered none. */
            val lease: VodLease?,
        ) : Target()

        /** [lease] is the visit's one explicit lease; null only for demo channels. */
        class Live(val channel: TvChannel, val lease: LiveLease?) : Target()
        /** [viewer] is the protocol-1 viewer lifetime; null only for servers that do not advertise it. */
        class Rec(val recording: Recording, val viewer: RecordingViewer?) : Target()
        /** One finite catch-up attempt (docs/provider-catchup.md): its own lease; never progress. */
        class Catchup(val channel: TvChannel, val programme: CatchupProgramme, val view: CatchupView, val visit: CatchupVisit) : Target()
    }

    private val ui = activity.ui
    private val token = api.deviceToken ?: throw IllegalStateException("Connect this device again.")
    private val sessionKey = "android-" + randomHex(16)
    private lateinit var player: ExoPlayer
    private lateinit var playerView: PlayerView
    private lateinit var hudView: ComposeView
    private val hud = PlayerHudState()
    private var verified = false
    private var closed = false
    private var lastPosition = 0.0
    private var startPosition = 0.0
    private var ended = false
    private var cues: List<Vtt.Cue> = emptyList()
    private var captionId: String? = null
    private var captionGeneration = 0
    private var decoderName: String? = null
    private var videoCounters: androidx.media3.exoplayer.DecoderCounters? = null
    private var shownSize: String? = null
    private var framesShown = 0
    private var heartbeat: Job? = null
    private var viewerBeat: Job? = null
    private var ticker: Job? = null
    private var boundary: Job? = null
    private var hideControls: Job? = null
    /** This attempt's only progress-save stream: one save in flight, terminal fences (ProgressSaves.kt). */
    private val saves = ProgressSaves(ProcessScope) { save ->
        try {
            api.obj(save.path, "POST", save.body, profileId)
            android.util.Log.i("Lantern", "Progress saved")
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            android.util.Log.w("Lantern", "Progress save failed: " + e.javaClass.simpleName + ((e as? ApiException)?.status?.let { " $it" } ?: ""))
            throw e
        }
    }

    private val mediaClockOffset: Double
        get() = when (target) {
            is Target.Vod -> if (target.session.timeline == "episode-relative") target.session.mediaTimeOffset ?: 0.0
            else -target.session.startTime
            else -> 0.0
        }

    /** Content position on the item's own clock (episode-relative for reviewed ranges). */
    private fun contentPosition(): Double = maxOf(0.0, player.currentPosition / 1000.0 - mediaClockOffset)

    private val duration: Double
        get() = when (target) {
            is Target.Vod -> target.session.duration
            is Target.Rec -> maxOf(target.recording.duration, player.duration.takeIf { it > 0 }?.div(1000.0) ?: 0.0)
            is Target.Live -> 0.0
            is Target.Catchup -> target.visit.lease.duration
        }

    // -------------------------------------------------------------- building

    private fun build(url: String, mime: String?, start: Double, title: String) {
        startPosition = start
        if (target is Target.Live) liveClockBase = SystemClock.elapsedRealtime()
        val headers = mapOf(
            "Authorization" to "LanternDevice $token",
            "X-Lantern-Profile" to profileId,
            "X-Lantern-Request" to "1",
        )
        // Credentialed media requests use the same origin-pinned, redirect-refusing client as the API.
        val dataSource = OkHttpDataSource.Factory(api.http).setDefaultRequestProperties(headers)
        player = ExoPlayer.Builder(activity)
            .setMediaSourceFactory(DefaultMediaSourceFactory(dataSource))
            .build()
        if (target is Target.Vod) {
            // VOD captions are Lantern's own WebVTT routes, drawn by this screen on the item's clock.
            player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true).build()
        }
        player.addListener(listener)
        player.addAnalyticsListener(analytics)
        layout(title)
        playerView.player = player
        val item = MediaItem.Builder().setUri(api.url(url).toString()).apply { if (mime != null) setMimeType(mime) }.build()
        val startMs = if (target is Target.Live) C.TIME_UNSET else ((start + mediaClockOffset) * 1000).toLong().coerceAtLeast(0)
        if (target is Target.Live) player.setMediaItem(item) else player.setMediaItem(item, startMs)
        player.prepare()
        player.playWhenReady = true
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        ticker = page.launch {
            while (isActive) {
                tick()
                delay(500)
            }
        }
        heartbeat = ProcessScope.launch {
            while (isActive && !closed) {
                delay(10_000)
                if (closed) break
                beat()
            }
        }
        if (target is Target.Catchup) viewerBeat = ProcessScope.launch {
            // Renewed while playing and while paused; a lifetime, never progress or history.
            while (isActive && !closed) {
                delay(Catchup.HEARTBEAT_MS)
                if (closed) break
                renewCatchup(target)
            }
        }
        if (target is Target.Rec && target.viewer != null) viewerBeat = ProcessScope.launch {
            // Renewed while playing and while paused; a lifetime, never progress or history.
            while (isActive && !closed) {
                delay(15_000)
                if (closed) break
                renewViewer(target.recording, target.viewer)
            }
        }
    }

    private suspend fun renewViewer(recording: Recording, viewer: RecordingViewer) {
        try {
            val reply = api.obj("recordings/${enc(recording.id)}/viewer/${viewer.id}/heartbeat", "POST", JSONObject(), profileId)
            RecordingViewer.read(reply, recording.id, profileId, viewer.id).also {
                if (it.masterUrl != viewer.masterUrl) throw IllegalStateException("changed viewer")
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // Never continue without the advertised viewer: stop, clear the picture, explicit Retry.
            viewerLost(if (e is ApiException) e.message ?: "This recording viewer ended." else "This recording viewer could not be renewed.")
        }
    }

    private suspend fun renewCatchup(target: Target.Catchup) {
        try {
            target.visit.renew()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (closed) return
            catchupLost(
                if (e is ApiException && e.code == TUNER_PREEMPTED) TUNER_PREEMPTED_MESSAGE
                else if (e is ApiException) "${e.message ?: ""} ${Catchup.LOST}".trim()
                else Catchup.LOST,
            )
        }
    }

    /** The lease ended or rights changed: the picture goes now; Retry or Back are explicit. */
    private fun catchupLost(reason: String) {
        if (closed) return
        val c = target as Target.Catchup
        activity.go { catchupStopped(activity, c.channel, c.programme, c.view, reason) }
    }

    /** Stops this recording (saving its verified position) and offers a fresh viewer on Retry. */
    private fun viewerLost(reason: String) {
        if (closed) return
        val recording = (target as Target.Rec).recording
        val resume = if (verified) contentPosition() else startPosition
        activity.go {
            val page = activity.page("Recording stopped", back = { activity.go { activity.recording(recording.id) } })
            activity.ui.text(page.content, "$reason Playback stopped. Retry opens the recording again with a new viewer.")
            activity.ui.button(page.content, "Retry") { activity.go { recording(activity, recording, resume) } }
            activity.ui.button(page.content, "Back to recording") { activity.go { activity.recording(recording.id) } }
            activity.focusFirst(page)
        }
    }

    private fun layout(title: String) {
        playerView = PlayerView(activity).apply {
            useController = false
            resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
            isFocusable = false
            setShutterBackgroundColor(Color.BLACK)
            contentDescription = "Video"
        }
        holder.addView(playerView, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        hud.title = when (val current = target) {
            is Target.Vod -> current.title.name
            is Target.Live -> current.channel.name
            is Target.Catchup -> if (current.programme.restricted) "Restricted programme" else current.programme.title
            is Target.Rec -> if (current.recording.restricted) "Restricted recording" else current.recording.title.ifBlank { "Recording" }
        }.ifBlank { title }
        hud.subtitle = when (val current = target) {
            is Target.Vod -> listOfNotNull(
                current.episode?.let { "S${it.season} E${it.number} · ${it.name}" },
                current.version.displayName.takeIf { current.list.versions.size > 1 && it.isNotBlank() },
            ).joinToString(" · ")
            is Target.Live -> current.channel.group.takeIf { it.isNotBlank() }.orEmpty()
            is Target.Catchup -> listOfNotNull(current.channel.name.takeIf { it.isNotBlank() }, catchupTime(current.programme.start)).joinToString(" · ")
            is Target.Rec -> current.recording.channelName.takeIf { it.isNotBlank() }.orEmpty()
        }
        hud.badge = when (target) {
            is Target.Live -> "LIVE"
            is Target.Rec -> "DVR"
            is Target.Catchup -> "Catch-up"
            is Target.Vod -> null
        }
        hud.isLive = target is Target.Live
        hud.isCatchup = target is Target.Catchup
        hud.isVod = target is Target.Vod
        hud.showAudio = when (target) {
            is Target.Vod -> target.session.mode == "adaptive"
            else -> true
        }
        hud.showCaptions = true
        hud.showQuality = target is Target.Vod
        hud.showVersion = target is Target.Vod && target.list.versions.size > 1
        hud.showMore = true
        hud.showReturnLive = target is Target.Catchup
        hud.notes = emptyList()
        hud.statusText = initialStatus()
        hud.canSeek = target !is Target.Live && duration > 0.0
        hud.durationSeconds = if (target is Target.Live) 0.0 else duration
        hud.visible = true
        hud.buffering = false
        hud.ended = false
        hudView = ComposeView(activity).apply {
            setBackgroundColor(Color.TRANSPARENT)
            setContent { PlayerHudHost(hud, hudCallbacks(), ui.tv) }
        }
        holder.addView(hudView, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        when (target) {
            is Target.Vod -> vodControls(target)
            is Target.Live -> liveControls()
            else -> Unit
        }
        updateHudPlayState()
        showControls()
        if (ui.tv) requestHudFocus(HudFocus.PlayPause)
        enterImmersive()
    }

    private fun initialStatus(): String = when (val current = target) {
        is Target.Vod -> listOfNotNull(
            if (current.session.mode == "adaptive") "Auto" else "Original file",
            current.request.cap?.let { "Quality up to ${it}p" },
            current.session.burnInSubtitleTrack?.let {
                if (current.session.burnInSubtitleMode == "forced-only") "Burned-in captions: forced only" else "Burned-in captions"
            },
            Capabilities.notice(current.session.capabilities),
        ).joinToString(" · ")
        is Target.Live -> ""
        is Target.Rec -> "Recording"
        is Target.Catchup -> listOfNotNull(
            "Catch-up · ${catchupTime(current.programme.start)}",
            if (current.visit.lease.alignment == "provider") Catchup.UNVERIFIED else null,
        ).joinToString(" · ")
    }

    private fun hudCallbacks(): HudCallbacks = HudCallbacks(
        back = { if (!closed) leave() },
        togglePlay = { hudTogglePlay() },
        seekBy = { delta -> seekBy(delta) },
        seekCommit = { seconds -> commitSeek(seconds) },
        toggleControls = { toggleControls() },
        scrubDrag = { active ->
            hud.dragActive = active
            if (active) showControls() else scheduleHudHide()
        },
        cancelScrub = {
            hud.cancelScrubToken += 1
            hud.dragActive = false
            showControls()
        },
        livePause = { withShift { it.toggle() } },
        liveMove = { delta -> withShift { it.move(delta) } },
        liveReturn = {
            when (val current = target) {
                is Target.Catchup -> activity.go { live(activity, current.channel) }
                else -> withShift { it.live() }
            }
        },
        audio = {
            when (val current = target) {
                is Target.Vod -> audioSheet(current)
                else -> openNativeTrackSheet(C.TRACK_TYPE_AUDIO)
            }
        },
        captions = {
            when (val current = target) {
                is Target.Vod -> captionSheet(current)
                else -> openNativeTrackSheet(C.TRACK_TYPE_TEXT)
            }
        },
        quality = { (target as? Target.Vod)?.let(::qualitySheet) },
        version = { (target as? Target.Vod)?.let(::versionSheet) },
        more = { openMoreSheet() },
        closeSheet = { closeSheet() },
    )

    private fun hudTogglePlay() {
        when (target) {
            is Target.Live -> withShift { it.toggle() }
            else -> toggle()
        }
    }

    private fun vodControls(v: Target.Vod) {
        if (v.version.isRange) note(SessionCheck.SEGMENT_MODE_REASON)
        if (v.version.isParts) note(SessionCheck.PARTS_MODE_REASON)
        if (v.options.burnIn != null) note("These captions are drawn into the video by the server, so playback uses Auto. Turning them off or choosing a text caption reopens the stream at the same place.")
        if (v.options.direct) note("Original plays the file as stored; its audio and quality cannot be changed here.")
    }

    private fun note(text: String) {
        if (text.isNotBlank()) hud.notes = hud.notes + text
    }

    private fun say(text: String) {
        if (closed) return
        hud.messageText = text
        hud.messageActions = emptyList()
        if (text.isNotEmpty()) runCatching { holder.announceForAccessibility(text) }
        showControls()
    }

    private fun sayWithActions(text: String, actions: List<HudAction>) {
        if (closed) return
        hud.messageText = text
        hud.messageActions = actions
        hud.visible = true
        hideControls?.cancel()
        if (text.isNotEmpty()) runCatching { holder.announceForAccessibility(text) }
        if (ui.tv && actions.isNotEmpty()) requestHudFocus(HudFocus.FirstMessage)
    }

    private fun toggle() {
        if (closed || target is Target.Live) return
        if (player.isPlaying) {
            player.pause()
            savePartial()
        } else {
            if (player.playbackState == Player.STATE_ENDED) player.seekTo(0)
            player.play()
        }
        showControls()
    }

    private fun commitSeek(targetSeconds: Double) {
        if (closed || target is Target.Live) return
        when (val decision = planSeek(targetSeconds, duration, mediaClockOffset)) {
            is SeekTarget.Local -> if (::player.isInitialized) player.seekTo(decision.playerMs)
            is SeekTarget.Reopen -> (target as? Target.Vod)?.let { v -> reopenAt(v, decision.seconds, retainedOptions(v)) }
            SeekTarget.Ignored -> Unit
        }
        showControls()
    }

    private fun seekBy(delta: Double) {
        if (closed || target is Target.Live) return
        commitSeek(contentPosition() + delta)
    }

    private fun updateHudPlayState() {
        if (!::player.isInitialized) return
        hud.playing = player.isPlaying
        hud.buffering = player.playbackState == Player.STATE_BUFFERING
        hud.livePaused = shift?.paused == true
    }

    private fun showControls() {
        if (closed || !::hudView.isInitialized) return
        val wasHidden = !hud.visible
        hud.visible = true
        if (ui.tv && wasHidden) requestHudFocus(HudFocus.PlayPause)
        hideControls?.cancel()
        scheduleHudHide()
    }

    private fun scheduleHudHide() {
        hideControls?.cancel()
        if (closed || !::hudView.isInitialized || !hud.visible || !::player.isInitialized) return
        if (!player.isPlaying || hud.sheet != null || hud.messageText.isNotEmpty() || !hud.recoveryText.isNullOrEmpty() || hud.ended || hud.dragActive) return
        hideControls = page.launch {
            delay(HUD_HIDE_MILLIS)
            if (!closed && ::player.isInitialized && player.isPlaying && hud.visible && hud.sheet == null &&
                hud.messageText.isEmpty() && hud.recoveryText.isNullOrEmpty() && !hud.ended && !hud.dragActive) {
                hud.visible = false
            }
        }
    }

    private fun toggleControls() {
        if (closed) return
        if (hud.sheet != null || hud.messageText.isNotEmpty() || !hud.recoveryText.isNullOrEmpty() || hud.dragActive) {
            showControls()
            return
        }
        if (hud.visible && ::player.isInitialized && player.isPlaying) {
            hud.visible = false
            hideControls?.cancel()
        } else {
            showControls()
        }
    }

    private fun requestHudFocus(target: HudFocus) {
        if (!ui.tv) return
        hud.focusTarget = target
        hud.focusEvent += 1
    }

    private fun closeSheet() {
        if (hud.sheet == null) return
        hud.sheet = null
        showControls()
        if (ui.tv) requestHudFocus(HudFocus.PlayPause)
    }

    private fun enterImmersive() {
        val window = activity.window
        if (Build.VERSION.SDK_INT >= 30) {
            window.insetsController?.let { controller ->
                controller.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                controller.hide(WindowInsets.Type.systemBars())
            }
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or
                View.SYSTEM_UI_FLAG_FULLSCREEN or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE
        }
    }

    private fun exitImmersive() {
        val window = activity.window
        if (Build.VERSION.SDK_INT >= 30) {
            window.insetsController?.show(WindowInsets.Type.systemBars())
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_VISIBLE
        }
    }

    /** Remote/media keys while playing. Returns true when consumed. */
    fun handleKey(event: KeyEvent): Boolean {
        if (closed) return false
        if (event.action != KeyEvent.ACTION_DOWN) {
            return event.keyCode in MEDIA_KEYS
        }
        // Live media keys drive the same pause/rewind state machine as the on-screen controls.
        if (target is Target.Live && liveKey(event.keyCode)) return true
        when (event.keyCode) {
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK -> { toggle(); return true }
            KeyEvent.KEYCODE_MEDIA_PLAY -> { if (!player.isPlaying) toggle(); return true }
            KeyEvent.KEYCODE_MEDIA_PAUSE -> { if (player.isPlaying) toggle(); return true }
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, KeyEvent.KEYCODE_MEDIA_SKIP_FORWARD -> { seekBy(30.0); return true }
            KeyEvent.KEYCODE_MEDIA_REWIND, KeyEvent.KEYCODE_MEDIA_SKIP_BACKWARD -> { seekBy(-10.0); return true }
            KeyEvent.KEYCODE_MEDIA_STOP -> { leave(); return true }
        }
        if (!keyRevealsControls(event.keyCode)) return false
        if (!hud.visible) {
            showControls()
            if (ui.tv) requestHudFocus(HudFocus.PlayPause)
            return event.keyCode in listOf(KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT, KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN)
        }
        showControls()
        return false
    }

    /** Back closes playback (saving its own verified position) and returns to the item. */
    fun handleBack(): Boolean {
        if (closed) return false
        if (hud.sheet != null) {
            closeSheet()
            return true
        }
        if (hud.dragActive) {
            hud.cancelScrubToken += 1
            hud.dragActive = false
            showControls()
            return true
        }
        if (hud.visible && ::player.isInitialized && player.isPlaying && !hud.ended &&
            hud.messageText.isEmpty() && hud.recoveryText.isNullOrEmpty()) {
            hud.visible = false
            hideControls?.cancel()
            return true
        }
        leave()
        return true
    }

    private fun leave() {
        leaving = true
        activity.go {
            when (target) {
                is Target.Vod -> if (target.episode != null) activity.episode(target.title.id, target.episode.id) else activity.details(target.title.id)
                is Target.Live -> activity.channel(target.channel.id)
                is Target.Rec -> activity.recording(target.recording.id)
                is Target.Catchup -> activity.catchup(target.channel, target.view)
            }
        }
    }

    fun onHidden() {
        if (closed) return
        if (target is Target.Live) {
            // Hiding live TV releases the tuner lease; nothing reconnects by itself.
            // Pending pause/rewind replies are void and the picture goes now.
            liveHidden = true
            clearLivePicture()
            val channelId = target.channel.id
            activity.go { activity.channel(channelId, "Live TV stopped when Lantern was hidden. Choose Watch live to tune again.") }
        } else if (target is Target.Catchup) {
            // Renewal cannot be guaranteed while hidden: close the lease and ask before playing again.
            val c = target
            activity.go { catchupStopped(activity, c.channel, c.programme, c.view, "Catch-up stopped when Lantern was hidden. Choose Retry to play it again.") }
        } else if (target is Target.Rec && target.viewer != null) {
            // A hidden app does not keep a recording viewer alive: save, close it, resume explicitly.
            val recordingId = target.recording.id
            activity.go { activity.recording(recordingId, "Playback stopped when Lantern was hidden. Reopen playback to continue.") }
        } else if (target is Target.Vod && target.lease != null) {
            // Renewal cannot be guaranteed while hidden: save, close the tracked session
            // and offer an explicit Resume with the same options on return.
            val resume = if (verified) contentPosition() else startPosition
            val v = target
            val options = retainedOptions(v)
            activity.go { stopped(activity, v, resume, options, "Playback stopped when Lantern was hidden. Choose Retry to continue.") }
        } else {
            player.pause()
            savePartial()
        }
    }

    fun onShown() {
        if (!closed) showControls()
    }

    // ------------------------------------------------------------ position

    private fun tick() {
        if (closed) return
        val position = contentPosition()
        if (verified && player.playbackState != Player.STATE_IDLE) lastPosition = position
        val total = duration
        hud.playing = player.isPlaying && (target !is Target.Live || shift?.paused != true)
        hud.buffering = player.playbackState == Player.STATE_BUFFERING
        if (target is Target.Live) {
            updateLiveDynamic()
            updateLiveProgrammeProgress()
            hud.timeText = hud.liveLabel
            hud.durationText = ""
            hud.canSeek = false
            if (hud.captionText.isNotEmpty()) hud.captionText = ""
        } else {
            hud.positionSeconds = position
            hud.durationSeconds = total
            hud.timeText = clock(position) + when (player.playbackState) {
                Player.STATE_BUFFERING -> " · Buffering…"
                Player.STATE_READY -> if (player.isPlaying) "" else " · Paused"
                Player.STATE_ENDED -> " · Ended"
                else -> ""
            }
            hud.durationText = if (total > 0.0) "-" + clock((total - position).coerceAtLeast(0.0)) else ""
            hud.canSeek = total > 0.0
            hud.livePaused = false
            val text = if (target is Target.Vod && cues.isNotEmpty()) Vtt.active(cues, position) else ""
            if (hud.captionText != text) hud.captionText = text
        }
        videoCounters?.let { c ->
            c.ensureUpdated()
            framesShown = maxOf(framesShown, c.renderedOutputBufferCount)
        }
        logState(position)
        if (target is Target.Live) logShift()
    }

    private fun updateLiveDynamic() {
        val s = shift
        val cap = s?.capability
        val label = liveLabel()
        hud.liveLabel = label
        hud.livePaused = s?.paused == true
        val available = cap?.available == true
        val window = cap?.window
        val recovery = s?.recovery != null
        hud.liveCapAvailable = available
        val current = s?.position()
        hud.liveWindowOldest = if (available && !recovery) window?.oldest else null
        hud.liveWindowLive = if (available && !recovery) window?.live else null
        hud.liveWindowPosition = if (available && !recovery) current else null
        hud.liveWindowBehind = when {
            !available || window == null || recovery -> ""
            current != null -> if (s?.paused == true) "Paused · " + Shift.behindLabel(current, window.live) else Shift.behindLabel(current, window.live)
            else -> s?.label().orEmpty()
        }
        hud.liveWindowStartLabel = if (available && !recovery && window != null) "Window " + clock(window.oldest) else ""
        hud.liveWindowLiveLabel = if (available && !recovery && window != null) "Live " + clock(window.live) else ""
    }

    private fun updateLiveProgrammeProgress() {
        val current = target as? Target.Live ?: return
        val now = SystemClock.elapsedRealtime()
        if (lastProgrammeProgress != 0L && now - lastProgrammeProgress < 30_000L) return
        lastProgrammeProgress = now
        val programme = current.channel.now
        if (programme == null || programme.restricted || programme.end == null) {
            hud.programmeProgress = null
            hud.programmeLabel = null
            return
        }
        val elapsed = (now - liveClockBase).coerceAtLeast(0L)
        val fraction = GuideClock.progress(current.channel.serverTime, programme.start, programme.end, elapsed)
        hud.programmeProgress = fraction
        hud.programmeLabel = if (fraction == null) null else listOfNotNull(
            "Now · ${programme.title}",
            GuideClock.rangeLabel(programme.start, programme.end),
        ).joinToString(" · ")
    }

    private var lastLog = 0L
    private val instance = ++instances

    /**
     * One diagnostic line every two seconds with this player's own Media3
     * facts (no URL, id, token or server text), used by the emulator harness.
     */
    private fun logState(position: Double) {
        val now = android.os.SystemClock.elapsedRealtime()
        if (now - lastLog < 2000) return
        lastLog = now
        android.util.Log.i(
            "LanternPlayback",
            "instance=$instance kind=${target.javaClass.simpleName} state=${player.playbackState} playing=${player.isPlaying} " +
                "position=${"%.1f".format(java.util.Locale.ROOT, position)} frames=$framesShown decoder=${decoderName ?: "none"} " +
                "size=${shownSize ?: "none"} verified=$verified caption=${captionId != null}",
        )
    }

    private val listener = object : Player.Listener {
        override fun onPlaybackStateChanged(state: Int) {
            if (closed) return
            if (state == Player.STATE_READY && !verified) {
                // The first READY of this instance is at the requested start: from now on its clock is trusted.
                verified = true
                lastPosition = contentPosition()
                say("")
                if (target is Target.Vod) ProcessScope.launch { initialCaptions(target) }
            }
            if (state == Player.STATE_READY && verified && hud.visible) scheduleHudHide()
            if (state == Player.STATE_ENDED && !ended && target !is Target.Live) page.launch { finished() }
            if (state == Player.STATE_ENDED && target is Target.Live) {
                // A snapshot's natural end continues from that snapshot's own end.
                if (snapshot != null) {
                    logShiftEvent("ended")
                    shift?.ended()
                } else page.launch { liveFailed("This live stream ended. Open the channel again.") }
            }
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            if (closed) return
            updateHudPlayState()
            if (!isPlaying) showControls() else scheduleHudHide()
        }

        override fun onPositionDiscontinuity(oldPosition: Player.PositionInfo, newPosition: Player.PositionInfo, reason: Int) {
            if (closed || target !is Target.Live || snapshot == null) return
            if (reason == Player.DISCONTINUITY_REASON_SEEK || reason == Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT) {
                // Media3's own (sync-adjusted) position after an open alignment or a PREVIOUS_SYNC seek.
                seekPositionMs = newPosition.positionMs
                logShiftEvent(if (reason == Player.DISCONTINUITY_REASON_SEEK) "seek" else "seek-adjusted")
            }
        }

        override fun onTracksChanged(tracks: Tracks) {
            if (closed || target !is Target.Live || tracks.groups.isEmpty()) return
            liveTracks(tracks)
        }

        override fun onTimelineChanged(timeline: Timeline, reason: Int) {
            // Snapshot instances only: the primary playlist (the seek coordinate) may have changed;
            // other renditions arrive through the parser observer (clockRenditions).
            if (closed || target !is Target.Live || snapshot == null) return
            seeks.observe(playlistFacts())
        }

        override fun onRenderedFirstFrame() {
            if (closed || target !is Target.Live) return
            liveFirstFrame()
        }

        override fun onPlayerError(error: PlaybackException) {
            if (closed) return
            // Media errors may carry URLs; only the stable error-code name is shown.
            val reason = "Playback failed (${error.errorCodeName})."
            if (target is Target.Live) liveError(reason)
            else page.launch { failed(reason) }
        }
    }

    private val analytics = object : AnalyticsListener {
        override fun onVideoDecoderInitialized(eventTime: AnalyticsListener.EventTime, decoderName: String, initializedTimestampMs: Long, initializationDurationMs: Long) {
            this@PlayerScreen.decoderName = decoderName
        }

        override fun onVideoEnabled(eventTime: AnalyticsListener.EventTime, decoderCounters: androidx.media3.exoplayer.DecoderCounters) {
            videoCounters = decoderCounters
            // Snapshot instances only: the epoch tracker pairs counters with its own enable count.
            clockTracker?.publishCounters(decoderCounters)
        }

        override fun onVideoSizeChanged(eventTime: AnalyticsListener.EventTime, videoSize: androidx.media3.common.VideoSize) {
            if (videoSize.width > 0) shownSize = "${videoSize.width}×${videoSize.height}"
        }
    }

    private fun progressRequest(completed: Boolean): Pair<String, JSONObject>? {
        if (!verified) return null
        val position = lastPosition
        return when (target) {
            is Target.Vod -> {
                val total = target.session.duration
                if (total <= 0) return null
                val body = JSONObject()
                    .put("itemId", target.episode?.id ?: target.title.id)
                    .put("fileId", target.version.fileId)
                    .put("position", minOf(position, total))
                    .put("duration", total)
                    .put("completed", completed)
                    .put("sessionKey", sessionKey)
                if (target.version.isRange) {
                    // A reviewed range saves only with its own source-bound grant on the episode clock.
                    val grant = target.session.progressGrant ?: return null
                    body.put("segmentId", target.version.segmentId).put("grant", grant)
                }
                if (target.version.isParts) {
                    // A joined episode saves its total position against its own grant only.
                    val grant = target.session.progressGrant ?: return null
                    if (target.session.partsId != target.version.partsId) return null
                    body.put("partsId", target.version.partsId).put("grant", grant)
                }
                "media-versions/${enc(target.title.id)}/progress" to body
            }
            is Target.Rec -> "recordings/${enc(target.recording.id)}/progress" to
                JSONObject().put("position", minOf(position, 28800.0)).put("completed", completed)
            is Target.Live -> null
            is Target.Catchup -> null
        }
    }

    /**
     * Offers this attempt's current verified position as a partial save. It is
     * captured now (exact path, body, grants; the original profile is fixed by
     * [saves]), coalesced with any unsent partial, and sent only after this
     * attempt's previous save finished; nothing is accepted after a terminal.
     */
    private fun savePartial() {
        // Catch-up writes no progress, history or position at all.
        if (target is Target.Catchup) return
        val request = progressRequest(false) ?: run {
            android.util.Log.i("Lantern", "Progress not saved: playback position not verified yet")
            return
        }
        if (!saves.partial(request.first, request.second))
            android.util.Log.i("Lantern", "Progress not saved: this attempt's saves are closed")
    }

    private suspend fun beat() {
        if (closed) return
        when (target) {
            is Target.Live -> {
                val visit = visit ?: return
                try {
                    // Renewed while playing and while paused; never progress or history.
                    val reply = visit.renew() as? JSONObject ?: throw TimeshiftException("unreadable")
                    val renewed = LiveLease.renewal(reply, visit.lease, profileId)
                    if (!closed) shift?.update(renewed.timeshift.capability())
                } catch (e: CancellationException) {
                    throw e
                } catch (e: ApiException) {
                    if (e.code == TUNER_PREEMPTED) interrupted() else page.launch { liveFailed(e.message ?: "Live TV stopped.") }
                } catch (_: TimeshiftException) {
                    page.launch { liveFailed("Lantern answered for a different live session. Open the channel again.") }
                } catch (_: Exception) {
                    // Network uncertainty: the lease is kept until the server's own expiry decides.
                }
            }
            else -> if (player.isPlaying || saves.unsavedPartial) savePartial()
        }
    }

    // --------------------------------------------------------------- endings

    private suspend fun finished() {
        if (closed || ended) return
        if (target is Target.Catchup) {
            ended = true
            hud.ended = true
            viewerBeat?.cancel()
            player.stop()
            stopServerSession()
            if (closed) return
            val c = target
            hud.showReturnLive = false
            sayWithActions(
                "This programme finished.",
                listOf(
                    HudAction("Play again", tag = "play-again") { activity.go { catchup(activity, c.channel, c.programme, c.view) } },
                    HudAction("Return to live", tag = "return-live") { activity.go { live(activity, c.channel) } },
                ),
            )
            return
        }
        val total = duration
        if (total > 0 && contentPosition() < total - 2) {
            savePartial()
            sayWithActions(
                "The stream ended early. Choose Retry to continue from your saved position.",
                listOf(HudAction("Retry", tag = "retry") { reopenHere() }),
            )
            return
        }
        ended = true
        hud.ended = true
        hud.showReturnLive = false
        lastPosition = total
        val completion = progressRequest(true)
        val saved = completion != null && saves.terminal(completion.first, completion.second, 10_000)
        if (closed) return
        (target as? Target.Vod)?.lease?.close()
        player.stop()
        stopServerSession()
        val completionNote = if (saved) "Your progress is saved."
            else "Lantern couldn't confirm that your progress was saved."
        if (target is Target.Vod && target.episode != null) {
            val next = nextEpisode(target.title, target.episode)
            if (next != null && next.isPlayable) {
                sayWithActions(
                    "Episode finished. $completionNote",
                    listOf(HudAction("Next episode", tag = "next-episode") { activity.go { activity.episode(target.title.id, next.id) } }),
                )
            } else {
                sayWithActions(
                    if (next != null) "Episode finished. $completionNote The next episode has no playable file, so Lantern stops here." else "Finished. $completionNote",
                    emptyList(),
                )
            }
        } else {
            sayWithActions("Finished. $completionNote", emptyList())
        }
    }

    private suspend fun failed(reason: String) {
        if (closed) return
        if (target is Target.Catchup) return catchupLost(reason)
        if (target is Target.Rec && target.viewer != null) return viewerLost(reason)
        if (target is Target.Vod && target.lease != null) {
            val resume = if (verified) contentPosition() else startPosition
            val v = target
            val options = retainedOptions(v)
            activity.go { stopped(activity, v, resume, options, "$reason Your last verified position is kept.") }
            return
        }
        player.pause()
        if (verified) savePartial()
        sayWithActions(
            "$reason Your last verified position is kept. Retry reopens playback there.",
            listOf(HudAction("Retry", tag = "retry") { reopenHere() }),
        )
    }

    private fun reopenHere() {
        val position = if (verified) lastPosition else startPosition
        when (target) {
            is Target.Vod -> activity.go { vod(activity, target.title, target.episode, target.version, position, target.list, retainedOptions(target)) }
            is Target.Rec -> activity.go { recording(activity, target.recording, position) }
            is Target.Live -> activity.go { live(activity, target.channel) }
            is Target.Catchup -> activity.go { catchup(activity, target.channel, target.programme, target.view) }
        }
    }

    private suspend fun liveFailed(reason: String) {
        if (closed) return
        val lease = (target as Target.Live).lease
        if (lease != null) {
            try {
                api.obj("tv/session/${enc(lease.id)}", "POST", JSONObject(), profileId)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (e.code == TUNER_PREEMPTED) return interrupted()
            } catch (_: Exception) {
            }
        }
        val channelId = target.channel.id
        activity.go { activity.channel(channelId, reason) }
    }

    /** A recording needed this tuner: stop media and wait for an explicit Retry; nothing reclaims it. */
    private fun interrupted() {
        if (closed) return
        val channel = (target as Target.Live).channel
        activity.go {
            val page = activity.page("Live TV stopped", back = { activity.go { activity.channel(channel.id) } })
            activity.ui.text(page.content, TUNER_PREEMPTED_MESSAGE)
            activity.ui.button(page.content, "Retry") { activity.go { live(activity, channel) } }
            activity.ui.button(page.content, "Back to channel") { activity.go { activity.channel(channel.id) } }
            activity.focusFirst(page)
        }
    }

    // ------------------------------------------------------------- closing

    private suspend fun stopServerSession() {
        // Natural completion also reaches here without releasing the page.
        // Its renewers must stop before the original server session closes.
        heartbeat?.cancel()
        viewerBeat?.cancel()
        (target as? Target.Vod)?.lease?.close()
        try {
            when (target) {
                is Target.Vod -> VodLease.stop(sendFor(api, profileId), target.session.id)
                // The visit's one lease, released once for the original profile (bounded).
                is Target.Live -> visit?.release()
                is Target.Rec -> target.viewer?.let {
                    api.obj("recordings/${enc(target.recording.id)}/viewer/${it.id}", "DELETE", null, profileId)
                }
                // Exactly once, after local teardown, for the original profile.
                is Target.Catchup -> target.visit.close()
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // The server's own expiry ends an unacknowledged session.
        }
    }

    /**
     * Owns this attempt's teardown: stop ownership renewal, tear the player down
     * locally, save its own verified position (bounded), then always send the
     * bounded close of the ORIGINAL session for the ORIGINAL profile, even when
     * the save timed out or failed.
     */
    suspend fun close() {
        if (closed) return
        if (verified) lastPosition = if (ended) lastPosition else contentPosition()
        closed = true
        (target as? Target.Vod)?.lease?.close()
        releasePlayer()
        withContext(NonCancellable) {
            if (target !is Target.Live) {
                // The final body fences the stream; drain at most 10 s, then nothing starts again.
                val finalSave = progressRequest(ended)?.let { ProgressSaves.Save(it.first, it.second, terminal = true) }
                val outcome = try {
                    saves.drainAndClose(finalSave, 10_000)
                } catch (e: Exception) {
                    ProgressSaves.Outcome.TimedOut(saves.unsaved)
                }
                // Only the newest body this attempt could not confirm; never an older one.
                val left = when (outcome) {
                    is ProgressSaves.Outcome.Unsaved -> outcome.save
                    is ProgressSaves.Outcome.TimedOut -> outcome.save
                    ProgressSaves.Outcome.Saved -> null
                }
                if (left != null) unsaved[api.origin] = Unsaved(profileId, left.path to left.body)
            }
            // Always sent, bounded, for the original session and profile, whatever the saves did.
            withTimeoutOrNull(5_000) { stopServerSession() }
        }
    }

    /** Starts this attempt's ownership renewal (VOD offers only); playing or paused. */
    private fun startOwnership() {
        val lease = (target as? Target.Vod)?.lease ?: return
        lease.startHeartbeats(ProcessScope) { failure -> ownershipLost(failure) }
    }

    /**
     * The first refused, malformed or lost renewal: no automatic write or reopen.
     * The picture is cleared now, the original session is stopped after local
     * teardown, and Retry opens a fresh verified session at the last VERIFIED point.
     */
    private fun ownershipLost(failure: OwnershipException) {
        if (closed) return
        val v = target as Target.Vod
        val resume = if (verified) lastPosition else startPosition
        closed = true
        v.lease?.close()
        saves.abandon() // unsent saves are dropped; nothing writes or reopens after a loss
        releasePlayer()
        holder.removeAllViews()
        android.util.Log.w("Lantern", "Playback ownership lost" + (failure.status?.let { " $it" } ?: ""))
        ProcessScope.launch { VodLease.stop(sendFor(api, profileId), v.session.id) }
        val message = if (failure.message == VodOwnership.INVALID) VodOwnership.INVALID else VodOwnership.LOST
        activity.go { stopped(activity, v, resume, retainedOptions(v), message) }
    }

    /** The same version, audio, burn-in mode and current text caption on reopen/Retry. */
    private fun retainedOptions(v: Target.Vod): VodOptions =
        if (v.options.burnIn != null) v.options else v.options.copy(subtitle = captionId ?: "off")

    fun closeNow() {
        if (closed) return
        ProcessScope.launch { close() }
    }

    private fun releasePlayer() {
        heartbeat?.cancel()
        viewerBeat?.cancel()
        ticker?.cancel()
        boundary?.cancel()
        hideControls?.cancel()
        captionGeneration++
        if (target is Target.Live) endLiveRuns()
        if (::player.isInitialized) {
            player.removeListener(listener)
            player.stop()
            player.release()
        }
        if (::playerView.isInitialized) playerView.player = null
        if (::hudView.isInitialized) {
            hud.sheet = null
            runCatching { hudView.disposeComposition() }
        }
        exitImmersive()
        activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    // ----------------------------------------------------- live pause/rewind
    // docs/live-timeshift.md. The visit holds ONE lease (LiveVisit) for its
    // whole life; LiveShift owns the pause/rewind state machine; every reopen
    // (snapshot or ordinary live) is a new Media3 instance whose predecessor is
    // removed from every listener before release, so a late callback of an old
    // instance can neither continue, end nor release anything of its successor.

    private val visit: LiveVisit? = (target as? Target.Live)?.lease?.let { lease ->
        LiveVisit(lease, profileId) { path, method -> api.obj(path, method, if (method == "POST") JSONObject() else null, profileId) }
    }
    private var shift: LiveShift? = null
    private var leaving = false
    private var liveHidden = false
    /** Generation of the current live Media3 instance. */
    private var liveRun = 0
    /** The snapshot the current instance plays; null on ordinary live. */
    private var snapshot: TvTimeshiftView? = null
    private var opening: CompletableDeferred<Boolean>? = null
    private var alignMs = -1L
    private var aligned = true
    private var realigned = false
    /** Media3's position after the latest seek of this instance (diagnostics). */
    private var seekPositionMs = -1L
    private var tracksApplied = false
    private var holdForTracks = false
    private val firstFrameUs = AtomicLong(-1)
    private val lastFrameUs = AtomicLong(-1)
    /** Media3's own time of each rendered picture (playback thread), for the diagnostics only. */
    private val frames = VideoFrameMetadataListener { presentationTimeUs, _, _, _ ->
        firstFrameUs.compareAndSet(-1, presentationTimeUs)
        lastFrameUs.set(presentationTimeUs)
    }
    /**
     * Exact snapshot clock (SnapshotClock.kt): the current snapshot instance's
     * renderer epochs (playback thread) and the main-thread pairing of its
     * seeks with them. Null and empty on ordinary live.
     */
    private var clockTracker: EpochTracker? = null
    private var clockFactory: SnapshotRenderersFactory? = null
    /** Which media load produced each video sample of the current snapshot instance (in memory, bounded). */
    private var clockSources: SourceProvenance? = null
    /** Every media playlist parsed for the current snapshot instance (in memory, bounded). */
    private var clockRenditions: RenditionRegistry? = null
    private val seeks = SnapshotSeeks()
    /** Playlist time (s) the current snapshot open aligns to. */
    private var alignTarget = 0.0
    private val mainHandler = android.os.Handler(android.os.Looper.getMainLooper())
    private var recoveryShown: LiveShift.Recovery? = null
    private var liveClockBase = 0L
    private var lastProgrammeProgress = 0L
    /** Live track choices by type: the layout they were made in and the flat index (null = off). */
    private val trackChoices = mutableMapOf<Int, Pair<List<TrackKey>, Int?>>()

    private val liveLease get() = (target as Target.Live).lease!!

    private val liveHost = object : LiveShiftHost {
        override val current: Boolean
            get() = !closed && !leaving && !liveHidden && page.live && activity.visible && activity.app.profile?.id == profileId

        override suspend fun status(): TvTimeshift = try {
            TvTimeshift.read(api.obj("tv/timeshift/${liveLease.id}?clock=$LiveTimeshiftClock", profile = profileId))
        } catch (_: TimeshiftException) {
            // An unverifiable answer never keeps buffered media on screen.
            TvTimeshift.unverified()
        }

        override suspend fun createView(request: ViewRequest): TvTimeshiftView =
            TvTimeshiftView.read(api.obj("tv/timeshift/${liveLease.id}?clock=$LiveTimeshiftClock", "POST", request.body(), profileId), liveLease, request)

        override suspend fun dropView() {
            api.obj("tv/timeshift/${liveLease.id}", "DELETE", null, profileId)
        }

        override suspend fun openView(view: TvTimeshiftView, seconds: Double): Boolean = openSnapshot(view, seconds)
        override fun openLive() = reopenLive()
        override fun clearPicture() = clearLivePicture()
        override fun pausePlayer() = player.pause()
        override fun playPlayer() {
            if (!closed) player.play()
        }

        // PREVIOUS_SYNC: the start of the segment containing that time (keyframe accurate, as on the server),
        // resolved on the playlist's exact microsecond grid before choosing the API millisecond.
        override fun seekPlayer(seconds: Double): Deferred<Boolean> =
            snapshotSeek(SnapshotClock.playlistUs(seconds), SnapshotSeeks.Kind.SEEK)
        // The shown picture's epoch-tagged video time, never player.currentPosition (the media clock).
        override fun playerClock(): PlayerClock? {
            val v = shift?.view ?: return null
            // Only the instance playing that very view can say what it shows.
            if (snapshot !== v || !::player.isInitialized) return PlayerClock.Unknown
            return seeks.clock(clockTracker?.latestFrame)
        }
        override fun abandonSeek(seek: Deferred<Boolean>) {
            val ticket = seeks.pending?.takeIf { it.done === seek } ?: return
            clockSteps(seeks.abandon(ticket))
        }
        override fun liveLatency(): Double? = mediaLiveLatency()
        override fun changed() = renderShift()
        override fun leaseLost(error: ApiException) {
            if (closed) return
            if (error.code == TUNER_PREEMPTED) interrupted() else page.launch { liveFailed(error.message ?: "Live TV stopped.") }
        }
    }

    private fun liveControls() {
        hud.isLive = true
        hud.showAudio = true
        hud.showCaptions = true
        hud.showQuality = false
        hud.showVersion = false
        hud.showMore = true
        hud.showReturnLive = false
    }

    private fun liveUnavailable() {
        say(shift?.capability?.message ?: "Demo channels play live only.")
    }

    private fun withShift(action: (LiveShift) -> Unit) {
        val current = shift
        if (current == null) liveUnavailable() else action(current)
    }

    /** Called once after [build] for a live visit. */
    fun startLive(capability: TvTimeshift?) {
        if (::player.isInitialized) player.setVideoFrameMetadataListener(frames)
        if (visit != null && capability != null) shift = LiveShift(liveHost, capability, launch = { block -> page.launch { block() } })
        logShiftEvent("live")
        renderShift()
    }

    private fun liveKey(code: Int): Boolean {
        if (code !in LIVE_KEYS) return false
        val s = shift
        if (s == null) liveUnavailable() else when (code) {
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK -> s.toggle()
            KeyEvent.KEYCODE_MEDIA_PLAY -> s.resume()
            KeyEvent.KEYCODE_MEDIA_PAUSE -> s.pause()
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, KeyEvent.KEYCODE_MEDIA_SKIP_FORWARD -> s.move(Shift.STEP)
            else -> s.move(-Shift.STEP)
        }
        showControls()
        return true
    }

    private fun liveLabel(): String {
        val s = shift
        if (s != null && (s.shifted || s.capability.available)) return s.label()
        return if (player.isPlaying) "Live" else if (player.playbackState == Player.STATE_BUFFERING) "Buffering…" else "Live · waiting"
    }

    /** How far behind its live edge Media3 plays the ordinary live playlist, when it knows. */
    private fun mediaLiveLatency(): Double? {
        if (snapshot != null || !::player.isInitialized) return null
        val timeline = player.currentTimeline
        if (timeline.isEmpty) return null
        val window = timeline.getWindow(player.currentMediaItemIndex, Timeline.Window())
        if (!window.isLive() || window.durationMs == C.TIME_UNSET) return null
        return ((window.durationMs - player.currentPosition) / 1000.0).takeIf { it >= 0 }
    }

    private fun mediaHeaders() = mapOf(
        "Authorization" to "LanternDevice $token",
        "X-Lantern-Profile" to profileId,
        "X-Lantern-Request" to "1",
    )

    /** Releases the current instance and starts a new one; returns its generation. */
    private fun replacePlayer(url: String, view: TvTimeshiftView?, seconds: Double): Int {
        val run = ++liveRun
        opening?.complete(false)
        opening = null
        if (::player.isInitialized) {
            player.removeListener(listener)
            player.removeAnalyticsListener(analytics)
            player.clearVideoFrameMetadataListener(frames)
            player.stop()
            player.release()
        }
        videoCounters = null
        decoderName = null
        shownSize = null
        seeks.reset()
        clockSources?.clear()
        clockSources = null
        clockRenditions?.clear()
        clockRenditions = null
        clockTracker = null
        clockFactory = null
        firstFrameUs.set(-1)
        lastFrameUs.set(-1)
        seekPositionMs = -1L
        tracksApplied = false
        holdForTracks = false
        snapshot = view
        val data = OkHttpDataSource.Factory(api.http).setDefaultRequestProperties(mediaHeaders())
        // A snapshot's video renderer is observed for exact clock epochs; the
        // renderers and their decoder configuration are DefaultRenderersFactory's own.
        // Its media loads are observed for their segment and first sample (SnapshotSources.kt).
        val sources = if (view == null) null else SourceProvenance()
        val tracker = if (sources == null) null else EpochTracker(sources) { event -> mainHandler.post { clockEvent(run, event) } }
        val factory = tracker?.let { SnapshotRenderersFactory(activity, it) }
        val renditions = if (view == null) null else RenditionRegistry()
        clockSources = sources
        clockRenditions = renditions
        clockTracker = tracker
        clockFactory = factory
        seeks.sources = sources
        seeks.renditions = renditions
        seeks.refresh = if (renditions == null) null else ({ playlistFacts() })
        val builder = if (factory == null) ExoPlayer.Builder(activity) else ExoPlayer.Builder(activity, factory)
        val next = builder.setMediaSourceFactory(DefaultMediaSourceFactory(data)).build()
        player = next
        next.addListener(listener)
        next.addAnalyticsListener(analytics)
        next.setVideoFrameMetadataListener(frames)
        playerView.videoSurfaceView?.visibility = View.VISIBLE
        playerView.player = next
        val item = MediaItem.Builder().setUri(api.url(url).toString()).setMimeType(MimeTypes.APPLICATION_M3U8).build()
        if (view == null) {
            aligned = true
            next.setMediaItem(item)
            next.prepare()
            next.playWhenReady = true
        } else {
            // Media3 does not sync-adjust an initial position. Start inside the segment
            // that begins at the requested point; once the period is prepared, a
            // PREVIOUS_SYNC seek moves to Media3's own start of that segment, so its
            // first picture (a keyframe) is shown, never skipped, whatever the anchor.
            // Chunkless preparation is off: until a chunk was read Media3 does not know
            // which rendition is the video one and leaves the seek unadjusted (measured:
            // the keyframe was then skipped on native copy-mode snapshots).
            alignMs = maxOf(0L, floor(seconds * 1000).toLong() + 1)
            alignTarget = seconds
            aligned = false
            realigned = false
            next.setSeekParameters(SeekParameters.PREVIOUS_SYNC)
            // Pass-through observers: the same data source, the same EOF extractor factory and
            // Media3's default playlist parser, each parsed media playlist seen before it returns.
            val parsed = renditions!!
            next.setMediaSource(HlsMediaSource.Factory(SourceDataSource.Factory(data, sources!!))
                .setExtractorFactory(SourceExtractorFactory(SnapshotHlsExtractorFactory(), sources))
                .setPlaylistParserFactory(SourcePlaylistParserFactory(DefaultHlsPlaylistParserFactory()) { p -> if (p is HlsMediaPlaylist) parsed.observe(p) })
                .setAllowChunklessPreparation(false).createMediaSource(item), alignMs)
            next.prepare()
            next.playWhenReady = false
        }
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        logShiftEvent(if (view == null) "open-live" else "open-view")
        return run
    }

    private suspend fun openSnapshot(view: TvTimeshiftView, seconds: Double): Boolean {
        if (closed || !liveHost.current) return false
        val run = replacePlayer(view.streamUrl, view, seconds)
        val ready = CompletableDeferred<Boolean>()
        opening = ready
        val shown = withTimeoutOrNull(20_000) { ready.await() } ?: false
        if (opening === ready) opening = null
        if (run != liveRun || closed) return false
        logShiftEvent(if (shown) "shown" else "open-failed")
        return shown
    }

    private fun reopenLive() {
        if (closed || !liveHost.current) return
        replacePlayer(liveLease.streamUrl, null, 0.0)
    }

    private fun liveTracks(tracks: Tracks) {
        if (!aligned) {
            aligned = true
            logShiftEvent("align")
            firstFrameUs.set(-1)
            snapshotSeek(SnapshotClock.playlistUs(alignTarget), SnapshotSeeks.Kind.OPEN)
        }
        if (tracksApplied) return
        tracksApplied = true
        for ((type, choice) in trackChoices.toMap()) {
            val keys = trackKeys(tracks, type)
            val chosen = choice.second
            if (chosen == null) {
                // Captions explicitly off stay off.
                player.trackSelectionParameters = player.trackSelectionParameters.buildUpon().setTrackTypeDisabled(type, true).build()
                continue
            }
            when (val carry = TrackCarry.carry(choice.first, chosen, keys)) {
                is TrackCarry.Carry.Keep -> applyTrack(tracks, type, carry.index)
                TrackCarry.Carry.Ask -> if (type == C.TRACK_TYPE_AUDIO) {
                    // A changed audio layout is never resolved silently: hold and ask.
                    holdForTracks = true
                    player.playWhenReady = false
                    say("The audio tracks changed here. Choose an audio track to continue.")
                    page.launch { openNativeTrackSheet(C.TRACK_TYPE_AUDIO) }
                } else {
                    player.trackSelectionParameters = player.trackSelectionParameters.buildUpon().setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true).build()
                    trackChoices[C.TRACK_TYPE_TEXT] = keys to null
                    say("Captions were turned off because the caption tracks changed here.")
                }
                TrackCarry.Carry.Default -> Unit
            }
        }
    }

    private fun trackKeys(tracks: Tracks, type: Int): List<TrackKey> =
        tracks.groups.filter { it.type == type && it.isSupported }.flatMap { g ->
            (0 until g.length).map { i -> g.getTrackFormat(i).let { f -> TrackKey(f.language, f.label, f.roleFlags, f.channelCount, f.sampleMimeType) } }
        }

    private fun applyTrack(tracks: Tracks, type: Int, index: Int) {
        var n = 0
        for (g in tracks.groups.filter { it.type == type && it.isSupported }) for (i in 0 until g.length) {
            if (n++ == index) {
                player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
                    .setTrackTypeDisabled(type, false)
                    .setOverrideForType(TrackSelectionOverride(g.mediaTrackGroup, i)).build()
                return
            }
        }
    }

    private fun rememberTrack(type: Int, index: Int?) {
        if (target !is Target.Live) return
        trackChoices[type] = trackKeys(player.currentTracks, type) to index
        if (type == C.TRACK_TYPE_AUDIO && holdForTracks) {
            holdForTracks = false
            say("")
            player.playWhenReady = true
        }
    }

    private fun liveFirstFrame() {
        // Diagnostics only. A snapshot open completes from its proven renderer epoch
        // (clockSteps); a first-frame callback cannot tell which reset it followed.
        logShiftEvent("rendered-first")
    }

    /** The instance's primary media playlist and timeline, as Media3 reports them now. */
    private fun playlistFacts(): SnapshotClock.Playlist? {
        if (!::player.isInitialized) return null
        val manifest = player.currentManifest as? HlsManifest ?: return null
        val media = manifest.mediaPlaylist
        val timeline = player.currentTimeline
        if (timeline.isEmpty) return null
        val period = timeline.getPeriod(player.currentPeriodIndex, Timeline.Period())
        // Each segment as Media3 opens it (HlsMediaChunk: resolveToUri(baseUri, url) at its byte offset),
        // for the primary playlist and every parsed video rendition on exactly its grid.
        val registry = clockRenditions
        val videos = manifest.multivariantPlaylist.variants.mapTo(HashSet()) { it.url.toString() }
        val mapping = Renditions.map(Renditions.shape(media), registry?.snapshot().orEmpty(), videos, registry?.overflow ?: true)
        return SnapshotClock.Playlist(
            media.segments.map { it.relativeStartTimeUs }, media.hasIndependentSegments, media.hasEndTag, period.positionInWindowUs,
            mapping.keys, mapping.compatible,
        )
    }

    /**
     * Seeks the snapshot instance to the segment containing playlist point
     * [targetUs], bracketed by two playback-looper messages so its renderer
     * epoch is known exactly (SnapshotSeeks pairs them).
     */
    private fun snapshotSeek(targetUs: Long, kind: SnapshotSeeks.Kind): Deferred<Boolean> {
        val tracker = clockTracker
        val ticket = seeks.request(kind, playlistFacts(), targetUs, clockFactory?.ambiguous != false)
        val ms = ticket.requestMs
        logShiftEvent("seek-request", " request=${ticket.id} kind=$kind targetUs=$targetUs segmentUs=${ticket.segmentUs} requestMs=$ms")
        if (tracker == null || ms == null || !::player.isInitialized || snapshot == null) {
            // No exact segment or no observed renderer: never shown as exact.
            clockSteps(seeks.refuse(ticket, "no exact segment or renderer"))
            return ticket.done
        }
        player.createMessage { _, _ -> tracker.before(ticket.id) }.send()
        player.seekTo(ms)
        player.createMessage { _, _ -> tracker.after(ticket.id) }.send()
        return ticket.done
    }

    private fun clockEvent(run: Int, event: EpochTracker.Event) {
        if (closed || run != liveRun || snapshot == null) return
        clockSteps(seeks.onEvent(event))
    }

    private fun clockSteps(steps: List<SnapshotSeeks.Step>) {
        for (step in steps) when (step) {
            is SnapshotSeeks.Step.Started -> {
                logShiftEvent("first-frame")
                if (!holdForTracks) player.playWhenReady = true
                else {
                    // Held for an audio choice: show the open now. Its point stays unknown (never a
                    // number) until proven; a proof that does not arrive within the bound fails explicitly.
                    val ready = opening
                    opening = null
                    ready?.complete(true)
                    val ticket = step.ticket
                    val run = liveRun
                    mainHandler.postDelayed({
                        if (!closed && run == liveRun && seeks.pending === ticket) clockSteps(seeks.refuse(ticket, "held open not proven in time"))
                    }, Shift.SEEK_BOUND_MS)
                }
            }
            is SnapshotSeeks.Step.Misaligned -> {
                if (!realigned) {
                    // Media3 left the alignment unadjusted (rendition unknown): align once more.
                    realigned = true
                    logShiftEvent("realign")
                    firstFrameUs.set(-1)
                    snapshotSeek(SnapshotClock.playlistUs(alignTarget), SnapshotSeeks.Kind.OPEN)
                } else {
                    logShiftEvent("clock", " request=${step.ticket.id} verdict=misaligned")
                    val ready = opening
                    opening = null
                    ready?.complete(false)
                }
            }
            is SnapshotSeeks.Step.Settled -> {
                logShiftEvent("clock", " request=${step.ticket.id} kind=${step.ticket.kind} verdict=${step.verdict}")
                val exact = step.verdict is SnapshotClock.Verdict.Exact
                // Its own caller ended an abandoned request and recovers itself.
                if (step.ticket.abandoned) continue
                if (step.ticket.kind == SnapshotSeeks.Kind.OPEN) {
                    val ready = opening
                    opening = null
                    if (ready != null) ready.complete(exact)
                    else if (!exact) shift?.failed(Shift.INEXACT)
                } else if (!exact) shift?.failed(Shift.INEXACT)
            }
        }
    }

    private fun liveError(reason: String) {
        if (snapshot == null) {
            page.launch { liveFailed(reason) }
            return
        }
        logShiftEvent("error")
        val pending = opening
        if (pending != null) {
            opening = null
            pending.complete(false)
        } else shift?.failed(reason)
    }

    /** Stops the current instance and really takes its last picture off the screen. */
    private fun clearLivePicture() {
        liveRun++
        opening?.complete(false)
        opening = null
        snapshot = null
        seeks.reset()
        clockSources?.clear()
        clockRenditions?.clear()
        if (::player.isInitialized) {
            player.stop()
            player.clearMediaItems()
            player.clearVideoSurface()
        }
        if (::playerView.isInitialized) {
            playerView.player = null
            // Hiding the SurfaceView destroys its surface: the frozen picture is gone, not covered.
            playerView.videoSurfaceView?.visibility = View.INVISIBLE
        }
        logShiftEvent("cleared")
    }

    /** Teardown of the visit: no pending open may attach after this. */
    private fun endLiveRuns() {
        liveRun++
        opening?.complete(false)
        opening = null
        seeks.reset()
        clockSources?.clear()
        clockRenditions?.clear()
        if (::playerView.isInitialized) playerView.videoSurfaceView?.visibility = View.INVISIBLE
    }

    private fun renderShift() {
        if (closed || !::hudView.isInitialized) return
        val s = shift
        val cap = s?.capability
        val ready = cap?.available == true && cap.window != null && s?.recovery == null
        hud.liveCanPlayPause = s != null && s.recovery == null && (cap?.available == true || s.paused)
        hud.liveCanBack30 = ready
        hud.liveCanForward30 = ready && s?.shifted == true
        hud.livePaused = s?.paused == true
        hud.statusText = when {
            s == null -> "Live · demo channels play live only"
            cap?.available != true -> "Live only · " + (cap?.message ?: "Pause and rewind are unavailable.")
            cap.window == null -> Shift.STARTING
            else -> "Pause and rewind available"
        }
        hud.showReturnLive = target is Target.Live && s != null && s.recovery == null && s.shifted && !hud.ended
        updateLiveDynamic()
        val message = s?.message.orEmpty()
        if (message != hud.messageText) say(message)
        val recovery = s?.recovery
        if (recovery != recoveryShown) {
            recoveryShown = recovery
            if (recovery != null) {
                hud.sheet = null
                hud.recoveryText = recovery.text
                hud.recoveryActions = buildList {
                    if (recovery.oldest) add(HudAction("Oldest available", tag = "oldest-available") { shift?.oldest() })
                    add(HudAction("Return to live", tag = "return-live") { shift?.live() })
                }
                showControls()
                if (ui.tv) requestHudFocus(HudFocus.Recovery)
            } else {
                hud.recoveryText = null
                hud.recoveryActions = emptyList()
            }
        }
    }

    private fun logShiftEvent(event: String, extra: String = "") {
        if (target !is Target.Live) return
        val v = snapshot
        val c = videoCounters?.also { it.ensureUpdated() }
        android.util.Log.i(
            "LanternTimeshift",
            "instance=$instance run=$liveRun event=$event mode=${if (v == null) "live" else "view"} alignMs=$alignMs " +
                "firstUs=${firstFrameUs.get()} lastUs=${lastFrameUs.get()} rendered=${c?.renderedOutputBufferCount ?: 0} " +
                "dropped=${c?.droppedBufferCount ?: 0} skipped=${c?.skippedOutputBufferCount ?: 0} " +
                // Input side of the decoder, to tell a sample never delivered from one never output.
                "queued=${c?.queuedInputBufferCount ?: 0} skippedIn=${c?.skippedInputBufferCount ?: 0} " +
                "droppedIn=${c?.droppedInputBufferCount ?: 0} droppedToKey=${c?.droppedToKeyframeCount ?: 0} " +
                "decoderReleases=${c?.decoderReleaseCount ?: 0} seekMs=$seekPositionMs " +
                (v?.let { "start=${it.start} end=${it.end} position=${it.position} delay=${it.presentationDelay} clamped=${it.clamped}" } ?: "") + extra,
        )
    }

    private var lastShiftLog = 0L

    private fun selectedLanguage(type: Int): String? = player.currentTracks.groups.firstOrNull { it.type == type && it.isSelected }
        ?.let { g -> (0 until g.length).firstOrNull { g.isTrackSelected(it) }?.let { g.getTrackFormat(it).language } }

    /** One diagnostic line per second for the live instance: Media3 facts only, no URL, id or token. */
    private fun logShift() {
        val now = android.os.SystemClock.elapsedRealtime()
        if (now - lastShiftLog < 1000) return
        lastShiftLog = now
        val s = shift
        val c = videoCounters?.also { it.ensureUpdated() }
        val w = s?.capability?.window
        android.util.Log.i(
            "LanternTimeshift",
            "instance=$instance run=$liveRun event=tick mode=${if (snapshot == null) "live" else "view"} state=${player.playbackState} " +
                "playing=${player.isPlaying} playerMs=${player.currentPosition} firstUs=${firstFrameUs.get()} lastUs=${lastFrameUs.get()} " +
                "rendered=${c?.renderedOutputBufferCount ?: 0} dropped=${c?.droppedBufferCount ?: 0} skipped=${c?.skippedOutputBufferCount ?: 0} " +
                "decoder=${decoderName ?: "none"} paused=${s?.paused} busy=${s?.busy} held=${s?.held?.position} " +
                "position=${s?.position()?.let { "%.3f".format(java.util.Locale.ROOT, it) }} available=${s?.capability?.available} " +
                "reason=${s?.capability?.reason} oldest=${w?.oldest} live=${w?.live} recovery=${s?.recovery != null} " +
                "latency=${mediaLiveLatency()?.let { "%.2f".format(java.util.Locale.ROOT, it) }} surface=${playerView.videoSurfaceView?.visibility == View.VISIBLE} " +
                "audio=${selectedLanguage(C.TRACK_TYPE_AUDIO)} audioTracks=${trackKeys(player.currentTracks, C.TRACK_TYPE_AUDIO).size}",
        )
    }

    // --------------------------------------------------------------- VOD menus

    private fun textTracks(v: Target.Vod): List<Pair<String, Pair<String, String>>> {
        val s = v.session
        // A joined episode's captions are only its session's mapped tracks.
        val sidecars = if (v.version.isRange) s.sidecars.map { it.id to (it.label.ifEmpty { it.language } to it.url) }
        else if (v.version.isParts) emptyList()
        else v.version.subtitles.map { it.id to (it.label.ifEmpty { it.language } to "/api/subtitles/${enc(it.id)}?profile=${enc(profileId)}") }
        val embedded = s.subtitles.filter { it.supported && it.url != null }.map { "embedded-${it.index}" to ((it.label.ifEmpty { it.language }) + " · embedded" to it.url!!) }
        return sidecars + embedded
    }

    private fun languageOf(v: Target.Vod, id: String): String? =
        v.version.subtitles.firstOrNull { it.id == id }?.language
            ?: v.session.sidecars.firstOrNull { it.id == id }?.language
            ?: v.session.subtitles.firstOrNull { "embedded-${it.index}" == id }?.language

    private suspend fun initialCaptions(v: Target.Vod) {
        if (v.options.burnIn != null) return
        val tracks = textTracks(v)
        val wanted = when (val explicit = v.options.subtitle) {
            "off" -> null
            null -> {
                val preference = activity.app.preferences?.subtitleLanguage
                tracks.firstOrNull { Languages.matches(languageOf(v, it.first), preference) }?.first
            }
            else -> explicit.takeIf { id -> tracks.any { it.first == id } }
        }
        if (wanted != null) selectCaption(v, wanted)
    }

    private suspend fun selectCaption(v: Target.Vod, id: String?) {
        val generation = ++captionGeneration
        cues = emptyList()
        captionId = id
        if (id == null) return
        val url = textTracks(v).firstOrNull { it.first == id }?.second?.second ?: return
        try {
            val text = api.text(url, profile = profileId)
            if (closed || generation != captionGeneration) return
            cues = Vtt.parse(text)
            if (cues.isEmpty()) say("This caption track has no readable cues.")
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (!closed && generation == captionGeneration) say("Captions could not be loaded: ${activity.messageOf(e)}")
        }
    }

    private fun openSheet(sheet: HudSheetState) {
        if (closed) return
        hud.sheet = sheet
        hud.visible = true
        hideControls?.cancel()
    }

    private fun captionSheet(v: Target.Vod) {
        val s = v.session
        val burning = v.options.burnIn != null
        val entries = mutableListOf<HudSheetEntry>()
        entries += HudSheetText(
            "Text captions are drawn by this app without reopening the stream. Burned-in captions are drawn by the server and reopen playback at the same place.",
            HudTextKind.Meta,
        )
        entries += HudSheetRow("Off", selected = !burning && captionId == null, onClick = {
            closeSheet()
            if (burning) reopen(v, v.options.copy(burnIn = null, burnInMode = "all", subtitle = "off"))
            else ProcessScope.launch { selectCaption(v, null) }
        })
        for ((id, info) in textTracks(v)) {
            entries += HudSheetRow(info.first, selected = !burning && captionId == id, onClick = {
                closeSheet()
                if (burning) reopen(v, v.options.copy(burnIn = null, burnInMode = "all", subtitle = id))
                else ProcessScope.launch { selectCaption(v, id) }
            })
        }
        for (c in BurnInMenu.choices(s, v.options.burnIn, v.options.burnInMode)) {
            entries += HudSheetRow(
                label = c.label,
                selected = c.selected,
                enabled = true,
                detail = c.reason,
                onClick = {
                    closeSheet()
                    if (c.mode == null) say(c.reason ?: "This caption track cannot be shown.")
                    else reopen(v, v.options.copy(burnIn = c.track, burnInMode = c.mode, direct = false))
                },
            )
        }
        val buttons = mutableListOf<HudSheetButton>()
        if (burning) {
            if (v.options.burnInMode == "forced-only") {
                buttons += HudSheetButton("Show all captions", tag = "show-all-captions") {
                    closeSheet()
                    reopen(v, v.options.copy(burnInMode = "all"))
                }
            }
            buttons += HudSheetButton("Turn off captions", tag = "turn-off-captions") {
                closeSheet()
                reopen(v, v.options.copy(burnIn = null, burnInMode = "all", subtitle = "off"))
            }
        }
        openSheet(HudSheetState("Captions", entries, buttons))
    }

    private fun audioSheet(v: Target.Vod) {
        val s = v.session
        if (s.mode == "direct") return say("Original plays the file’s own default audio. Choose Use Auto to pick an audio track.")
        if (s.audio.isEmpty()) return say("This file has no selectable audio tracks.")
        val entries = s.audio.map { track ->
            val label = listOf(
                track.label.ifEmpty { track.language.ifEmpty { "Track ${track.index}" } },
                track.role.takeIf { it != "main" },
            ).filterNotNull().joinToString(" · ")
            HudSheetRow(
                label = label,
                selected = track.index == s.selectedAudio,
                onClick = {
                    closeSheet()
                    if (track.index == s.selectedAudio) return@HudSheetRow
                    ProcessScope.launch {
                        try {
                            val body = JSONObject().put("audioRole", track.role.takeIf { it in listOf("main", "commentary", "description") } ?: "main")
                            if (Regex("^(?:off|original|[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)$").matches(track.language)) body.put("audioLanguage", track.language)
                            api.obj("preferences", "POST", body, profileId)
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: Exception) {
                        }
                        if (!closed) reopen(v, v.options.copy(audio = track.index))
                    }
                },
            )
        }
        openSheet(HudSheetState("Audio", entries))
    }

    private fun applyQualityCap(v: Target.Vod, cap: Int?) {
        ProcessScope.launch {
            var stored = false
            try {
                val reply = api.obj("preferences", "POST", JSONObject().put("qualityCap", cap ?: JSONObject.NULL), profileId)
                stored = reply.has("qualityCap")
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
            }
            val previous = activity.app.preferences
            if (previous != null && activity.app.profile?.id == profileId)
                activity.app.preferences = previous.copy(qualityCap = cap, qualityCapStored = stored)
            if (!closed) reopen(v, v.options)
        }
    }

    private fun qualitySheet(v: Target.Vod) {
        val caps = listOf<Int?>(null, 2160, 1080, 720, 480, 360, 240)
        val entries = mutableListOf<HudSheetEntry>()
        entries += HudSheetText(Capabilities.notice(v.session.capabilities), HudTextKind.Notice)
        if (v.version.isRange) entries += HudSheetText(SessionCheck.SEGMENT_MODE_REASON, HudTextKind.Meta)
        if (v.version.isParts) entries += HudSheetText(SessionCheck.PARTS_MODE_REASON, HudTextKind.Meta)
        if (v.version.isRange || v.version.isParts) {
            entries += HudSheetText("Playback mode: Auto (fixed for this version)", HudTextKind.Body)
        } else {
            val locked = v.options.burnIn != null
            entries += HudSheetText("Playback mode", HudTextKind.Body)
            entries += HudSheetRow(
                label = "Use Auto",
                selected = !v.options.direct,
                enabled = !locked,
                detail = if (locked) SessionCheck.BURN_IN_MODE_NOTICE else "Adaptive stream with selectable audio and quality.",
                onClick = {
                    closeSheet()
                    if (v.options.direct) reopen(v, v.options.copy(direct = false, audio = null))
                },
            )
            entries += HudSheetRow(
                label = "Use Original",
                selected = v.options.direct,
                enabled = !locked,
                detail = if (locked) SessionCheck.BURN_IN_MODE_NOTICE else "Plays the file as stored; its audio and quality cannot be changed here.",
                onClick = {
                    closeSheet()
                    if (!v.options.direct) reopen(v, v.options.copy(direct = true, audio = null))
                },
            )
        }
        entries += HudSheetText("Quality", HudTextKind.Body)
        val capLocked = v.session.mode == "direct"
        for (cap in caps) {
            val label = if (cap == null) "Best available (no cap)" else "Up to ${cap}p"
            entries += HudSheetRow(
                label = label,
                selected = v.request.cap == cap,
                enabled = !capLocked,
                detail = if (capLocked) "Original plays the file as stored; its quality cannot be changed here." else null,
                onClick = {
                    if (capLocked) {
                        closeSheet()
                        say("Original plays the file as stored; its audio and quality cannot be changed here.")
                    } else if (cap == v.request.cap) {
                        closeSheet()
                    } else {
                        closeSheet()
                        applyQualityCap(v, cap)
                    }
                },
            )
        }
        openSheet(HudSheetState("Film and series quality", entries))
    }

    private fun versionSheet(v: Target.Vod) {
        val versions = v.list.versions
        val entries = versions.map { version ->
            HudSheetRow(
                label = version.summary(),
                selected = version.versionKey == v.version.versionKey,
                onClick = {
                    if (version.versionKey == v.version.versionKey) {
                        closeSheet()
                        return@HudSheetRow
                    }
                    val here = if (verified) contentPosition() else startPosition
                    val resume = version.resumePoint()
                    val labels = listOfNotNull(
                        if (resume > 0) "Resume ${version.displayName} at ${clock(resume)}" else null,
                        "Start ${version.displayName} from the beginning",
                        "Keep watching ${v.version.displayName} at ${clock(here)}",
                    )
                    val switchEntries = labels.map { label ->
                        HudSheetRow(label = label, selected = false, onClick = {
                            closeSheet()
                            when (label) {
                                labels.last() -> Unit
                                else -> activity.go {
                                    vod(activity, v.title, v.episode, version, if (label.startsWith("Resume")) resume else 0.0, v.list, VodOptions())
                                }
                            }
                        })
                    }
                    openSheet(HudSheetState("Switch version?", switchEntries))
                },
            )
        }
        openSheet(HudSheetState("Version", entries))
    }

    private fun openNativeTrackSheet(type: Int) {
        val groups = player.currentTracks.groups.filter { it.type == type && it.isSupported }
        val entries = mutableListOf<HudSheetEntry>()
        var flat = 0
        if (type == C.TRACK_TYPE_TEXT) {
            entries += HudSheetRow("Off", selected = groups.none { g -> (0 until g.length).any { g.isTrackSelected(it) } }, onClick = {
                closeSheet()
                player.trackSelectionParameters = player.trackSelectionParameters.buildUpon().setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true).build()
                rememberTrack(type, null)
            })
        }
        for (group in groups) {
            for (i in 0 until group.length) {
                val format = group.getTrackFormat(i)
                val label = listOfNotNull(format.label, format.language, "Track ${entries.size + 1}").first()
                val index = flat++
                entries += HudSheetRow(label, selected = group.isTrackSelected(i), onClick = {
                    closeSheet()
                    player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
                        .setTrackTypeDisabled(type, false)
                        .setOverrideForType(TrackSelectionOverride(group.mediaTrackGroup, i)).build()
                    rememberTrack(type, index)
                })
            }
        }
        if (entries.isEmpty() || (type == C.TRACK_TYPE_TEXT && entries.size == 1))
            return say(if (type == C.TRACK_TYPE_AUDIO) "This stream reports no selectable audio tracks." else "This stream has no captions.")
        openSheet(HudSheetState(if (type == C.TRACK_TYPE_AUDIO) "Audio (this playback)" else "Captions (this playback)", entries))
    }

    private fun selectedTrackLabel(type: Int): String {
        val group = player.currentTracks.groups.firstOrNull { it.type == type && it.isSelected } ?: return if (type == C.TRACK_TYPE_TEXT) "Off" else "Default"
        val i = (0 until group.length).firstOrNull { group.isTrackSelected(it) } ?: return if (type == C.TRACK_TYPE_TEXT) "Off" else "Default"
        val format = group.getTrackFormat(i)
        return listOfNotNull(format.label, format.language, "Track ${i + 1}").first()
    }

    private fun openMoreSheet() {
        val entries = mutableListOf<HudSheetEntry>()
        fun line(label: String, value: String) {
            entries += HudSheetText("$label: $value", HudTextKind.Meta)
        }
        when (val current = target) {
            is Target.Vod -> {
                line("Playback mode", if (current.session.mode == "adaptive") "Auto" else "Original")
                line("Version", current.version.summary())
                val audio = current.session.audio.firstOrNull { it.index == current.session.selectedAudio }
                line("Audio", audio?.let { listOf(it.label.ifEmpty { it.language }, it.role.takeIf { role -> role != "main" }).filterNotNull().joinToString(" · ") } ?: if (current.session.mode == "direct") "File default" else "Default")
                val captions = when {
                    current.session.burnInSubtitleTrack != null -> {
                        val mode = if (current.session.burnInSubtitleMode == "forced-only") "forced only" else "all captions"
                        "Burned-in ($mode)"
                    }
                    captionId != null -> textTracks(current).firstOrNull { it.first == captionId }?.second?.first ?: "Embedded"
                    else -> "Off"
                }
                line("Captions", captions)
                line("Quality", current.request.cap?.let { "Up to ${it}p" } ?: "Best available")
                line("Resolution", shownSize ?: current.version.resolution ?: "Unknown")
                line("Duration", if (current.session.duration > 0) clock(current.session.duration) else "Unknown")
                if (current.version.isRange) line("Range", "Reviewed episode range")
                if (current.version.isParts) line("Parts", current.version.partsCount?.let { "Joined from $it files" } ?: "Joined episode")
                line("Decoder", decoderName ?: "Not reported yet")
                line("Frames shown", framesShown.toString())
                line("Device check", Capabilities.notice(current.session.capabilities))
            }
            is Target.Live -> {
                line("Playback mode", "Live")
                line("Channel", current.channel.name)
                if (current.channel.group.isNotBlank()) line("Group", current.channel.group)
                line("Audio", selectedTrackLabel(C.TRACK_TYPE_AUDIO))
                line("Captions", selectedTrackLabel(C.TRACK_TYPE_TEXT))
                line("Decoder", decoderName ?: "Not reported yet")
                line("Resolution", shownSize ?: "Unknown")
                line("Frames shown", framesShown.toString())
                if (hud.statusText.isNotBlank()) line("Status", hud.statusText)
            }
            is Target.Rec -> {
                line("Playback mode", "Recording")
                line("Recording", if (current.recording.restricted) "Restricted recording" else current.recording.title)
                if (current.recording.channelName.isNotBlank()) line("Channel", current.recording.channelName)
                line("Audio", selectedTrackLabel(C.TRACK_TYPE_AUDIO))
                line("Captions", selectedTrackLabel(C.TRACK_TYPE_TEXT))
                line("Decoder", decoderName ?: "Not reported yet")
                line("Resolution", shownSize ?: "Unknown")
                line("Frames shown", framesShown.toString())
            }
            is Target.Catchup -> {
                line("Playback mode", "Catch-up")
                line("Channel", current.channel.name)
                line("Programme", if (current.programme.restricted) "Restricted programme" else current.programme.title)
                line("Aired", catchupTime(current.programme.start))
                line("Alignment", if (current.visit.lease.alignment == "provider") "Provider declared" else "Verified")
                line("Audio", selectedTrackLabel(C.TRACK_TYPE_AUDIO))
                line("Captions", selectedTrackLabel(C.TRACK_TYPE_TEXT))
                line("Decoder", decoderName ?: "Not reported yet")
                line("Resolution", shownSize ?: "Unknown")
                line("Frames shown", framesShown.toString())
            }
        }
        openSheet(HudSheetState("Playback info", entries))
    }

    private fun reopenAt(v: Target.Vod, position: Double, options: VodOptions) {
        activity.go { vod(activity, v.title, v.episode, v.version, position, v.list, options) }
    }

    private fun reopen(v: Target.Vod, options: VodOptions) {
        val position = if (verified) contentPosition() else startPosition
        reopenAt(v, position, options)
    }

    companion object {
        private const val HUD_HIDE_MILLIS = 3000L
        const val TUNER_PREEMPTED = "tuner-preempted"
        const val TUNER_PREEMPTED_MESSAGE =
            "A scheduled recording needed this channel’s tuner, so live TV stopped. Choose Retry when you want to try again; it may still be busy."
        private val MEDIA_KEYS = setOf(
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PAUSE,
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, KeyEvent.KEYCODE_MEDIA_REWIND, KeyEvent.KEYCODE_MEDIA_STOP,
            KeyEvent.KEYCODE_MEDIA_SKIP_FORWARD, KeyEvent.KEYCODE_MEDIA_SKIP_BACKWARD, KeyEvent.KEYCODE_HEADSETHOOK,
        )
        private val random = SecureRandom()
        /** Snapshot clock contract this app implements (docs/provider-bframes.md). */
        const val LiveTimeshiftClock = 1
        private val LIVE_KEYS = setOf(
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK, KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PAUSE,
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, KeyEvent.KEYCODE_MEDIA_SKIP_FORWARD, KeyEvent.KEYCODE_MEDIA_REWIND, KeyEvent.KEYCODE_MEDIA_SKIP_BACKWARD,
        )
        private var instances = 0

        fun randomHex(bytes: Int): String = ByteArray(bytes).also { random.nextBytes(it) }.joinToString("") { "%02x".format(it) }

        /** A final save that failed; offered once with an exact retry on the next screen. */
        data class Unsaved(val profileId: String, val request: Pair<String, JSONObject>)

        val unsaved = mutableMapOf<ServerOrigin, Unsaved>()

        /** Strict `{}` POSTs for the captured profile only; no query, retry or profile swap. */
        fun sendFor(api: LanternApi, profileId: String): suspend (String) -> Any? =
            { path -> api.obj(path, "POST", JSONObject(), profileId) }

        /** Bounded best-effort close of one original session (existing stop route). */
        private suspend fun stopQuietly(api: LanternApi, sessionId: String, profileId: String) {
            VodLease.stop(sendFor(api, profileId), sessionId)
        }

        /** Playback ended without the viewer asking: explicit Retry/Resume at a verified point, or Back. */
        fun stopped(activity: MainActivity, v: Target.Vod, position: Double, options: VodOptions, message: String) {
            val back: () -> Unit = { activity.go { if (v.episode != null) activity.episode(v.title.id, v.episode.id) else activity.details(v.title.id) } }
            val page = activity.page("Playback stopped", back = back)
            activity.ui.text(page.content, listOfNotNull(v.title.name, v.episode?.let { "S${it.season} E${it.number} · ${it.name}" }).joinToString(" · "), small = true)
            activity.ui.text(page.content, message)
            activity.ui.button(page.content, if (position > 0) "Retry at ${clock(position)}" else "Retry") {
                activity.go { vod(activity, v.title, v.episode, v.version, position, v.list, options) }
            }
            activity.ui.button(page.content, "Back to title") { back() }
            activity.focusFirst(page)
        }

        /**
         * Opens one movie/episode version through `POST media-versions/:id/playback`,
         * verifies the echoed identity and the capability answer, and only then
         * attaches media. Leaving the page at any point stops the session.
         */
        suspend fun vod(
            activity: MainActivity,
            title: Title,
            episode: Episode?,
            version: MediaVersion,
            start: Double,
            list: MediaVersionList,
            options: VodOptions = VodOptions(),
        ) {
            val profile = activity.app.profile ?: return activity.home()
            val api = activity.api
            val back: () -> Unit = { activity.go { if (episode != null) activity.episode(title.id, episode.id) else activity.details(title.id) } }
            val page = activity.page("Preparing playback…", back = back)
            activity.ui.text(page.content, listOfNotNull(title.name, episode?.let { "S${it.season} E${it.number} · ${it.name}" }, version.summary()).joinToString(" · "), small = true)
            activity.ui.button(page.content, "Cancel") { back() }
            val prefs: Preferences? = activity.app.preferences
            val request = VodRequest(
                title.id, episode?.id, version, options.direct, options.audio,
                if (options.direct) null else prefs?.qualityCap, maxOf(0.0, start), options.burnIn, options.burnInMode,
            )
            SessionCheck.requestProblem(request)?.let { page.say(it); return }
            var session: PlaybackSession? = null
            var lease: VodLease? = null
            try {
                val raw = activity.call(page, profile.id) { it.obj("media-versions/${enc(title.id)}/playback", "POST", request.body(), profile.id) }
                session = PlaybackSession.read(raw)
                if (!page.live) return stopQuietly(api, session.id, profile.id)
                SessionCheck.echoProblem(request, session)?.let { problem ->
                    stopQuietly(api, session.id, profile.id)
                    throw BurnInRefusal(problem)
                }
                val offer = session.capabilities
                if (session.mode == "adaptive" && Capabilities.isAdaptiveOffer(offer)) {
                    val evidence = Capabilities.notChecked(offer!!)
                    val answer = try {
                        api.obj("playback/${session.id}/capabilities", "POST", evidence.toJson(), profile.id)
                    } catch (e: ApiException) {
                        if (e.status != 422) stopQuietly(api, session.id, profile.id)
                        throw e
                    }
                    if (!page.live || Capabilities.negotiatedProblem(raw, evidence, answer) != null) {
                        stopQuietly(api, session.id, profile.id)
                        if (!page.live) return
                        throw IllegalStateException("The server’s device check did not match this playback. Reopen playback.")
                    }
                    session = PlaybackSession.read(answer)
                }
                // Source ownership (docs/playback-ownership.md). Only an omitted offer is legacy;
                // the start and the capability answer must agree, and nothing opens unconfirmed.
                val started = VodOwnership.mode(raw)
                if (started != VodOwnership.mode(session.raw) || started == VodOwnership.Mode.UNSUPPORTED) {
                    stopQuietly(api, session.id, profile.id)
                    throw IllegalStateException(if (started == VodOwnership.Mode.UNSUPPORTED) VodOwnership.UNSUPPORTED else VodOwnership.INVALID)
                }
                if (started == VodOwnership.Mode.TRACKED) {
                    val attempt = VodLease(session.raw, profile.id, sendFor(api, profile.id))
                    lease = attempt
                    val tracked = try {
                        attempt.confirm()
                    } catch (e: OwnershipException) {
                        stopQuietly(api, attempt.sessionId, profile.id)
                        throw IllegalStateException(e.message ?: VodOwnership.LOST)
                    }
                    if (tracked == null || !page.live) {
                        // Abandoned while confirming: the late grant is closed, never attached.
                        attempt.close()
                        stopQuietly(api, attempt.sessionId, profile.id)
                        return
                    }
                    session = PlaybackSession.read(tracked)
                    if (!activity.visible) {
                        // Hidden while confirming: renewal cannot be guaranteed, so nothing attaches.
                        attempt.close()
                        stopQuietly(api, attempt.sessionId, profile.id)
                        val v = Target.Vod(title, episode, version, list, request, session, options, null)
                        stopped(activity, v, request.startTime, options, "Playback stopped when Lantern was hidden. Your position is unchanged.")
                        return
                    }
                }
            } catch (e: CancellationException) {
                lease?.close()
                session?.let { stopQuietly(api, it.id, profile.id) }
                throw e
            } catch (e: Exception) {
                if (!page.live) return
                page.say(activity.messageOf(e))
                if (options.burnIn != null) {
                    // Explicit way back to the same place: all captions (from forced) or none.
                    if (options.burnInMode == "forced-only")
                        activity.ui.button(page.content, "Show all captions") { activity.go { vod(activity, title, episode, version, start, list, options.copy(burnInMode = "all")) } }
                    activity.ui.button(page.content, "Turn off captions") { activity.go { vod(activity, title, episode, version, start, list, options.copy(burnIn = null, burnInMode = "all", subtitle = "off")) } }
                } else activity.ui.button(page.content, "Retry") { activity.go { vod(activity, title, episode, version, start, list, options) } }
                activity.focusFirst(page)
                return
            }
            val verifiedSession = session ?: return
            if (!page.live) {
                lease?.close()
                return stopQuietly(api, verifiedSession.id, profile.id)
            }
            val (playerPage, holder) = activity.playerPage(back)
            val screen = PlayerScreen(
                activity, playerPage, holder, api, profile.id,
                Target.Vod(title, episode, version, list, request, verifiedSession, options, lease),
            )
            activity.adoptPlayer(screen)
            val heading = listOfNotNull(title.name, episode?.let { "S${it.season} E${it.number} · ${it.name}" }, if (list.versions.size > 1) version.displayName else null).joinToString(" · ")
            screen.build(verifiedSession.url, if (verifiedSession.mode == "adaptive") MimeTypes.APPLICATION_M3U8 else null, request.startTime, heading)
            screen.startOwnership()
        }

        suspend fun live(activity: MainActivity, channel: TvChannel) {
            val profile = activity.app.profile ?: return activity.home()
            val api = activity.api
            val back: () -> Unit = { activity.go { activity.channel(channel.id) } }
            val page = activity.page("Tuning ${channel.name}…", back = back)
            activity.ui.button(page.content, "Cancel") { back() }
            var lease: LiveLease? = null
            try {
                val fresh = TvChannel.read(activity.call(page, profile.id) { it.obj("tv/channel/${enc(channel.id)}", profile = profile.id) })
                if (!page.live) return
                if (!fresh.available || !fresh.playbackAllowed) throw IllegalStateException("This programme is not available for this profile right now.")
                if (!fresh.sample) {
                    // `clock=1`: this app implements snapshot clock contract 1 (docs/android.md).
                    val reply = activity.call(page, profile.id) { it.obj("tv/playback/${enc(fresh.id)}?clock=${LiveTimeshiftClock}", "POST", JSONObject(), profile.id) }
                    lease = try {
                        LiveLease.read(reply, fresh.id, profile.id)
                    } catch (e: TimeshiftException) {
                        // An unverifiable grant is released at once and never attached.
                        (reply.opt("id") as? String)?.takeIf { Regex("^[a-f0-9]{32}$").matches(it) }?.let { id ->
                            withContext(NonCancellable) { runCatching { api.obj("tv/session/$id", "DELETE", null, profile.id) } }
                        }
                        throw IllegalStateException("Lantern sent a live session this app cannot verify.")
                    }
                }
                if (!page.live) {
                    lease?.let { l -> withContext(NonCancellable) { runCatching { api.obj("tv/session/${enc(l.id)}", "DELETE", null, profile.id) } } }
                    return
                }
                val url = lease?.streamUrl ?: "/api/tv/stream/${enc(fresh.id)}?profile=${enc(profile.id)}"
                api.url(url) // Same-origin /api/ only; anything else is refused before use.
                val (playerPage, holder) = activity.playerPage(back)
                val screen = PlayerScreen(activity, playerPage, holder, api, profile.id, Target.Live(fresh, lease))
                activity.adoptPlayer(screen)
                screen.build(url, if (lease != null || fresh.format == "hls") MimeTypes.APPLICATION_M3U8 else null, 0.0, fresh.name)
                screen.startLive(lease?.timeshift?.capability())
                screen.watchBoundary(fresh)
            } catch (e: CancellationException) {
                lease?.let { l -> withContext(NonCancellable) { runCatching { api.obj("tv/session/${enc(l.id)}", "DELETE", null, profile.id) } } }
                throw e
            } catch (e: Exception) {
                lease?.let { l -> withContext(NonCancellable) { runCatching { api.obj("tv/session/${enc(l.id)}", "DELETE", null, profile.id) } } }
                if (!page.live) return
                if (e is ApiException && e.code == TUNER_PREEMPTED) page.say(TUNER_PREEMPTED_MESSAGE) else page.say(activity.messageOf(e))
                activity.ui.button(page.content, "Retry") { activity.go { live(activity, channel) } }
                activity.focusFirst(page)
            }
        }

        /** Explicit stop page: Retry opens a fresh lease; nothing resumes by itself. */
        fun catchupStopped(activity: MainActivity, channel: TvChannel, programme: CatchupProgramme, view: CatchupView, message: String) {
            val back: () -> Unit = { activity.go { activity.catchup(channel, view) } }
            val page = activity.page("Catch-up stopped", back = back)
            activity.ui.text(page.content, "${catchupTime(programme.start)} · ${programme.title}", small = true)
            activity.ui.text(page.content, message)
            activity.ui.button(page.content, "Retry") { activity.go { catchup(activity, channel, programme, view) } }
            activity.ui.button(page.content, "Back to programmes") { back() }
            activity.focusFirst(page)
        }

        /**
         * One finite catch-up attempt: the exact lease echo is verified before
         * Media3 sees any URL; a grant that arrives after Back, a profile switch
         * or hiding is closed and never attached.
         */
        suspend fun catchup(activity: MainActivity, channel: TvChannel, programme: CatchupProgramme, view: CatchupView) {
            val profile = activity.app.profile ?: return activity.home()
            val api = activity.api
            val back: () -> Unit = { activity.go { activity.catchup(channel, view) } }
            val page = activity.page("Opening programme…", back = back)
            activity.ui.text(page.content, "${catchupTime(programme.start)} · ${programme.title}", small = true)
            activity.ui.button(page.content, "Cancel") { back() }
            var leaseId: String? = null
            val closeLate: suspend () -> Unit = {
                leaseId?.let { id ->
                    leaseId = null
                    withContext(NonCancellable) {
                        withTimeoutOrNull(5_000) { runCatching { api.obj("tv/catchup/session/$id", "DELETE", null, profile.id) } }
                    }
                }
            }
            try {
                val reply = activity.call(page, profile.id) {
                    it.obj("tv/catchup/playback", "POST", JSONObject().put("channelId", channel.id).put("programmeId", programme.id), profile.id)
                }
                // Remember any grant first, so even an unverifiable or late one is closed.
                leaseId = Catchup.token(reply.opt("id"))
                val lease = CatchupLease.read(reply, channel.id, programme, profile.id)
                api.url(lease.streamUrl) // Same-origin /api/ only.
                if (!page.live || !activity.visible || activity.app.profile?.id != profile.id) return closeLate()
                val visit = CatchupVisit(lease, programme) { path, method ->
                    api.obj(path, method, if (method == "POST") JSONObject() else null, profile.id)
                }
                val (playerPage, holder) = activity.playerPage(back)
                val screen = PlayerScreen(activity, playerPage, holder, api, profile.id, Target.Catchup(channel, programme, view, visit))
                activity.adoptPlayer(screen)
                leaseId = null // The screen owns and closes it from here.
                screen.build(lease.streamUrl, MimeTypes.APPLICATION_M3U8, 0.0, programme.title)
            } catch (e: CancellationException) {
                closeLate()
                throw e
            } catch (e: Exception) {
                closeLate()
                if (!page.live) return
                page.say(
                    if (e is ApiException && e.code == TUNER_PREEMPTED) TUNER_PREEMPTED_MESSAGE
                    else if (e is CatchupException) e.message ?: Catchup.INVALID
                    else activity.messageOf(e),
                )
                activity.ui.button(page.content, "Retry") { activity.go { catchup(activity, channel, programme, view) } }
                activity.ui.button(page.content, "Back to programmes") { back() }
                activity.focusFirst(page)
            }
        }

        suspend fun recording(activity: MainActivity, recording: Recording, start: Double) {
            val profile = activity.app.profile ?: return activity.home()
            val api = activity.api
            val back: () -> Unit = { activity.go { activity.recording(recording.id) } }
            val page = activity.page("Opening recording…", back = back)
            var viewerId: String? = null
            val closeViewer: suspend () -> Unit = {
                viewerId?.let { id ->
                    withContext(NonCancellable) {
                        runCatching { api.obj("recordings/${enc(recording.id)}/viewer/$id", "DELETE", null, profile.id) }
                    }
                }
            }
            try {
                val fresh = Recording.read(activity.call(page, profile.id) { it.obj("recordings/${enc(recording.id)}", profile = profile.id) })
                if (!page.live) return
                if (!fresh.available || fresh.restricted) throw IllegalStateException("This recording cannot be played right now.")
                val viewer = when (fresh.viewerProtocol) {
                    null -> null // Older server: unchanged legacy recording playback.
                    1 -> {
                        val reply = activity.call(page, profile.id) {
                            it.obj("recordings/${enc(fresh.id)}/viewer", "POST", JSONObject(), profile.id)
                        }
                        // Remember any grant id first, so even an unverifiable or late one is closed.
                        viewerId = (reply.opt("id") as? String)?.takeIf { id -> Regex("^[a-f0-9]{32}$").matches(id) }
                        val checked = RecordingViewer.read(reply, fresh.id, profile.id)
                        api.url(checked.masterUrl) // Same-origin /api/ only.
                        checked
                    }
                    else -> throw IllegalStateException("This recording needs a newer version of Lantern for Android.")
                }
                if (!page.live) return closeViewer()
                val url = viewer?.masterUrl ?: "/api/recordings/${enc(fresh.id)}/master.m3u8?profile=${enc(profile.id)}"
                val (playerPage, holder) = activity.playerPage(back)
                val screen = PlayerScreen(activity, playerPage, holder, api, profile.id, Target.Rec(fresh, viewer))
                activity.adoptPlayer(screen)
                viewerId = null // The screen owns and closes it from here.
                screen.build(url, MimeTypes.APPLICATION_M3U8, start, fresh.title)
            } catch (e: CancellationException) {
                closeViewer()
                throw e
            } catch (e: Exception) {
                closeViewer()
                if (!page.live) return
                page.say(activity.messageOf(e))
                activity.ui.button(page.content, "Retry") { activity.go { recording(activity, recording, start) } }
                activity.focusFirst(page)
            }
        }
    }

    /** Programme access can change at a boundary: stop before it and re-check on reopening. */
    private fun watchBoundary(channel: TvChannel) {
        val change = channel.accessChangeAt ?: return
        val delayMs = try {
            Instant.parse(change).toEpochMilli() - Instant.parse(channel.serverTime).toEpochMilli() - 1000
        } catch (_: Exception) {
            return
        }
        boundary = page.launch {
            delay(maxOf(0, delayMs))
            if (!closed) activity.go { activity.channel(channel.id, "The programme changed. Open the channel again to check your profile’s access.") }
        }
    }

    private class BurnInRefusal(message: String) : IllegalStateException(message)
}
