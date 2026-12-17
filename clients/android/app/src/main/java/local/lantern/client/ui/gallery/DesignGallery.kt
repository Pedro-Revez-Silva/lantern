package local.lantern.client.ui.gallery

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyGridScope
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import local.lantern.client.ui.MainActivity
import local.lantern.client.ui.components.AvatarTint
import local.lantern.client.ui.components.LandscapeCard
import local.lantern.client.ui.components.LanternChip
import local.lantern.client.ui.components.LanternCircularButton
import local.lantern.client.ui.components.LanternEyebrow
import local.lantern.client.ui.components.LanternIcon
import local.lantern.client.ui.components.LanternPrimaryButton
import local.lantern.client.ui.components.LanternSecondaryButton
import local.lantern.client.ui.components.LanternSheet
import local.lantern.client.ui.components.LanternSurfaceCard
import local.lantern.client.ui.components.LanternText
import local.lantern.client.ui.components.LanternTextField
import local.lantern.client.ui.components.LanternWordmark
import local.lantern.client.ui.components.PosterCard
import local.lantern.client.ui.components.ProfileAvatarFace
import local.lantern.client.ui.theme.LanternTheme

private val Filters = listOf("All", "Films", "Series")
private val Shelf = (1..12).map { "Poster $it" }
private val Continuing = (1..6).map { "Episode $it" }
private val Grid = (1..18).map { "Grid title $it" }
private const val SPIN_MILLIS = 1200

@Composable
private fun Spinner(modifier: Modifier = Modifier) {
    val colors = LanternTheme.colors
    val turn = rememberInfiniteTransition(label = "gallerySpinner").animateFloat(
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(tween(SPIN_MILLIS, easing = LinearEasing)),
        label = "gallerySpinnerTurn",
    )
    Canvas(modifier.size(28.dp)) {
        val width = 3.dp.toPx()
        drawArc(
            color = colors.amber,
            startAngle = turn.value,
            sweepAngle = 270f,
            useCenter = false,
            topLeft = Offset(width / 2, width / 2),
            size = Size(size.width - width, size.height - width),
            style = Stroke(width, cap = StrokeCap.Round),
        )
    }
}

@Composable
private fun SectionTitle(text: String) {
    LanternText(text, Modifier.padding(top = LanternTheme.dimens.sectionGap - 12.dp).semantics { heading() }, LanternTheme.type.title)
}

private fun LazyGridScope.section(key: String, content: @Composable () -> Unit) {
    item(key = key, span = { GridItemSpan(maxLineSpan) }, contentType = "section") { content() }
}

fun MainActivity.showDesignGallery() {
    screen(back = { finish() }) { page -> DesignGallery(page.notice, page::say) }
}

fun MainActivity.openDesignGallery() = go { showDesignGallery() }

