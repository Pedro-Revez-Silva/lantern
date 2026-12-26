package local.lantern.client.ui.components

import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import local.lantern.client.ui.theme.LanternTheme
import local.lantern.client.ui.theme.lanternFocus

@Composable
fun LanternChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    icon: LanternIcon? = null,
) {
    val colors = LanternTheme.colors
    val dimens = LanternTheme.dimens
    val source = remember { MutableInteractionSource() }
    val ink = when {
        !enabled -> colors.faint
        selected -> colors.amber
        else -> colors.textSecondary
    }
    Row(
        modifier = modifier
            .lanternFocus(source, PillRadius, focusedScale = dimens.buttonFocusScale)
            .defaultMinSize(minHeight = dimens.chipHeight)
            .clip(CircleShape)
            .drawBehind { drawRect(if (selected) colors.amberTint else colors.surface2) }
            .border(1.dp, if (selected) colors.amber.copy(alpha = 0.35f) else colors.line, CircleShape)
            .selectable(selected, source, ripple(color = Color.White), enabled, Role.Tab, onClick)
            .padding(horizontal = 16.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) LanternIconImage(icon, tint = ink, size = 16.dp)
        LanternText(label, style = LanternTheme.type.label, color = ink, maxLines = 1)
    }
}
