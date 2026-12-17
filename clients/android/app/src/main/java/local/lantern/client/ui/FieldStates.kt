package local.lantern.client.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.delete
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember

internal const val PIN_MAX_DIGITS = 8

internal fun pinDigits(raw: CharSequence): String =
    raw.filter { it in '0'..'9' }.take(PIN_MAX_DIGITS).toString()

internal val PinInput = InputTransformation {
    val typed = asCharSequence().toString()
    val digits = pinDigits(typed)
    if (digits != typed) replace(0, length, digits)
}

@Composable
internal fun rememberPinFieldState(pageGen: Int, profileId: String): TextFieldState =
    remember(pageGen, profileId) { TextFieldState() }

@Composable
internal fun rememberPageFieldState(pageGen: Int, initial: String = ""): TextFieldState =
    remember(pageGen) { TextFieldState(initial) }

internal fun TextFieldState.appendPinDigit(digit: Char) {
    if (digit in '0'..'9' && text.length < PIN_MAX_DIGITS) edit { append(digit) }
}

internal fun TextFieldState.deletePinDigit() {
    if (text.isNotEmpty()) edit { delete(length - 1, length) }
}

@OptIn(ExperimentalFoundationApi::class)
internal fun TextFieldState.clearPin() {
    edit { replace(0, length, "") }
    undoState.clearHistory()
}

internal fun TextFieldState.takePin(): String {
    val value = pinDigits(text)
    clearPin()
    return value
}
