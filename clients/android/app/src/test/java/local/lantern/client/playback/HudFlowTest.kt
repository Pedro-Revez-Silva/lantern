package local.lantern.client.playback

import android.view.KeyEvent
import local.lantern.client.ui.HudAction
import local.lantern.client.ui.HudFocus
import local.lantern.client.ui.HudSheetState
import local.lantern.client.ui.PlayerHudState
import local.lantern.client.ui.hudNoticeShown
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class ManualClock : HudClock {
    private class Pending(val due: Long, val action: () -> Unit)

    private var now = 0L
    private val pending = mutableListOf<Pending>()

    val armed: Int get() = pending.size

    override fun after(millis: Long, action: () -> Unit): HudTimer {
        val entry = Pending(now + millis, action)
        pending += entry
        return HudTimer { pending.remove(entry) }
    }

    fun advance(millis: Long) {
        val target = now + millis
        while (true) {
            val next = pending.filter { it.due <= target }.minByOrNull { it.due } ?: break
            pending.remove(next)
            now = next.due
            next.action()
        }
        now = target
    }
}

private enum class BackPath { LegacyKeys, Dispatcher }

private class Remote(tv: Boolean = true, playing: Boolean = true, visible: Boolean = true) {
    val hud = PlayerHudState().also { it.visible = visible }
    val clock = ManualClock()
    var playing = playing
    var closed = false
    var leaves = 0
    var leaseCloses = 0
    val media = mutableListOf<Int>()
    val flow = HudFlow(hud, tv, clock, ready = { !closed }, playing = { this.playing })
    val input = PlayerInput(
        flow,
        closed = { closed },
        media = { media += it },
        leave = {
            leaves += 1
            leaseCloses += 1
            closed = true
            flow.release()
        },
    )

    init {
        if (visible) flow.scheduleHide()
    }

    fun down(code: Int): Boolean = input.key(KeyEvent.ACTION_DOWN, code)

    fun up(code: Int): Boolean = input.key(KeyEvent.ACTION_UP, code)

    fun press(code: Int): Boolean {
        val pressed = down(code)
        val released = up(code)
        return pressed || released
    }

    fun back(path: BackPath, code: Int = KeyEvent.KEYCODE_BACK) {
        when (path) {
            BackPath.LegacyKeys -> {
                val pressed = down(code)
                val visibleAfterDown = hud.visible
                val released = up(code)
                assertFalse("Back down must fall through to the activity", pressed)
                assertFalse("Back up must fall through to the activity", released)
                if (!closed) assertEquals("Back keys must not change HUD visibility", visibleAfterDown, hud.visible)
                input.back()
            }
            BackPath.Dispatcher -> input.back()
        }
    }

    fun recover(text: String) {
        hud.sheet = null
        hud.recoveryText = text
        hud.recoveryActions = listOf(
            HudAction("Oldest available", tag = "oldest-available") {},
            HudAction("Return to live", tag = "return-live") {},
        )
        flow.show()
        flow.focus(HudFocus.Recovery)
    }
}

class HudFlowTest {
    private val paths = BackPath.entries

    @Test
    fun afterBackHidesTheHudAnAutomaticRevealDoesNotCostAnotherBack() {
        for (path in paths) {
            val remote = Remote(playing = true, visible = true)
            remote.back(path)
            assertFalse(remote.hud.visible)
            assertEquals(0, remote.leaves)

            remote.playing = false
            remote.flow.show()
            remote.playing = true
            remote.flow.scheduleHide()
            assertTrue(remote.hud.visible)

            remote.back(path)
            assertEquals("$path", 1, remote.leaves)
            assertEquals("$path", 1, remote.leaseCloses)
        }
    }

    @Test
    fun anAutomaticNoticeAfterBackHidTheHudDoesNotCostAnotherBack() {
        for (path in paths) {
            val remote = Remote(playing = true, visible = true)
            remote.back(path)
            remote.flow.notice("Captions could not be loaded.")
            assertTrue(remote.hud.visible)
            remote.back(path)
            assertEquals("$path", 1, remote.leaves)
        }
    }

