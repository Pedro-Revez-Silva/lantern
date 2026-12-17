package local.lantern.client.playback

import android.view.KeyEvent
import local.lantern.client.ui.HudAction
import local.lantern.client.ui.HudFocus
import local.lantern.client.ui.HudSheetState
import local.lantern.client.ui.PlayerHudState

internal const val HUD_HIDE_MILLIS = 3000L
internal const val NOTICE_MILLIS = 4000L

internal val MEDIA_KEYS = setOf(
    KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PAUSE,
    KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, KeyEvent.KEYCODE_MEDIA_REWIND, KeyEvent.KEYCODE_MEDIA_STOP,
    KeyEvent.KEYCODE_MEDIA_SKIP_FORWARD, KeyEvent.KEYCODE_MEDIA_SKIP_BACKWARD, KeyEvent.KEYCODE_HEADSETHOOK,
)

private val CONFIRM_KEYS = setOf(KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER)

private val STEER_KEYS = setOf(
    KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_DPAD_LEFT,
    KeyEvent.KEYCODE_DPAD_RIGHT, KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN,
)

internal fun isBackKey(keyCode: Int): Boolean =
    keyCode == KeyEvent.KEYCODE_BACK || keyCode == KeyEvent.KEYCODE_ESCAPE

internal fun keyRevealsControls(keyCode: Int): Boolean = !isBackKey(keyCode)

internal fun interface HudTimer {
    fun cancel()
}

internal fun interface HudClock {
    fun after(millis: Long, action: () -> Unit): HudTimer
}

internal enum class KeyRoute { Pass, Consumed, Media }

internal enum class BackRoute { Handled, Leave }

internal enum class NoticeKind { Transient, Sticky }

internal class HudFlow(
    private val hud: PlayerHudState,
    private val tv: Boolean,
    private val clock: HudClock,
    private val ready: () -> Boolean,
    private val playing: () -> Boolean,
) {
    private var hide: HudTimer? = null
    private var expiry: HudTimer? = null
    private var hiddenByBack = false

    private val blocking: Boolean
        get() = !hud.recoveryText.isNullOrEmpty() || (hud.messageText.isNotEmpty() && hud.messageActions.isNotEmpty())

    private val transient: Boolean
        get() = hud.messageText.isNotEmpty() && hud.messageTransient && hud.messageActions.isEmpty()

    private fun heldOpen(): Boolean = !playing() || hud.sheet != null || blocking || hud.ended || hud.dragActive

    fun focus(target: HudFocus) {
        if (!tv) return
        hud.focusTarget = target
        hud.focusEvent += 1
    }

    fun show() {
        if (!ready()) return
        val wasHidden = !hud.visible
        hud.visible = true
        if (wasHidden) focus(HudFocus.PlayPause)
        scheduleHide()
    }

    fun scheduleHide() {
        hide?.cancel()
        hide = null
        if (!ready() || !hud.visible || heldOpen()) return
        hide = clock.after(HUD_HIDE_MILLIS) {
            hide = null
            if (ready() && hud.visible && !heldOpen()) hud.visible = false
        }
    }

    private fun hideNow() {
        hide?.cancel()
        hide = null
        hud.visible = false
    }

    fun tap() {
        if (!ready()) return
        hiddenByBack = false
        dismissTransient()
        if (hud.sheet != null || blocking || hud.dragActive) {
            show()
            return
        }
        if (hud.visible && playing()) hideNow() else show()
    }

    fun key(action: Int, keyCode: Int): KeyRoute {
        if (isBackKey(keyCode)) return KeyRoute.Pass
        if (action != KeyEvent.ACTION_DOWN) return if (keyCode in MEDIA_KEYS) KeyRoute.Consumed else KeyRoute.Pass
        hiddenByBack = false
        if (keyCode in MEDIA_KEYS) return KeyRoute.Media
        if (keyCode in CONFIRM_KEYS && dismissTransient()) {
            show()
            return KeyRoute.Consumed
        }
        if (!hud.visible) {
            show()
            return if (keyCode in STEER_KEYS) KeyRoute.Consumed else KeyRoute.Pass
        }
        show()
        return KeyRoute.Pass
    }

    fun back(): BackRoute {
        if (hud.sheet != null) {
            closeSheet()
            return BackRoute.Handled
        }
        if (hud.dragActive) {
            hud.cancelScrubToken += 1
            hud.dragActive = false
            show()
            return BackRoute.Handled
        }
        val dismissed = dismissTransient()
        if (hiddenByBack) return BackRoute.Leave
        if (hud.visible && playing() && !hud.ended && !blocking) {
            hideNow()
            hiddenByBack = true
            return BackRoute.Handled
        }
        return if (dismissed) BackRoute.Handled else BackRoute.Leave
    }

    fun notice(text: String, kind: NoticeKind = NoticeKind.Transient) {
        expiry?.cancel()
        expiry = null
        hud.messageText = text
        hud.messageActions = emptyList()
        hud.messageTransient = text.isNotEmpty() && kind == NoticeKind.Transient
        if (hud.messageTransient) {
            expiry = clock.after(NOTICE_MILLIS) {
                expiry = null
                if (hud.messageText == text) dismissTransient()
            }
        }
        show()
    }

    fun prompt(text: String, actions: List<HudAction>) {
        expiry?.cancel()
        expiry = null
        hud.messageText = text
        hud.messageActions = actions
        hud.messageTransient = false
        hud.visible = true
        hide?.cancel()
        hide = null
        if (actions.isNotEmpty()) focus(HudFocus.FirstMessage)
    }

    fun dismissTransient(): Boolean {
        if (!transient) return false
        expiry?.cancel()
        expiry = null
        hud.messageText = ""
        hud.messageTransient = false
        scheduleHide()
        return true
    }

    fun openSheet(sheet: HudSheetState) {
        hiddenByBack = false
        hud.sheet = sheet
        hud.visible = true
        hide?.cancel()
        hide = null
    }

    fun closeSheet() {
        if (hud.sheet == null) return
        hud.sheet = null
        show()
        focus(HudFocus.PlayPause)
    }

    fun release() {
        hide?.cancel()
        hide = null
        expiry?.cancel()
        expiry = null
    }
}

internal class PlayerInput(
    private val flow: HudFlow,
    private val closed: () -> Boolean,
    private val media: (Int) -> Unit,
    private val leave: () -> Unit,
) {
    fun key(action: Int, keyCode: Int): Boolean {
        if (closed()) return false
        return when (flow.key(action, keyCode)) {
            KeyRoute.Pass -> false
            KeyRoute.Consumed -> true
            KeyRoute.Media -> {
                media(keyCode)
                true
            }
        }
    }

    fun back(): Boolean {
        if (closed()) return false
        if (flow.back() == BackRoute.Leave) leave()
        return true
    }
}
