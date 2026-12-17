package local.lantern.client.ui.theme

import androidx.compose.runtime.staticCompositionLocalOf

enum class FormFactor {
    Phone,
    Tablet,
    Tv;

    val tv: Boolean get() = this == Tv

    companion object {
        const val TABLET_MIN_WIDTH_DP = 840

        fun of(leanback: Boolean, widthDp: Int): FormFactor = when {
            leanback -> Tv
            widthDp >= TABLET_MIN_WIDTH_DP -> Tablet
            else -> Phone
        }
    }
}

val LocalFormFactor = staticCompositionLocalOf { FormFactor.Phone }
