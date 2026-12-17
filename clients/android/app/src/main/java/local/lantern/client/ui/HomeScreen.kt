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
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.TextAutoSize
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ripple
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
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import local.lantern.client.model.Feed
import local.lantern.client.model.MediaVersionList
import local.lantern.client.model.Recording
import local.lantern.client.model.Title
import local.lantern.client.model.clock
import local.lantern.client.playback.PlayerScreen
import local.lantern.client.ui.components.LandscapeCard
import local.lantern.client.ui.components.LanternChip
import local.lantern.client.ui.components.LanternCircularButton
import local.lantern.client.ui.components.LanternIcon
import local.lantern.client.ui.components.LanternPrimaryButton
import local.lantern.client.ui.components.LanternProgressBar
import local.lantern.client.ui.components.LanternSecondaryButton
import local.lantern.client.ui.components.LanternText
import local.lantern.client.ui.components.PosterArt
import local.lantern.client.ui.components.PosterCard
import local.lantern.client.ui.theme.LanternTheme
import kotlin.math.roundToInt

internal sealed interface LoadState<out T> {
    data object Loading : LoadState<Nothing>
    data class Ready<T>(val value: T) : LoadState<T>
    data class Failed(val message: String) : LoadState<Nothing>
}

private const val PREVIEW_DEBOUNCE_MILLIS = 250L
private const val TV_TITLE_SHRINK = 0.6f

internal fun remainingLabel(position: Double, duration: Double): String? {
    if (duration <= 0.0) return null
    val left = (duration - position).coerceAtLeast(0.0)
    if (left <= 0.0) return null
    val minutes = maxOf(1, (left / 60.0).roundToInt())
    return "$minutes min left"
}

internal fun titleRemaining(t: Title): String? {
    if (t.duration > 0.0) {
        val position = when {
            t.position > 0.0 -> t.position
            t.progress > 0.0 && t.progress < 1.0 -> t.duration * t.progress
            else -> 0.0
        }
        if (position > 0.0) return remainingLabel(position, t.duration)
    }
    return null
}

internal fun titleProgress(t: Title): Float? {
    if (t.completed) return null
    val raw = when {
        t.progress > 0.0 -> t.progress
        t.duration > 0.0 && t.position > 0.0 -> t.position / t.duration
        else -> 0.0
    }
    return if (raw > 0.0) raw.coerceIn(0.0, 1.0).toFloat() else null
}

internal fun episodeLabel(t: Title): String? {
    val id = t.playEpisodeId ?: return null
    val episode = t.episodes.firstOrNull { it.id == id } ?: return null
    return "S${episode.season} E${episode.number} · ${episode.name}"
}

internal fun titleYearKind(t: Title): String = listOfNotNull(
    t.year.takeIf { it > 0 }?.toString(),
    if (t.isSeries) "Series" else "Film",
).joinToString(" · ")

internal fun titleMeta(t: Title): String = listOfNotNull(
    t.year.takeIf { it > 0 }?.toString(),
    t.ageRating?.let { "$it+" },
    if (!t.isSeries && t.duration > 0.0) "${maxOf(1, (t.duration / 60.0).roundToInt())} min" else null,
    t.genres.firstOrNull(),
    t.resolution,
).joinToString(" · ")

internal fun recordingProgress(r: Recording): Float? {
    if (r.duration <= 0.0 || r.completed) return null
    val fraction = if (r.position > 0.0) r.position / r.duration else 0.0
    return if (fraction > 0.0) fraction.coerceIn(0.0, 1.0).toFloat() else null
}

private fun Feed.mapTitles(transform: (Title) -> Title): Feed = copy(
    featured = featured?.let(transform),
    continuing = continuing.map(transform),
    nextUp = nextUp.map(transform),
    ready = ready.map(transform),
    recommended = recommended.map(transform),
    family = family.map(transform),
    recent = recent.map(transform),
    watchLater = watchLater?.map(transform),
)