    @Test
    fun steeringOrTappingAfterBackHidTheHudRestoresTheHideFirstOrder() {
        for (path in paths) {
            val steered = Remote(playing = true, visible = true)
            steered.back(path)
            assertFalse(steered.hud.visible)
            steered.press(KeyEvent.KEYCODE_DPAD_UP)
            assertTrue(steered.hud.visible)
            steered.back(path)
            assertFalse(steered.hud.visible)
            assertEquals("$path", 0, steered.leaves)
            steered.back(path)
            assertEquals("$path", 1, steered.leaves)

            val tapped = Remote(tv = false, playing = true, visible = true)
            tapped.back(path)
            tapped.flow.tap()
            assertTrue(tapped.hud.visible)
            tapped.back(path)
            assertFalse(tapped.hud.visible)
            assertEquals("$path", 0, tapped.leaves)
            tapped.back(path)
            assertEquals("$path", 1, tapped.leaves)

            val sheet = Remote(playing = true, visible = true)
            sheet.back(path)
            sheet.flow.show()
            sheet.flow.openSheet(HudSheetState("Captions", emptyList(), emptyList()))
            sheet.back(path)
            assertNull(sheet.hud.sheet)
            sheet.back(path)
            assertFalse(sheet.hud.visible)
            assertEquals("$path", 0, sheet.leaves)
            sheet.back(path)
            assertEquals("$path", 1, sheet.leaves)
        }
    }

    @Test
    fun backFromAnOpenSheetClosesTheSheetThenHidesTheHudThenExitsOnce() {
        for (path in paths) {
            val remote = Remote()
            remote.flow.openSheet(HudSheetState("Audio"))
            remote.back(path)
            assertNull(path.name, remote.hud.sheet)
            assertTrue(path.name, remote.hud.visible)
            assertEquals(path.name, 0, remote.leaves)
            remote.back(path)
            assertFalse(path.name, remote.hud.visible)
            assertEquals(path.name, 0, remote.leaves)
            remote.back(path)
            assertEquals(path.name, 1, remote.leaves)
            assertEquals(path.name, 1, remote.leaseCloses)
            assertFalse(path.name, remote.hud.visible)
        }
    }

    @Test
    fun backWhilePlayingWithTheHudVisibleHidesItAndTheNextBackExits() {
        for (path in paths) {
            val remote = Remote(playing = true, visible = true)
            remote.back(path)
            assertFalse(path.name, remote.hud.visible)
            assertEquals(path.name, 0, remote.leaves)
            assertEquals(path.name, 0, remote.clock.armed)
            remote.clock.advance(60_000)
            assertFalse(path.name, remote.hud.visible)
            remote.back(path)
            assertEquals(path.name, 1, remote.leaves)
            assertEquals(path.name, 1, remote.leaseCloses)
            assertFalse(path.name, remote.hud.visible)
        }
    }

    @Test
    fun backWhilePlayingWithTheHudHiddenExitsOnceWithoutRevealingControls() {
        for (path in paths) {
            val remote = Remote(playing = true, visible = false)
            val focusBefore = remote.hud.focusEvent
            remote.back(path)
            assertEquals(path.name, 1, remote.leaves)
            assertEquals(path.name, 1, remote.leaseCloses)
            assertFalse(path.name, remote.hud.visible)
            assertEquals(path.name, focusBefore, remote.hud.focusEvent)
            assertEquals(path.name, 0, remote.clock.armed)
            assertFalse(path.name, remote.input.back())
            assertFalse(path.name, remote.down(KeyEvent.KEYCODE_BACK))
            assertEquals(path.name, 1, remote.leaves)
        }
    }

    @Test
    fun backWhilePausedExitsOnceWhetherTheHudIsVisibleOrHidden() {
        for (path in paths) {
            for (visible in listOf(true, false)) {
                val remote = Remote(playing = false, visible = visible)
                remote.back(path)
                assertEquals("${path.name} visible=$visible", 1, remote.leaves)
                assertEquals("${path.name} visible=$visible", 1, remote.leaseCloses)
                assertEquals("${path.name} visible=$visible", visible, remote.hud.visible)
            }
        }
    }

    @Test
    fun escapeFollowsTheSameBackOrder() {
        val remote = Remote(playing = true, visible = true)
        remote.back(BackPath.LegacyKeys, KeyEvent.KEYCODE_ESCAPE)
        assertFalse(remote.hud.visible)
        assertEquals(0, remote.leaves)
        remote.back(BackPath.LegacyKeys, KeyEvent.KEYCODE_ESCAPE)
        assertEquals(1, remote.leaves)
        assertFalse(remote.hud.visible)
    }

    @Test
    fun backKeysNeverRearmTheHideTimer() {
        for (code in listOf(KeyEvent.KEYCODE_BACK, KeyEvent.KEYCODE_ESCAPE)) {
            val remote = Remote(playing = true, visible = true)
            remote.clock.advance(HUD_HIDE_MILLIS - 100)
            assertFalse(remote.down(code))
            assertFalse(remote.up(code))
            assertEquals(1, remote.clock.armed)
            remote.clock.advance(100)
            assertFalse(remote.hud.visible)
        }
    }

