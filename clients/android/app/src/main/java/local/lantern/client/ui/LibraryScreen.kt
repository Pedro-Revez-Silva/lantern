package local.lantern.client.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import local.lantern.client.model.CatalogueCard
import local.lantern.client.model.CatalogueCriteria
import local.lantern.client.model.CatalogueFacets
import local.lantern.client.model.CatalogueOutcome
import local.lantern.client.model.CataloguePager
import local.lantern.client.model.PlaceAnchor
import local.lantern.client.model.PlaceCache
import local.lantern.client.model.PlaceIdentity
import local.lantern.client.ui.components.LanternChip
import local.lantern.client.ui.components.LanternIcon
import local.lantern.client.ui.components.LanternIconImage
import local.lantern.client.ui.components.LanternPrimaryButton
import local.lantern.client.ui.components.LanternSecondaryButton
import local.lantern.client.ui.components.LanternSheet
import local.lantern.client.ui.components.LanternText
import local.lantern.client.ui.components.LanternTextField
import local.lantern.client.ui.components.PosterCard
import local.lantern.client.ui.theme.FormFactor
import local.lantern.client.ui.theme.LanternTheme
import local.lantern.client.ui.theme.focusScrollRow

internal fun posterColumnCount(formFactor: FormFactor, width: Dp): Int = when (formFactor) {
    FormFactor.Tv -> 6
    FormFactor.Tablet -> if (width >= 1000.dp) 5 else 4
    FormFactor.Phone -> if (width >= 600.dp) 4 else 3
}

private const val SEARCH_DEBOUNCE_MILLIS = 300L
private const val LIBRARY_PLACE = "library:grid"
internal const val BROWSE_HEADERS = 1
private const val PREFETCH_DISTANCE = 6

internal fun prepareLibraryEntry(
    places: PlaceCache,
    key: PlaceIdentity,
    openAsNewest: Boolean,
    focusSearch: Boolean,
): PlaceAnchor? {
    places.activate(key)
    val previous = places.catalogue(key)
    if (openAsNewest) {
        val newest = CatalogueCriteria(sort = CatalogueCriteria.SORT_NEWEST)
        places.clearAnchor(key, LIBRARY_PLACE)
        places.saveCatalogue(key, newest)
    } else if (previous == null) {
        places.saveCatalogue(key, CatalogueCriteria())
    }
    return if (focusSearch) null else places.anchor(key, LIBRARY_PLACE)
}

fun MainActivity.library(openAsNewest: Boolean = false, focusSearch: Boolean = false) {
    if (app.profile == null) return profiles()
    clearTitleHistory()
    lastTab = ShellTab.Library
    val entryAnchor = placeIdentity()?.let { key ->
        prepareLibraryEntry(app.places, key, openAsNewest = openAsNewest, focusSearch = focusSearch)
    }
    val restoresFocus = !focusSearch && entryAnchor?.focusId != null
    screen(back = { go { home() } }) { page ->
        Shell(page, ShellTab.Library, "Library", restoresFocus = restoresFocus) {
            LibraryScreen(page, focusSearch)
        }
    }
}

private fun TextFieldState.clearSearchText() {
    edit { replace(0, length, "") }
}

