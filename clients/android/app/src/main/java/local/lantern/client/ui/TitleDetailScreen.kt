package local.lantern.client.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.add
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsTopHeight
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import coil3.compose.AsyncImage
import kotlinx.coroutines.CancellationException
import local.lantern.client.model.Episode
import local.lantern.client.model.MediaVersion
import local.lantern.client.model.MediaVersionList
import local.lantern.client.model.PresentationPerson
import local.lantern.client.model.RelatedTitle
import local.lantern.client.model.SeasonEpisodePresentation
import local.lantern.client.model.SeasonPresentation
import local.lantern.client.model.SeriesReview
import local.lantern.client.model.Title
import local.lantern.client.model.TitlePresentation
import local.lantern.client.model.WatchedRules
import local.lantern.client.model.clock
import local.lantern.client.net.ApiException
import local.lantern.client.playback.PlayerScreen
import local.lantern.client.playback.SessionCheck
import local.lantern.client.ui.components.LanternBadge
import local.lantern.client.ui.components.LanternChip
import local.lantern.client.ui.components.LanternCircularButton
import local.lantern.client.ui.components.LanternIcon
import local.lantern.client.ui.components.LanternIconImage
import local.lantern.client.ui.components.LanternPrimaryButton
import local.lantern.client.ui.components.LanternProgressBar
import local.lantern.client.ui.components.LanternSecondaryButton
import local.lantern.client.ui.components.LanternSheet
import local.lantern.client.ui.components.LanternText
import local.lantern.client.ui.components.LocalArtwork
import local.lantern.client.ui.components.PosterArt
import local.lantern.client.ui.components.PosterCard
import local.lantern.client.ui.theme.LanternTheme
import local.lantern.client.ui.theme.focusScrollLead
import local.lantern.client.ui.theme.focusScrollRow
import local.lantern.client.ui.theme.lanternFocus
import local.lantern.client.ui.theme.verticalFocusOnly
import kotlin.math.roundToInt

private data class SeriesConfirm(val watched: Boolean, val episodeIds: List<String>)

fun MainActivity.details(titleId: String, openEpisodeId: String? = null) {
    if (app.profile == null) return profiles()
    clearTitleHistory()
    openTitleScreen(titleId, openEpisodeId)
}

fun MainActivity.episode(titleId: String, episodeId: String) {
    if (app.profile == null) return profiles()
    if (currentTitlePlace?.titleId != titleId) clearTitleHistory()
    openTitleScreen(titleId, episodeId)
}

fun MainActivity.relatedTitle(titleId: String) {
    if (app.profile == null) return profiles()
    currentTitlePlace?.let { titleBackStack.add(it) }
    openTitleScreen(titleId, null)
}

private fun MainActivity.openTitleScreen(titleId: String, openEpisodeId: String?) {
    currentTitlePlace = MainActivity.TitlePlace(titleId, openEpisodeId)
    placeIdentity()?.let { app.places.activate(it) }
    screen(back = {
        go {
            if (titleBackStack.isNotEmpty()) {
                val previous = titleBackStack.removeAt(titleBackStack.lastIndex)
                openTitleScreen(previous.titleId, previous.episodeId)
            } else {
                currentTitlePlace = null
                returnToTab()
            }
        }
    }) { page ->
        Shell(page, lastTab, "", showChrome = false) {
            TitleDetailScreen(page, titleId, openEpisodeId)
        }
    }
}

private fun MainActivity.returnToTab() {
    when (lastTab) {
        ShellTab.Home -> home()
        ShellTab.Library -> library()
        ShellTab.LiveTv -> channels()
        ShellTab.Saved -> saved()
    }
}

private fun seriesSeasons(title: Title): List<Int> =
    (title.seasons.map { it.number } + title.episodes.map { it.season }).distinct().sortedWith(compareBy({ it == 0 }, { it }))

private fun seasonName(title: Title, number: Int): String =
    title.seasons.firstOrNull { it.number == number }?.name?.takeIf { it.isNotBlank() }
        ?: if (number == 0) "Specials" else "Season $number"

private fun episodeProgress(episode: Episode): Float? {
    if (episode.completed || episode.duration <= 0.0 || episode.position <= 0.0) return null
    return (episode.position / episode.duration).coerceIn(0.0, 1.0).toFloat()
}

private fun episodeRuntime(episode: Episode, reviewed: SeasonEpisodePresentation?): String? = when {
    episode.duration > 0.0 -> "${maxOf(1, (episode.duration / 60.0).roundToInt())} min"
    reviewed?.runtime != null -> "${reviewed.runtime} min"
    else -> null
}

private fun episodeStatus(episode: Episode): String? = when {
    !episode.isPlayable -> "Unavailable"
    episode.completed -> "Watched"
    episode.position > 0.0 -> "Resume at ${clock(episode.position)}"
    else -> null
}

private fun episodeDisplayName(episode: Episode, reviewed: SeasonEpisodePresentation?): String =
    reviewed?.name?.takeIf { it.isNotBlank() } ?: episode.name.ifBlank { "Episode ${episode.number}" }

