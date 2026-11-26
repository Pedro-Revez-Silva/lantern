package local.lantern.client

import local.lantern.client.model.clock
import local.lantern.client.playback.Languages
import local.lantern.client.playback.Vtt
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TextTest {
    @Test fun parsesCuesOnTheItemClock() {
        val cues = Vtt.parse("WEBVTT\n\n1\n00:00:01.000 --> 00:00:03.500 line:90%\n<b>Hello</b> &amp; welcome\nsecond line\n\n01:02.000 --> 01:04.250\nLater\n")
        assertEquals(2, cues.size)
        assertEquals(1.0, cues[0].start, 1e-9)
        assertEquals("Hello & welcome\nsecond line", cues[0].text)
        assertEquals(62.0, cues[1].start, 1e-9)
        assertEquals("Hello & welcome\nsecond line", Vtt.active(cues, 2.0))
        assertEquals("", Vtt.active(cues, 3.5))
    }

    @Test fun ignoresMalformedTiming() {
        assertTrue(Vtt.parse("WEBVTT\n\nxx --> yy\nnope\n\n00:00:05.000 --> 00:00:04.000\nbackwards\n").isEmpty())
    }

    @Test fun exactLanguageMatching() {
        assertTrue(Languages.matches("eng", "en"))
        assertTrue(Languages.matches("pt-PT", "pt-pt"))
        assertFalse("generic pt never matches a region", Languages.matches("pt", "pt-PT"))
        assertFalse(Languages.matches("pt-BR", "pt-PT"))
        assertFalse(Languages.matches("und", "und"))
        assertFalse(Languages.matches("en", "off"))
        assertFalse(Languages.matches("", "en"))
    }

    @Test fun clocks() {
        assertEquals("0:05", clock(5.9))
        assertEquals("1:02:03", clock(3723.0))
    }
}