@Composable
fun MainActivity.LibraryScreen(page: MainActivity.Page, focusSearch: Boolean = false) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val formFactor = LanternTheme.formFactor
    val tv = formFactor.tv
    val profileId = profile.id
    val identity = placeIdentity()
    identity?.let { app.places.activate(it) }
    val initialCriteria = remember(page.gen) { identity?.let { app.places.catalogue(it) } ?: CatalogueCriteria() }
    var criteria by remember(page.gen) { mutableStateOf(initialCriteria) }
    val searchState = rememberPageFieldState(page.gen, initialCriteria.q)
    val searchFocus = remember(page.gen) { androidx.compose.ui.focus.FocusRequester() }
    val pager = remember(page.gen) { CataloguePager() }
    var cards by remember(page.gen) { mutableStateOf(emptyList<CatalogueCard>()) }
    var total by remember(page.gen) { mutableStateOf(0) }
    var initial by remember(page.gen) { mutableStateOf<LoadState<Unit>>(LoadState.Loading) }
    var appendLoading by remember(page.gen) { mutableStateOf(false) }
    var appendError by remember(page.gen) { mutableStateOf<String?>(null) }
    var canLoadMore by remember(page.gen) { mutableStateOf(false) }
    var loadJob by remember(page.gen) { mutableStateOf<Job?>(null) }
    var appendJob by remember(page.gen) { mutableStateOf<Job?>(null) }
    var sheetOpen by remember(page.gen) { mutableStateOf(false) }
    var facets by remember(page.gen) { mutableStateOf<LoadState<CatalogueFacets>>(LoadState.Loading) }
    val scope = rememberCoroutineScope()
    val savedAnchor = remember(page.gen, focusSearch) { if (focusSearch) null else placeAnchor(LIBRARY_PLACE) }
    val gridState = rememberLazyGridState()

    fun loadFacets() {
        facets = LoadState.Loading
        page.launch {
            try {
                val loaded = call(page, profileId) { api -> api.catalogueFacets(profileId) }
                if (page.live) facets = LoadState.Ready(loaded)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live) facets = LoadState.Failed(messageOf(e))
            }
        }
    }

    fun loadFirst(next: CatalogueCriteria) {
        loadJob?.cancel()
        appendJob?.cancel()
        pager.reset()
        cards = emptyList()
        total = 0
        appendLoading = false
        appendError = null
        canLoadMore = false
        initial = LoadState.Loading
        val request = pager.nextRequest() ?: return
        loadJob = page.launch {
            try {
                val result = call(page, profileId) { api -> api.cataloguePage(profileId, next, request.offset, request.limit) }
                if (!page.live || request.revision != pager.revision) return@launch
                when (val outcome = pager.accept(request, result)) {
                    is CatalogueOutcome.Accepted -> {
                        cards = pager.loaded
                        total = outcome.total
                        canLoadMore = !outcome.exhausted
                        initial = LoadState.Ready(Unit)
                        appendError = null
                    }
                    is CatalogueOutcome.Stale -> return@launch
                    is CatalogueOutcome.Rejected -> {
                        initial = LoadState.Failed(outcome.reason)
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live && request.revision == pager.revision) initial = LoadState.Failed(messageOf(e))
            }
        }
    }

    fun loadNext(force: Boolean = false) {
        if (appendLoading || initial !is LoadState.Ready) return
        if (appendError != null && !force) return
        val request = pager.nextRequest() ?: return
        val current = criteria
        appendLoading = true
        appendError = null
        appendJob = page.launch {
            try {
                val result = call(page, profileId) { api -> api.cataloguePage(profileId, current, request.offset, request.limit) }
                if (!page.live || request.revision != pager.revision) return@launch
                when (val outcome = pager.accept(request, result)) {
                    is CatalogueOutcome.Accepted -> {
                        cards = pager.loaded
                        total = outcome.total
                        canLoadMore = !outcome.exhausted
                        appendError = null
                    }
                    is CatalogueOutcome.Stale -> return@launch
                    is CatalogueOutcome.Rejected -> appendError = outcome.reason
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live && request.revision == pager.revision) appendError = messageOf(e)
            } finally {
                if (page.live && request.revision == pager.revision) appendLoading = false
            }
        }
    }

    var browsed by remember(page.gen) { mutableStateOf(false) }

    fun updateCriteria(next: CatalogueCriteria, scrollTop: Boolean = true) {
        if (next != criteria) {
            browsed = true
            identity?.let { app.places.clearAnchor(it, LIBRARY_PLACE) }
        }
        criteria = next
        identity?.let { app.places.saveCatalogue(it, next) }
        if (scrollTop) scope.launch { gridState.scrollToItem(0) }
        loadFirst(next)
    }

    fun clearAll() {
        searchState.clearSearchText()
        updateCriteria(CatalogueCriteria())
    }

    val revision = dataRevision
    LaunchedEffect(page.gen, revision) {
        loadFirst(criteria)
        loadFacets()
    }
    LaunchedEffect(page.gen) {
        snapshotFlow { searchState.text.toString() }.collectLatest { text ->
            val next = text.trim()
            if (next != criteria.q) {
                delay(SEARCH_DEBOUNCE_MILLIS)
                if (page.live && next != criteria.q) updateCriteria(criteria.copy(q = next))
            }
        }
    }
    val cardIds = remember(cards) { cards.map { it.id } }
    val railFocus = LocalRailFocus.current
    val place = rememberPlace(
        key = page.gen,
        anchor = savedAnchor.takeUnless { browsed },
        scroll = remember(gridState) { gridState.place() },
        ids = cardIds.takeIf { initial is LoadState.Ready },
        headers = BROWSE_HEADERS,
        canLoadMore = canLoadMore && appendError == null,
        loadMore = { loadNext() },
        margin = pager.limit,
        takeFocus = tv && !focusSearch,
        onUnfocused = railFocus,
        save = { savePlaceAnchor(identity, LIBRARY_PLACE, it) },
    )
    LaunchedEffect(gridState, cards.size, canLoadMore, appendLoading, appendError) {
        snapshotFlow { gridState.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: -1 }.collectLatest { last ->
            if (initial is LoadState.Ready && canLoadMore && !appendLoading && appendError == null && last >= BROWSE_HEADERS + cards.size - PREFETCH_DISTANCE) {
                loadNext(force = true)
            }
        }
    }

    BoxWithConstraints(Modifier.fillMaxSize().background(colors.bg)) {
        val columns = posterColumnCount(formFactor, maxWidth)
        Column(Modifier.fillMaxSize()) {
            val cellPad = if (tv) 6.dp else 3.dp
            val gridGap = if (tv) 20.dp - cellPad * 2 else 10.dp
            LazyVerticalGrid(
                columns = GridCells.Fixed(columns),
                state = gridState,
                modifier = Modifier.weight(1f).fillMaxWidth().testTag("library-grid"),
                contentPadding = PaddingValues(horizontal = dimens.gutter, vertical = if (tv) dimens.overscanVertical else 6.dp),
                horizontalArrangement = Arrangement.spacedBy(gridGap),
                verticalArrangement = Arrangement.spacedBy(if (tv) 16.dp else 12.dp),
            ) {
                item(key = "header", span = { GridItemSpan(maxLineSpan) }, contentType = "header") {
                    Column(
                        Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        val shown = if (initial is LoadState.Ready && total > 0) "Showing 1–${cards.size} of $total" else null
                        if (tv) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                LanternText(
                                    "Library",
                                    Modifier.weight(1f).semantics { heading() },
                                    type.headline,
                                    colors.text,
                                    maxLines = 1,
                                )
                                if (shown != null) LanternText(shown, style = type.meta, color = colors.muted, maxLines = 1)
                            }
                        } else if (shown != null) {
                            LanternText(shown, Modifier.testTag("library-count"), style = type.meta, color = colors.muted, maxLines = 1)
                        }
                        LanternTextField(
                            state = searchState,
                            placeholder = "Search titles and descriptions",
                            description = "Search the library",
                            leadingIcon = LanternIcon.Search,
                            trailing = if (searchState.text.isNotEmpty()) {
                                { ClearSearchButton { searchState.clearSearchText() } }
                            } else null,
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                            onSubmit = {
                                val next = searchState.text.toString().trim()
                                if (next != criteria.q) updateCriteria(criteria.copy(q = next))
                            },
                            modifier = Modifier.fillMaxWidth().focusRequester(searchFocus).testTag("library-search"),
                        )
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Row(
                                Modifier.weight(1f).focusScrollRow(rememberScrollState()).padding(vertical = 4.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                for ((kind, label) in listOf(
                                    CatalogueCriteria.KINDS_ALL to "All",
                                    CatalogueCriteria.KIND_MOVIE to "Films",
                                    CatalogueCriteria.KIND_SERIES to "Series",
                                )) {
                                    LanternChip(
                                        label = label,
                                        selected = criteria.kind == kind,
                                        onClick = { if (criteria.kind != kind) updateCriteria(criteria.copy(kind = kind)) },
                                        modifier = Modifier.testTag("library-kind-$kind"),
                                    )
                                }
                            }
                            val count = criteria.secondaryFilterCount()
                            LanternSecondaryButton(
                                label = if (count > 0) "Filters ($count)" else "Filters",
                                onClick = { sheetOpen = true },
                                modifier = Modifier.testTag("filters"),
                            )
                        }
                        val hasChips = criteria.available || criteria.genre.isNotBlank() || criteria.year != null ||
                            criteria.liked || criteria.sourceLibrary.isNotBlank() ||
                            criteria.watched != CatalogueCriteria.WATCHED_ALL || criteria.sort != CatalogueCriteria.SORT_NEWEST
                        if (hasChips) {
                            Box(Modifier.fillMaxWidth().focusScrollRow(rememberScrollState()).padding(vertical = 6.dp)) {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                    if (criteria.available) {
                                        LanternChip("Available", true, { updateCriteria(criteria.copy(available = false)) }, icon = LanternIcon.Close, modifier = Modifier.testTag("filter-chip-available"))
                                    }
                                    if (criteria.watched != CatalogueCriteria.WATCHED_ALL) {
                                        val label = when (criteria.watched) {
                                            CatalogueCriteria.WATCHED_UNWATCHED -> "Unwatched"
                                            CatalogueCriteria.WATCHED_PROGRESS -> "In progress"
                                            else -> "Watched"
                                        }
                                        LanternChip(label, true, { updateCriteria(criteria.copy(watched = CatalogueCriteria.WATCHED_ALL)) }, icon = LanternIcon.Close, modifier = Modifier.testTag("filter-chip-watched"))
                                    }
                                    if (criteria.liked) {
                                        LanternChip("Liked", true, { updateCriteria(criteria.copy(liked = false)) }, icon = LanternIcon.Close, modifier = Modifier.testTag("filter-chip-liked"))
                                    }
                                    if (criteria.genre.isNotBlank()) {
                                        LanternChip("Genre: ${criteria.genre}", true, { updateCriteria(criteria.copy(genre = "")) }, icon = LanternIcon.Close, modifier = Modifier.testTag("filter-chip-genre"))
                                    }
                                    criteria.year?.let { year ->
                                        LanternChip("Year: $year", true, { updateCriteria(criteria.copy(year = null)) }, icon = LanternIcon.Close, modifier = Modifier.testTag("filter-chip-year"))
                                    }
                                    if (criteria.sourceLibrary.isNotBlank()) {
                                        LanternChip("Source: ${criteria.sourceLibrary}", true, { updateCriteria(criteria.copy(sourceLibrary = "")) }, icon = LanternIcon.Close, modifier = Modifier.testTag("filter-chip-source"))
                                    }
                                    if (criteria.sort != CatalogueCriteria.SORT_NEWEST) {
                                        val sortLabel = if (criteria.sort == CatalogueCriteria.SORT_OLDEST) "Oldest first" else "Name A–Z"
                                        LanternChip(sortLabel, true, { updateCriteria(criteria.copy(sort = CatalogueCriteria.SORT_NEWEST)) }, icon = LanternIcon.Close, modifier = Modifier.testTag("filter-chip-sort"))
                                    }
                                }
                            }
                        }
                    }
                }
                if (initial is LoadState.Loading) {
                    item(key = "loading", span = { GridItemSpan(maxLineSpan) }) {
                        Box(Modifier.fillMaxWidth().padding(vertical = 48.dp), contentAlignment = Alignment.Center) {
                            LanternText("Loading the library…", color = colors.muted)
                        }
                    }
                } else if (initial is LoadState.Failed) {
                    item(key = "failed", span = { GridItemSpan(maxLineSpan) }) {
                        val message = (initial as LoadState.Failed).message
                        Column(
                            Modifier.fillMaxWidth().padding(vertical = 32.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            LanternText(message, color = colors.danger, textAlign = TextAlign.Center)
                            LanternSecondaryButton("Retry", { updateCriteria(criteria, scrollTop = false) }, Modifier.testTag("library-retry"))
                        }
                    }
                } else if (cards.isEmpty()) {
                    item(key = "empty", span = { GridItemSpan(maxLineSpan) }) {
                        Column(
                            Modifier.fillMaxWidth().padding(vertical = 40.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            val filtered = criteria.q.isNotBlank() || criteria.kind != CatalogueCriteria.KINDS_ALL ||
                                criteria.secondaryFilterCount() > 0 || criteria.sort != CatalogueCriteria.SORT_NEWEST
                            if (filtered) {
                                LanternText("No titles match.", style = type.title, textAlign = TextAlign.Center)
                                LanternPrimaryButton("Clear filters", { clearAll() }, Modifier.testTag("library-clear-filters"))
                            } else {
                                LanternText("This library has no titles yet.", style = type.title, textAlign = TextAlign.Center)
                                LanternText("Add titles from the web app, or check another profile.", style = type.meta, color = colors.muted, textAlign = TextAlign.Center)
                            }
                        }
                    }
                } else {
                    items(cards, key = { it.id }, contentType = { "poster" }) { card ->
                        Box(Modifier.padding(cellPad)) {
                            PosterCard(
                                titleId = card.id,
                                title = card.name,
                                caption = listOfNotNull(
                                    card.year.takeIf { it > 0 }?.toString(),
                                    if (card.isSeries) "Series" else "Film",
                                ).joinToString(" · "),
                                reference = card.poster.ifBlank { card.backdrop },
                                onClick = { go { details(card.id) } },
                                modifier = place.modifier(card.id),
                                width = null,
                                eyebrow = if (card.isSeries) "SERIES" else "FILM",
                                badge = when {
                                    !card.available -> "Unavailable"
                                    card.requested -> "Requested"
                                    else -> null
                                },
                                progress = card.resumeProgress?.takeIf { it > 0.0 }?.coerceIn(0.0, 1.0)?.toFloat(),
                                titleMaxLines = 2,
                            )
                        }
                    }
                    item(key = "footer", span = { GridItemSpan(maxLineSpan) }) {
                        Column(
                            Modifier.fillMaxWidth().padding(vertical = 12.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            if (appendLoading) {
                                LanternText("Loading more…", style = type.meta, color = colors.muted)
                            } else if (appendError != null) {
                                LanternText(appendError!!, style = type.meta, color = colors.danger, textAlign = TextAlign.Center)
                                LanternSecondaryButton("Retry", { loadNext(force = true) }, Modifier.testTag("library-append-retry"))
                            } else if (canLoadMore) {
                                LanternSecondaryButton("Load more", { loadNext() }, Modifier.testTag("library-load-more"))
                            }
                        }
                    }
                }
            }
        }
    }

    if (sheetOpen) {
        FilterSheet(
            initial = criteria,
            facets = facets,
            onRetryFacets = { loadFacets() },
            onDismiss = { sheetOpen = false },
            onApply = { next ->
                sheetOpen = false
                updateCriteria(next)
            },
        )
    }

    if (focusSearch) {
        LaunchedEffect(page.gen, focusSearch) { runCatching { searchFocus.requestFocus() } }
    }
}