private fun pickHero(feed: Feed?): Title? {
    if (feed == null) return null
    return feed.featured
        ?: feed.continuing.firstOrNull()
        ?: feed.nextUp.firstOrNull()
        ?: feed.recent.firstOrNull { it.available }
}

internal suspend fun MainActivity.quickPlayTarget(page: MainActivity.Page, title: Title) {
    val profileId = profile.id
    val episode = if (title.isSeries) {
        title.playEpisodeId?.let { id -> title.episodes.firstOrNull { it.id == id } }
    } else null
    val playable = if (title.isSeries) episode != null && episode.isPlayable else title.isPlayable
    if (title.playbackAction == "choose" || !title.available || !playable) {
        details(title.id)
        return
    }
    val path = "media-versions/${enc(title.id)}" + (episode?.let { "?episode=${enc(it.id)}" } ?: "")
    val list = call(page, profileId) { api -> MediaVersionList.read(api.obj(path, profile = profileId)) }
    if (list.selectionUnavailable || list.versions.isEmpty()) {
        details(title.id)
        return
    }
    val chosen = list.preferred() ?: run {
        details(title.id)
        return
    }
    PlayerScreen.vod(this, title, episode, chosen, chosen.resumePoint(), list)
}

@Composable
fun MainActivity.HomeScreen(page: MainActivity.Page) {
    val profileId = profile.id
    val configured = app.bootstrap?.recordingsConfigured == true
    var feed by remember(page.gen) { mutableStateOf(LoadState.Loading as LoadState<Feed>) }
    var recordings by remember(page.gen) { mutableStateOf<List<Recording>>(emptyList()) }
    var watchLaterFallback by remember(page.gen) { mutableStateOf<List<Title>?>(null) }
    var savingId by remember(page.gen) { mutableStateOf<String?>(null) }
    var focusedTitle by remember(page.gen) { mutableStateOf<Title?>(null) }
    var previewShown by remember(page.gen) { mutableStateOf<Title?>(null) }
    val colors = LanternTheme.colors
    val dimens = LanternTheme.dimens
    val tv = LanternTheme.formFactor.tv

    val loadFeed: () -> Unit = {
        feed = LoadState.Loading
        watchLaterFallback = null
        page.launch {
            try {
                val loaded = call(page, profileId) { api -> api.feed(profileId) }
                if (!page.live) return@launch
                feed = LoadState.Ready(loaded)
                if (loaded.watchLater == null) {
                    try {
                        val saved = call(page, profileId) { api -> api.savedList(profileId) }
                        if (page.live) watchLaterFallback = saved
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        if (page.live) watchLaterFallback = emptyList()
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live) feed = LoadState.Failed(messageOf(e))
            }
        }
    }
    val loadRecordings: () -> Unit = {
        if (!configured) {
            recordings = emptyList()
        } else {
            page.launch {
                try {
                    val loaded = call(page, profileId) { api -> api.recordingsContinue(profileId, 12) }
                    if (page.live) recordings = loaded
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    if (page.live) recordings = emptyList()
                }
            }
        }
    }
    fun toggleWatchLater(title: Title) {
        if (savingId != null) return
        val target = !title.inList
        savingId = title.id
        page.launch {
            try {
                call(page, profileId) { api -> api.setWatchLater(title.id, target, profileId) }
                if (!page.live) return@launch
                feed = when (val current = feed) {
                    is LoadState.Ready -> LoadState.Ready(current.value.mapTitles { if (it.id == title.id) it.copy(inList = target) else it })
                    else -> current
                }
                watchLaterFallback = watchLaterFallback?.map { if (it.id == title.id) it.copy(inList = target) else it }
                page.say(if (target) "Saved to Watch later." else "Removed from Watch later.")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live) page.say(messageOf(e))
            } finally {
                if (page.live) savingId = null
            }
        }
    }

    val revision = dataRevision
    LaunchedEffect(page.gen, revision) {
        loadFeed()
        loadRecordings()
    }

    val readyFeed = (feed as? LoadState.Ready<Feed>)?.value
    val hero = pickHero(readyFeed)
    val watchLater = when {
        readyFeed == null -> emptyList()
        readyFeed.watchLater != null -> readyFeed.watchLater
        else -> watchLaterFallback.orEmpty()
    }
    val continuing = readyFeed?.continuing.orEmpty()
    val nextUp = readyFeed?.nextUp.orEmpty()
    val recommended = readyFeed?.recommended.orEmpty()
    val family = readyFeed?.family.orEmpty()
    val recent = readyFeed?.recent.orEmpty()
    val shownBeforeReady = buildSet {
        hero?.let { add(it.id) }
        continuing.forEach { add(it.id) }
        nextUp.forEach { add(it.id) }
        watchLater.forEach { add(it.id) }
        recommended.forEach { add(it.id) }
        family.forEach { add(it.id) }
        recent.forEach { add(it.id) }
    }
    val ready = readyFeed?.ready.orEmpty().filter { it.id !in shownBeforeReady }

    LaunchedEffect(focusedTitle?.id, hero?.id) {
        val target = focusedTitle ?: hero ?: return@LaunchedEffect
        if (focusedTitle != null) delay(PREVIEW_DEBOUNCE_MILLIS)
        val still = focusedTitle ?: hero
        if (still?.id == target.id) previewShown = target
    }

    val hasRails = continuing.isNotEmpty() || nextUp.isNotEmpty() || recordings.isNotEmpty() ||
        watchLater.isNotEmpty() || recommended.isNotEmpty() || family.isNotEmpty() || recent.isNotEmpty() || ready.isNotEmpty()

    BoxWithConstraints(Modifier.fillMaxSize().background(colors.bg)) {
        val previewHeight = maxHeight * (if (tv) 0.5f else 0.56f)
        val focusCard: (Title) -> Modifier = remember(tv, page.gen) {
            if (!tv) {
                { _ -> Modifier }
            } else {
                { title -> Modifier.onFocusChanged { if (it.isFocused) focusedTitle = title } }
            }
        }
        if (tv) {
            val preview = previewShown ?: hero
            val failed = feed is LoadState.Failed
            val recordingsChip: @Composable () -> Unit = {
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = dimens.gutter, vertical = 4.dp),
                        horizontalArrangement = Arrangement.End,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        LanternChip(
                            label = "Recordings",
                            selected = false,
                            onClick = { go { recordings() } },
                            modifier = Modifier.testTag("home-recordings"),
                        )
                    }
            }
            Column(Modifier.fillMaxSize()) {
                if (configured && (failed || preview == null)) recordingsChip()
                if (feed is LoadState.Failed) {
                    HomeMessage(
                        title = "Home is unavailable",
                        detail = (feed as LoadState.Failed).message,
                        primary = "Retry" to { loadFeed() },
                        secondary = "Browse Library" to { go { library() } },
                    )
                } else {
                    if (preview != null) {
                        Box(Modifier.fillMaxWidth()) {
                            HomeHero(
                                page = page,
                                title = preview,
                                height = previewHeight,
                                saving = savingId == preview.id,
                                onPlay = { go { quickPlayTarget(page, preview) } },
                                onDetails = { go { details(preview.id) } },
                                onWatchLater = { toggleWatchLater(preview) },
                                preview = true,
                            )
                            if (configured) recordingsChip()
                        }
                    } else if (feed is LoadState.Loading) {
                        Box(
                            Modifier.fillMaxWidth().height(previewHeight).background(colors.surface1),
                            contentAlignment = Alignment.Center,
                        ) {
                            LanternText("Loading Home…", color = colors.muted)
                        }
                    }
                    if (feed is LoadState.Loading || feed is LoadState.Ready) {
                        HomeRails(
                            page = page,
                            modifier = Modifier.weight(1f),
                            tv = tv,
                            gutter = dimens.gutter,
                            feed = feed,
                            hero = hero,
                            continuing = continuing,
                            nextUp = nextUp,
                            recordings = recordings,
                            watchLater = watchLater,
                            recommended = recommended,
                            family = family,
                            recent = recent,
                            ready = ready,
                            savingId = savingId,
                            focusCard = focusCard,
                            onRetryFeed = { loadFeed() },
                            onBrowseLibrary = { go { library() } },
                            onLiveTv = { go { channels() } },
                            onToggleWatchLater = { toggleWatchLater(it) },
                            profileName = profile.name,
                        )
                    }
                }
            }
        } else {
            LazyColumn(
                Modifier.fillMaxSize().testTag("home-list"),
                contentPadding = PaddingValues(bottom = 24.dp),
            ) {
                if (configured) {
                    item(key = "home-recordings") {
                        Row(
                            Modifier.fillMaxWidth().padding(horizontal = dimens.gutter, vertical = 4.dp),
                            horizontalArrangement = Arrangement.End,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            LanternChip(
                                label = "Recordings",
                                selected = false,
                                onClick = { go { recordings() } },
                                modifier = Modifier.testTag("home-recordings"),
                            )
                        }
                    }
                }
                item(key = "home-hero") {
                    when (val state = feed) {
                        is LoadState.Loading -> Box(
                            Modifier.fillMaxWidth().height(previewHeight).background(colors.surface1),
                            contentAlignment = Alignment.Center,
                        ) {
                            LanternText("Loading Home…", color = colors.muted)
                        }
                        is LoadState.Failed -> HomeMessage(
                            title = "Home is unavailable",
                            detail = state.message,
                            primary = "Retry" to { loadFeed() },
                            secondary = "Browse Library" to { go { library() } },
                        )
                        is LoadState.Ready -> {
                            val shown = hero
                            if (shown != null) {
                                HomeHero(
                                    page = page,
                                    title = shown,
                                    height = previewHeight,
                                    saving = savingId == shown.id,
                                    onPlay = { go { quickPlayTarget(page, shown) } },
                                    onDetails = { go { details(shown.id) } },
                                    onWatchLater = { toggleWatchLater(shown) },
                                    preview = false,
                                )
                            }
                        }
                    }
                }
                if (feed is LoadState.Ready) {
                    if (!hasRails && hero == null) {
                        item(key = "home-empty") {
                            HomeMessage(
                                title = "Let’s make this place yours.",
                                detail = "Nothing is ready to watch yet. Browse the library or live TV, or add titles in the web app.",
                                primary = "Browse Library" to { go { library() } },
                                secondary = "Live TV" to { go { channels() } },
                            )
                        }
                    }
                    homeRailItems(
                        activity = this@HomeScreen,
                        page = page,
                        tv = false,
                        gutter = dimens.gutter,
                        railGap = dimens.railGap,
                        continuing = continuing,
                        nextUp = nextUp,
                        recordings = recordings,
                        watchLater = watchLater,
                        recommended = recommended,
                        family = family,
                        recent = recent,
                        ready = ready,
                        savingId = savingId,
                        focusCard = focusCard,
                        onSeeAllSaved = { go { saved() } },
                        onSeeAllNewest = { go { library(openAsNewest = true) } },
                        profileName = profile.name,
                    )
                    if (recordings.isEmpty() && feed is LoadState.Ready && configured) {
                        item(key = "home-recordings-space") { Spacer(Modifier.height(8.dp)) }
                    }
                }
            }
        }
    }
}

