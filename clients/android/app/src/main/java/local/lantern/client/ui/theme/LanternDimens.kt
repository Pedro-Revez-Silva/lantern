package local.lantern.client.ui.theme

import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

@Immutable
data class LanternDimens(
    val gutter: Dp,
    val overscanVertical: Dp,
    val cardRadius: Dp,
    val buttonHeight: Dp,
    val buttonRadius: Dp,
    val circularButton: Dp,
    val chipHeight: Dp,
    val fieldHeight: Dp,
    val fieldRadius: Dp,
    val sheetCorner: Dp,
    val sidePanelWidth: Dp,
    val avatarTile: Dp,
    val avatarRadius: Dp,
    val railGap: Dp,
    val sectionGap: Dp,
    val progressHeight: Dp,
    val posterWidth: Dp,
    val landscapeWidth: Dp,
    val focusScale: Float,
    val buttonFocusScale: Float,
)

val PhoneDimens = LanternDimens(
    gutter = 16.dp,
    overscanVertical = 16.dp,
    cardRadius = 10.dp,
    buttonHeight = 48.dp,
    buttonRadius = 10.dp,
    circularButton = 48.dp,
    chipHeight = 36.dp,
    fieldHeight = 48.dp,
    fieldRadius = 10.dp,
    sheetCorner = 20.dp,
    sidePanelWidth = 420.dp,
    avatarTile = 96.dp,
    avatarRadius = 18.dp,
    railGap = 12.dp,
    sectionGap = 28.dp,
    progressHeight = 3.dp,
    posterWidth = 104.dp,
    landscapeWidth = 260.dp,
    focusScale = 1f,
    buttonFocusScale = 1f,
)

val TabletDimens = PhoneDimens.copy(gutter = 24.dp, posterWidth = 132.dp)

val TvDimens = LanternDimens(
    gutter = 48.dp,
    overscanVertical = 27.dp,
    cardRadius = 10.dp,
    buttonHeight = 52.dp,
    buttonRadius = 10.dp,
    circularButton = 56.dp,
    chipHeight = 44.dp,
    fieldHeight = 56.dp,
    fieldRadius = 10.dp,
    sheetCorner = 0.dp,
    sidePanelWidth = 420.dp,
    avatarTile = 128.dp,
    avatarRadius = 22.dp,
    railGap = 20.dp,
    sectionGap = 36.dp,
    progressHeight = 4.dp,
    posterWidth = 136.dp,
    landscapeWidth = 300.dp,
    focusScale = 1.06f,
    buttonFocusScale = 1.04f,
)

fun dimensFor(formFactor: FormFactor): LanternDimens = when (formFactor) {
    FormFactor.Phone -> PhoneDimens
    FormFactor.Tablet -> TabletDimens
    FormFactor.Tv -> TvDimens
}

val LocalLanternDimens = staticCompositionLocalOf { PhoneDimens }
