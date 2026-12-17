package local.lantern.client.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import coil3.compose.AsyncImage
import local.lantern.client.net.ArtworkImages
import local.lantern.client.ui.theme.FallbackArt
import local.lantern.client.ui.theme.LanternTheme
import local.lantern.client.ui.theme.fallbackArt
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin

class ArtworkScope(val images: ArtworkImages, val profileId: String?)

val LocalArtwork = staticCompositionLocalOf<ArtworkScope?> { null }

private const val FALLBACK_DEGREES = 160.0
private const val GLOW_X = 0.15f
private const val GLOW_WIDTH = 1.2f
private const val GLOW_HEIGHT = 0.8f
private const val GLOW_FADE = 0.7f
private const val FALLBACK_TITLE_MIN_SCALE = 0.6f

private fun DrawScope.fallback(art: FallbackArt) {
    val angle = Math.toRadians(FALLBACK_DEGREES)
    val dx = sin(angle).toFloat()
    val dy = -cos(angle).toFloat()
    val half = (abs(dx) * size.width + abs(dy) * size.height) / 2
    val centre = Offset(size.width / 2, size.height / 2)
    drawRect(
        Brush.linearGradient(
            colors = listOf(Color(art.middle), Color(art.shadow)),
            start = Offset(centre.x - dx * half, centre.y - dy * half),
            end = Offset(centre.x + dx * half, centre.y + dy * half),
        ),
    )
    val glow = Color(art.glow)
    val radius = size.width * GLOW_WIDTH
    val squash = (size.height * GLOW_HEIGHT) / radius
    val origin = Offset(size.width * GLOW_X, 0f)
    scale(1f, squash, origin) {
        drawRect(
            brush = Brush.radialGradient(
                colorStops = arrayOf(0f to glow, GLOW_FADE to glow.copy(alpha = 0f)),
                center = origin,
                radius = radius,
            ),
            topLeft = Offset(0f, 0f),
            size = Size(size.width, size.height / squash),
        )
    }
}

private fun DrawScope.hairline(color: Color, cornerRadius: Float) {
    val width = 1.dp.toPx()
    drawRoundRect(
        color = color,
        topLeft = Offset(width / 2, width / 2),
        size = Size(size.width - width, size.height - width),
        cornerRadius = CornerRadius(cornerRadius - width / 2),
        style = Stroke(width),
    )
}

@Composable
private fun FallbackTitle(name: String) {
    val style = LanternTheme.type.title
    val measurer = rememberTextMeasurer()
    BoxWithConstraints {
        val available = if (constraints.hasBoundedWidth) constraints.maxWidth else Int.MAX_VALUE
        val fitted = remember(name, style, available) {
            val widest = name.split(' ').maxOf { measurer.measure(it, style, softWrap = false, maxLines = 1).size.width }
            if (widest <= available) {
                style
            } else {
                val scale = (available.toFloat() / widest).coerceAtLeast(FALLBACK_TITLE_MIN_SCALE)
                style.copy(fontSize = style.fontSize * scale, lineHeight = style.lineHeight * scale)
            }
        }
        LanternText(name, style = fitted, maxLines = 3)
    }
}

@Composable
fun PosterArt(
    titleId: String,
    name: String,
    reference: String,
    modifier: Modifier = Modifier,
    eyebrow: String? = null,
    artWidth: Dp = LanternTheme.dimens.posterWidth,
    cornerRadius: Dp = LanternTheme.dimens.cardRadius,
) {
    val colors = LanternTheme.colors
    val art = remember(titleId) { fallbackArt(titleId) }
    val scope = LocalArtwork.current
    val widthPx = with(LocalDensity.current) { artWidth.roundToPx() }
    val target = remember(scope, reference, widthPx) { scope?.images?.target(reference, scope.profileId, widthPx) }
    Box(
        modifier = modifier
            .clip(RoundedCornerShape(cornerRadius))
            .drawWithContent {
                fallback(art)
                drawContent()
                hairline(colors.hairline, cornerRadius.toPx())
            }
            .clearAndSetSemantics { },
    ) {
        Column(
            modifier = Modifier.align(Alignment.BottomStart).padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (eyebrow != null) LanternEyebrow(eyebrow, color = Color(art.label))
            if (name.isNotBlank()) FallbackTitle(name)
        }
        if (scope != null && target != null) {
            AsyncImage(
                model = target,
                contentDescription = null,
                imageLoader = scope.images.loader,
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Crop,
            )
        }
    }
}