@Composable
fun MainActivity.TitleDetailScreen(page: MainActivity.Page, titleId: String, openEpisodeId: String? = null) {
    val activity = this
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val tv = LanternTheme.formFactor.tv
    val profileId = profile.id
    val identity = placeIdentity()
    identity?.let { app.places.activate(it) }
    val savedAnchor = remember(page.gen) { identity?.let { app.places.anchor(it, "title:$titleId") } ?: 0 }
    val listState = rememberLazyListState(initialFirstVisibleItemIndex = savedAnchor)
    var titleState by remember(page.gen) { mutableStateOf<LoadState<Title>>(LoadState.Loading) }
    var presentation by remember(page.gen) { mutableStateOf<TitlePresentation?>(null) }
    var filmVersions by remember(page.gen) { mutableStateOf<LoadState<MediaVersionList>?>(null) }
    var seasonPresentation by remember(page.gen) { mutableStateOf<LoadState<SeasonPresentation>?>(null) }
    var selectedSeason by remember(page.gen) { mutableStateOf(identity?.let { app.places.season(it, titleId) }) }
    var synopsisExpanded by remember(page.gen) { mutableStateOf(false) }
    var episodeSheetId by remember(page.gen) { mutableStateOf(openEpisodeId) }
    var versionSheetEpisode by remember(page.gen) { mutableStateOf<Episode?>(null) }
    var versionSheetOpen by remember(page.gen) { mutableStateOf(false) }
    var confirmSeries by remember(page.gen) { mutableStateOf<SeriesConfirm?>(null) }
    var pendingMutation by remember(page.gen) { mutableStateOf<String?>(null) }
    var focusRequested by remember(page.gen) { mutableStateOf(false) }
    val primaryFocus = remember(page.gen) { FocusRequester() }

    fun requestTitle(showLoading: Boolean, onDone: (() -> Unit)? = null) {
        if (showLoading) titleState = LoadState.Loading
        page.launch {
            try {
                val loaded = call(page, profileId) { api -> Title.read(api.obj("titles/${enc(titleId)}", profile = profileId)) }
                if (!page.live) return@launch
                titleState = LoadState.Ready(loaded)
                if (loaded.isSeries) {
                    val available = seriesSeasons(loaded)
                    val remembered = identity?.let { app.places.season(it, loaded.id) }
                    val current = selectedSeason
                    val next = when {
                        remembered != null && remembered in available -> remembered
                        current != null && current in available -> current
                        loaded.playSeason != null && loaded.playSeason in available -> loaded.playSeason
                        else -> available.firstOrNull { it != 0 } ?: available.firstOrNull()
                    }
                    if (next != null) {
                        if (next != selectedSeason) selectedSeason = next
                        identity?.let { app.places.saveSeason(it, loaded.id, next) }
                    }
                }
                if (page.live) onDone?.invoke()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (!page.live) return@launch
                if (showLoading) titleState = LoadState.Failed(messageOf(e)) else page.say(messageOf(e))
                if (page.live) onDone?.invoke()
            }
        }
    }

    fun requestFilmVersions() {
        filmVersions = LoadState.Loading
        page.launch {
            try {
                val list = call(page, profileId) { api ->
                    MediaVersionList.read(api.obj("media-versions/${enc(titleId)}", profile = profileId))
                }
                if (page.live) filmVersions = LoadState.Ready(list)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live) filmVersions = LoadState.Failed(messageOf(e))
            }
        }
    }

    fun requestSeasonPresentation(season: Int) {
        seasonPresentation = LoadState.Loading
        page.launch {
            try {
                val loaded = call(page, profileId) { api -> api.seasonPresentation(titleId, season, profileId) }
                if (page.live && selectedSeason == season) seasonPresentation = LoadState.Ready(loaded)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live && selectedSeason == season) seasonPresentation = LoadState.Failed(messageOf(e))
            }
        }
    }

    fun updateTitle(transform: (Title) -> Title) {
        val current = (titleState as? LoadState.Ready<Title>)?.value ?: return
        titleState = LoadState.Ready(transform(current))
    }

    fun refreshAfterMutation(reloadFilmVersions: Boolean = true, reloadSeries: Boolean = true, onReloaded: (() -> Unit)? = null) {
        val current = (titleState as? LoadState.Ready<Title>)?.value
        requestTitle(false, onReloaded)
        if (reloadFilmVersions && current != null && !current.isSeries) requestFilmVersions()
        if (reloadSeries && current != null && current.isSeries) selectedSeason?.let { requestSeasonPresentation(it) }
        invalidateData()
    }

    fun reloadAfterConflict() {
        pendingMutation = "refresh"
        refreshAfterMutation(onReloaded = { if (page.live && pendingMutation == "refresh") pendingMutation = null })
    }

    fun toggleWatchLater(title: Title) {
        if (pendingMutation != null) return
        val target = !title.inList
        pendingMutation = "watch-later"
        updateTitle { it.copy(inList = target) }
        page.launch {
            try {
                call(page, profileId) { api -> api.setWatchLater(title.id, target, profileId) }
                if (!page.live) return@launch
                page.say(if (target) "Saved to Watch later." else "Removed from Watch later.")
                invalidateData()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live) {
                    updateTitle { it.copy(inList = !target) }
                    page.say(messageOf(e))
                }
            } finally {
                if (page.live) pendingMutation = null
            }
        }
    }

    fun markFilmWatched(title: Title) {
        if (pendingMutation != null) return
        val target = !title.completed
        val token = "watched:${title.id}"
        pendingMutation = token
        updateTitle { it.copy(completed = target) }
        page.launch {
            try {
                call(page, profileId) { api -> api.setWatched(title.id, target, profileId) }
                if (!page.live) return@launch
                page.say(if (target) "Marked watched." else "Marked unwatched.")
                refreshAfterMutation()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (!page.live) return@launch
                updateTitle { it.copy(completed = !target) }
                page.say(messageOf(e))
                if (e is ApiException && e.status == 409) reloadAfterConflict()
            } finally {
                if (page.live && pendingMutation == token) pendingMutation = null
            }
        }
    }

    fun markSeriesWatched(title: Title, watched: Boolean, episodeIds: List<String>) {
        if (pendingMutation != null) return
        val token = "watched-series:${title.id}"
        pendingMutation = token
        page.launch {
            try {
                call(page, profileId) { api ->
                    api.setWatched(title.id, watched, profileId, reviewedEpisodeIds = episodeIds)
                }
                if (!page.live) return@launch
                page.say(if (watched) "Marked series watched." else "Marked series unwatched.")
                refreshAfterMutation()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (!page.live) return@launch
                page.say(messageOf(e))
                if (e is ApiException && e.status == 409) reloadAfterConflict()
            } finally {
                if (page.live && pendingMutation == token) pendingMutation = null
            }
        }
    }

    fun markEpisodeWatched(title: Title, episode: Episode) {
        if (pendingMutation != null) return
        val target = !episode.completed
        val token = "watched-episode:${episode.id}"
        pendingMutation = token
        updateTitle { current ->
            current.copy(episodes = current.episodes.map { if (it.id == episode.id) it.copy(completed = target) else it })
        }
        page.launch {
            try {
                call(page, profileId) { api -> api.setWatched(title.id, target, profileId, episodeId = episode.id) }
                if (!page.live) return@launch
                page.say(if (target) "Marked episode watched." else "Marked episode unwatched.")
                refreshAfterMutation()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (!page.live) return@launch
                updateTitle { current ->
                    current.copy(episodes = current.episodes.map { if (it.id == episode.id) it.copy(completed = !target) else it })
                }
                page.say(messageOf(e))
                if (e is ApiException && e.status == 409) reloadAfterConflict()
            } finally {
                if (page.live && pendingMutation == token) pendingMutation = null
            }
        }
    }

    LaunchedEffect(page.gen) {
        requestTitle(true)
        page.launch {
            try {
                val loaded = call(page, profileId) { api -> api.titlePresentation(titleId, profileId) }
                if (page.live) presentation = loaded
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
            }
        }
    }
    LaunchedEffect(page.gen, listState) {
        snapshotFlow { listState.firstVisibleItemIndex }.collect { index ->
            identity?.let { app.places.saveAnchor(it, "title:$titleId", index) }
        }
    }

    val title = (titleState as? LoadState.Ready<Title>)?.value
    LaunchedEffect(page.gen, title?.id, title?.isSeries) {
        if (title != null && !title.isSeries && filmVersions == null) requestFilmVersions()
    }
    LaunchedEffect(page.gen, title?.id, selectedSeason) {
        if (title?.isSeries == true && selectedSeason != null) requestSeasonPresentation(selectedSeason!!)
    }
    LaunchedEffect(tv, title?.id, title?.isSeries, filmVersions, focusRequested) {
        if (tv && title != null && !focusRequested && (title.isSeries || filmVersions is LoadState.Ready || filmVersions is LoadState.Failed)) {
            focusRequested = true
            runCatching { primaryFocus.requestFocus() }
        }
    }

    BoxWithConstraints(Modifier.fillMaxSize().background(colors.bg)) {
        val heroHeight = maxHeight * (if (tv) 0.5f else 0.48f)
        val heroLead = heroHeight + HERO_ACTION_GAP
        when (val state = titleState) {
            is LoadState.Loading -> Box(Modifier.fillMaxSize()) {
                TitleBackButton(Modifier.align(Alignment.TopStart)) { goBack() }
                LanternText("Loading title…", Modifier.align(Alignment.Center), color = colors.muted)
            }
            is LoadState.Failed -> Box(Modifier.fillMaxSize()) {
                TitleBackButton(Modifier.align(Alignment.TopStart)) { goBack() }
                Column(
                    Modifier.align(Alignment.Center).padding(horizontal = dimens.gutter),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    LanternText(state.message, color = colors.danger, textAlign = TextAlign.Center)
                    LanternPrimaryButton("Retry", { requestTitle(true) }, Modifier.testTag("title-retry"))
                }
            }
            is LoadState.Ready -> {
                val current = state.value
                val seasons = if (current.isSeries) seriesSeasons(current) else emptyList()
                val episodes = current.episodes.filter { it.season == selectedSeason }.sortedBy { it.number }
                val reviewedMap = when (val seasonState = seasonPresentation) {
                    is LoadState.Ready -> seasonState.value.episodes
                        .filter { seasonState.value.state == "ready" }
                        .associateBy { it.episodeId }
                    else -> emptyMap()
                }
                val targetEpisode = if (current.isSeries) current.playEpisodeId?.let { id -> current.episodes.firstOrNull { it.id == id } } else null
                val playable = if (current.isSeries) targetEpisode != null && targetEpisode.isPlayable else current.isPlayable
                val available = if (current.isSeries) current.available else current.isPlayable
                val facts = presentation?.facts
                val synopsis = facts?.overview?.takeIf { it.isNotBlank() } ?: current.overview
                val runtime = facts?.runtime?.let { "$it min" }
                    ?: if (!current.isSeries && current.duration > 0.0) "${maxOf(1, (current.duration / 60.0).roundToInt())} min" else null
                val certification = facts?.certification?.takeIf { it.isNotBlank() } ?: current.ageRating?.let { "$it+" }
                val heroMeta = listOfNotNull(
                    current.year.takeIf { it > 0 }?.toString(),
                    certification,
                    runtime,
                    current.genres.firstOrNull(),
                ).joinToString(" · ")
                val heroRef = listOfNotNull(current.backdrop, facts?.backdrop, current.poster).firstOrNull { it.isNotBlank() }.orEmpty()

                LazyColumn(
                    state = listState,
                    modifier = Modifier.fillMaxSize().testTag("title-detail"),
                    contentPadding = PaddingValues(bottom = 24.dp),
                ) {
                    item(key = "hero") {
                        Box(Modifier.fillMaxWidth().height(heroHeight).background(colors.surface1)) {
                            PosterArt(
                                titleId = current.id,
                                name = "",
                                reference = heroRef,
                                modifier = Modifier.matchParentSize(),
                                eyebrow = null,
                                artWidth = if (tv) 960.dp else 420.dp,
                                cornerRadius = 0.dp,
                            )
                            Box(
                                Modifier
                                    .matchParentSize()
                                    .drawBehind {
                                        drawRect(
                                            if (tv) {
                                                Brush.verticalGradient(
                                                    0.0f to Color.Black.copy(alpha = 0.68f),
                                                    0.24f to Color.Transparent,
                                                    0.56f to Color.Transparent,
                                                    0.82f to colors.bg.copy(alpha = 0.78f),
                                                    1.0f to colors.bg,
                                                )
                                            } else {
                                                Brush.verticalGradient(
                                                    0.0f to Color.Black.copy(alpha = 0.68f),
                                                    0.22f to Color.Transparent,
                                                    0.38f to Color.Transparent,
                                                    0.6f to colors.bg.copy(alpha = 0.66f),
                                                    0.8f to colors.bg.copy(alpha = 0.88f),
                                                    1.0f to colors.bg,
                                                )
                                            },
                                        )
                                        if (tv) {
                                            drawRect(
                                                Brush.horizontalGradient(
                                                    0.0f to colors.bg.copy(alpha = 0.92f),
                                                    0.38f to colors.bg.copy(alpha = 0.74f),
                                                    0.72f to Color.Transparent,
                                                    startX = 0f,
                                                    endX = size.width,
                                                ),
                                            )
                                        }
                                    },
                            )
                            TitleBackButton(Modifier.align(Alignment.TopStart)) { goBack() }
                            Column(
                                Modifier
                                    .align(Alignment.BottomStart)
                                    .fillMaxWidth(if (tv) 0.7f else 1f)
                                    .padding(horizontal = dimens.gutter, vertical = 16.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                    Box(Modifier.size(7.dp).clip(CircleShape).background(if (available) colors.sage else colors.danger))
                                    LanternText(if (available) "Available" else "Unavailable", style = type.meta, color = if (available) colors.sage else colors.danger, maxLines = 1)
                                }
                                LanternText(current.name, style = type.display, maxLines = 2)
                                if (heroMeta.isNotEmpty()) {
                                    LanternText(heroMeta, style = type.meta, color = colors.muted, maxLines = 1)
                                }
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                    LanternBadge(
                                        if (!available) "Unavailable" else current.resolution ?: if (current.isSeries) "Series" else "Available",
                                        color = if (!available) colors.danger else colors.text,
                                    )
                                    if (facts?.tagline?.isNotBlank() == true) {
                                        LanternText(facts.tagline, style = type.meta, color = colors.textSecondary, maxLines = 1)
                                    }
                                }
                            }
                        }
                    }
                    item(key = "actions") {
                        Column(
                            Modifier.padding(horizontal = dimens.gutter, vertical = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            if (current.isSeries) {
                                val label = when {
                                    current.playbackAction == "choose" || targetEpisode == null || !targetEpisode.isPlayable -> "Choose"
                                    current.playbackAction == "resume" || (targetEpisode.position > 0.0 || current.completed) -> "Resume"
                                    else -> "Next"
                                }
                                LanternPrimaryButton(
                                    label = label,
                                    onClick = {
                                        if (pendingMutation != null) return@LanternPrimaryButton
                                        val episode = targetEpisode
                                            ?: episodes.firstOrNull { it.isPlayable }
                                            ?: episodes.firstOrNull()
                                        if (episode != null) episodeSheetId = episode.id
                                        else page.say("No episodes are available for this series yet.")
                                    },
                                    enabled = !available || targetEpisode != null || episodes.isNotEmpty(),
                                    icon = if (label == "Choose") null else LanternIcon.Play,
                                    modifier = Modifier.fillMaxWidth().focusScrollLead(top = heroLead).focusRequester(primaryFocus).testTag("title-primary"),
                                )
                                targetEpisode?.let { episode ->
                                    LanternText(
                                        "S${episode.season} E${episode.number} · ${episodeDisplayName(episode, reviewedMap[episode.id])}",
                                        style = type.meta,
                                        color = colors.muted,
                                        maxLines = 1,
                                    )
                                }
                                if (!current.available) {
                                    LanternText("This series is not available for this profile right now.", style = type.meta, color = colors.muted)
                                }
                            } else {
                                when (val versionsState = filmVersions) {
                                    null, is LoadState.Loading -> LanternPrimaryButton(
                                        label = "Loading versions…",
                                        onClick = {},
                                        enabled = false,
                                        modifier = Modifier.fillMaxWidth().testTag("title-primary"),
                                    )
                                    is LoadState.Failed -> Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        LanternText(versionsState.message, style = type.meta, color = colors.danger)
                                        LanternSecondaryButton("Retry versions", { requestFilmVersions() }, Modifier.testTag("title-versions-retry"))
                                    }
                                    is LoadState.Ready -> {
                                        val list = versionsState.value
                                        val chosen = list.preferred()
                                        if (!current.isPlayable || list.versions.isEmpty() || chosen == null) {
                                            LanternText(
                                                if (!current.isPlayable) "No playable file is available for this film right now. It may be missing, unreadable or not acquired yet."
                                                else "No playable version is available for this film right now.",
                                                style = type.body,
                                                color = colors.textSecondary,
                                            )
                                        } else {
                                            if (list.selectionUnavailable) {
                                                LanternText(
                                                    "The version you last watched is no longer available. Lantern will play the default version.",
                                                    style = type.meta,
                                                    color = colors.muted,
                                                )
                                            }
                                            val resume = chosen.resumePoint()
                                            if (resume > 0.0) {
                                                LanternPrimaryButton(
                                                    label = "Resume at ${clock(resume)}",
                                                    onClick = {
                                                        if (pendingMutation == null) {
                                                            activity.go { PlayerScreen.vod(activity, current, null, chosen, resume, list) }
                                                        }
                                                    },
                                                    icon = LanternIcon.Play,
                                                    modifier = Modifier.fillMaxWidth().focusScrollLead(top = heroLead).focusRequester(primaryFocus).testTag("title-primary"),
                                                )
                                                LanternSecondaryButton(
                                                    "Play from the beginning",
                                                    { if (pendingMutation == null) activity.go { PlayerScreen.vod(activity, current, null, chosen, 0.0, list) } },
                                                    Modifier.testTag("title-restart"),
                                                )
                                            } else {
                                                LanternPrimaryButton(
                                                    label = "Play",
                                                    onClick = {
                                                        if (pendingMutation == null) {
                                                            activity.go { PlayerScreen.vod(activity, current, null, chosen, 0.0, list) }
                                                        }
                                                    },
                                                    icon = LanternIcon.Play,
                                                    modifier = Modifier.fillMaxWidth().focusScrollLead(top = heroLead).focusRequester(primaryFocus).testTag("title-primary"),
                                                )
                                            }
                                            LanternText(chosen.summary(), style = type.meta, color = colors.muted)
                                            if (chosen.isRange) {
                                                LanternText("This version plays from a reviewed range of a combined file, in Auto only.", style = type.meta, color = colors.muted)
                                            }
                                            if (chosen.isParts) {
                                                LanternText(SessionCheck.PARTS_MODE_REASON, style = type.meta, color = colors.muted)
                                            }
                                        }
                                    }
                                }
                            }
                            Row(
                                Modifier.fillMaxWidth().focusScrollRow(rememberScrollState()).padding(vertical = 6.dp),
                                horizontalArrangement = Arrangement.spacedBy(18.dp),
                                verticalAlignment = Alignment.Top,
                            ) {
                                CircleAction("Watch later") {
                                    LanternCircularButton(
                                        icon = LanternIcon.Bookmark,
                                        description = if (current.inList) "Remove from Watch later" else "Watch later",
                                        onClick = { toggleWatchLater(current) },
                                        enabled = pendingMutation == null,
                                        active = current.inList,
                                        modifier = Modifier.testTag("save-title"),
                                    )
                                }
                                CircleAction(if (current.isSeries) "Watched" else "Watched") {
                                    LanternCircularButton(
                                        icon = LanternIcon.Check,
                                        description = if (current.isSeries) {
                                            if (current.completed) "Mark series unwatched" else "Mark series watched"
                                        } else {
                                            if (current.completed) "Mark unwatched" else "Mark watched"
                                        },
                                        onClick = {
                                            if (pendingMutation != null) return@LanternCircularButton
                                            if (current.isSeries) {
                                                when (val review = WatchedRules.seriesReview(current)) {
                                                    is SeriesReview.Blocked -> page.say(review.message)
                                                    is SeriesReview.Ready -> confirmSeries = SeriesConfirm(!current.completed, review.episodeIds)
                                                }
                                            } else {
                                                markFilmWatched(current)
                                            }
                                        },
                                        enabled = pendingMutation == null,
                                        active = current.completed,
                                        activeTint = colors.sage,
                                        modifier = Modifier.testTag("mark-watched"),
                                    )
                                }
                                val versionCount = when (val versions = filmVersions) {
                                    is LoadState.Ready -> versions.value.versions.size
                                    else -> 0
                                }
                                if (current.isSeries || filmVersions is LoadState.Ready) {
                                    CircleAction("Choose version") {
                                        LanternCircularButton(
                                            icon = LanternIcon.More,
                                            description = if (versionCount > 1) "Versions ($versionCount)" else "Versions",
                                            onClick = {
                                                val episode = if (current.isSeries) {
                                                    targetEpisode ?: episodes.firstOrNull { it.isPlayable } ?: episodes.firstOrNull()
                                                } else null
                                                if (current.isSeries && episode == null) {
                                                    page.say("Choose an episode to see its versions.")
                                                } else {
                                                    versionSheetEpisode = episode
                                                    versionSheetOpen = true
                                                }
                                            },
                                            modifier = Modifier.testTag("title-versions"),
                                        )
                                    }
                                }
                            }
                        }
                    }
                    if (synopsis.isNotBlank()) {
                        item(key = "synopsis") {
                            Column(
                                Modifier.padding(horizontal = dimens.gutter, vertical = 4.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                LanternText(synopsis, style = type.body, color = colors.textSecondary, maxLines = if (synopsisExpanded) Int.MAX_VALUE else 4)
                                if (synopsis.length > 180) {
                                    LanternChip(if (synopsisExpanded) "Less" else "More", selected = false, onClick = { synopsisExpanded = !synopsisExpanded })
                                }
                            }
                        }
                    }
                    val detailFacts = buildList {
                        val genres = facts?.genres?.takeIf { it.isNotEmpty() } ?: current.genres
                        if (genres.isNotEmpty()) add("Genres: ${genres.joinToString(", ")}")
                        facts?.studios?.takeIf { it.isNotEmpty() }?.let { add("Studios: ${it.joinToString(", ")}") }
                        facts?.languages?.takeIf { it.isNotEmpty() }?.let { add("Languages: ${it.joinToString(", ")}") }
                        facts?.certification?.takeIf { it.isNotBlank() }?.let { add("Certification: $it") }
                    }
                    if (detailFacts.isNotEmpty()) {
                        item(key = "facts") {
                            Column(
                                Modifier.padding(horizontal = dimens.gutter, vertical = 8.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                LanternText("Details", Modifier.semantics { heading() }, type.title)
                                for (line in detailFacts) LanternText(line, style = type.meta, color = colors.muted)
                            }
                        }
                    }
                    if (current.isSeries) {
                        item(key = "season-header") {
                            Column(
                                Modifier.padding(horizontal = dimens.gutter, vertical = 8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                LanternText("Episodes", Modifier.semantics { heading() }, type.title)
                                if (seasons.isEmpty()) {
                                    LanternText("No seasons are known for this series yet.", style = type.meta, color = colors.muted)
                                } else {
                                    Row(
                                        Modifier.fillMaxWidth().focusScrollRow(rememberScrollState()).padding(vertical = 4.dp),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        for (season in seasons) {
                                            LanternChip(
                                                label = seasonName(current, season),
                                                selected = selectedSeason == season,
                                                onClick = {
                                                    if (selectedSeason != season) {
                                                        selectedSeason = season
                                                        identity?.let { app.places.saveSeason(it, current.id, season) }
                                                        seasonPresentation = null
                                                    }
                                                },
                                                modifier = Modifier.testTag("season-$season"),
                                            )
                                        }
                                    }
                                }
                            }
                        }
                        val seasonEntry = current.seasons.firstOrNull { it.number == selectedSeason }
                        if (seasonEntry != null && !seasonEntry.loaded && episodes.isEmpty()) {
                            item(key = "season-unloaded") {
                                Column(
                                    Modifier.padding(horizontal = dimens.gutter, vertical = 8.dp),
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    LanternText("The episode list for this season is not loaded on the server yet.", style = type.meta, color = colors.muted)
                                    LanternSecondaryButton(
                                        "Retry",
                                        {
                                            requestTitle(false)
                                            selectedSeason?.let { requestSeasonPresentation(it) }
                                        },
                                        Modifier.testTag("season-retry"),
                                    )
                                }
                            }
                        } else if (selectedSeason != null && episodes.isEmpty()) {
                            item(key = "season-empty") {
                                LanternText(
                                    "No episodes of this season are in your library yet.",
                                    Modifier.padding(horizontal = dimens.gutter, vertical = 8.dp),
                                    type.meta,
                                    colors.muted,
                                )
                            }
                        }
                        if (seasonPresentation is LoadState.Loading && episodes.isNotEmpty()) {
                            item(key = "season-loading") {
                                LanternText("Loading episode details…", Modifier.padding(horizontal = dimens.gutter, vertical = 4.dp), type.meta, colors.muted)
                            }
                        }
                        if (seasonPresentation is LoadState.Failed && episodes.isNotEmpty()) {
                            item(key = "season-details-failed") {
                                Column(
                                    Modifier.padding(horizontal = dimens.gutter, vertical = 4.dp),
                                    verticalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    LanternText("Episode details and stills are unavailable right now.", style = type.meta, color = colors.muted)
                                    LanternSecondaryButton("Retry episode details", { selectedSeason?.let { requestSeasonPresentation(it) } })
                                }
                            }
                        }
                        items(episodes, key = { "episode:${it.id}" }, contentType = { "episode" }) { episode ->
                            EpisodeRow(
                                title = current,
                                episode = episode,
                                reviewed = reviewedMap[episode.id],
                                next = episode.id == current.playEpisodeId,
                                modifier = Modifier.padding(horizontal = dimens.gutter, vertical = 6.dp),
                                onClick = { episodeSheetId = episode.id },
                            )
                        }
                    }
                    val people = presentation?.cast.orEmpty() + presentation?.crew.orEmpty()
                    if (people.isNotEmpty()) {
                        item(key = "cast") {
                            Column(
                                Modifier.padding(horizontal = dimens.gutter, vertical = 8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                LanternText("Cast & crew", Modifier.semantics { heading() }, type.title)
                                Row(
                                    Modifier.fillMaxWidth().focusScrollRow(rememberScrollState()).padding(vertical = 6.dp),
                                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                                ) {
                                    for (person in people.take(20)) PersonPortrait(person)
                                }
                            }
                        }
                    }
                    val related = presentation?.related.orEmpty().filter { it.titleId.isNotBlank() }
                    if (related.isNotEmpty()) {
                        item(key = "related") {
                            Column(
                                Modifier.padding(vertical = 8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                LanternText(
                                    "Related",
                                    Modifier.padding(horizontal = dimens.gutter).semantics { heading() },
                                    type.title,
                                )
                                LazyRow(
                                    contentPadding = PaddingValues(horizontal = dimens.gutter + 6.dp, vertical = 8.dp),
                                    horizontalArrangement = Arrangement.spacedBy(dimens.railGap),
                                ) {
                                    items(related, key = { it.titleId }) { item ->
                                        RelatedCard(item) { activity.go { activity.relatedTitle(item.titleId) } }
                                    }
                                }
                            }
                        }
                    }
                    item(key = "bottom-space") {
                        Spacer(Modifier.navigationBarsPadding().height(24.dp))
                    }
                }

                val currentEpisode = episodeSheetId?.let { id -> current.episodes.firstOrNull { it.id == id } }
                if (currentEpisode != null) {
                    EpisodeSheet(
                        activity = activity,
                        page = page,
                        title = current,
                        episode = currentEpisode,
                        reviewed = reviewedMap[currentEpisode.id],
                        notice = page.notice,
                        mutationPending = pendingMutation != null,
                        onDismiss = { episodeSheetId = null },
                        onToggleWatched = { markEpisodeWatched(current, currentEpisode) },
                        onPlay = { version, list, start ->
                            episodeSheetId = null
                            activity.go { PlayerScreen.vod(activity, current, currentEpisode, version, start, list) }
                        },
                    )
                }
                if (versionSheetOpen) {
                    VersionSheet(
                        activity = activity,
                        page = page,
                        title = current,
                        episode = versionSheetEpisode,
                        notice = page.notice,
                        onDismiss = { versionSheetOpen = false },
                        onSelect = { version, list, start ->
                            versionSheetOpen = false
                            val episode = versionSheetEpisode
                            activity.go { PlayerScreen.vod(activity, current, episode, version, start, list) }
                        },
                    )
                }
                confirmSeries?.let { confirm ->
                    AlertDialog(
                        onDismissRequest = { confirmSeries = null },
                        modifier = Modifier.testTag("series-watched-dialog"),
                        containerColor = colors.surface1,
                        textContentColor = colors.text,
                        titleContentColor = colors.text,
                        title = {
                            LanternText(
                                if (confirm.watched) "Mark this series watched?" else "Mark this series unwatched?",
                                style = type.title,
                            )
                        },
                        text = {
                            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                LanternText(
                                    "This updates all ${confirm.episodeIds.size} known ${if (confirm.episodeIds.size == 1) "episode" else "episodes"} for your profile." +
                                        if (confirm.watched) "" else " Marking unwatched resets their resume progress.",
                                    style = type.body,
                                    color = colors.textSecondary,
                                )
                            }
                        },
                        confirmButton = {
                            LanternPrimaryButton(
                                if (confirm.watched) "Mark watched" else "Mark unwatched",
                                {
                                    val chosen = confirm
                                    confirmSeries = null
                                    markSeriesWatched(current, chosen.watched, chosen.episodeIds)
                                },
                                Modifier.testTag("series-watched-confirm"),
                            )
                        },
                        dismissButton = {
                            LanternSecondaryButton("Cancel", { confirmSeries = null }, Modifier.testTag("series-watched-cancel"))
                        },
                    )
                }
            }
        }
        if (!tv) {
            Box(
                Modifier
                    .fillMaxWidth()
                    .windowInsetsTopHeight(WindowInsets.statusBars.add(WindowInsets(top = 20.dp)))
                    .background(
                        Brush.verticalGradient(
                            0.0f to colors.bg.copy(alpha = 0.88f),
                            0.55f to colors.bg.copy(alpha = 0.7f),
                            1.0f to Color.Transparent,
                        ),
                    ),
            )
        }
    }
}

@Composable
private fun TitleBackButton(modifier: Modifier = Modifier, onClick: () -> Unit) {
    Box(
        modifier
            .statusBarsPadding()
            .padding(start = LanternTheme.dimens.gutter, top = 10.dp)
            .verticalFocusOnly(),
    ) {
        LanternCircularButton(
            icon = LanternIcon.Back,
            description = "Back",
            onClick = onClick,
            modifier = Modifier.testTag("title-back"),
        )
    }
}

private val HERO_ACTION_GAP = 12.dp

@Composable
private fun CircleAction(label: String, content: @Composable () -> Unit) {
    val colors = LanternTheme.colors
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier.widthIn(min = 96.dp),
    ) {
        content()
        LanternText(label, style = LanternTheme.type.meta, color = colors.muted, maxLines = 1, textAlign = TextAlign.Center)
    }
}

@Composable
private fun EpisodeRow(
    title: Title,
    episode: Episode,
    reviewed: SeasonEpisodePresentation?,
    next: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val source = remember { MutableInteractionSource() }
    val shape = RoundedCornerShape(dimens.cardRadius)
    val tv = LanternTheme.formFactor.tv
    val playable = episode.isPlayable
    val name = episodeDisplayName(episode, reviewed)
    val runtime = episodeRuntime(episode, reviewed)
    val status = episodeStatus(episode)
    val meta = listOfNotNull(runtime, status).joinToString(" · ")
    val cardModifier = modifier
        .fillMaxWidth()
        .lanternFocus(source, dimens.cardRadius, focusedScale = 1f)
        .clip(shape)
        .background(colors.surface2)
        .then(if (next && !tv) Modifier.border(2.dp, colors.amber, shape) else Modifier)
        .clickable(source, ripple(color = Color.White), role = Role.Button, onClick = onClick)
        .testTag("episode-${episode.id}")
        .padding(8.dp)
    Row(
        cardModifier,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier
                .width(if (tv) 168.dp else 120.dp)
                .aspectRatio(16f / 9f)
                .alpha(if (playable) 1f else 0.55f),
        ) {
            val still = reviewed?.still.orEmpty()
            PosterArt(
                titleId = "${title.id}:${episode.id}",
                name = "E${episode.number}",
                reference = still,
                modifier = Modifier.matchParentSize(),
                eyebrow = null,
                artWidth = if (tv) 168.dp else 120.dp,
            )
            Box(Modifier.matchParentSize().clip(RoundedCornerShape(dimens.cardRadius))) {
                if (!playable) LanternBadge("Unavailable", Modifier.align(Alignment.TopStart).padding(6.dp), colors.danger)
                if (episode.completed) {
                    LanternIconImage(LanternIcon.Check, Modifier.align(Alignment.TopEnd).padding(6.dp), colors.sage, 18.dp)
                }
                if (next && tv) LanternBadge("Next", Modifier.align(Alignment.BottomEnd).padding(6.dp), colors.amber)
                episodeProgress(episode)?.let { LanternProgressBar(it, Modifier.align(Alignment.BottomStart)) }
            }
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            LanternText("S${episode.season} E${episode.number} · $name", style = type.cardTitle, maxLines = 2)
            if (meta.isNotEmpty()) {
                LanternText(meta, style = type.meta, color = if (!playable) colors.danger else colors.muted, maxLines = 1)
            }
            reviewed?.overview?.takeIf { it.isNotBlank() }?.let {
                LanternText(it, style = type.meta, color = colors.textSecondary, maxLines = 2)
            }
        }
    }
}