@Composable
private fun DesignGallery(notice: String, say: (String) -> Unit) {
    val colors = LanternTheme.colors
    val dimens = LanternTheme.dimens
    val type = LanternTheme.type
    val tv = LanternTheme.formFactor.tv
    var presses by remember { mutableIntStateOf(0) }
    var filter by remember { mutableStateOf(Filters.first()) }
    val query = rememberTextFieldState()
    var saved by remember { mutableStateOf(false) }
    var sheet by remember { mutableStateOf(false) }
    val first = remember { FocusRequester() }
    if (tv) LaunchedEffect(Unit) { first.requestFocus() }

    LazyVerticalGrid(
        columns = GridCells.Adaptive(dimens.posterWidth),
        modifier = Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing).testTag("gallery"),
        contentPadding = PaddingValues(horizontal = dimens.gutter, vertical = dimens.overscanVertical),
        horizontalArrangement = Arrangement.spacedBy(dimens.railGap),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        section("header") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
                    LanternWordmark()
                    Spinner()
                }
                LanternEyebrow("Design gallery")
                LanternText("Lantern components", Modifier.semantics { heading() }, type.display)
                LanternText("Typography, focus, artwork and controls on the Compose host.", color = colors.textSecondary)
                if (notice.isNotEmpty()) LanternText(notice, Modifier.testTag("gallery-notice"), color = colors.amber)
            }
        }
        section("actions") {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                    LanternPrimaryButton(
                        label = "Resume",
                        onClick = { presses++ },
                        modifier = Modifier.focusRequester(first).testTag("gallery-primary"),
                        detail = "6 min left",
                        icon = LanternIcon.Play,
                    )
                    LanternSecondaryButton("Details", { sheet = true }, Modifier.testTag("gallery-secondary"))
                    LanternCircularButton(
                        icon = LanternIcon.Bookmark,
                        description = if (saved) "Remove from Watch later" else "Watch later",
                        onClick = { saved = !saved },
                        modifier = Modifier.testTag("gallery-bookmark"),
                        active = saved,
                    )
                }
                LanternText("Resume pressed $presses times", Modifier.testTag("gallery-presses"), type.meta, colors.muted)
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    LanternSecondaryButton("Disconnect", { say("Nothing was disconnected.") }, danger = true)
                    LanternPrimaryButton("Unavailable", {}, enabled = false)
                }
            }
        }
        section("filters") {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                SectionTitle("Filters and fields")
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    for (name in Filters) {
                        LanternChip(name, filter == name, { filter = name }, Modifier.testTag("gallery-chip-${name.lowercase()}"))
                    }
                }
                LanternTextField(
                    state = query,
                    placeholder = "Search the gallery",
                    modifier = Modifier.widthIn(max = 420.dp).fillMaxWidth().testTag("gallery-field"),
                    leadingIcon = LanternIcon.Search,
                )
                LanternText("Typed: ${query.text}", Modifier.testTag("gallery-typed"), type.meta, colors.muted)
            }
        }
        section("profiles") {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                SectionTitle("Who’s watching?")
                LazyRow(horizontalArrangement = Arrangement.spacedBy(dimens.railGap), contentPadding = PaddingValues(vertical = 8.dp)) {
                    items(AvatarTint.entries, key = { it.key }) { tint ->
                        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            ProfileAvatarFace(tint, dimens.avatarTile, cornerRadius = dimens.avatarRadius)
                            LanternText(tint.name, style = type.cardTitle)
                        }
                    }
                }
            }
        }
        section("continue") {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                SectionTitle("Continue watching")
                LazyRow(
                    modifier = Modifier.testTag("gallery-continue"),
                    horizontalArrangement = Arrangement.spacedBy(dimens.railGap),
                    contentPadding = PaddingValues(vertical = 10.dp, horizontal = 10.dp),
                ) {
                    items(Continuing, key = { it }) { name ->
                        LandscapeCard(
                            titleId = "landscape:$name",
                            title = name,
                            caption = "Harbour Show",
                            reference = "",
                            onClick = { say("Opened $name") },
                            eyebrow = "Series",
                            progress = 0.4f,
                            trailing = "12 min left",
                        )
                    }
                }
            }
        }
        section("shelf") {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                SectionTitle("Recently added")
                LazyRow(
                    modifier = Modifier.testTag("gallery-shelf"),
                    horizontalArrangement = Arrangement.spacedBy(dimens.railGap),
                    contentPadding = PaddingValues(vertical = 10.dp, horizontal = 10.dp),
                ) {
                    items(Shelf, key = { it }) { name ->
                        PosterCard(
                            titleId = "shelf:$name",
                            title = name,
                            caption = "2026 · Film",
                            reference = "",
                            onClick = { say("Opened $name") },
                            eyebrow = "Film",
                        )
                    }
                }
            }
        }
        section("rows") {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                SectionTitle("Rows")
                LanternSurfaceCard("Harbour One. Now: The Tidewater Kitchen", { say("Opened Harbour One") }) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        LanternText("Harbour One", style = type.cardTitle)
                        LanternText("13:00–13:45 · The Tidewater Kitchen", style = type.meta, color = colors.muted)
                    }
                }
                SectionTitle("Library")
            }
        }
        items(Grid, key = { it }, contentType = { "poster" }) { name ->
            Box(Modifier.padding(vertical = 8.dp)) {
                PosterCard(
                    titleId = "grid:$name",
                    title = name,
                    caption = "2026 · Film",
                    reference = "",
                    onClick = { say("Opened $name") },
                    width = dimens.posterWidth,
                    badge = if (name.endsWith("3")) "Unavailable" else null,
                    progress = if (name.endsWith("2")) 0.6f else null,
                    watched = name.endsWith("4"),
                )
            }
        }
    }

    if (sheet) {
        LanternSheet("Details", onDismiss = { sheet = false }) {
            LanternText("Sheets replace dialogs on phones; Android TV uses a side panel.", color = colors.textSecondary)
            LanternPrimaryButton("Close sheet", { sheet = false }, Modifier.testTag("gallery-sheet-close"))
        }
    }
}
