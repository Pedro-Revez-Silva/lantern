package local.lantern.client.ui.theme

import kotlin.math.abs
import kotlin.math.roundToInt

fun artworkHue(id: String): Int {
    var hue = 17
    var index = 0
    while (index < id.length) {
        hue = (hue * 31 + id[index].code) % 360
        index += Character.charCount(id.codePointAt(index))
    }
    return hue
}

fun hslColor(hue: Int, saturation: Int, lightness: Int): Int {
    val h = ((hue % 360) + 360) % 360
    val s = saturation / 100.0
    val l = lightness / 100.0
    val chroma = (1 - abs(2 * l - 1)) * s
    val x = chroma * (1 - abs((h / 60.0) % 2 - 1))
    val (r, g, b) = when (h / 60) {
        0 -> Triple(chroma, x, 0.0)
        1 -> Triple(x, chroma, 0.0)
        2 -> Triple(0.0, chroma, x)
        3 -> Triple(0.0, x, chroma)
        4 -> Triple(x, 0.0, chroma)
        else -> Triple(chroma, 0.0, x)
    }
    val m = l - chroma / 2
    fun channel(value: Double) = ((value + m) * 255).roundToInt().coerceIn(0, 255)
    return (0xFF shl 24) or (channel(r) shl 16) or (channel(g) shl 8) or channel(b)
}

data class FallbackArt(val glow: Int, val middle: Int, val shadow: Int, val label: Int)

fun fallbackArt(titleId: String): FallbackArt {
    val hue = artworkHue(titleId)
    return FallbackArt(hslColor(hue, 32, 27), hslColor(hue, 20, 18), hslColor(hue + 40, 16, 11), hslColor(hue, 35, 80))
}