@Composable
private fun HomeMessage(
    title: String,
    detail: String,
    primary: Pair<String, () -> Unit>,
    secondary: Pair<String, () -> Unit>,
) {
    val colors = LanternTheme.colors
    Column(
        Modifier.fillMaxWidth().padding(horizontal = LanternTheme.dimens.gutter, vertical = 48.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        LanternText(title, style = LanternTheme.type.title, textAlign = androidx.compose.ui.text.style.TextAlign.Center)
        LanternText(detail, style = LanternTheme.type.body, color = colors.textSecondary, textAlign = androidx.compose.ui.text.style.TextAlign.Center)
        LanternPrimaryButton(primary.first, primary.second, Modifier.widthIn(min = 220.dp).testTag("home-primary"))
        LanternSecondaryButton(secondary.first, secondary.second, Modifier.widthIn(min = 220.dp).testTag("home-secondary"))
    }
}

@Composable
private fun HomeHero(
    page: MainActivity.Page,
    title: Title,
    height: Dp,
    saving: Boolean,
    onPlay: () -> Unit,
    onDetails: () -> Unit,
    onWatchLater: () -> Unit,
    preview: Boolean,
) {
    val colors = LanternTheme.colors
    val dimens = LanternTheme.dimens
    val tv = LanternTheme.formFactor.tv
    val available = if (title.isSeries) title.available else title.isPlayable
    val choose = title.isSeries && (title.playbackAction == "choose" || title.playEpisodeId == null)
    val showPlay = available && !choose
    val resume = title.playbackAction == "resume" || (!title.completed && title.position > 0.0)
    Box(Modifier.fillMaxWidth().heightIn(min = height).background(colors.surface1)) {
        val reference = title.backdrop.ifBlank { title.poster }
        PosterArt(
            titleId = title.id,
            name = title.name,
            reference = reference,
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
                        Brush.verticalGradient(
                            0.0f to Color.Black.copy(alpha = 0.45f),
                            0.28f to Color.Transparent,
                            0.58f to colors.bg.copy(alpha = 0.72f),
                            0.86f to colors.bg.copy(alpha = 0.96f),
                            1.0f to colors.bg,
                        ),
                    )
                    if (tv) {
                        drawRect(
                            Brush.horizontalGradient(
                                0.0f to colors.bg.copy(alpha = 0.95f),
                                0.32f to colors.bg.copy(alpha = 0.72f),
                                0.66f to Color.Transparent,
                                startX = 0f,
                                endX = size.width,
                            ),
                        )
                    }
                },
        )
        Column(
            Modifier
                .align(Alignment.BottomStart)
                .fillMaxWidth(if (tv) 0.62f else 1f)
                .padding(horizontal = dimens.gutter, vertical = if (tv) 12.dp else 20.dp)
                .testTag("home-hero"),
            verticalArrangement = Arrangement.spacedBy(if (tv) 6.dp else 8.dp),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(7.dp).clip(CircleShape).background(if (available) colors.sage else colors.danger))
                LanternText(
                    if (available) "Available" else "Unavailable",
                    style = LanternTheme.type.meta,
                    color = if (available) colors.sage else colors.danger,
                    maxLines = 1,
                )
                if (preview) LanternText("Preview", style = LanternTheme.type.meta, color = colors.muted)
            }
            val display = LanternTheme.type.display
            LanternText(
                title.name,
                style = display,
                maxLines = if (tv) 1 else 2,
                autoSize = if (tv) TextAutoSize.StepBased(display.fontSize * TV_TITLE_SHRINK, display.fontSize, 2.sp) else null,
            )
            val meta = titleMeta(title)
            if (meta.isNotEmpty()) LanternText(meta, style = LanternTheme.type.meta, color = colors.muted, maxLines = 1)
            if (title.overview.isNotBlank()) {
                LanternText(title.overview, style = LanternTheme.type.body, color = colors.textSecondary, maxLines = 2)
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (showPlay) {
                    LanternPrimaryButton(
                        label = if (resume) "Resume" else "Play",
                        onClick = onPlay,
                        detail = if (resume) titleRemaining(title) else null,
                        icon = LanternIcon.Play,
                        modifier = Modifier.testTag("hero-play"),
                    )
                    LanternSecondaryButton("Details", onDetails, Modifier.testTag("hero-details"))
                } else {
                    LanternPrimaryButton("Details", onDetails, Modifier.testTag("hero-details"))
                }
                LanternCircularButton(
                    icon = LanternIcon.Bookmark,
                    description = if (title.inList) "Remove from Watch later" else "Watch later",
                    onClick = onWatchLater,
                    enabled = !saving,
                    active = title.inList,
                    modifier = Modifier.testTag("hero-watch-later"),
                )
            }
            val progress = titleProgress(title)
            if (progress != null && showPlay && !tv) {
                Box(Modifier.width(220.dp)) {
                    LanternProgressBar(progress)
                }
            }
        }
    }
}

