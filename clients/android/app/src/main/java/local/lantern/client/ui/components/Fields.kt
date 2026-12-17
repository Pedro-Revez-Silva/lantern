package local.lantern.client.ui.components

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicSecureTextField
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.KeyboardActionHandler
import androidx.compose.foundation.text.input.TextFieldDecorator
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import local.lantern.client.ui.theme.FOCUS_MILLIS
import local.lantern.client.ui.theme.LanternTheme

@Composable
fun LanternTextField(
    state: TextFieldState,
    placeholder: String,
    modifier: Modifier = Modifier,
    description: String = placeholder,
    leadingIcon: LanternIcon? = null,
    trailing: (@Composable () -> Unit)? = null,
    enabled: Boolean = true,
    secure: Boolean = false,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    onSubmit: (() -> Unit)? = null,
    inputTransformation: InputTransformation? = null,
) {
    val colors = LanternTheme.colors
    val dimens = LanternTheme.dimens
    val tv = LanternTheme.formFactor.tv
    val focusManager = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val source = remember { MutableInteractionSource() }
    val focused by source.collectIsFocusedAsState()
    val glow = animateFloatAsState(if (focused) 1f else 0f, tween(FOCUS_MILLIS), label = "fieldBorder")
    val shape = RoundedCornerShape(dimens.fieldRadius)
    val style = LanternTheme.type.body.merge(TextStyle(color = if (enabled) colors.text else colors.faint))
    var editing by remember { mutableStateOf(false) }
    if (!focused && editing) LaunchedEffect(Unit) { editing = false }
    val options = keyboardOptions.copy(showKeyboardOnFocus = !tv || editing)
    val submit = onSubmit?.let { action -> KeyboardActionHandler { action() } }
    val field = modifier
        .onPreviewKeyEvent { event ->
            if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
            val caret = state.selection.takeIf { it.collapsed }?.start
            when (event.key) {
                Key.DirectionUp -> focusManager.moveFocus(FocusDirection.Up)
                Key.DirectionDown -> focusManager.moveFocus(FocusDirection.Down)
                Key.DirectionLeft -> caret == 0 && focusManager.moveFocus(FocusDirection.Left)
                Key.DirectionRight -> caret == state.text.length && focusManager.moveFocus(FocusDirection.Right)
                Key.DirectionCenter -> {
                    editing = true
                    keyboard?.show()
                    true
                }
                else -> false
            }
        }
        .defaultMinSize(minHeight = dimens.fieldHeight)
        .semantics { contentDescription = description }
    val decorator = TextFieldDecorator { inner ->
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(shape)
                .drawBehind {
                    drawRect(colors.surface2)
                    val width = (1f + glow.value).dp.toPx()
                    val radius = dimens.fieldRadius.toPx() - width / 2
                    drawRoundRect(
                        color = lerp(colors.lineStrong, colors.amber, glow.value),
                        topLeft = Offset(width / 2, width / 2),
                        size = Size(size.width - width, size.height - width),
                        cornerRadius = CornerRadius(radius, radius),
                        style = Stroke(width),
                    )
                }
                .padding(horizontal = 16.dp, vertical = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (leadingIcon != null) LanternIconImage(leadingIcon, tint = colors.muted, size = 20.dp)
            Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                if (state.text.isEmpty()) LanternText(placeholder, style = style, color = colors.muted, maxLines = 1)
                inner()
            }
            if (trailing != null) trailing()
        }
    }
    if (secure) {
        BasicSecureTextField(
            state = state,
            modifier = field,
            enabled = enabled,
            inputTransformation = inputTransformation,
            textStyle = style,
            keyboardOptions = options,
            onKeyboardAction = submit,
            textObfuscationMode = TextObfuscationMode.Hidden,
            interactionSource = source,
            cursorBrush = SolidColor(colors.amber),
            decorator = decorator,
        )
    } else {
        BasicTextField(
            state = state,
            modifier = field,
            enabled = enabled,
            inputTransformation = inputTransformation,
            textStyle = style,
            keyboardOptions = options,
            onKeyboardAction = submit,
            lineLimits = TextFieldLineLimits.SingleLine,
            interactionSource = source,
            cursorBrush = SolidColor(colors.amber),
            decorator = decorator,
        )
    }
}
