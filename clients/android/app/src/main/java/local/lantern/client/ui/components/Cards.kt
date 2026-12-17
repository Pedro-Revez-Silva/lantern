package local.lantern.client.ui.components

import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.TextAutoSize
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorProducer
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import local.lantern.client.ui.theme.LanternTheme
import local.lantern.client.ui.theme.focusScrollLead
import local.lantern.client.ui.theme.lanternFocus

const val POSTER_RATIO = 2f / 3f
const val LANDSCAPE_RATIO = 16f / 9f
private const val CARD_SCRIM_ALPHA = 0.45f
private const val CARD_SCRIM_SHARE = 0.6f
private const val BADGE_SHRINK = 0.75f

fun cardDescription(title: String, caption: String?): String = if (caption.isNullOrBlank()) title else "$title. $caption"

@Composable
fun LanternProgressBar(progress: Float, modifier: Modifier = Modifier) {
    val colors = LanternTheme.colors
    Box(
        modifier
            .fillMaxWidth()
            .height(LanternTheme.dimens.progressHeight)
            .drawBehind {
                drawRect(colors.progressTrack)
                drawRect(colors.amber, size = Size(size.width * progress.coerceIn(0f, 1f), size.height))
            },
    )
}

@Composable
fun LanternBadge(label: String, modifier: Modifier = Modifier, color: Color = LanternTheme.colors.text) {
    val colors = LanternTheme.colors
    val meta = LanternTheme.type.meta
    LanternText(
        text = label,
        modifier = modifier
            .clip(RoundedCornerShape(6.dp))
            .drawBehind { drawRect(colors.bg.copy(alpha = 0.9f)) }
            .padding(horizontal = 6.dp, vertical = 2.dp),
        style = meta,
        color = color,
        maxLines = 1,
        autoSize = TextAutoSize.StepBased(meta.fontSize * BADGE_SHRINK, meta.fontSize, 1.sp),
    )
}

@Composable
private fun CardCaption(title: String, caption: String?, focused: Boolean, titleMaxLines: Int = 1) {
    val colors = LanternTheme.colors
    val tint = ColorProducer { if (focused) colors.amber else colors.text }
    Column(Modifier.padding(top = 8.dp)) {
        BasicText(title, style = LanternTheme.type.cardTitle, maxLines = titleMaxLines, overflow = TextOverflow.Ellipsis, color = tint)
        if (!caption.isNullOrBlank()) LanternText(caption, style = LanternTheme.type.meta, color = colors.muted, maxLines = 1)
    }
}

@Composable
fun PosterCard(
    titleId: String,
    title: String,
    caption: String?,
    reference: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    width: Dp? = LanternTheme.dimens.posterWidth,
    eyebrow: String? = null,
    badge: String? = null,
    progress: Float? = null,
    watched: Boolean = false,
    titleMaxLines: Int = 1,
) {
    val colors = LanternTheme.colors
    val source = remember { MutableInteractionSource() }
    val focused by source.collectIsFocusedAsState()
    val description = cardDescription(title, listOfNotNull(caption, badge).joinToString(" · ").ifBlank { null })
    Column(
        modifier
            .then(if (width != null) Modifier.width(width) else Modifier.fillMaxWidth())
            .focusScrollLead()
            .clickable(source, null, role = Role.Button, onClick = onClick)
            .clearAndSetSemantics { contentDescription = description },
    ) {
        Box(Modifier.lanternFocus(source).fillMaxWidth().aspectRatio(POSTER_RATIO)) {
            PosterArt(titleId, title, reference, Modifier.matchParentSize(), eyebrow, width ?: LanternTheme.dimens.posterWidth)
            Box(Modifier.matchParentSize().clip(RoundedCornerShape(LanternTheme.dimens.cardRadius))) {
                if (badge != null) LanternBadge(badge, Modifier.align(Alignment.TopStart).padding(6.dp))
                if (watched) {
                    LanternIconImage(LanternIcon.Check, Modifier.align(Alignment.TopEnd).padding(6.dp), colors.sage, 18.dp)
                }
                if (progress != null) LanternProgressBar(progress, Modifier.align(Alignment.BottomStart))
            }
        }
        CardCaption(title, caption, focused, titleMaxLines)
    }
}

@Composable
fun LandscapeCard(
    titleId: String,
    title: String,
    caption: String?,
    reference: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    width: Dp = LanternTheme.dimens.landscapeWidth,
    eyebrow: String? = null,
    progress: Float? = null,
    trailing: String? = null,
) {
    val colors = LanternTheme.colors
    val source = remember { MutableInteractionSource() }
    val focused by source.collectIsFocusedAsState()
    val description = cardDescription(title, listOfNotNull(caption, trailing).joinToString(" · ").ifBlank { null })
    Column(
        modifier
            .width(width)
            .focusScrollLead()
            .clickable(source, null, role = Role.Button, onClick = onClick)
            .clearAndSetSemantics { contentDescription = description },
    ) {
        Box(Modifier.lanternFocus(source).fillMaxWidth().aspectRatio(LANDSCAPE_RATIO)) {
            PosterArt(titleId, title, reference, Modifier.matchParentSize(), eyebrow, width)
            Box(
                Modifier
                    .matchParentSize()
                    .clip(RoundedCornerShape(LanternTheme.dimens.cardRadius))
                    .drawBehind {
                        drawRect(
                            Brush.verticalGradient(
                                colors = listOf(Color.Transparent, Color.Black.copy(alpha = CARD_SCRIM_ALPHA)),
                                startY = size.height * (1f - CARD_SCRIM_SHARE),
                                endY = size.height,
                            ),
                        )
                    },
            ) {
                LanternIconImage(LanternIcon.Play, Modifier.align(Alignment.BottomStart).padding(12.dp), colors.text, 22.dp)
                if (progress != null) LanternProgressBar(progress, Modifier.align(Alignment.BottomStart))
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Top) {
            Box(Modifier.weight(1f)) { CardCaption(title, caption, focused) }
            if (trailing != null) {
                LanternText(trailing, Modifier.padding(top = 9.dp), LanternTheme.type.meta, colors.muted, maxLines = 1)
            }
        }
    }
}

@Composable
fun LanternSurfaceCard(
    description: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    val colors = LanternTheme.colors
    val source = remember { MutableInteractionSource() }
    val shape = RoundedCornerShape(LanternTheme.dimens.cardRadius)
    Box(
        modifier
            .lanternFocus(source, focusedScale = 1f)
            .clip(shape)
            .drawBehind { drawRect(colors.surface2) }
            .clickable(source, ripple(color = Color.White), role = Role.Button, onClick = onClick)
            .clearAndSetSemantics { contentDescription = description }
            .padding(14.dp),
    ) {
        content()
    }
}
