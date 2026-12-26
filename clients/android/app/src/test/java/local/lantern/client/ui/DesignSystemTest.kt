package local.lantern.client.ui

import local.lantern.client.ui.components.AvatarTint
import local.lantern.client.ui.components.cardDescription
import local.lantern.client.ui.theme.FallbackArt
import local.lantern.client.ui.theme.FormFactor
import local.lantern.client.ui.theme.LanternTokens
import local.lantern.client.ui.theme.artworkHue
import local.lantern.client.ui.theme.fallbackArt
import local.lantern.client.ui.theme.hslColor
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

class DesignSystemTest {
    @Test fun hueMatchesTheWebArtworkTint() {
        val web = mapOf(
            "sintel" to 12, "film-1" to 145, "a" to 264, "" to 17, "tt0111161" to 26,
            "series:Harbour Show" to 308, "été" to 149, "🎬x" to 173, "0123456789abcdef0123456789abcdef" to 161,
        )
        assertEquals(web, web.keys.associateWith(::artworkHue))
    }

    @Test fun hslMatchesCssColours() {
        val css = listOf(
            Triple(0, 100, 50) to 0xFFFF0000.toInt(),
            Triple(120, 100, 25) to 0xFF008000.toInt(),
            Triple(30, 20, 18) to 0xFF372E25.toInt(),
            Triple(12, 32, 27) to 0xFF5B382F.toInt(),
            Triple(52, 16, 11) to 0xFF211F18.toInt(),
            Triple(308, 35, 80) to 0xFFDEBAD9.toInt(),
            Triple(399, 16, 11) to 0xFF211D18.toInt(),
            Triple(359, 0, 100) to 0xFFFFFFFF.toInt(),
        )
        assertEquals(css.map { it.second }, css.map { (hsl, _) -> hslColor(hsl.first, hsl.second, hsl.third) })
    }

    @Test fun fallbackArtUsesTheWebGradientStops() {
        assertEquals(
            FallbackArt(glow = 0xFF5B382F.toInt(), middle = hslColor(12, 20, 18), shadow = hslColor(52, 16, 11), label = hslColor(12, 35, 80)),
            fallbackArt("sintel"),
        )
    }

    @Test fun formFactorFollowsLeanbackThenWidth() {
        assertEquals(
            listOf(FormFactor.Phone, FormFactor.Phone, FormFactor.Tablet, FormFactor.Tablet, FormFactor.Tv, FormFactor.Tv),
            listOf(
                FormFactor.of(false, 360), FormFactor.of(false, 839), FormFactor.of(false, 840),
                FormFactor.of(false, 1280), FormFactor.of(true, 960), FormFactor.of(true, 320),
            ),
        )
    }

    @Test fun tokensMatchTheWebStylesheet() {
        val css = File("../../../src/styles.css").readText()
        fun variable(name: String) = Regex("--$name:\\s*#([0-9a-fA-F]{6});").find(css)!!.groupValues[1].toLong(16).toInt() or (0xFF shl 24)
        assertEquals(
            listOf(variable("bg"), variable("panel"), variable("muted"), variable("faint"), variable("line"), variable("amber"), variable("green")),
            listOf(
                LanternTokens.BG, LanternTokens.SURFACE2, LanternTokens.MUTED, LanternTokens.FAINT,
                LanternTokens.LINE, LanternTokens.AMBER, LanternTokens.SAGE,
            ),
        )
        assertEquals(
            listOf(0xFF17191C, 0xFF202226, 0xFF292B30, 0xFF22252B, 0xFF353941, 0xFFEEEFF1, 0xFFC3C5CA, 0xFFF6CD90, 0xFF201A13, 0xFFF2A39A)
                .map(Long::toInt),
            listOf(
                LanternTokens.SURFACE1, LanternTokens.SURFACE3, LanternTokens.SURFACE4, LanternTokens.ART_PLACEHOLDER,
                LanternTokens.LINE_STRONG, LanternTokens.TEXT, LanternTokens.TEXT_SECONDARY, LanternTokens.AMBER_PRESSED,
                LanternTokens.ON_AMBER, LanternTokens.DANGER,
            ),
        )
    }

    @Test fun avatarTintsMatchTheWebGradients() {
        val css = File("../../../src/styles.css").readText()
        for (tint in AvatarTint.entries) {
            val (start, end) = Regex("\\.avatar-${tint.key} \\{\\s*background: linear-gradient\\(145deg, #([0-9a-f]{6}), #([0-9a-f]{6})\\);")
                .find(css)!!.destructured
            assertEquals(tint.key, listOf(start.toLong(16) or 0xFF000000, end.toLong(16) or 0xFF000000), listOf(tint.start, tint.end))
        }
        assertEquals(listOf(AvatarTint.Rose, AvatarTint.Amber, AvatarTint.Amber), listOf(AvatarTint.of("rose"), AvatarTint.of("teal"), AvatarTint.of(null)))
    }

    @Test fun cardsSpeakTitleThenCaption() {
        assertEquals(
            listOf("Sintel. 2010 · Film", "Sintel", "Sintel"),
            listOf(cardDescription("Sintel", "2010 · Film"), cardDescription("Sintel", null), cardDescription("Sintel", " ")),
        )
        assertEquals(listOf(true, false, false), listOf(FormFactor.Tv.tv, FormFactor.Phone.tv, FormFactor.Tablet.tv))
    }
}