    @Test
    fun steeringKeysRevealTheHiddenHudAndRearmTheTimer() {
        val remote = Remote(playing = true, visible = false)
        assertTrue(remote.down(KeyEvent.KEYCODE_DPAD_CENTER))
        assertTrue(remote.hud.visible)
        assertEquals(HudFocus.PlayPause, remote.hud.focusTarget)
        assertFalse(remote.up(KeyEvent.KEYCODE_DPAD_CENTER))
        remote.clock.advance(HUD_HIDE_MILLIS - 100)
        assertFalse(remote.down(KeyEvent.KEYCODE_DPAD_LEFT))
        remote.clock.advance(HUD_HIDE_MILLIS - 100)
        assertTrue(remote.hud.visible)
        remote.clock.advance(100)
        assertFalse(remote.hud.visible)
        assertFalse(remote.down(KeyEvent.KEYCODE_MENU))
        assertTrue(remote.hud.visible)
        assertEquals(0, remote.leaves)
    }

    @Test
    fun mediaKeysAreConsumedOnBothActionsAndRunOnceOnDown() {
        val remote = Remote(playing = true, visible = false)
        assertTrue(remote.down(KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE))
        assertTrue(remote.up(KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE))
        assertEquals(listOf(KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE), remote.media)
        assertFalse(remote.hud.visible)
    }

    @Test
    fun keyRevealRuleExcludesOnlyBackKeys() {
        assertFalse(keyRevealsControls(KeyEvent.KEYCODE_BACK))
        assertFalse(keyRevealsControls(KeyEvent.KEYCODE_ESCAPE))
        assertTrue(keyRevealsControls(KeyEvent.KEYCODE_DPAD_CENTER))
        assertTrue(isBackKey(KeyEvent.KEYCODE_BACK))
        assertTrue(isBackKey(KeyEvent.KEYCODE_ESCAPE))
        assertFalse(isBackKey(KeyEvent.KEYCODE_MENU))
    }

    @Test
    fun emptyCaptionNoticeWhilePlayingLetsTheHudHideAndThenDismissesItself() {
        val remote = Remote(playing = true, visible = false)
        remote.flow.notice("This caption track has no readable cues.")
        assertTrue(remote.hud.visible)
        assertTrue(remote.hud.messageTransient)
        assertTrue(hudNoticeShown(remote.hud))
        remote.clock.advance(HUD_HIDE_MILLIS)
        assertFalse(remote.hud.visible)
        assertTrue(hudNoticeShown(remote.hud))
        remote.clock.advance(NOTICE_MILLIS - HUD_HIDE_MILLIS)
        assertEquals("", remote.hud.messageText)
        assertFalse(hudNoticeShown(remote.hud))
        assertFalse(remote.hud.visible)
        assertEquals(0, remote.leaves)
        assertTrue(remote.playing)
    }

    @Test
    fun failedCueLoadNoticeIsDismissedByBackWithoutLeavingPlayback() {
        for (path in paths) {
            for (playing in listOf(true, false)) {
                val remote = Remote(playing = playing, visible = true)
                remote.flow.notice("Captions could not be loaded: timeout")
                remote.back(path)
                assertEquals("${path.name} playing=$playing", "", remote.hud.messageText)
                assertEquals("${path.name} playing=$playing", 0, remote.leaves)
                assertEquals("${path.name} playing=$playing", !playing, remote.hud.visible)
                if (playing) remote.back(path)
                remote.back(path)
                assertEquals("${path.name} playing=$playing", 1, remote.leaves)
            }
        }
    }

    @Test
    fun okDismissesANoticeWithoutReachingTheFocusedControl() {
        val remote = Remote(playing = true, visible = true)
        remote.flow.notice("This stream has no captions.")
        assertTrue(remote.down(KeyEvent.KEYCODE_DPAD_CENTER))
        assertEquals("", remote.hud.messageText)
        assertTrue(remote.hud.visible)
        assertTrue(remote.media.isEmpty())
        assertEquals(0, remote.leaves)
        assertFalse(remote.down(KeyEvent.KEYCODE_DPAD_CENTER))
    }

    @Test
    fun tapDismissesANoticeAndStillTogglesTheHud() {
        val remote = Remote(tv = false, playing = true, visible = true)
        remote.flow.notice("This caption track has no readable cues.")
        remote.flow.tap()
        assertEquals("", remote.hud.messageText)
        assertFalse(remote.hud.visible)
        remote.flow.tap()
        assertTrue(remote.hud.visible)
        assertEquals(0, remote.leaves)
    }

    @Test
    fun aNewerNoticeOutlivesTheOlderNoticeTimer() {
        val remote = Remote(playing = true, visible = true)
        remote.flow.notice("first")
        remote.clock.advance(2_000)
        remote.flow.notice("second")
        remote.clock.advance(NOTICE_MILLIS - 1)
        assertEquals("second", remote.hud.messageText)
        remote.clock.advance(1)
        assertEquals("", remote.hud.messageText)
    }

