package local.lantern.client.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import local.lantern.client.ui.theme.LanternTheme
import local.lantern.client.ui.theme.Manrope

const val WORDMARK_NAME = "lantern"
const val WORDMARK_FLAME_STROKE = 1.8f

@Composable
fun LanternWordmark(modifier: Modifier = Modifier, textSize: TextUnit = 28.sp, flameSize: Dp = 25.dp) {
    val colors = LanternTheme.colors
    Row(
        modifier = modifier.clearAndSetSemantics { contentDescription = "Lantern" },
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        LanternIconImage(LanternIcon.Flame, tint = colors.amber, size = flameSize, strokeWidth = WORDMARK_FLAME_STROKE)
        BasicText(
            text = buildAnnotatedString {
                append(WORDMARK_NAME)
                withStyle(SpanStyle(color = colors.amber)) { append(".") }
            },
            style = TextStyle(
                color = colors.text,
                fontFamily = Manrope,
                fontWeight = FontWeight(750),
                fontSize = textSize,
                lineHeight = textSize,
                letterSpacing = (-0.054).em,
            ),
            maxLines = 1,
        )
    }
}
