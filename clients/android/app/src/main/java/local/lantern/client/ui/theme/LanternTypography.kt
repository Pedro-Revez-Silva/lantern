package local.lantern.client.ui.theme

import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import local.lantern.client.R

private fun variable(resource: Int, weight: Int) = Font(
    resId = resource,
    weight = FontWeight(weight),
    variationSettings = FontVariation.Settings(FontVariation.weight(weight)),
)

val Manrope = FontFamily(listOf(650, 700, 750).map { variable(R.font.manrope, it) })
val DmSans = FontFamily(listOf(400, 500, 600, 650).map { variable(R.font.dm_sans, it) })

@Immutable
data class LanternTypography(
    val display: TextStyle,
    val headline: TextStyle,
    val title: TextStyle,
    val cardTitle: TextStyle,
    val body: TextStyle,
    val label: TextStyle,
    val meta: TextStyle,
    val eyebrow: TextStyle,
    val code: TextStyle,
)

private fun style(family: FontFamily, weight: Int, size: TextUnit, line: TextUnit, tracking: Double = 0.0) = TextStyle(
    fontFamily = family,
    fontWeight = FontWeight(weight),
    fontSize = size,
    lineHeight = line,
    letterSpacing = tracking.em,
)

val PhoneTypography = LanternTypography(
    display = style(Manrope, 750, 34.sp, 38.sp, -0.03),
    headline = style(Manrope, 700, 26.sp, 32.sp, -0.025),
    title = style(Manrope, 650, 18.sp, 24.sp, -0.02),
    cardTitle = style(DmSans, 650, 14.sp, 20.sp, -0.01),
    body = style(DmSans, 400, 15.sp, 22.sp),
    label = style(DmSans, 650, 15.sp, 20.sp),
    meta = style(DmSans, 500, 12.5.sp, 18.sp),
    eyebrow = style(DmSans, 650, 11.sp, 16.sp, 0.18),
    code = style(Manrope, 750, 40.sp, 48.sp, 0.12),
)

val TvTypography = LanternTypography(
    display = style(Manrope, 750, 48.sp, 54.sp, -0.03),
    headline = style(Manrope, 700, 34.sp, 40.sp, -0.025),
    title = style(Manrope, 650, 24.sp, 30.sp, -0.02),
    cardTitle = style(DmSans, 650, 18.sp, 24.sp, -0.01),
    body = style(DmSans, 400, 20.sp, 28.sp),
    label = style(DmSans, 650, 18.sp, 24.sp),
    meta = style(DmSans, 500, 16.sp, 22.sp),
    eyebrow = style(DmSans, 650, 14.sp, 18.sp, 0.18),
    code = style(Manrope, 750, 64.sp, 72.sp, 0.12),
)

fun typographyFor(formFactor: FormFactor): LanternTypography = if (formFactor.tv) TvTypography else PhoneTypography

val LocalLanternTypography = staticCompositionLocalOf { PhoneTypography }
