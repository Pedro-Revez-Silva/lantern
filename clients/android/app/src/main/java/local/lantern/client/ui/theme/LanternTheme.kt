package local.lantern.client.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.graphics.Color

private fun materialColors(colors: LanternColors) = darkColorScheme(
    primary = colors.amber,
    onPrimary = colors.onAmber,
    primaryContainer = colors.amberTint,
    onPrimaryContainer = colors.amber,
    secondary = colors.sage,
    onSecondary = colors.bg,
    tertiary = colors.sage,
    onTertiary = colors.bg,
    background = colors.bg,
    onBackground = colors.text,
    surface = colors.surface1,
    onSurface = colors.text,
    surfaceVariant = colors.surface2,
    onSurfaceVariant = colors.muted,
    surfaceContainerLowest = colors.bg,
    surfaceContainerLow = colors.surface1,
    surfaceContainer = colors.surface2,
    surfaceContainerHigh = colors.surface3,
    surfaceContainerHighest = colors.surface4,
    surfaceTint = Color.Transparent,
    outline = colors.lineStrong,
    outlineVariant = colors.line,
    error = colors.danger,
    onError = colors.bg,
    scrim = Color.Black,
)

private fun materialTypography(type: LanternTypography) = Typography(
    displayLarge = type.display,
    displayMedium = type.display,
    displaySmall = type.headline,
    headlineLarge = type.headline,
    headlineMedium = type.headline,
    headlineSmall = type.title,
    titleLarge = type.title,
    titleMedium = type.cardTitle,
    titleSmall = type.cardTitle,
    bodyLarge = type.body,
    bodyMedium = type.body,
    bodySmall = type.meta,
    labelLarge = type.label,
    labelMedium = type.meta,
    labelSmall = type.meta,
)

@Composable
fun LanternTheme(formFactor: FormFactor, content: @Composable () -> Unit) {
    val colors = LanternDarkColors
    val type = typographyFor(formFactor)
    CompositionLocalProvider(
        LocalLanternColors provides colors,
        LocalFormFactor provides formFactor,
        LocalLanternDimens provides dimensFor(formFactor),
        LocalLanternTypography provides type,
    ) {
        MaterialTheme(colorScheme = materialColors(colors), typography = materialTypography(type), content = content)
    }
}

object LanternTheme {
    val colors: LanternColors
        @Composable @ReadOnlyComposable get() = LocalLanternColors.current
    val type: LanternTypography
        @Composable @ReadOnlyComposable get() = LocalLanternTypography.current
    val dimens: LanternDimens
        @Composable @ReadOnlyComposable get() = LocalLanternDimens.current
    val formFactor: FormFactor
        @Composable @ReadOnlyComposable get() = LocalFormFactor.current
}
