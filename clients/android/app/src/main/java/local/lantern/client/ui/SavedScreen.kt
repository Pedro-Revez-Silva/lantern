package local.lantern.client.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import local.lantern.client.model.Title
import local.lantern.client.ui.components.LanternPrimaryButton
import local.lantern.client.ui.components.LanternSecondaryButton
import local.lantern.client.ui.components.LanternText
import local.lantern.client.ui.components.PosterCard
import local.lantern.client.ui.theme.LanternTheme

fun MainActivity.saved() {
    if (app.profile == null) return profiles()
    clearTitleHistory()
    lastTab = ShellTab.Saved
    placeIdentity()?.let { app.places.activate(it) }
    val restoresFocus = placeAnchor(SAVED_PLACE)?.focusId != null
    screen(back = { go { home() } }) { page ->
        Shell(page, ShellTab.Saved, "Watch later", restoresFocus = restoresFocus) {
            SavedScreen(page)
        }
    }
}

private const val SAVED_PLACE = "saved:grid"

@Composable
fun MainActivity.SavedScreen(page: MainActivity.Page) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val formFactor = LanternTheme.formFactor
    val tv = formFactor.tv
    val profileId = profile.id
    val identity = placeIdentity()
    identity?.let { app.places.activate(it) }
    var state by remember(page.gen) { mutableStateOf<LoadState<List<Title>>>(LoadState.Loading) }
    val savedAnchor = remember(page.gen) { placeAnchor(SAVED_PLACE) }
    val gridState = rememberLazyGridState()
    val headers = if (tv) BROWSE_HEADERS else 0

    fun load() {
        state = LoadState.Loading
        page.launch {
            try {
                val list = call(page, profileId) { api -> api.savedList(profileId) }
                if (page.live) state = LoadState.Ready(list)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live) state = LoadState.Failed(messageOf(e))
            }
        }
    }

    val revision = dataRevision
    LaunchedEffect(page.gen, revision) { load() }
    val titleIds = remember(state) { (state as? LoadState.Ready<List<Title>>)?.value?.map { it.id } }
    val railFocus = LocalRailFocus.current
    val place = rememberPlace(
        key = page.gen,
        anchor = savedAnchor,
        scroll = remember(gridState) { gridState.place() },
        ids = titleIds,
        headers = headers,
        takeFocus = tv,
        onUnfocused = railFocus,
        save = { savePlaceAnchor(identity, SAVED_PLACE, it) },
    )

    BoxWithConstraints(Modifier.fillMaxSize().background(colors.bg)) {
        val columns = posterColumnCount(formFactor, maxWidth)
        Column(Modifier.fillMaxSize()) {
            val cellPad = if (tv) 6.dp else 3.dp
            val gridGap = if (tv) 20.dp - cellPad * 2 else 10.dp
            LazyVerticalGrid(
                columns = GridCells.Fixed(columns),
                state = gridState,
                modifier = Modifier.weight(1f).fillMaxWidth().testTag("saved-grid"),
                contentPadding = PaddingValues(horizontal = dimens.gutter, vertical = if (tv) dimens.overscanVertical else 8.dp),
                horizontalArrangement = Arrangement.spacedBy(gridGap),
                verticalArrangement = Arrangement.spacedBy(if (tv) 16.dp else 12.dp),
            ) {
                if (tv) {
                    item(key = "header", span = { GridItemSpan(maxLineSpan) }, contentType = "header") {
                        LanternText("Watch later", Modifier.fillMaxWidth().semantics { heading() }, type.headline, colors.text, maxLines = 1)
                    }
                }
                when (val current = state) {
                    is LoadState.Loading -> item(key = "loading", span = { GridItemSpan(maxLineSpan) }) {
                        Box(Modifier.fillMaxWidth().padding(vertical = 48.dp), contentAlignment = Alignment.Center) {
                            LanternText("Loading Watch later…", color = colors.muted)
                        }
                    }
                    is LoadState.Failed -> item(key = "failed", span = { GridItemSpan(maxLineSpan) }) {
                        Column(
                            Modifier.fillMaxWidth().padding(vertical = 32.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            LanternText(current.message, color = colors.danger, textAlign = TextAlign.Center)
                            LanternSecondaryButton("Retry", { load() }, Modifier.testTag("saved-retry"))
                        }
                    }
                    is LoadState.Ready -> {
                        if (current.value.isEmpty()) {
                            item(key = "empty", span = { GridItemSpan(maxLineSpan) }) {
                                Column(
                                    Modifier.fillMaxWidth().padding(horizontal = dimens.gutter, vertical = 56.dp),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    verticalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    LanternText("Save something to watch later", style = type.title, textAlign = TextAlign.Center)
                                    LanternText(
                                        "Titles you bookmark appear here for this profile.",
                                        style = type.body,
                                        color = colors.textSecondary,
                                        textAlign = TextAlign.Center,
                                    )
                                    LanternPrimaryButton("Browse Library", { go { library() } }, Modifier.testTag("saved-browse"))
                                }
                            }
                        } else {
                            items(current.value, key = { it.id }, contentType = { "poster" }) { title ->
                                Box(Modifier.padding(cellPad)) {
                                    PosterCard(
                                        titleId = title.id,
                                        title = title.name,
                                        caption = listOfNotNull(
                                            title.year.takeIf { it > 0 }?.toString(),
                                            if (title.isSeries) "Series" else "Film",
                                        ).joinToString(" · "),
                                        reference = title.poster.ifBlank { title.backdrop },
                                        onClick = { go { details(title.id) } },
                                        modifier = place.modifier(title.id),
                                        width = null,
                                        eyebrow = if (title.isSeries) "SERIES" else "FILM",
                                        badge = if (!title.available) "Unavailable" else null,
                                        progress = titleProgress(title),
                                        watched = title.completed,
                                        titleMaxLines = 2,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
