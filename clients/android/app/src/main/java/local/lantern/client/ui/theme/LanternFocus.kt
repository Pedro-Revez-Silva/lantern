package local.lantern.client.ui.theme

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.InteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.onFocusEvent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.offset
import androidx.compose.ui.zIndex

const val FOCUS_MILLIS = 140
const val PRESS_SCALE = 0.98f
val FocusRingWidth = 3.dp
val FocusRingGap = 3.dp
val FocusScrollLead = 13.dp

private fun DrawScope.ring(color: Color, alpha: Float, cornerRadius: Float, outset: Float, width: Float) {
    val radius = minOf(cornerRadius, size.minDimension / 2) + outset
    drawRoundRect(
        color = color,
        topLeft = Offset(-outset, -outset),
        size = Size(size.width + outset * 2, size.height + outset * 2),
        cornerRadius = CornerRadius(radius, radius),
        style = Stroke(width),
        alpha = alpha,
    )
}

fun Modifier.focusScrollRow(state: ScrollState): Modifier = this
    .layout { measurable, constraints ->
        val bleed = FocusScrollLead.roundToPx()
        val placeable = measurable.measure(constraints.offset(horizontal = bleed * 2))
        layout((placeable.width - bleed * 2).coerceAtLeast(0), placeable.height) { placeable.place(-bleed, 0) }
    }
    .horizontalScroll(state)
    .padding(horizontal = FocusScrollLead)

private val FocusDirection.sideways: Boolean
    get() = this == FocusDirection.Left || this == FocusDirection.Right

fun Modifier.verticalFocusOnly(): Modifier = this
    .focusProperties {
        onEnter = { if (requestedFocusDirection.sideways) cancelFocusChange() }
        onExit = { if (requestedFocusDirection.sideways) cancelFocusChange() }
    }
    .focusGroup()

fun Modifier.sidewaysFocusKept(): Modifier = this
    .focusProperties { onExit = { if (requestedFocusDirection.sideways) cancelFocusChange() } }
    .focusGroup()

@Composable
fun Modifier.focusScrollLead(top: Dp = FocusScrollLead, side: Dp = FocusScrollLead): Modifier {
    if (!LanternTheme.formFactor.tv) return this
    val requester = remember { BringIntoViewRequester() }
    val density = LocalDensity.current
    var focused by remember { mutableStateOf(false) }
    var size by remember { mutableStateOf(IntSize.Zero) }
    LaunchedEffect(focused, size, top, side) {
        if (focused) {
            val topPx = with(density) { top.toPx() }
            val sidePx = with(density) { side.toPx() }
            requester.bringIntoView(Rect(-sidePx, -topPx, size.width + sidePx, size.height.toFloat()))
        }
    }
    return onSizeChanged { size = it }.bringIntoViewRequester(requester).onFocusEvent { focused = it.hasFocus }
}

@Composable
fun Modifier.lanternFocus(
    interactionSource: InteractionSource,
    cornerRadius: Dp = LanternTheme.dimens.cardRadius,
    ring: Boolean = true,
    focusedScale: Float = LanternTheme.dimens.focusScale,
    pressedScale: Float = PRESS_SCALE,
): Modifier {
    val focused by interactionSource.collectIsFocusedAsState()
    val pressed by interactionSource.collectIsPressedAsState()
    val colors = LanternTheme.colors
    val scale = animateFloatAsState(
        targetValue = when {
            pressed -> pressedScale
            focused -> focusedScale
            else -> 1f
        },
        animationSpec = tween(FOCUS_MILLIS),
        label = "lanternFocusScale",
    )
    val glow = animateFloatAsState(
        targetValue = if (focused && ring) 1f else 0f,
        animationSpec = tween(FOCUS_MILLIS),
        label = "lanternFocusRing",
    )
    return this
        .zIndex(if (focused) 1f else 0f)
        .graphicsLayer {
            scaleX = scale.value
            scaleY = scale.value
        }
        .drawWithContent {
            drawContent()
            val alpha = glow.value
            if (alpha > 0f) {
                val gap = FocusRingGap.toPx()
                val width = FocusRingWidth.toPx()
                ring(colors.bg, alpha, cornerRadius.toPx(), gap / 2, gap)
                ring(colors.amber, alpha, cornerRadius.toPx(), gap + width / 2, width)
            }
        }
}
