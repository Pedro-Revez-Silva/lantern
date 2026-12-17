package local.lantern.client.ui.components

import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.TextAutoSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import local.lantern.client.ui.theme.LanternTheme

@Composable
fun LanternText(
    text: String,
    modifier: Modifier = Modifier,
    style: TextStyle = LanternTheme.type.body,
    color: Color = LanternTheme.colors.text,
    maxLines: Int = Int.MAX_VALUE,
    textAlign: TextAlign = TextAlign.Unspecified,
    autoSize: TextAutoSize? = null,
) {
    BasicText(
        text = text,
        modifier = modifier,
        style = style.merge(TextStyle(color = color, textAlign = textAlign)),
        maxLines = maxLines,
        overflow = TextOverflow.Ellipsis,
        autoSize = autoSize,
    )
}

@Composable
fun LanternEyebrow(text: String, modifier: Modifier = Modifier, color: Color = LanternTheme.colors.amber) {
    LanternText(text.uppercase(), modifier, LanternTheme.type.eyebrow, color, maxLines = 1)
}