@Composable
private fun PersonPortrait(person: PresentationPerson) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val scope = LocalArtwork.current
    val size = 64.dp
    val widthPx = with(LocalDensity.current) { size.roundToPx() }
    val target = remember(scope, person.image, widthPx) {
        if (person.image.isBlank()) null else scope?.images?.target(person.image, scope.profileId, widthPx)
    }
    Column(
        Modifier.width(88.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Box(
            Modifier.size(size).clip(CircleShape).background(colors.surface3),
            contentAlignment = Alignment.Center,
        ) {
            LanternText(person.initials(), style = type.title, color = colors.textSecondary, maxLines = 1)
            if (target != null) {
                AsyncImage(
                    model = target,
                    contentDescription = null,
                    imageLoader = scope!!.images.loader,
                    modifier = Modifier.fillMaxSize().clip(CircleShape),
                    contentScale = ContentScale.Crop,
                )
            }
        }
        LanternText(person.name, style = type.meta, color = colors.text, maxLines = 2, textAlign = TextAlign.Center)
        if (person.role.isNotBlank()) {
            LanternText(person.role, style = type.meta, color = colors.muted, maxLines = 1, textAlign = TextAlign.Center)
        }
    }
}

@Composable
private fun RelatedCard(item: RelatedTitle, onClick: () -> Unit) {
    PosterCard(
        titleId = item.titleId,
        title = item.name,
        caption = listOfNotNull(
            item.year.takeIf { it > 0 }?.toString(),
            if (item.kind == "series") "Series" else "Film",
        ).joinToString(" · "),
        reference = item.poster.ifBlank { item.backdrop },
        onClick = onClick,
        eyebrow = if (item.kind == "series") "SERIES" else "FILM",
        badge = if (item.library == "none") "Requested" else null,
    )
}

