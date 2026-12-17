package local.lantern.client.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import local.lantern.client.ui.theme.FormFactor
import local.lantern.client.ui.theme.LanternTheme

const val SHEET_TAG = "lantern-sheet"

@Composable
private fun SheetHeading(title: String) {
    LanternText(title, Modifier.semantics { heading() }, LanternTheme.type.title)
}

@Composable
private fun SheetBody(title: String, content: @Composable ColumnScope.() -> Unit) {
    if (LanternTheme.formFactor == FormFactor.Tv) {
        Column(Modifier.fillMaxWidth().padding(start = 20.dp, top = 16.dp, end = 20.dp)) {
            SheetHeading(title)
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(top = 12.dp, bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                content = content,
            )
        }
        return
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        SheetHeading(title)
        content()
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LanternSheet(title: String, onDismiss: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    val colors = LanternTheme.colors
    val dimens = LanternTheme.dimens
    if (LanternTheme.formFactor == FormFactor.Tv) {
        Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
            Box(
                Modifier
                    .fillMaxSize()
                    .background(colors.scrim)
                    .pointerInput(onDismiss) { detectTapGestures { onDismiss() } }
                    .semantics { testTagsAsResourceId = true },
            ) {
                Box(
                    Modifier
                        .align(Alignment.CenterEnd)
                        .width(dimens.sidePanelWidth)
                        .fillMaxHeight()
                        .background(colors.surface1)
                        .pointerInput(Unit) { detectTapGestures { } }
                        .focusGroup()
                        .testTag(SHEET_TAG)
                        .padding(vertical = dimens.overscanVertical),
                ) {
                    SheetBody(title, content)
                }
            }
        }
        return
    }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        modifier = Modifier.semantics { testTagsAsResourceId = true }.testTag(SHEET_TAG),
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        shape = RoundedCornerShape(topStart = dimens.sheetCorner, topEnd = dimens.sheetCorner),
        containerColor = colors.surface1,
        contentColor = colors.text,
        scrimColor = colors.scrim,
        tonalElevation = 0.dp,
    ) {
        SheetBody(title, content)
    }
}