@Composable
private fun ClearSearchButton(onClick: () -> Unit) {
    val colors = LanternTheme.colors
    val source = remember { MutableInteractionSource() }
    Box(
        Modifier
            .size(28.dp)
            .clip(CircleShape)
            .clickable(source, ripple(color = colors.textSecondary), role = Role.Button, onClick = onClick)
            .semantics { contentDescription = "Clear search" }
            .testTag("library-search-clear"),
        contentAlignment = Alignment.Center,
    ) {
        LanternIconImage(LanternIcon.Close, tint = colors.muted, size = 18.dp)
    }
}

@Composable
private fun FilterSheet(
    initial: CatalogueCriteria,
    facets: LoadState<CatalogueFacets>,
    onRetryFacets: () -> Unit,
    onDismiss: () -> Unit,
    onApply: (CatalogueCriteria) -> Unit,
) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    var draft by remember(initial) { mutableStateOf(initial) }
    LanternSheet("Filters", onDismiss = onDismiss) {
        Row(Modifier.fillMaxWidth().focusScrollRow(rememberScrollState()).padding(vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            LanternChip("Available only", draft.available, { draft = draft.copy(available = !draft.available) }, modifier = Modifier.testTag("filter-available"))
            LanternChip("Liked", draft.liked, { draft = draft.copy(liked = !draft.liked) }, modifier = Modifier.testTag("filter-liked"))
        }
        LanternText("Watch status", style = type.meta, color = colors.muted)
        Row(Modifier.fillMaxWidth().focusScrollRow(rememberScrollState()).padding(vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for ((value, label) in listOf(
                CatalogueCriteria.WATCHED_ALL to "All",
                CatalogueCriteria.WATCHED_UNWATCHED to "Unwatched",
                CatalogueCriteria.WATCHED_PROGRESS to "In progress",
                CatalogueCriteria.WATCHED_WATCHED to "Watched",
            )) {
                LanternChip(label, draft.watched == value, { draft = draft.copy(watched = value) }, modifier = Modifier.testTag("filter-watched-$value"))
            }
        }
        when (facets) {
            is LoadState.Loading -> LanternText("Loading filters…", style = type.meta, color = colors.muted)
            is LoadState.Failed -> {
                LanternText(facets.message, style = type.meta, color = colors.danger)
                LanternSecondaryButton("Retry filters", onRetryFacets)
            }
            is LoadState.Ready -> {
                val data = facets.value
                if (data.genres.isNotEmpty()) {
                    LanternText("Genre", style = type.meta, color = colors.muted)
                    Row(Modifier.fillMaxWidth().focusScrollRow(rememberScrollState()).padding(vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        LanternChip("Any", draft.genre.isEmpty(), { draft = draft.copy(genre = "") })
                        for (genre in data.genres) {
                            LanternChip(genre, draft.genre == genre, { draft = draft.copy(genre = genre) }, modifier = Modifier.testTag("filter-genre-$genre"))
                        }
                    }
                }
                if (data.years.isNotEmpty()) {
                    LanternText("Year", style = type.meta, color = colors.muted)
                    Row(Modifier.fillMaxWidth().focusScrollRow(rememberScrollState()).padding(vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        LanternChip("Any", draft.year == null, { draft = draft.copy(year = null) })
                        for (year in data.years.sortedDescending()) {
                            LanternChip(year.toString(), draft.year == year, { draft = draft.copy(year = year) }, modifier = Modifier.testTag("filter-year-$year"))
                        }
                    }
                }
                if (data.libraries.isNotEmpty()) {
                    LanternText("Source library", style = type.meta, color = colors.muted)
                    Row(Modifier.fillMaxWidth().focusScrollRow(rememberScrollState()).padding(vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        LanternChip("Any", draft.sourceLibrary.isEmpty(), { draft = draft.copy(sourceLibrary = "") })
                        for (library in data.libraries) {
                            val label = library.name.ifBlank { library.id } + if (!library.available) " · Offline" else ""
                            LanternChip(
                                label,
                                draft.sourceLibrary == library.id,
                                { draft = draft.copy(sourceLibrary = library.id) },
                                modifier = Modifier.testTag("filter-source-${library.id}"),
                            )
                        }
                    }
                }
            }
        }
        LanternText("Sort", style = type.meta, color = colors.muted)
        Row(Modifier.fillMaxWidth().focusScrollRow(rememberScrollState()).padding(vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for ((value, label) in listOf(
                CatalogueCriteria.SORT_NEWEST to "Newest",
                CatalogueCriteria.SORT_OLDEST to "Oldest",
                CatalogueCriteria.SORT_NAME to "Name",
            )) {
                LanternChip(label, draft.sort == value, { draft = draft.copy(sort = value) }, modifier = Modifier.testTag("filter-sort-$value"))
            }
        }
        LanternPrimaryButton("Apply", { onApply(draft) }, Modifier.fillMaxWidth().testTag("filters-apply"))
        LanternSecondaryButton("Clear", { onApply(draft.withoutSecondaryFilters()) }, Modifier.fillMaxWidth().testTag("filters-clear"))
    }
}