@Composable
private fun VersionRow(version: MediaVersion, onPlay: () -> Unit) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val source = remember { MutableInteractionSource() }
    val shape = RoundedCornerShape(dimens.cardRadius)
    val start = version.resumePoint()
    Column(
        Modifier
            .fillMaxWidth()
            .lanternFocus(source, dimens.cardRadius, focusedScale = 1f)
            .clip(shape)
            .background(colors.surface2)
            .clickable(source, ripple(color = Color.White), role = Role.Button, onClick = onPlay)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            LanternText(version.summary(), Modifier.weight(1f), type.cardTitle, colors.text, maxLines = 2)
            if (version.selected) LanternText("Last watched", style = type.meta, color = colors.sage, maxLines = 1)
        }
        LanternText(if (start > 0.0) "Resume at ${clock(start)}" else "Start", style = type.meta, color = colors.muted)
        version.note?.takeIf { it.isNotBlank() }?.let { LanternText(it, style = type.meta, color = colors.muted) }
        if (version.isRange) {
            LanternText("This episode plays from a reviewed range of a combined file, in Auto only.", style = type.meta, color = colors.muted)
        }
        if (version.isParts) {
            LanternText(SessionCheck.PARTS_MODE_REASON, style = type.meta, color = colors.muted)
        }
    }
}