@Composable
private fun SectionHeader(title: String, seeAll: String? = null, onSeeAll: (() -> Unit)? = null) {
    val colors = LanternTheme.colors
    Row(
        Modifier.fillMaxWidth().padding(top = LanternTheme.dimens.sectionGap - 8.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        LanternText(title, Modifier.weight(1f).semantics { heading() }, LanternTheme.type.title, colors.text, maxLines = 1)
        if (seeAll != null && onSeeAll != null) {
            LanternChip(seeAll, selected = false, onClick = onSeeAll)
        }
    }
}

private fun LazyListScope.homeRailItems(
    activity: MainActivity,
    page: MainActivity.Page,
    tv: Boolean,
    gutter: Dp,
    railGap: Dp,
    continuing: List<Title>,
    nextUp: List<Title>,
    recordings: List<Recording>,
    watchLater: List<Title>,
    recommended: List<Title>,
    family: List<Title>,
    recent: List<Title>,
    ready: List<Title>,
    savingId: String?,
    focusCard: (Title) -> Modifier,
    onSeeAllSaved: () -> Unit,
    onSeeAllNewest: () -> Unit,
    profileName: String,
) {
    val cardPad = PaddingValues(horizontal = gutter + 6.dp, vertical = 10.dp)
    if (continuing.isNotEmpty()) {
        item(key = "rail-continuing-header") {
            Box(Modifier.padding(horizontal = gutter)) { SectionHeader("Continue watching") }
        }
        item(key = "rail-continuing") {
            LazyRow(
                modifier = Modifier.testTag("rail-continuing"),
                contentPadding = cardPad,
                horizontalArrangement = Arrangement.spacedBy(railGap),
            ) {
                items(continuing, key = { it.id }) { title ->
                    LandscapeCard(
                        titleId = title.id,
                        title = title.name,
                        caption = episodeLabel(title) ?: titleYearKind(title),
                        reference = title.backdrop.ifBlank { title.poster },
                        onClick = { activity.go { activity.quickPlayTarget(page, title) } },
                        modifier = focusCard(title),
                        eyebrow = if (title.isSeries) "SERIES" else "FILM",
                        progress = titleProgress(title),
                        trailing = titleRemaining(title),
                    )
                }
            }
        }
    }
    if (nextUp.isNotEmpty()) {
        item(key = "rail-next-header") {
            Box(Modifier.padding(horizontal = gutter)) { SectionHeader("Next episodes") }
        }
        item(key = "rail-next") {
            LazyRow(
                modifier = Modifier.testTag("rail-next"),
                contentPadding = cardPad,
                horizontalArrangement = Arrangement.spacedBy(railGap),
            ) {
                items(nextUp, key = { it.id }) { title ->
                    LandscapeCard(
                        titleId = title.id,
                        title = title.name,
                        caption = episodeLabel(title) ?: titleYearKind(title),
                        reference = title.backdrop.ifBlank { title.poster },
                        onClick = { activity.go { activity.quickPlayTarget(page, title) } },
                        modifier = focusCard(title),
                        eyebrow = "SERIES",
                        progress = titleProgress(title),
                        trailing = titleRemaining(title),
                    )
                }
            }
        }
    }
    if (recordings.isNotEmpty()) {
        item(key = "rail-recordings-header") {
            Box(Modifier.padding(horizontal = gutter)) { SectionHeader("Recordings to finish") }
        }
        item(key = "rail-recordings") {
            LazyRow(
                modifier = Modifier.testTag("rail-recordings"),
                contentPadding = cardPad,
                horizontalArrangement = Arrangement.spacedBy(railGap),
            ) {
                items(recordings, key = { it.id }) { rec ->
                    LandscapeCard(
                        titleId = "recording:${rec.id}",
                        title = if (rec.restricted) "Restricted recording" else rec.title.ifBlank { "Recording" },
                        caption = rec.channelName.takeIf { it.isNotBlank() },
                        reference = "",
                        onClick = { activity.go { activity.recording(rec.id) } },
                        eyebrow = "RECORDING",
                        progress = recordingProgress(rec),
                        trailing = remainingLabel(rec.position, rec.duration),
                    )
                }
            }
        }
    }
    if (watchLater.isNotEmpty()) {
        item(key = "rail-watch-later-header") {
            Box(Modifier.padding(horizontal = gutter)) { SectionHeader("Watch later", "See all", onSeeAllSaved) }
        }
        item(key = "rail-watch-later") {
            LazyRow(
                modifier = Modifier.testTag("rail-watch-later"),
                contentPadding = cardPad,
                horizontalArrangement = Arrangement.spacedBy(railGap),
            ) {
                items(watchLater, key = { it.id }) { title ->
                    PosterCard(
                        titleId = title.id,
                        title = title.name,
                        caption = listOfNotNull(title.year.takeIf { it > 0 }?.toString(), if (title.isSeries) "Series" else "Film").joinToString(" · "),
                        reference = title.poster.ifBlank { title.backdrop },
                        onClick = { activity.go { activity.details(title.id) } },
                        modifier = focusCard(title),
                        eyebrow = if (title.isSeries) "SERIES" else "FILM",
                        badge = if (!title.available) "Unavailable" else null,
                        progress = titleProgress(title),
                        watched = title.completed,
                    )
                }
            }
        }
    }
    if (recommended.isNotEmpty()) {
        item(key = "rail-recommended-header") {
            Box(Modifier.padding(horizontal = gutter)) { SectionHeader("Picked for $profileName") }
        }
        item(key = "rail-recommended") {
            LazyRow(
                modifier = Modifier.testTag("rail-recommended"),
                contentPadding = cardPad,
                horizontalArrangement = Arrangement.spacedBy(railGap),
            ) {
                items(recommended, key = { it.id }) { title ->
                    PosterCard(
                        titleId = title.id,
                        title = title.name,
                        caption = title.reason?.takeIf { it.isNotBlank() } ?: titleYearKind(title),
                        reference = title.poster.ifBlank { title.backdrop },
                        onClick = { activity.go { activity.details(title.id) } },
                        modifier = focusCard(title),
                        eyebrow = if (title.isSeries) "SERIES" else "FILM",
                        badge = if (!title.available) "Unavailable" else null,
                        progress = titleProgress(title),
                        watched = title.completed,
                    )
                }
            }
        }
    }
    if (family.isNotEmpty()) {
        item(key = "rail-family-header") {
            Box(Modifier.padding(horizontal = gutter)) { SectionHeader("For the family") }
        }
        item(key = "rail-family") {
            LazyRow(
                modifier = Modifier.testTag("rail-family"),
                contentPadding = cardPad,
                horizontalArrangement = Arrangement.spacedBy(railGap),
            ) {
                items(family, key = { it.id }) { title ->
                    PosterCard(
                        titleId = title.id,
                        title = title.name,
                        caption = titleYearKind(title),
                        reference = title.poster.ifBlank { title.backdrop },
                        onClick = { activity.go { activity.details(title.id) } },
                        modifier = focusCard(title),
                        eyebrow = if (title.isSeries) "SERIES" else "FILM",
                        badge = if (!title.available) "Unavailable" else null,
                        progress = titleProgress(title),
                        watched = title.completed,
                    )
                }
            }
        }
    }
    if (recent.isNotEmpty()) {
        item(key = "rail-recent-header") {
            Box(Modifier.padding(horizontal = gutter)) { SectionHeader("Newest available", "See all", onSeeAllNewest) }
        }
        item(key = "rail-recent") {
            LazyRow(
                modifier = Modifier.testTag("rail-recent"),
                contentPadding = cardPad,
                horizontalArrangement = Arrangement.spacedBy(railGap),
            ) {
                items(recent, key = { it.id }) { title ->
                    PosterCard(
                        titleId = title.id,
                        title = title.name,
                        caption = titleYearKind(title),
                        reference = title.poster.ifBlank { title.backdrop },
                        onClick = { activity.go { activity.details(title.id) } },
                        modifier = focusCard(title),
                        eyebrow = if (title.isSeries) "SERIES" else "FILM",
                        badge = if (!title.available) "Unavailable" else null,
                        progress = titleProgress(title),
                        watched = title.completed,
                    )
                }
            }
        }
    }
    if (ready.isNotEmpty()) {
        item(key = "rail-ready-header") {
            Box(Modifier.padding(horizontal = gutter)) { SectionHeader("Ready to watch") }
        }
        item(key = "rail-ready") {
            LazyRow(
                modifier = Modifier.testTag("rail-ready"),
                contentPadding = cardPad,
                horizontalArrangement = Arrangement.spacedBy(railGap),
            ) {
                items(ready, key = { it.id }) { title ->
                    PosterCard(
                        titleId = title.id,
                        title = title.name,
                        caption = titleYearKind(title),
                        reference = title.poster.ifBlank { title.backdrop },
                        onClick = { activity.go { activity.details(title.id) } },
                        modifier = focusCard(title),
                        eyebrow = if (title.isSeries) "SERIES" else "FILM",
                        badge = if (!title.available) "Unavailable" else null,
                        progress = titleProgress(title),
                        watched = title.completed,
                    )
                }
            }
        }
    }
    if (watchLater.isNotEmpty() && savingId != null) {
        item(key = "rail-saving") { Spacer(Modifier.height(4.dp)) }
    }
    if (continuityEmpty(continuing, nextUp, recordings, watchLater, recommended, family, recent, ready)) {
        item(key = "rail-empty-spacer") { Spacer(Modifier.height(8.dp)) }
    }
}

private fun continuityEmpty(vararg lists: List<*>) = lists.all { it.isEmpty() }

@Composable
private fun MainActivity.HomeRails(
    page: MainActivity.Page,
    modifier: Modifier,
    tv: Boolean,
    gutter: Dp,
    feed: LoadState<Feed>,
    hero: Title?,
    continuing: List<Title>,
    nextUp: List<Title>,
    recordings: List<Recording>,
    watchLater: List<Title>,
    recommended: List<Title>,
    family: List<Title>,
    recent: List<Title>,
    ready: List<Title>,
    savingId: String?,
    focusCard: (Title) -> Modifier,
    onRetryFeed: () -> Unit,
    onBrowseLibrary: () -> Unit,
    onLiveTv: () -> Unit,
    onToggleWatchLater: (Title) -> Unit,
    profileName: String,
) {
    val railGap = LanternTheme.dimens.railGap
    LazyColumn(modifier.fillMaxWidth().testTag("home-rails"), contentPadding = PaddingValues(bottom = 24.dp)) {
        if (feed is LoadState.Ready && continuityEmpty(continuing, nextUp, recordings, watchLater, recommended, family, recent, ready) && hero == null) {
            item(key = "home-empty-tv") {
                HomeMessage(
                    title = "Let’s make this place yours.",
                    detail = "Nothing is ready to watch yet. Browse the library or live TV, or add titles in the web app.",
                    primary = "Browse Library" to onBrowseLibrary,
                    secondary = "Live TV" to onLiveTv,
                )
            }
        }
        homeRailItems(
            activity = this@HomeRails,
            page = page,
            tv = tv,
            gutter = gutter,
            railGap = railGap,
            continuing = continuing,
            nextUp = nextUp,
            recordings = recordings,
            watchLater = watchLater,
            recommended = recommended,
            family = family,
            recent = recent,
            ready = ready,
            savingId = savingId,
            focusCard = focusCard,
            onSeeAllSaved = { go { saved() } },
            onSeeAllNewest = { go { library(openAsNewest = true) } },
            profileName = profileName,
        )
    }
}
