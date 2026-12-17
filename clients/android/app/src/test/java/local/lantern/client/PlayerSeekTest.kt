package local.lantern.client

import android.view.KeyEvent
import local.lantern.client.playback.SeekTarget
import local.lantern.client.playback.keyRevealsControls
import local.lantern.client.playback.planSeek
import local.lantern.client.ui.GuideClock
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PlayerSeekTest {
    @Test fun backLeavesHiddenControlsHiddenSoOnePressClosesPlayback() {
        assertFalse(keyRevealsControls(KeyEvent.KEYCODE_BACK))
        assertFalse(keyRevealsControls(KeyEvent.KEYCODE_ESCAPE))
        assertTrue(keyRevealsControls(KeyEvent.KEYCODE_DPAD_CENTER))
        assertTrue(keyRevealsControls(KeyEvent.KEYCODE_DPAD_UP))
        assertTrue(keyRevealsControls(KeyEvent.KEYCODE_MENU))
    }

    @Test fun seekInsideTheSessionClampsToContentBounds() {
        assertEquals(SeekTarget.Local(0L), planSeek(-50.0, 120.0, 0.0))
        assertEquals(SeekTarget.Local(119_000L), planSeek(500.0, 120.0, 0.0))
        assertEquals(SeekTarget.Local(30_000L), planSeek(30.0, 120.0, 0.0))
    }

    @Test fun seekAppliesTheSessionClockOffset() {
        assertEquals(SeekTarget.Local(45_000L), planSeek(30.0, 120.0, 15.0))
        assertEquals(SeekTarget.Local(15_000L), planSeek(30.0, 120.0, -15.0))
        assertEquals(SeekTarget.Reopen(10.0), planSeek(10.0, 120.0, -15.0))
    }

    @Test fun unknownDurationsAndNonFiniteTargetsAreIgnored() {
        assertEquals(SeekTarget.Ignored, planSeek(10.0, 0.0, 0.0))
        assertEquals(SeekTarget.Ignored, planSeek(10.0, -3.0, 0.0))
        assertEquals(SeekTarget.Ignored, planSeek(Double.NaN, 120.0, 0.0))
        assertEquals(SeekTarget.Ignored, planSeek(Double.POSITIVE_INFINITY, 120.0, 0.0))
    }

    @Test fun guideProgressUsesTheServerClockAndClamps() {
        val server = "2026-12-17T12:00:00Z"
        val start = "2026-12-17T11:45:00Z"
        val end = "2026-12-17T12:30:00Z"
        assertEquals(1f / 3f, GuideClock.progress(server, start, end, 0L)!!, 0.0001f)
        assertEquals(2f / 3f, GuideClock.progress(server, start, end, 15L * 60_000L)!!, 0.0001f)
        assertEquals(1f / 3f, GuideClock.progress(server, start, end, -60L * 60_000L)!!, 0.0001f)
        assertEquals(1f, GuideClock.progress(server, start, end, 60L * 60_000L)!!, 0.0001f)
    }

    @Test fun guideProgressIsOmittedWhenTimingOrEndIsMissing() {
        val server = "2026-12-17T12:00:00Z"
        val start = "2026-12-17T11:45:00Z"
        assertNull(GuideClock.progress(server, start, null, 0L))
        assertNull(GuideClock.progress(server, start, "2026-12-17T11:45:00Z", 0L))
        assertNull(GuideClock.progress("not-a-time", start, "2026-12-17T12:30:00Z", 0L))
        assertNull(GuideClock.progress(server, null, "2026-12-17T12:30:00Z", 0L))
    }

    @Test fun remainingSecondsFollowTheServerClock() {
        val server = "2026-12-17T12:00:00Z"
        val end = "2026-12-17T12:30:00Z"
        assertEquals(1800.0, GuideClock.remainingSeconds(server, end, 0L)!!, 0.001)
        assertEquals(1500.0, GuideClock.remainingSeconds(server, end, 300_000L)!!, 0.001)
        assertNull(GuideClock.remainingSeconds(server, end, 1_800_000L))
        assertNull(GuideClock.remainingSeconds(server, null, 0L))
    }
}