@Composable
private fun VersionSheet(
    activity: MainActivity,
    page: MainActivity.Page,
    title: Title,
    episode: Episode?,
    notice: String,
    onDismiss: () -> Unit,
    onSelect: (MediaVersion, MediaVersionList, Double) -> Unit,
) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val profileId = activity.profile.id
    var state by remember(page.gen, title.id, episode?.id) { mutableStateOf<LoadState<MediaVersionList>>(LoadState.Loading) }
    fun load() {
        state = LoadState.Loading
        page.launch {
            try {
                val path = "media-versions/${enc(title.id)}" + (episode?.let { "?episode=${enc(it.id)}" } ?: "")
                val list = activity.call(page, profileId) { api -> MediaVersionList.read(api.obj(path, profile = profileId)) }
                if (page.live) state = LoadState.Ready(list)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live) state = LoadState.Failed(activity.messageOf(e))
            }
        }
    }
    LaunchedEffect(page.gen, title.id, episode?.id) { load() }
    val sheetTitle = if (episode != null) "Versions · S${episode.season} E${episode.number} · ${episode.name}" else "Versions"
    LanternSheet(sheetTitle, onDismiss = onDismiss) {
        if (notice.isNotBlank()) LanternText(notice, style = type.meta, color = colors.amber, maxLines = 3)
        when (val current = state) {
            is LoadState.Loading -> LanternText("Loading versions…", style = type.meta, color = colors.muted)
            is LoadState.Failed -> {
                LanternText(current.message, style = type.meta, color = colors.danger)
                LanternSecondaryButton("Retry", { load() }, Modifier.testTag("versions-retry"))
            }
            is LoadState.Ready -> {
                val list = current.value
                if (list.selectionUnavailable) {
                    LanternText("The version you last watched is no longer available. Lantern will play the default version.", style = type.meta, color = colors.muted)
                }
                if (list.versions.isEmpty()) {
                    LanternText("No playable version is available right now.", style = type.body, color = colors.textSecondary)
                } else {
                    for (version in list.versions) {
                        VersionRow(version) { onSelect(version, list, version.resumePoint()) }
                    }
                }
            }
        }
    }
}