    @Test
    fun stickyNoticeStaysUntilItIsReplaced() {
        val remote = Remote(playing = false, visible = true)
        remote.flow.notice("The audio tracks changed here. Choose an audio track to continue.", NoticeKind.Sticky)
        remote.clock.advance(60_000)
        assertTrue(hudNoticeShown(remote.hud))
        assertFalse(remote.hud.messageTransient)
        assertFalse(remote.down(KeyEvent.KEYCODE_DPAD_CENTER))
        assertTrue(hudNoticeShown(remote.hud))
        remote.flow.notice("")
        assertFalse(hudNoticeShown(remote.hud))
    }

    @Test
    fun timeshiftRecoveryStaysBlockingThroughNoticesTapsAndTimers() {
        for (path in paths) {
            val remote = Remote(playing = true, visible = false)
            remote.recover("That moment is no longer available.")
            remote.flow.notice("This caption track has no readable cues.")
            assertFalse(hudNoticeShown(remote.hud))
            remote.clock.advance(60_000)
            assertTrue(path.name, remote.hud.visible)
            assertEquals(path.name, "That moment is no longer available.", remote.hud.recoveryText)
            assertEquals(path.name, listOf("oldest-available", "return-live"), remote.hud.recoveryActions.map { it.tag })
            remote.flow.tap()
            assertTrue(path.name, remote.hud.visible)
            assertEquals(path.name, "That moment is no longer available.", remote.hud.recoveryText)
            assertFalse(path.name, remote.down(KeyEvent.KEYCODE_DPAD_CENTER))
            assertEquals(path.name, 2, remote.hud.recoveryActions.size)
            remote.back(path)
            assertEquals(path.name, 1, remote.leaves)
        }
    }

    @Test
    fun leaseLossPromptStaysBlockingAndKeepsItsRetryAction() {
        for (path in paths) {
            val remote = Remote(playing = false, visible = false)
            var retried = 0
            remote.flow.prompt(
                "Playback stopped. Your last verified position is kept. Retry reopens playback there.",
                listOf(HudAction("Retry", tag = "retry") { retried += 1 }),
            )
            assertTrue(path.name, remote.hud.visible)
            assertFalse(path.name, remote.hud.messageTransient)
            assertFalse(path.name, hudNoticeShown(remote.hud))
            assertEquals(path.name, HudFocus.FirstMessage, remote.hud.focusTarget)
            remote.clock.advance(60_000)
            remote.flow.tap()
            assertTrue(path.name, remote.hud.visible)
            assertEquals(path.name, 1, remote.hud.messageActions.size)
            assertFalse(path.name, remote.down(KeyEvent.KEYCODE_DPAD_CENTER))
            assertTrue(path.name, remote.hud.messageText.startsWith("Playback stopped."))
            remote.hud.messageActions.single().onClick()
            assertEquals(path.name, 1, retried)
            remote.back(path)
            assertEquals(path.name, 1, remote.leaves)
        }
    }

    @Test
    fun aBlockingPromptReplacesATransientNoticeAndItsTimer() {
        val remote = Remote(playing = true, visible = true)
        remote.flow.notice("Captions could not be loaded: timeout")
        remote.flow.prompt("The stream ended early.", listOf(HudAction("Retry", tag = "retry") {}))
        remote.clock.advance(60_000)
        assertEquals("The stream ended early.", remote.hud.messageText)
        assertTrue(remote.hud.visible)
    }
}

class HudSheetFocusTest {
    private fun row(label: String, enabled: Boolean) = local.lantern.client.ui.HudSheetRow(label, enabled = enabled) {}

    @Test
    fun aQualitySheetLockedByBurnInFocusesTheFirstRowThatCanBeChosen() {
        val locked = HudSheetState(
            "Quality",
            entries = listOf(
                local.lantern.client.ui.HudSheetText("Burned-in captions keep playback on Auto."),
                row("Original", enabled = false),
                row("1080p", enabled = false),
                row("Auto", enabled = true),
            ),
        )
        assertEquals(2, local.lantern.client.ui.hudSheetFocusRow(locked))
    }

    @Test
    fun aSheetWithNoEnabledRowLeavesFocusForItsButtons() {
        val sheet = HudSheetState("Quality", entries = listOf(row("Original", false), row("1080p", false)))
        assertEquals(-1, local.lantern.client.ui.hudSheetFocusRow(sheet))
        assertEquals(0, local.lantern.client.ui.hudSheetFocusRow(HudSheetState("Audio", entries = listOf(row("English", true)))))
    }
}
