package local.lantern.client.ui.components

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import local.lantern.client.ui.theme.FOCUS_MILLIS
import local.lantern.client.ui.theme.LanternTheme
import local.lantern.client.ui.theme.lanternFocus

val PillRadius = 999.dp

@Composable
fun LanternPrimaryButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    detail: String? = null,
    icon: LanternIcon? = null,
) {
    val colors = LanternTheme.colors
    val dimens = LanternTheme.dimens
    val source = remember { MutableInteractionSource() }
    val focused by source.collectIsFocusedAsState()
    val pressed by source.collectIsPressedAsState()
    val lift = animateFloatAsState(if (focused || pressed) 1f else 0f, tween(FOCUS_MILLIS), label = "primaryFill")
    val shape = RoundedCornerShape(dimens.buttonRadius)
    val ink = if (enabled) colors.onAmber else colors.faint
    Row(
        modifier = modifier
            .lanternFocus(source, dimens.buttonRadius, ring = false, focusedScale = dimens.buttonFocusScale)
            .defaultMinSize(minHeight = dimens.buttonHeight)
            .clip(shape)
            .drawBehind { drawRect(if (enabled) lerp(colors.amber, colors.amberPressed, lift.value) else colors.surface3) }
            .clickable(source, ripple(color = colors.onAmber), enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 20.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) LanternIconImage(icon, tint = ink, size = 18.dp, filled = true)
        LanternText(label, style = LanternTheme.type.label, color = ink, maxLines = 1)
        if (detail != null) LanternText(detail, style = LanternTheme.type.body, color = ink.copy(alpha = 0.78f), maxLines = 1)
    }
}

@Composable
fun LanternSecondaryButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    danger: Boolean = false,
    icon: LanternIcon? = null,
) {
    val colors = LanternTheme.colors
    val dimens = LanternTheme.dimens
    val source = remember { MutableInteractionSource() }
    val shape = RoundedCornerShape(dimens.buttonRadius)
    val ink = when {
        !enabled -> colors.faint
        danger -> colors.danger
        else -> colors.text
    }
    Row(
        modifier = modifier
            .lanternFocus(source, dimens.buttonRadius, focusedScale = dimens.buttonFocusScale)
            .defaultMinSize(minHeight = dimens.buttonHeight)
            .clip(shape)
            .border(1.dp, if (enabled) colors.lineStrong else colors.line, shape)
            .clickable(source, ripple(color = Color.White), enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 20.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) LanternIconImage(icon, tint = ink, size = 18.dp)
        LanternText(label, style = LanternTheme.type.label, color = ink, maxLines = 1)
    }
}

@Composable
fun LanternCircularButton(
    icon: LanternIcon,
    description: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    active: Boolean = false,
    activeTint: Color = LanternTheme.colors.amber,
) {
    val colors = LanternTheme.colors
    val dimens = LanternTheme.dimens
    val source = remember { MutableInteractionSource() }
    val ink = when {
        !enabled -> colors.faint
        active -> activeTint
        else -> colors.text
    }
    Box(
        modifier = modifier
            .lanternFocus(source, PillRadius)
            .size(dimens.circularButton)
            .clip(CircleShape)
            .drawBehind { drawRect(colors.surface3) }
            .border(1.dp, colors.lineStrong, CircleShape)
            .clickable(source, ripple(color = Color.White), enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = description },
        contentAlignment = Alignment.Center,
    ) {
        LanternIconImage(icon, tint = ink, size = 22.dp, filled = active)
    }
}
