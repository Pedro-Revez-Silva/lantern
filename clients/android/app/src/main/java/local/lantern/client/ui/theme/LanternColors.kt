package local.lantern.client.ui.theme

import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver

object LanternTokens {
    const val BG = 0xFF101113.toInt()
    const val SURFACE1 = 0xFF17191C.toInt()
    const val SURFACE2 = 0xFF191B1E.toInt()
    const val SURFACE3 = 0xFF202226.toInt()
    const val SURFACE4 = 0xFF292B30.toInt()
    const val ART_PLACEHOLDER = 0xFF22252B.toInt()
    const val LINE = 0xFF292C30.toInt()
    const val LINE_STRONG = 0xFF353941.toInt()
    const val TEXT = 0xFFEEEFF1.toInt()
    const val TEXT_SECONDARY = 0xFFC3C5CA.toInt()
    const val MUTED = 0xFF999CA4.toInt()
    const val FAINT = 0xFF686C73.toInt()
    const val AMBER = 0xFFEDBC75.toInt()
    const val AMBER_PRESSED = 0xFFF6CD90.toInt()
    const val ON_AMBER = 0xFF201A13.toInt()
    const val AMBER_TINT = 0xFF37322A.toInt()
    const val SAGE = 0xFFA3C3A6.toInt()
    const val DANGER = 0xFFF2A39A.toInt()
}

@Immutable
data class LanternColors(
    val bg: Color,
    val surface1: Color,
    val surface2: Color,
    val surface3: Color,
    val surface4: Color,
    val artPlaceholder: Color,
    val line: Color,
    val lineStrong: Color,
    val hairline: Color,
    val text: Color,
    val textSecondary: Color,
    val muted: Color,
    val faint: Color,
    val amber: Color,
    val amberPressed: Color,
    val onAmber: Color,
    val amberTint: Color,
    val sage: Color,
    val danger: Color,
    val scrim: Color,
    val pressOverlay: Color,
    val progressTrack: Color,
)

val LanternDarkColors = LanternColors(
    bg = Color(LanternTokens.BG),
    surface1 = Color(LanternTokens.SURFACE1),
    surface2 = Color(LanternTokens.SURFACE2),
    surface3 = Color(LanternTokens.SURFACE3),
    surface4 = Color(LanternTokens.SURFACE4),
    artPlaceholder = Color(LanternTokens.ART_PLACEHOLDER),
    line = Color(LanternTokens.LINE),
    lineStrong = Color(LanternTokens.LINE_STRONG),
    hairline = Color.White.copy(alpha = 0.06f),
    text = Color(LanternTokens.TEXT),
    textSecondary = Color(LanternTokens.TEXT_SECONDARY),
    muted = Color(LanternTokens.MUTED),
    faint = Color(LanternTokens.FAINT),
    amber = Color(LanternTokens.AMBER),
    amberPressed = Color(LanternTokens.AMBER_PRESSED),
    onAmber = Color(LanternTokens.ON_AMBER),
    amberTint = Color(LanternTokens.AMBER).copy(alpha = 0.14f).compositeOver(Color(LanternTokens.SURFACE2)),
    sage = Color(LanternTokens.SAGE),
    danger = Color(LanternTokens.DANGER),
    scrim = Color.Black.copy(alpha = 0.6f),
    pressOverlay = Color.White.copy(alpha = 0.08f),
    progressTrack = Color.White.copy(alpha = 0.18f),
)

val LocalLanternColors = staticCompositionLocalOf { LanternDarkColors }
