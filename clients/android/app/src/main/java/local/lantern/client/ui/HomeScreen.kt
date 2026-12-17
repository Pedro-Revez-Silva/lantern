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
import androidx.compose.foundation.lazy.rememberLazyListState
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
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.rememberTextMeasurer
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
internal const val HOME_PLACE = "home:list"
private val RECORDINGS_CHIP_HEIGHT = 44.dp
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

private fun pickHero(feed: Feed?): Title? {
    if (feed == null) return null
    return feed.featured
        ?: feed.continuing.firstOrNull()
        ?: feed.nextUp.firstOrNull()
        ?: feed.recent.firstOrNull { it.available }
}

@Composable
fun MainActivity.HomeScreen(page: MainActivity.Page) {
    val profileId = profile.id
    val configured = app.bootstrap?.recordingsConfigured == true
    var recordings by remember(page.gen) { mutableStateOf<List<Recording>>(emptyList()) }
    var focusedId by remember(page.gen) { mutableStateOf<String?>(null) }
    var previewId by remember(page.gen) { mutableStateOf<String?>(null) }
    val model = remember(page.gen) {
        HomeModel(
            launch = { block -> page.launch { block() } },
            live = { page.live },
            feed = { call(page, profileId) { api -> api.feed(profileId) } },
            savedList = { call(page, profileId) { api -> api.savedList(profileId) } },
            setWatchLater = { id, saved -> call(page, profileId) { api -> api.setWatchLater(id, saved, profileId) } },
            say = { page.say(it) },
            describe = { messageOf(it) },
        )
    }
    val colors = LanternTheme.colors
    val dimens = LanternTheme.dimens
    val tv = LanternTheme.formFactor.tv
    val play = remember(page.gen) {
        HomePlay(
            visit = { playVisit(page) },
            launch = { block -> page.launch { block() } },
            versions = { at, path ->
                call(page, at.place.profileId) { api -> MediaVersionList.read(api.obj(path, profile = at.place.profileId)) }
            },
            open = { step, stillValid ->
                go {
                    if (!stillValid()) return@go
                    when (step) {
                        is PlayStep.Details -> details(step.titleId)
                        is PlayStep.Play -> PlayerScreen.vod(this, step.title, step.episode, step.version, step.version.resumePoint(), step.list)
                    }
                }
            },
            fail = { page.say(messageOf(it)) },
        )
    }

    val loadFeed: () -> Unit = { model.load() }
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
    val feed = model.state
    val savingId = model.savingId
    val toggleWatchLater: (Title) -> Unit = { model.toggleWatchLater(it.id) }

    val revision = dataRevision
    LaunchedEffect(page.gen, revision) {
        loadFeed()
        loadRecordings()
    }

    val shelves = model.shelves
    val readyFeed = shelves?.feed
    val hero = pickHero(readyFeed)
    val watchLater = shelves?.watchLater.orEmpty()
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

    LaunchedEffect(focusedId, hero?.id) {
        val target = focusedId ?: hero?.id ?: return@LaunchedEffect
        if (focusedId != null) delay(PREVIEW_DEBOUNCE_MILLIS)
        if ((focusedId ?: hero?.id) == target) previewId = target
    }

    val rails = remember(continuing, nextUp, recordings, watchLater, recommended, family, recent, ready, profile.name) {
        homeRails(continuing, nextUp, recordings, watchLater, recommended, family, recent, ready, profile.name)
    }
    val railKeys = remember(rails) { homeRailKeys(rails) }
    val identity = placeIdentity()
    val savedColumn = remember(page.gen) { placeAnchor(HOME_PLACE) }
    val listState = rememberLazyListState()
    val prefix = if (tv) 0 else (if (configured) 2 else 1)
    val settled = feed is LoadState.Ready
    val columnPlan = remember(settled, railKeys) {
        if (!settled) null
        else planAnchor(savedColumn, railKeys, false, prefix, focusable = rails.map { it.key }) as? AnchorPlan.Restore
    }
    val railFocus = LocalRailFocus.current
    val column = rememberPlace(
        key = page.gen,
        anchor = savedColumn,
        scroll = remember(listState) { listState.place() },
        ids = railKeys.takeIf { settled },
        headers = prefix,
        focusable = rails.map { it.key },
        save = { savePlaceAnchor(identity, HOME_PLACE, it) },
    )
    val wantsFocus = tv && savedColumn?.focusId != null
    LaunchedEffect(page.gen, wantsFocus, feed is LoadState.Loading, columnPlan?.focusId) {
        if (wantsFocus && feed !is LoadState.Loading && columnPlan?.focusId == null) railFocus()
    }

    BoxWithConstraints(Modifier.fillMaxSize().background(colors.bg)) {
        val previewHeight = maxHeight * (if (tv) 0.5f else 0.56f)
        val heroLimit = if (tv) maxHeight * TV_HERO_SHARE else maxHeight - (if (configured) RECORDINGS_CHIP_HEIGHT else 0.dp)
        val focusCard: (Title) -> Modifier = remember(tv, page.gen) {
            if (!tv) {
                { _ -> Modifier }
            } else {
                { title -> Modifier.onFocusChanged { if (it.isFocused) focusedId = title.id } }
            }
        }
        val host = HomeRailHost(
            activity = this@HomeScreen,
            page = page,
            tv = tv,
            gutter = dimens.gutter,
            railGap = dimens.railGap,
            focusCard = focusCard,
            onPlay = play::play,
            focusRail = columnPlan?.focusId.takeIf { wantsFocus },
            onRailFocused = { column.focused = it },
        )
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
        val empty = feed is LoadState.Ready && rails.isEmpty() && hero == null
        if (tv) {
            val preview = model.find(previewId) ?: hero
            Column(Modifier.fillMaxSize()) {
                if (configured && (feed is LoadState.Failed || preview == null)) recordingsChip()
                if (feed is LoadState.Failed) {
                    HomeMessage(
                        title = "Home is unavailable",
                        detail = feed.message,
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
                                limit = heroLimit,
                                saving = savingId == preview.id,
                                onPlay = { play.play(preview) },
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
                    LazyColumn(
                        Modifier.weight(1f).fillMaxWidth().testTag("home-rails"),
                        state = listState,
                        contentPadding = PaddingValues(bottom = 24.dp),
                    ) {
                        if (empty) {
                            item(key = "home-empty-tv") {
                                HomeMessage(
                                    title = "Let’s make this place yours.",
                                    detail = "Nothing is ready to watch yet. Browse the library or live TV, or add titles in the web app.",
                                    primary = "Browse Library" to { go { library() } },
                                    secondary = "Live TV" to { go { channels() } },
                                )
                            }
                        }
                        homeRailItems(rails, host)
                    }
                }
            }
        } else {
            LazyColumn(
                Modifier.fillMaxSize().testTag("home-list"),
                state = listState,
                contentPadding = PaddingValues(bottom = 24.dp),
            ) {
                if (configured) {
                    item(key = "home-recordings") { recordingsChip() }
                }
                item(key = "home-hero") {
                    when (feed) {
                        is LoadState.Loading -> Box(
                            Modifier.fillMaxWidth().height(minOf(previewHeight, heroLimit)).background(colors.surface1),
                            contentAlignment = Alignment.Center,
                        ) {
                            LanternText("Loading Home…", color = colors.muted)
                        }
                        is LoadState.Failed -> HomeMessage(
                            title = "Home is unavailable",
                            detail = feed.message,
                            primary = "Retry" to { loadFeed() },
                            secondary = "Browse Library" to { go { library() } },
                        )
                        is LoadState.Ready -> {
                            if (hero != null) {
                                HomeHero(
                                    page = page,
                                    title = hero,
                                    height = previewHeight,
                                    limit = heroLimit,
                                    saving = savingId == hero.id,
                                    onPlay = { play.play(hero) },
                                    onDetails = { go { details(hero.id) } },
                                    onWatchLater = { toggleWatchLater(hero) },
                                    preview = false,
                                )
                            }
                        }
                    }
                }
                if (empty) {
                    item(key = "home-empty") {
                        HomeMessage(
                            title = "Let’s make this place yours.",
                            detail = "Nothing is ready to watch yet. Browse the library or live TV, or add titles in the web app.",
                            primary = "Browse Library" to { go { library() } },
                            secondary = "Live TV" to { go { channels() } },
                        )
                    }
                }
                if (feed is LoadState.Ready) homeRailItems(rails, host)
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
    limit: Dp,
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
    val meta = titleMeta(title)
    val progress = titleProgress(title).takeIf { showPlay && !tv }
    val density = LocalDensity.current
    val measurer = rememberTextMeasurer()
    val playLabel = if (resume) "Resume" else "Play"
    val remaining = if (showPlay && resume) titleRemaining(title) else null
    BoxWithConstraints(Modifier.fillMaxWidth().heightIn(min = minOf(height, limit), max = limit).background(colors.surface1)) {
        val actionLayout = with(density) {
            val contentWidth = ((if (tv) maxWidth * 0.62f else maxWidth) - dimens.gutter * 2).coerceAtLeast(0.dp).roundToPx()
            val buttonPad = 40.dp.roundToPx()
            val iconSpace = 26.dp.roundToPx()
            val detailGap = 8.dp.roundToPx()
            val border = 2.dp.roundToPx()
            val gapPx = 10.dp.roundToPx()
            val bookmarkPx = dimens.circularButton.roundToPx()
            val primaryLabelPx = measurer.measure(if (showPlay) playLabel else "Details", LanternTheme.type.label, maxLines = 1).size.width
            val detailPx = remaining?.let { measurer.measure(it, LanternTheme.type.body, maxLines = 1).size.width } ?: 0
            val detailsLabelPx = if (showPlay) measurer.measure("Details", LanternTheme.type.label, maxLines = 1).size.width else 0
            val primaryPlainPx = buttonPad + (if (showPlay) iconSpace else 0) + primaryLabelPx
            val primaryDetailPx = if (remaining != null) primaryPlainPx + detailGap + detailPx else 0
            val detailsPx = if (showPlay) buttonPad + border + detailsLabelPx else 0
            planHeroActions(
                availableWidth = contentWidth,
                primaryWithDetail = primaryDetailPx,
                primaryWithoutDetail = primaryPlainPx,
                detailsWidth = detailsPx,
                bookmarkWidth = bookmarkPx,
                gap = gapPx,
            )
        }
        val plan = heroPlan(
            available = limit.value,
            m = heroMetrics(LanternTheme.type, dimens, tv, density.fontScale, wrappedActions = actionLayout.wrapped),
            titleLines = if (tv) 1 else 2,
            hasMeta = meta.isNotEmpty(),
            overviewLines = if (title.overview.isNotBlank()) 2 else 0,
            hasProgress = progress != null,
        )
        val reference = title.backdrop.ifBlank { title.poster }
        PosterArt(
            titleId = title.id,
            name = "",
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
                .padding(horizontal = dimens.gutter, vertical = plan.padding.dp)
                .testTag("home-hero"),
            verticalArrangement = Arrangement.spacedBy(if (tv) 6.dp else 8.dp),
        ) {
            Column(
                Modifier.weight(1f, fill = false),
                verticalArrangement = Arrangement.spacedBy(if (tv) 6.dp else 8.dp),
            ) {
                if (plan.availability) {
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
                }
                val display = LanternTheme.type.display
                LanternText(
                    title.name,
                    style = display,
                    maxLines = maxOf(1, plan.titleLines),
                    autoSize = if (tv) TextAutoSize.StepBased(display.fontSize * TV_TITLE_SHRINK, display.fontSize, 2.sp) else null,
                )
                if (plan.meta) LanternText(meta, style = LanternTheme.type.meta, color = colors.muted, maxLines = 1)
                if (plan.overviewLines > 0) {
                    LanternText(title.overview, style = LanternTheme.type.body, color = colors.textSecondary, maxLines = plan.overviewLines)
                }
            }
            if (!actionLayout.wrapped) {
                Row(
                    Modifier.fillMaxWidth().testTag("hero-actions"),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (showPlay) {
                        LanternPrimaryButton(
                            label = playLabel,
                            onClick = onPlay,
                            detail = remaining.takeIf { actionLayout.includeDetail },
                            icon = LanternIcon.Play,
                            modifier = Modifier.weight(1f, fill = false).testTag("hero-play"),
                        )
                        LanternSecondaryButton("Details", onDetails, Modifier.testTag("hero-details"))
                    } else {
                        LanternPrimaryButton("Details", onDetails, Modifier.weight(1f, fill = false).testTag("hero-details"))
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
            } else {
                Column(
                    Modifier.fillMaxWidth().testTag("hero-actions"),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (showPlay) {
                        LanternPrimaryButton(
                            label = playLabel,
                            onClick = onPlay,
                            detail = remaining.takeIf { actionLayout.includeDetail },
                            icon = LanternIcon.Play,
                            modifier = Modifier.testTag("hero-play"),
                        )
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            LanternSecondaryButton("Details", onDetails, Modifier.weight(1f, fill = false).testTag("hero-details"))
                            LanternCircularButton(
                                icon = LanternIcon.Bookmark,
                                description = if (title.inList) "Remove from Watch later" else "Watch later",
                                onClick = onWatchLater,
                                enabled = !saving,
                                active = title.inList,
                                modifier = Modifier.testTag("hero-watch-later"),
                            )
                        }
                    } else {
                        LanternPrimaryButton("Details", onDetails, Modifier.testTag("hero-details"))
                        LanternCircularButton(
                            icon = LanternIcon.Bookmark,
                            description = if (title.inList) "Remove from Watch later" else "Watch later",
                            onClick = onWatchLater,
                            enabled = !saving,
                            active = title.inList,
                            modifier = Modifier.testTag("hero-watch-later"),
                        )
                    }
                }
            }
            if (progress != null && plan.progress) {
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

internal enum class HomeSeeAll { Saved, Newest }

internal data class HomeRail(
    val key: String,
    val heading: String,
    val titles: List<Title> = emptyList(),
    val recordings: List<Recording> = emptyList(),
    val landscape: Boolean = false,
    val seeAll: HomeSeeAll? = null,
    val reasoned: Boolean = false,
) {
    val ids: List<String> get() = if (recordings.isNotEmpty()) recordings.map { it.id } else titles.map { it.id }
}

internal fun homeRails(
    continuing: List<Title>,
    nextUp: List<Title>,
    recordings: List<Recording>,
    watchLater: List<Title>,
    recommended: List<Title>,
    family: List<Title>,
    recent: List<Title>,
    ready: List<Title>,
    profileName: String,
): List<HomeRail> = listOf(
    HomeRail("rail-continuing", "Continue watching", continuing, landscape = true),
    HomeRail("rail-next", "Next episodes", nextUp, landscape = true),
    HomeRail("rail-recordings", "Recordings to finish", recordings = recordings, landscape = true),
    HomeRail("rail-watch-later", "Watch later", watchLater, seeAll = HomeSeeAll.Saved),
    HomeRail("rail-recommended", "Picked for $profileName", recommended, reasoned = true),
    HomeRail("rail-family", "For the family", family),
    HomeRail("rail-recent", "Newest available", recent, seeAll = HomeSeeAll.Newest),
    HomeRail("rail-ready", "Ready to watch", ready),
).filter { it.ids.isNotEmpty() }

internal fun homeRailKeys(rails: List<HomeRail>): List<String> = rails.flatMap { listOf("${it.key}-header", it.key) }

internal fun recordingRailCaption(r: Recording): String? = r.channelName.takeIf { it.isNotBlank() && !r.restricted }

private class HomeRailHost(
    val activity: MainActivity,
    val page: MainActivity.Page,
    val tv: Boolean,
    val gutter: Dp,
    val railGap: Dp,
    val focusCard: (Title) -> Modifier,
    val onPlay: (Title) -> Unit,
    val focusRail: String?,
    val onRailFocused: (String) -> Unit,
)

private fun LazyListScope.homeRailItems(rails: List<HomeRail>, host: HomeRailHost) {
    for (rail in rails) {
        item(key = "${rail.key}-header") {
            Box(Modifier.padding(horizontal = host.gutter)) {
                when (rail.seeAll) {
                    HomeSeeAll.Saved -> SectionHeader(rail.heading, "See all") { host.activity.go { host.activity.saved() } }
                    HomeSeeAll.Newest -> SectionHeader(rail.heading, "See all") { host.activity.go { host.activity.library(openAsNewest = true) } }
                    null -> SectionHeader(rail.heading)
                }
            }
        }
        item(key = rail.key) { HomeRailRow(rail, host) }
    }
}

@Composable
private fun HomeRailRow(rail: HomeRail, host: HomeRailHost) {
    val activity = host.activity
    val name = "home:row:${rail.key}"
    val identity = activity.placeIdentity()
    val ids = rail.ids
    val saved = remember(host.page.gen, rail.key) { activity.placeAnchor(name) }
    val start = remember(host.page.gen, rail.key) { planAnchor(saved, ids, false) as? AnchorPlan.Restore }
    val rowState = rememberLazyListState(start?.index ?: 0, start?.offset ?: 0)
    val railFocus = LocalRailFocus.current
    val place = rememberPlace(
        key = host.page.gen to rail.key,
        anchor = saved,
        scroll = remember(rowState) { rowState.place() },
        ids = ids,
        takeFocus = host.tv && host.focusRail == rail.key,
        onUnfocused = railFocus,
        save = { activity.savePlaceAnchor(identity, name, it) },
    )
    fun card(id: String): Modifier =
        place.modifier(id).onFocusChanged { if (it.isFocused) host.onRailFocused(rail.key) }
    LazyRow(
        state = rowState,
        modifier = Modifier.testTag(rail.key),
        contentPadding = PaddingValues(horizontal = host.gutter + 6.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(host.railGap),
    ) {
        if (rail.recordings.isNotEmpty()) {
            items(rail.recordings, key = { it.id }) { rec ->
                LandscapeCard(
                    titleId = "recording:${rec.id}",
                    title = if (rec.restricted) "Restricted recording" else rec.title.ifBlank { "Recording" },
                    caption = recordingRailCaption(rec),
                    reference = "",
                    onClick = { activity.go { activity.recording(rec.id) } },
                    modifier = card(rec.id),
                    eyebrow = "RECORDING",
                    progress = recordingProgress(rec),
                    trailing = remainingLabel(rec.position, rec.duration),
                )
            }
        } else if (rail.landscape) {
            items(rail.titles, key = { it.id }) { title ->
                LandscapeCard(
                    titleId = title.id,
                    title = title.name,
                    caption = episodeLabel(title) ?: titleYearKind(title),
                    reference = title.backdrop.ifBlank { title.poster },
                    onClick = { host.onPlay(title) },
                    modifier = host.focusCard(title).then(card(title.id)),
                    eyebrow = if (title.isSeries) "SERIES" else "FILM",
                    progress = titleProgress(title),
                    trailing = titleRemaining(title),
                )
            }
        } else {
            items(rail.titles, key = { it.id }) { title ->
                PosterCard(
                    titleId = title.id,
                    title = title.name,
                    caption = title.reason?.takeIf { rail.reasoned && it.isNotBlank() } ?: titleYearKind(title),
                    reference = title.poster.ifBlank { title.backdrop },
                    onClick = { activity.go { activity.details(title.id) } },
                    modifier = host.focusCard(title).then(card(title.id)),
                    eyebrow = if (title.isSeries) "SERIES" else "FILM",
                    badge = if (!title.available) "Unavailable" else null,
                    progress = titleProgress(title),
                    watched = title.completed,
                )
            }
        }
    }
}