@Composable
private fun EpisodeSheet(
    activity: MainActivity,
    page: MainActivity.Page,
    title: Title,
    episode: Episode,
    reviewed: SeasonEpisodePresentation?,
    notice: String,
    mutationPending: Boolean,
    onDismiss: () -> Unit,
    onToggleWatched: () -> Unit,
    onPlay: (MediaVersion, MediaVersionList, Double) -> Unit,
) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val profileId = activity.profile.id
    val name = episodeDisplayName(episode, reviewed)
    var state by remember(page.gen, title.id, episode.id) { mutableStateOf<LoadState<MediaVersionList>>(LoadState.Loading) }
    fun load() {
        state = LoadState.Loading
        page.launch {
            try {
                val path = "media-versions/${enc(title.id)}?episode=${enc(episode.id)}"
                val list = activity.call(page, profileId) { api -> MediaVersionList.read(api.obj(path, profile = profileId)) }
                if (page.live) state = LoadState.Ready(list)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live) state = LoadState.Failed(activity.messageOf(e))
            }
        }
    }
    LaunchedEffect(page.gen, title.id, episode.id) {
        if (episode.isPlayable) load()
    }
    LanternSheet("S${episode.season} E${episode.number} · $name", onDismiss = onDismiss) {
        if (notice.isNotBlank()) LanternText(notice, style = type.meta, color = colors.amber, maxLines = 3)
        if (!episode.isPlayable) {
            LanternText(
                "This episode has no playable file right now. Lantern does not skip to another episode automatically.",
                style = type.body,
                color = colors.textSecondary,
            )
        } else {
            when (val current = state) {
                is LoadState.Loading -> LanternText("Loading versions…", style = type.meta, color = colors.muted)
                is LoadState.Failed -> {
                    LanternText(current.message, style = type.meta, color = colors.danger)
                    LanternSecondaryButton("Retry", { load() }, Modifier.testTag("episode-retry"))
                }
                is LoadState.Ready -> {
                    val list = current.value
                    if (list.selectionUnavailable) {
                        LanternText("The version you last watched is no longer available. Lantern will play the default version.", style = type.meta, color = colors.muted)
                    }
                    val chosen = list.preferred()
                    if (list.versions.isEmpty() || chosen == null) {
                        LanternText("This episode has no playable file right now. Lantern does not skip to another episode automatically.", style = type.body, color = colors.textSecondary)
                    } else {
                        val resume = chosen.resumePoint()
                        if (resume > 0.0) {
                            LanternPrimaryButton(
                                label = "Resume at ${clock(resume)}",
                                onClick = { onPlay(chosen, list, resume) },
                                icon = LanternIcon.Play,
                                enabled = !mutationPending,
                                modifier = Modifier.fillMaxWidth().testTag("episode-primary"),
                            )
                            LanternSecondaryButton(
                                "Play from the beginning",
                                { onPlay(chosen, list, 0.0) },
                                Modifier.testTag("episode-restart"),
                                enabled = !mutationPending,
                            )
                        } else {
                            LanternPrimaryButton(
                                label = "Play",
                                onClick = { onPlay(chosen, list, 0.0) },
                                icon = LanternIcon.Play,
                                enabled = !mutationPending,
                                modifier = Modifier.fillMaxWidth().testTag("episode-primary"),
                            )
                        }
                        LanternText(chosen.summary(), style = type.meta, color = colors.muted)
                        if (chosen.isRange) {
                            LanternText("This episode plays from a reviewed range of a combined file, in Auto only.", style = type.meta, color = colors.muted)
                        }
                        if (chosen.isParts) {
                            LanternText(SessionCheck.PARTS_MODE_REASON, style = type.meta, color = colors.muted)
                        }
                        LanternText("Versions", style = type.meta, color = colors.muted)
                        for (version in list.versions) {
                            VersionRow(version) { onPlay(version, list, version.resumePoint()) }
                        }
                    }
                }
            }
        }
        LanternSecondaryButton(
            if (episode.completed) "Mark unwatched" else "Mark watched",
            onToggleWatched,
            Modifier.fillMaxWidth().testTag("episode-watched"),
            enabled = !mutationPending,
        )
    }
}
