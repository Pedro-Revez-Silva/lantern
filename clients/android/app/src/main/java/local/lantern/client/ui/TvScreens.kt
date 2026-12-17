package local.lantern.client.ui

import android.os.SystemClock
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items as gridItems
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.isActive
import local.lantern.client.model.Catchup
import local.lantern.client.model.CatchupException
import local.lantern.client.model.CatchupPage
import local.lantern.client.model.CatchupProgramme
import local.lantern.client.model.CatchupView
import local.lantern.client.model.PlaceAnchor
import local.lantern.client.model.Recording
import local.lantern.client.model.Recordings
import local.lantern.client.model.TvChannel
import local.lantern.client.model.TvGuide
import local.lantern.client.model.TvProgramme
import local.lantern.client.model.clock
import local.lantern.client.net.ApiException
import local.lantern.client.playback.PlayerScreen
import local.lantern.client.ui.components.LanternChip
import local.lantern.client.ui.components.LanternCircularButton
import local.lantern.client.ui.components.LanternIcon
import local.lantern.client.ui.components.LanternIconImage
import local.lantern.client.ui.components.LanternPrimaryButton
import local.lantern.client.ui.components.LanternProgressBar
import local.lantern.client.ui.components.LanternSecondaryButton
import local.lantern.client.ui.components.LanternText
import local.lantern.client.ui.components.LanternTextField
import local.lantern.client.ui.components.PosterArt
import local.lantern.client.ui.theme.LanternTheme
import local.lantern.client.ui.theme.focusScrollLead
import local.lantern.client.ui.theme.focusScrollRow
import local.lantern.client.ui.theme.lanternFocus
import java.text.DateFormat
import java.util.Date

private const val GUIDE_CLOCK_REFRESH_MS = 30_000L
private const val SEARCH_DEBOUNCE_MILLIS = 300L
private const val CHANNEL_ACTION_LEAD = 0.6f

private fun programmeName(p: TvProgramme?): String? = p?.let {
    if (it.restricted) "Restricted for this profile" else it.title
}

private fun programmeLine(prefix: String, p: TvProgramme?): String? = programmeName(p)?.let { "$prefix: $it" }

private fun channelNowLabel(c: TvChannel): String? = c.now?.let {
    if (it.restricted) "Restricted for this profile" else it.title
}

private fun channelNextLabel(c: TvChannel): String? = c.next?.let { p ->
    val title = if (p.restricted) "Restricted for this profile" else p.title
    listOfNotNull(GuideClock.timeLabel(p.start), title).joinToString(" · ")
}

private fun channelCardDescription(c: TvChannel): String = listOfNotNull(
    c.name,
    if (c.number > 0) "Channel ${c.number}" else null,
    c.group.takeIf { it.isNotBlank() },
    if (!c.available) "Unavailable" else null,
    if (!c.playbackAllowed) "Not available for this profile now" else null,
    programmeLine("Now", c.now),
    c.next?.let { p ->
        val title = if (p.restricted) "Restricted for this profile" else p.title
        "Next: " + listOfNotNull(GuideClock.timeLabel(p.start), title).joinToString(" · ")
    },
).joinToString(" · ")

fun catchupTime(iso: String): String = try {
    DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(java.time.Instant.parse(iso).toEpochMilli()))
} catch (_: Exception) {
    iso
}

fun recordingCaption(r: Recording): String = listOfNotNull(
    r.channelName.takeIf { it.isNotBlank() && !r.restricted },
    DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(r.startsAt)),
    r.state.replaceFirstChar { it.uppercase() },
    when {
        !r.available -> "Not playable"
        r.completed -> "Watched"
        r.position > 0 -> "Resume at ${clock(r.position)}"
        else -> null
    },
).joinToString(" · ")

private fun recordingStateLabel(state: String): String = when (state.lowercase()) {
    "complete", "completed", "recorded" -> "Recorded"
    "recording", "recording-now", "active" -> "Recording now"
    "scheduled" -> "Scheduled"
    "failed", "error" -> "Failed"
    "partial" -> "Partial"
    else -> state.replaceFirstChar { it.uppercase() }
}

private fun isRecordingActive(state: String): Boolean = state.lowercase() in setOf("recording", "recording-now", "active")

private fun recordingCardDescription(r: Recording): String {
    val title = if (r.restricted) "Restricted recording" else r.title.ifBlank { "Recording" }
    return "$title. ${recordingCaption(r)}"
}

fun MainActivity.channels(query: String = "") {
    if (app.profile == null) return profiles()
    clearTitleHistory()
    lastTab = ShellTab.LiveTv
    placeIdentity()?.let { app.places.activate(it) }
    screen(back = { go { home() } }) { page ->
        Shell(page, ShellTab.LiveTv, "Live TV") {
            LiveTvScreen(page, initialQuery = query)
        }
    }
}

fun MainActivity.channel(channelId: String, notice: String? = null) {
    if (app.profile == null) return profiles()
    placeIdentity()?.let { app.places.activate(it) }
    screen(back = { go { channels() } }) { page ->
        if (notice != null) page.say(notice)
        Shell(page, ShellTab.LiveTv, "Channel", onBack = { goBack() }) {
            ChannelScreen(page, channelId)
        }
    }
}

fun MainActivity.catchup(channel: TvChannel, view: CatchupView? = null, notice: String? = null) {
    if (app.profile == null) return profiles()
    placeIdentity()?.let { app.places.activate(it) }
    screen(back = { go { channel(channel.id) } }) { page ->
        if (notice != null) page.say(notice)
        Shell(page, ShellTab.LiveTv, "Earlier on ${channel.name}", onBack = { goBack() }, restoresFocus = true) {
            CatchupScreen(page, channel, view)
        }
    }
}

fun MainActivity.recordings(cursor: String? = null) {
    if (app.profile == null) return profiles()
    clearTitleHistory()
    lastTab = ShellTab.LiveTv
    placeIdentity()?.let { app.places.activate(it) }
    screen(back = { go { home() } }, allowUpdates = false) { page ->
        Shell(page, ShellTab.LiveTv, "Recordings") {
            RecordingsScreen(page, initialCursor = cursor)
        }
    }
}

fun MainActivity.recording(recordingId: String, notice: String? = null) {
    if (app.profile == null) return profiles()
    screen(back = { go { recordings() } }, allowUpdates = false) { page ->
        if (notice != null) page.say(notice)
        Shell(page, ShellTab.LiveTv, "Recording", onBack = { goBack() }) {
            RecordingScreen(page, recordingId)
        }
    }
}

internal enum class TvSegment(val allowsUpdates: Boolean) { Guide(true), Recordings(false) }

internal fun catchupAnchor(ids: List<String>?, focus: Int, headers: Int, tv: Boolean, grew: Boolean): PlaceAnchor? {
    if (ids.isNullOrEmpty()) return null
    val index = when {
        focus in ids.indices -> focus
        tv -> 0
        else -> return null
    }
    if (!tv && grew) return null
    return PlaceAnchor(ids[index], headers + index, 0, focusId = ids[index], focusIndex = index)
}

@Composable
private fun MainActivity.LiveTvScreen(page: MainActivity.Page, initialQuery: String = "") {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val formFactor = LanternTheme.formFactor
    val tv = formFactor.tv
    val profileId = profile.id
    val recordingsConfigured = app.bootstrap?.recordingsConfigured == true
    var segment by remember(page.gen) { mutableStateOf(TvSegment.Guide) }
    LaunchedEffect(page.gen, segment) {
        if (page.live) updates.onScreen(segment.allowsUpdates)
    }
    var guide by remember(page.gen) { mutableStateOf<LoadState<TvGuide>>(LoadState.Loading) }
    var receivedAt by remember(page.gen) { mutableLongStateOf(0L) }
    var clockTick by remember(page.gen) { mutableIntStateOf(0) }
    var favoriteOnly by remember(page.gen) { mutableStateOf(false) }
    var group by remember(page.gen) { mutableStateOf("") }
    var loadJob by remember(page.gen) { mutableStateOf<Job?>(null) }
    val searchState = rememberPageFieldState(page.gen, initialQuery)
    val searchFocus = remember(page.gen) { FocusRequester() }

    fun loadGuide() {
        loadJob?.cancel()
        guide = LoadState.Loading
        val q = searchState.text.toString().trim()
        val selectedGroup = group
        val favorites = favoriteOnly
        val path = buildString {
            append("tv?limit=100")
            if (q.isNotEmpty()) append("&q=").append(enc(q))
            if (selectedGroup.isNotEmpty()) append("&group=").append(enc(selectedGroup))
            if (favorites) append("&favorite=true")
        }
        loadJob = page.launch {
            try {
                val result = call(page, profileId) { api -> TvGuide.read(api.obj(path, profile = profileId)) }
                if (!page.live) return@launch
                guide = LoadState.Ready(result)
                receivedAt = SystemClock.elapsedRealtime()
                clockTick += 1
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live) guide = LoadState.Failed(messageOf(e))
            }
        }
    }

    val revision = dataRevision
    LaunchedEffect(page.gen, revision) { loadGuide() }
    LaunchedEffect(page.gen) {
        snapshotFlow { searchState.text.toString() }.drop(1).collectLatest {
            delay(SEARCH_DEBOUNCE_MILLIS)
            if (page.live) loadGuide()
        }
    }
    LaunchedEffect(page.gen) {
        while (isActive) {
            delay(GUIDE_CLOCK_REFRESH_MS)
            clockTick += 1
        }
    }

    val header: @Composable () -> Unit = {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (tv) LanternText("Live TV", Modifier.semantics { heading() }, type.headline, colors.text, maxLines = 1)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                LanternChip(
                    label = "Channels",
                    selected = segment == TvSegment.Guide,
                    onClick = { segment = TvSegment.Guide },
                    modifier = Modifier.testTag("tv-segment-channels"),
                )
                if (recordingsConfigured) {
                    LanternChip(
                        label = "Recordings",
                        selected = segment == TvSegment.Recordings,
                        onClick = { segment = TvSegment.Recordings },
                        modifier = Modifier.testTag("tv-segment-recordings"),
                    )
                }
            }
            if (segment == TvSegment.Guide) {
                LanternTextField(
                    state = searchState,
                    placeholder = "Search channels",
                    description = "Search channels",
                    leadingIcon = LanternIcon.Search,
                    modifier = Modifier.fillMaxWidth().focusRequester(searchFocus).testTag("tv-search"),
                )
                Row(
                    Modifier.fillMaxWidth().focusScrollRow(rememberScrollState()).padding(vertical = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    LanternChip(
                        label = "All",
                        selected = !favoriteOnly && group.isEmpty(),
                        onClick = {
                            if (favoriteOnly || group.isNotEmpty()) {
                                favoriteOnly = false
                                group = ""
                                loadGuide()
                            }
                        },
                        modifier = Modifier.testTag("tv-filter-all"),
                    )
                    LanternChip(
                        label = "Favorites",
                        selected = favoriteOnly,
                        icon = LanternIcon.Heart,
                        onClick = {
                            favoriteOnly = !favoriteOnly
                            if (favoriteOnly) group = ""
                            loadGuide()
                        },
                        modifier = Modifier.testTag("tv-filter-favorites"),
                    )
                    val groups = (guide as? LoadState.Ready<TvGuide>)?.value?.groups.orEmpty()
                    groups.forEachIndexed { index, name ->
                        LanternChip(
                            label = name,
                            selected = group == name,
                            onClick = {
                                favoriteOnly = false
                                group = if (group == name) "" else name
                                loadGuide()
                            },
                            modifier = Modifier.testTag("tv-filter-group-$index"),
                        )
                    }
                }
            }
        }
    }
    Box(Modifier.fillMaxSize().background(colors.bg)) {
        if (segment == TvSegment.Recordings) {
            RecordingsPanel(page, initialCursor = null, header = header)
        } else {
            val phone = formFactor == local.lantern.client.ui.theme.FormFactor.Phone
            val state = guide
            val data = (state as? LoadState.Ready<TvGuide>)?.value
            val elapsed = (SystemClock.elapsedRealtime() - receivedAt).coerceAtLeast(0L)
            val query = searchState.text.toString().trim()
            LazyVerticalGrid(
                columns = GridCells.Fixed(if (phone) 1 else 2),
                modifier = Modifier.fillMaxSize().testTag(if (phone) "tv-guide-list" else "tv-guide-grid"),
                contentPadding = PaddingValues(horizontal = dimens.gutter, vertical = if (tv) dimens.overscanVertical else 8.dp),
                horizontalArrangement = Arrangement.spacedBy(if (tv) 20.dp else 12.dp),
                verticalArrangement = Arrangement.spacedBy(if (tv) 16.dp else if (phone) 10.dp else 12.dp),
            ) {
                item(key = "header", span = { GridItemSpan(maxLineSpan) }, contentType = "header") { header() }
                when {
                    state is LoadState.Loading -> item(key = "loading", span = { GridItemSpan(maxLineSpan) }) {
                        GuideMessage("Loading channels…")
                    }
                    state is LoadState.Failed -> item(key = "failed", span = { GridItemSpan(maxLineSpan) }) {
                        Column(
                            Modifier.fillMaxWidth().padding(vertical = 32.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            LanternText(state.message, color = colors.danger, textAlign = TextAlign.Center)
                            LanternSecondaryButton("Retry", { loadGuide() }, Modifier.padding(top = 12.dp).testTag("tv-retry"))
                        }
                    }
                    data == null -> Unit
                    data.source == "not-configured" -> item(key = "message", span = { GridItemSpan(maxLineSpan) }) {
                        GuideMessage("Live TV is not configured on this Lantern server.")
                    }
                    data.channels.isEmpty() -> item(key = "message", span = { GridItemSpan(maxLineSpan) }) {
                        GuideMessage(if (query.isEmpty()) "No channels are available for this profile." else "No channels match.")
                    }
                    else -> {
                        val warning = data.warning
                        if (!warning.isNullOrBlank()) {
                            item(key = "warning", span = { GridItemSpan(maxLineSpan) }) {
                                LanternText(warning, style = type.meta, color = colors.muted, maxLines = 3)
                            }
                        }
                        gridItems(data.channels, key = { it.id }, contentType = { "channel" }) { channel ->
                            ChannelCard(page, channel, elapsed, clockTick, Modifier.fillMaxWidth())
                        }
                        if (data.more) {
                            item(key = "more", span = { GridItemSpan(maxLineSpan) }) {
                                LanternText(
                                    "Showing the first ${data.channels.size} of ${data.total} channels. Search to narrow the list.",
                                    style = type.meta,
                                    color = colors.muted,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
    LaunchedEffect(page.gen, initialQuery) {
        if (initialQuery.isNotEmpty()) runCatching { searchFocus.requestFocus() }
    }
}

@Composable
private fun GuideMessage(text: String) {
    Box(Modifier.fillMaxWidth().padding(vertical = 48.dp), contentAlignment = Alignment.Center) {
        LanternText(text, style = LanternTheme.type.body, color = LanternTheme.colors.muted, textAlign = TextAlign.Center)
    }
}

@Composable
private fun MainActivity.ChannelCard(
    page: MainActivity.Page,
    c: TvChannel,
    elapsed: Long,
    clockTick: Int,
    modifier: Modifier = Modifier,
) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val tv = LanternTheme.formFactor.tv
    val source = remember { MutableInteractionSource() }
    val shape = RoundedCornerShape(dimens.cardRadius)
    val description = remember(c, clockTick) { channelCardDescription(c) }
    val now = c.now
    val nowRestricted = now?.restricted == true
    val progress = if (now != null && !nowRestricted && now.end != null) {
        GuideClock.progress(c.serverTime, now.start, now.end, elapsed)
    } else null
    val next = c.next
    Column(
        modifier
            .alpha(if (c.available) 1f else 0.62f)
            .lanternFocus(source, dimens.cardRadius, focusedScale = 1f)
            .clip(shape)
            .drawBehind { drawRect(colors.surface2) }
            .clickable(source, ripple(color = Color.White), role = Role.Button) { go { channel(c.id) } }
            .clearAndSetSemantics { contentDescription = description }
            .testTag("channel-${c.id}")
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(
                Modifier.size(if (tv) 52.dp else 44.dp).clip(RoundedCornerShape(8.dp)).background(colors.surface4),
                contentAlignment = Alignment.Center,
            ) {
                LanternText(
                    if (c.number > 0) c.number.toString() else "–",
                    style = type.title.merge(androidx.compose.ui.text.TextStyle(fontFamily = FontFamily.Monospace)),
                    color = colors.amber,
                    maxLines = 1,
                )
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                LanternText(c.name, style = type.cardTitle, maxLines = 1)
                val meta = listOfNotNull(
                    c.group.takeIf { it.isNotBlank() },
                    if (!c.available) "Unavailable" else null,
                    if (!c.playbackAllowed) "Not available for this profile now" else null,
                ).joinToString(" · ")
                if (meta.isNotEmpty()) {
                    LanternText(meta, style = type.meta, color = if (!c.available || !c.playbackAllowed) colors.danger else colors.muted, maxLines = 1)
                }
            }
            if (c.favorite) {
                LanternIconImage(LanternIcon.Heart, tint = colors.amber, size = 18.dp, filled = true)
            }
        }
        if (now != null) {
            LanternText(
                (if (nowRestricted) "Now · Restricted for this profile" else "Now · ${now.title}"),
                style = type.body,
                color = colors.textSecondary,
                maxLines = 2,
            )
            if (progress != null) {
                LanternProgressBar(progress)
            }
        }
        if (next != null) {
            val title = if (next.restricted) "Restricted for this profile" else next.title
            val nextText = listOfNotNull(GuideClock.timeLabel(next.start), title).joinToString(" · ")
            LanternText("Next · $nextText", style = type.meta, color = colors.muted, maxLines = 1)
        }
    }
}

@Composable
private fun MainActivity.RecordingsScreen(page: MainActivity.Page, initialCursor: String?) {
    Box(Modifier.fillMaxSize()) {
        RecordingsPanel(page, initialCursor = initialCursor)
    }
}

@Composable
private fun MainActivity.RecordingsPanel(
    page: MainActivity.Page,
    initialCursor: String?,
    header: (@Composable () -> Unit)? = null,
) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val tv = LanternTheme.formFactor.tv
    val profileId = profile.id
    var cursor by remember(page.gen) { mutableStateOf(initialCursor) }
    var state by remember(page.gen) { mutableStateOf<LoadState<Recordings>>(LoadState.Loading) }
    var reload by remember(page.gen) { mutableIntStateOf(0) }

    fun load() {
        state = LoadState.Loading
        val current = cursor
        val path = "recordings?limit=50" + (current?.let { "&cursor=" + enc(it) } ?: "")
        page.launch {
            try {
                val result = call(page, profileId) { api -> Recordings.read(api.obj(path, profile = profileId)) }
                if (page.live) state = LoadState.Ready(result)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live) state = LoadState.Failed(messageOf(e))
            }
        }
    }
    val revision = dataRevision
    LaunchedEffect(page.gen, revision, cursor, reload) { load() }

    val current = state
    val result = (current as? LoadState.Ready<Recordings>)?.value
    LazyColumn(
        Modifier.fillMaxSize().testTag("recordings-list"),
        contentPadding = PaddingValues(
            horizontal = dimens.gutter,
            vertical = if (tv) dimens.overscanVertical else 8.dp,
        ),
        verticalArrangement = Arrangement.spacedBy(if (tv) 16.dp else 10.dp),
    ) {
        if (header != null) item(key = "header", contentType = "header") { header() }
        when {
            current is LoadState.Loading -> item(key = "loading") { GuideMessage("Loading recordings…") }
            current is LoadState.Failed -> item(key = "failed") {
                Column(
                    Modifier.fillMaxWidth().padding(vertical = 32.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    LanternText(current.message, color = colors.danger, textAlign = TextAlign.Center)
                    LanternSecondaryButton("Retry", { reload += 1 }, Modifier.padding(top = 12.dp).testTag("recordings-retry"))
                }
            }
            result == null -> Unit
            !result.configured -> item(key = "message") { GuideMessage("Recordings are not configured on this Lantern server.") }
            result.items.isEmpty() && cursor == null -> item(key = "message") { GuideMessage("No recordings yet.") }
            else -> {
                if (result.items.isEmpty()) {
                    item(key = "empty-older") {
                        LanternText("No older recordings.", style = type.meta, color = colors.muted)
                    }
                }
                items(result.items, key = { it.id }, contentType = { "recording" }) { rec ->
                    RecordingCard(rec, Modifier.fillMaxWidth())
                }
                if (cursor != null) {
                    item(key = "newest") {
                        LanternSecondaryButton("Newest recordings", { cursor = null }, Modifier.fillMaxWidth().testTag("recordings-newest"))
                    }
                }
                if (result.more && result.nextCursor != null) {
                    val next = result.nextCursor
                    item(key = "older") {
                        LanternSecondaryButton("Older recordings", { cursor = next }, Modifier.fillMaxWidth().testTag("recordings-older"))
                    }
                }
            }
        }
    }
}

@Composable
private fun MainActivity.RecordingCard(rec: Recording, modifier: Modifier = Modifier) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val tv = LanternTheme.formFactor.tv
    val source = remember { MutableInteractionSource() }
    val shape = RoundedCornerShape(dimens.cardRadius)
    val title = if (rec.restricted) "Restricted recording" else rec.title.ifBlank { "Recording" }
    val description = remember(rec) { recordingCardDescription(rec) }
    Column(
        modifier
            .lanternFocus(source, dimens.cardRadius, focusedScale = 1f)
            .clip(shape)
            .drawBehind { drawRect(colors.surface2) }
            .clickable(source, ripple(color = Color.White), role = Role.Button) { go { recording(rec.id) } }
            .clearAndSetSemantics { contentDescription = description }
            .testTag("recording-${rec.id}")
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(
                Modifier.width(if (tv) 168.dp else 120.dp).aspectRatio(16f / 9f).clip(RoundedCornerShape(dimens.cardRadius)),
            ) {
                PosterArt(
                    titleId = "recording:${rec.channelName.ifBlank { rec.id }}",
                    name = title,
                    reference = "",
                    modifier = Modifier.matchParentSize(),
                    eyebrow = "RECORDING",
                    artWidth = if (tv) 168.dp else 120.dp,
                )
                val progress = recordingProgress(rec)
                if (progress != null) {
                    LanternProgressBar(progress, Modifier.align(Alignment.BottomStart))
                }
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                LanternText(title, style = type.cardTitle, maxLines = 2)
                val detail = listOfNotNull(
                    rec.channelName.takeIf { it.isNotBlank() && !rec.restricted },
                    DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(rec.startsAt)),
                    if (rec.duration > 0.0) clock(rec.duration) else null,
                ).joinToString(" · ")
                if (detail.isNotEmpty()) {
                    LanternText(detail, style = type.meta, color = colors.muted, maxLines = 2)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (isRecordingActive(rec.state)) {
                        Box(Modifier.size(6.dp).clip(RoundedCornerShape(999.dp)).background(colors.danger))
                    }
                    LanternText(recordingStateLabel(rec.state), style = type.meta, color = if (isRecordingActive(rec.state)) colors.danger else colors.textSecondary, maxLines = 1)
                    when {
                        !rec.available -> LanternText("Not playable", style = type.meta, color = colors.danger, maxLines = 1)
                        rec.completed -> LanternText("Watched", style = type.meta, color = colors.sage, maxLines = 1)
                        rec.position > 0.0 -> LanternText("Resume at ${clock(rec.position)}", style = type.meta, color = colors.textSecondary, maxLines = 1)
                    }
                }
            }
        }
    }
}

@Composable
private fun MainActivity.ChannelScreen(page: MainActivity.Page, channelId: String) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val tv = LanternTheme.formFactor.tv
    val profileId = profile.id
    var state by remember(page.gen) { mutableStateOf<LoadState<TvChannel>>(LoadState.Loading) }
    var catchupPage by remember(page.gen) { mutableStateOf<CatchupPage?>(null) }
    var catchupMessage by remember(page.gen) { mutableStateOf<String?>(null) }
    var favoritePending by remember(page.gen) { mutableStateOf(false) }
    var loadVersion by remember(page.gen) { mutableIntStateOf(0) }
    var clockTick by remember(page.gen) { mutableIntStateOf(0) }
    var receivedAt by remember(page.gen) { mutableLongStateOf(0L) }

    fun load() {
        state = LoadState.Loading
        catchupPage = null
        catchupMessage = null
        page.launch {
            try {
                val loaded = call(page, profileId) { api ->
                    TvChannel.read(api.obj("tv/channel/" + enc(channelId), profile = profileId))
                }
                if (!page.live) return@launch
                state = LoadState.Ready(loaded)
                receivedAt = SystemClock.elapsedRealtime()
                if (!loaded.sample) {
                    try {
                        val past = call(page, profileId) { api ->
                            CatchupPage.read(api.obj("tv/catchup/" + enc(loaded.id), profile = profileId), loaded.id)
                        }
                        if (page.live) catchupPage = past
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: ApiException) {
                        if (page.live && e.status != 404) catchupMessage = messageOf(e)
                    } catch (e: CatchupException) {
                        if (page.live) catchupMessage = e.message
                    } catch (e: Exception) {
                        if (page.live) catchupMessage = messageOf(e)
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live) state = LoadState.Failed(messageOf(e))
            }
        }
    }
    val revision = dataRevision
    LaunchedEffect(page.gen, revision, loadVersion) { load() }
    LaunchedEffect(page.gen) {
        while (isActive) {
            delay(GUIDE_CLOCK_REFRESH_MS)
            clockTick += 1
        }
    }

    when (val current = state) {
        is LoadState.Loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            LanternText("Loading the channel…", color = colors.muted)
        }
        is LoadState.Failed -> Column(
            Modifier.fillMaxSize().padding(horizontal = dimens.gutter),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            LanternText(current.message, color = colors.danger, textAlign = TextAlign.Center)
            LanternSecondaryButton("Retry", { loadVersion += 1 }, Modifier.padding(top = 12.dp).testTag("channel-retry"))
        }
        is LoadState.Ready -> {
            val c = current.value
            val elapsed = remember(clockTick) { (SystemClock.elapsedRealtime() - receivedAt).coerceAtLeast(0L) }
            val now = c.now
            val progress = if (now != null && !now.restricted && now.end != null) {
                GuideClock.progress(c.serverTime, now.start, now.end, elapsed)
            } else null
            val upcoming = c.programmes.filter { p ->
                val start = GuideClock.epochMillis(p.start)
                val server = GuideClock.epochMillis(c.serverTime)
                start != null && server != null && start > server && p.id != now?.id
            }
            val windowHeight = LocalWindowInfo.current.containerSize.height
            val actionLead = with(LocalDensity.current) { (windowHeight * CHANNEL_ACTION_LEAD).toDp() }
            LazyColumn(
                Modifier.fillMaxSize().testTag("channel-detail"),
                contentPadding = PaddingValues(
                    horizontal = dimens.gutter,
                    vertical = if (tv) dimens.overscanVertical else 8.dp,
                ),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                item(key = "header") {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Box(
                            Modifier.size(if (tv) 56.dp else 48.dp).clip(RoundedCornerShape(10.dp)).background(colors.surface4),
                            contentAlignment = Alignment.Center,
                        ) {
                            LanternText(
                                if (c.number > 0) c.number.toString() else "–",
                                style = type.title.merge(androidx.compose.ui.text.TextStyle(fontFamily = FontFamily.Monospace)),
                                color = colors.amber,
                            )
                        }
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            LanternText(c.name, Modifier.semantics { heading() }, type.headline, colors.text, maxLines = 2)
                            val meta = listOfNotNull(c.group.takeIf { it.isNotBlank() }, if (c.sample) "Demo channel" else null).joinToString(" · ")
                            if (meta.isNotEmpty()) LanternText(meta, style = type.meta, color = colors.muted, maxLines = 1)
                        }
                        LanternCircularButton(
                            icon = LanternIcon.Heart,
                            description = if (c.favorite) "Remove from favorites" else "Add to favorites",
                            onClick = {
                                if (favoritePending) return@LanternCircularButton
                                favoritePending = true
                                val target = !c.favorite
                                page.launch {
                                    try {
                                        call(page, profileId) { api -> api.setTvFavorite(c.id, target, profileId) }
                                        if (!page.live) return@launch
                                        val fresh = call(page, profileId) { api ->
                                            TvChannel.read(api.obj("tv/channel/" + enc(c.id), profile = profileId))
                                        }
                                        if (page.live) {
                                            state = LoadState.Ready(fresh)
                                            receivedAt = SystemClock.elapsedRealtime()
                                        }
                                    } catch (e: CancellationException) {
                                        throw e
                                    } catch (e: Exception) {
                                        if (page.live) page.say(messageOf(e))
                                    } finally {
                                        if (page.live) favoritePending = false
                                    }
                                }
                            },
                            enabled = !favoritePending,
                            active = c.favorite,
                            modifier = Modifier.testTag("channel-favorite"),
                        )
                    }
                }
                item(key = "now") {
                    Column(
                        Modifier.fillMaxWidth().clip(RoundedCornerShape(dimens.cardRadius)).background(colors.surface2).padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        LanternText("Now", style = type.eyebrow, color = colors.amber)
                        val nowTitle = now?.let { if (it.restricted) "Restricted for this profile" else it.title } ?: "No programme information"
                        LanternText(nowTitle, style = type.title, maxLines = 2)
                        if (now != null && !now.restricted && now.description.isNotBlank()) {
                            LanternText(now.description, style = type.body, color = colors.textSecondary, maxLines = 4)
                        }
                        val range = now?.let { GuideClock.rangeLabel(it.start, it.end) }
                        if (range != null) LanternText(range, style = type.meta, color = colors.muted, maxLines = 1)
                        if (progress != null) LanternProgressBar(progress)
                        val nextLine = programmeLine("Next", c.next)
                        if (nextLine != null) LanternText(nextLine, style = type.meta, color = colors.muted, maxLines = 2)
                    }
                }
                item(key = "actions") {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        when {
                            !c.available -> LanternText("This channel is unavailable right now.", style = type.body, color = colors.danger)
                            !c.playbackAllowed -> LanternText("This programme is not available for this profile right now.", style = type.body, color = colors.danger)
                            else -> LanternPrimaryButton(
                                label = "Watch live",
                                onClick = { go { PlayerScreen.live(this@ChannelScreen, c) } },
                                icon = LanternIcon.Play,
                                modifier = Modifier.fillMaxWidth().focusScrollLead(top = actionLead).testTag("watch-live"),
                            )
                        }
                        val past = catchupPage
                        if (past != null) {
                            if (past.status.available) {
                                val view = CatchupView(profileId, c, past.status, past.programmes, past.next, -1)
                                LanternPrimaryButton(
                                    label = "Earlier programmes",
                                    onClick = { go { catchup(c, view) } },
                                    modifier = Modifier.fillMaxWidth().focusScrollLead(top = actionLead).testTag("earlier-programmes"),
                                )
                            } else {
                                past.status.message?.let { LanternText(it, style = type.meta, color = colors.muted, maxLines = 4) }
                            }
                        }
                        catchupMessage?.let { LanternText(it, style = type.meta, color = colors.muted, maxLines = 4) }
                    }
                }
                if (upcoming.isNotEmpty()) {
                    item(key = "upcoming-title") {
                        LanternText("Upcoming", Modifier.semantics { heading() }, type.title, colors.text, maxLines = 1)
                    }
                    items(upcoming, key = { it.id }, contentType = { "programme" }) { programme ->
                        ProgrammeRow(programme)
                    }
                }
            }
        }
    }
}

@Composable
private fun ProgrammeRow(p: TvProgramme) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val source = remember { MutableInteractionSource() }
    val reachable = if (LanternTheme.formFactor.tv) {
        Modifier
            .lanternFocus(source, dimens.cardRadius, focusedScale = 1f)
            .focusable(interactionSource = source)
            .semantics(mergeDescendants = true) {}
    } else {
        Modifier
    }
    Column(
        Modifier.fillMaxWidth().then(reachable).clip(RoundedCornerShape(dimens.cardRadius)).background(colors.surface2).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        val title = if (p.restricted) "Restricted for this profile" else p.title
        LanternText(title, style = type.cardTitle, maxLines = 2)
        val range = GuideClock.rangeLabel(p.start, p.end)
        if (range != null) LanternText(range, style = type.meta, color = colors.muted, maxLines = 1)
        if (!p.restricted && p.description.isNotBlank()) {
            LanternText(p.description, style = type.meta, color = colors.textSecondary, maxLines = 3)
        }
    }
}

@Composable
private fun MainActivity.CatchupScreen(page: MainActivity.Page, channel: TvChannel, initial: CatchupView?) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val tv = LanternTheme.formFactor.tv
    val profileId = profile.id
    var current by remember(page.gen) {
        mutableStateOf(initial?.takeIf { it.profileId == profileId && it.channel.id == channel.id })
    }
    var state by remember(page.gen) { mutableStateOf<LoadState<Unit>>(if (current != null) LoadState.Ready(Unit) else LoadState.Loading) }
    var reload by remember(page.gen) { mutableIntStateOf(0) }
    var loadingMore by remember(page.gen) { mutableStateOf(false) }
    var grew by remember(page.gen) { mutableStateOf(false) }
    val listState = rememberLazyListState()

    fun loadFirst() {
        state = LoadState.Loading
        page.launch {
            try {
                val first = call(page, profileId) { api ->
                    CatchupPage.read(api.obj("tv/catchup/" + enc(channel.id), profile = profileId), channel.id)
                }
                if (!page.live) return@launch
                current = CatchupView(profileId, channel, first.status, first.programmes, first.next, -1)
                state = LoadState.Ready(Unit)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live) {
                    state = LoadState.Failed(if (e is CatchupException) e.message ?: Catchup.UPDATE else messageOf(e))
                }
            }
        }
    }
    val revision = dataRevision
    LaunchedEffect(page.gen, revision, reload) {
        if (current == null) loadFirst()
    }
    val shown = current.takeIf { state is LoadState.Ready }
    val headers = if (tv) 1 else 0
    val itemIds = remember(shown?.items) { shown?.items?.map { it.id } }
    val playableIds = remember(shown?.items) { shown?.items?.filter { it.playable }?.map { it.id } }
    val anchor = remember(page.gen, shown?.focus, itemIds, tv, grew) {
        catchupAnchor(itemIds, shown?.focus ?: -1, headers, tv, grew)
    }
    val railFocus = LocalRailFocus.current
    val place = rememberPlace(
        key = Triple(page.gen, shown?.focus, itemIds?.size),
        anchor = anchor,
        scroll = remember(listState) { listState.place() },
        ids = itemIds,
        headers = headers,
        focusable = playableIds,
        takeFocus = tv,
        onUnfocused = railFocus,
    )
    LaunchedEffect(page.gen, state, tv) {
        if (tv && state is LoadState.Failed) railFocus()
    }

    Column(Modifier.fillMaxSize().background(colors.bg)) {
        when (val status = state) {
            is LoadState.Loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                LanternText("Loading past programmes…", color = colors.muted)
            }
            is LoadState.Failed -> Column(
                Modifier.fillMaxSize().padding(horizontal = dimens.gutter),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                LanternText(status.message, color = colors.danger, textAlign = TextAlign.Center)
                LanternSecondaryButton("Retry", { reload += 1 }, Modifier.padding(top = 12.dp).testTag("catchup-retry"))
            }
            is LoadState.Ready -> {
                val view = current ?: return@Column
                LazyColumn(
                    Modifier.fillMaxSize().testTag("catchup-list"),
                    state = listState,
                    contentPadding = PaddingValues(
                        horizontal = dimens.gutter,
                        vertical = if (tv) dimens.overscanVertical else 8.dp,
                    ),
                    verticalArrangement = Arrangement.spacedBy(if (tv) 12.dp else 8.dp),
                ) {
                    if (tv) {
                        item(key = "heading") {
                            LanternText(
                                "Earlier on ${channel.name}",
                                Modifier.semantics { heading() },
                                type.headline,
                                colors.text,
                                maxLines = 2,
                            )
                        }
                    }
                    if (!view.status.available) {
                        item(key = "unavailable") {
                            LanternText(
                                view.status.message ?: "Catch-up is not available for this channel.",
                                style = type.body,
                                color = colors.muted,
                                maxLines = 4,
                            )
                        }
                    } else if (view.items.isEmpty()) {
                        item(key = "empty") {
                            LanternText("No finished programmes are available for catch-up right now.", style = type.body, color = colors.muted)
                        }
                    } else {
                        items(view.items, key = { it.id }, contentType = { "catchup" }) { item ->
                            val index = view.items.indexOf(item)
                            val source = remember(item.id) { MutableInteractionSource() }
                            Column(
                                Modifier
                                    .fillMaxWidth()
                                    .then(place.modifier(item.id))
                                    .lanternFocus(source, dimens.cardRadius, focusedScale = 1f)
                                    .clip(RoundedCornerShape(dimens.cardRadius))
                                    .drawBehind { drawRect(colors.surface2) }
                                    .then(if (item.playable) Modifier.clickable(source, ripple(color = Color.White), role = Role.Button) {
                                        go { PlayerScreen.catchup(this@CatchupScreen, channel, item, view.copy(focus = index)) }
                                    } else Modifier)
                                    .testTag("catchup-${item.id}")
                                    .padding(12.dp),
                                verticalArrangement = Arrangement.spacedBy(3.dp),
                            ) {
                                val title = if (item.restricted) "Restricted for this profile" else item.title
                                LanternText(title, style = type.cardTitle, color = if (item.playable) colors.text else colors.muted, maxLines = 2)
                                LanternText(catchupTime(item.start), style = type.meta, color = colors.muted, maxLines = 1)
                                if (!item.restricted && item.description.isNotBlank()) {
                                    LanternText(item.description, style = type.meta, color = colors.textSecondary, maxLines = 2)
                                }
                                if (!item.playable) {
                                    item.message?.let { LanternText(it, style = type.meta, color = colors.muted, maxLines = 3) }
                                }
                            }
                        }
                    }
                    view.next?.let { cursor ->
                        item(key = "older") {
                            LanternSecondaryButton(
                                label = if (loadingMore) "Loading older programmes…" else "Older programmes",
                                onClick = {
                                    if (loadingMore) return@LanternSecondaryButton
                                    loadingMore = true
                                    page.launch {
                                        try {
                                            val more = call(page, profileId) { api ->
                                                CatchupPage.read(
                                                    api.obj("tv/catchup/" + enc(channel.id) + "?cursor=" + enc(cursor), profile = profileId),
                                                    channel.id,
                                                )
                                            }
                                            if (page.live) {
                                                grew = true
                                                current = view.copy(
                                                    items = view.items + more.programmes,
                                                    next = more.next,
                                                    focus = view.items.size,
                                                )
                                            }
                                        } catch (e: CancellationException) {
                                            throw e
                                        } catch (e: ApiException) {
                                            if (page.live && e.status == 409) {
                                                page.say("The past programme list changed. Showing the newest programmes again.")
                                                current = null
                                                reload += 1
                                            } else if (page.live) {
                                                page.say(messageOf(e))
                                            }
                                        } catch (e: Exception) {
                                            if (page.live) page.say(messageOf(e))
                                        } finally {
                                            if (page.live) loadingMore = false
                                        }
                                    }
                                },
                                enabled = !loadingMore,
                                modifier = Modifier.fillMaxWidth().testTag("catchup-older"),
                            )
                        }
                    }
                    item(key = "back") {
                        LanternSecondaryButton(
                            "Back to channel",
                            { go { channel(channel.id) } },
                            Modifier.fillMaxWidth().testTag("catchup-back"),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MainActivity.RecordingScreen(page: MainActivity.Page, recordingId: String) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val tv = LanternTheme.formFactor.tv
    val profileId = profile.id
    var state by remember(page.gen) { mutableStateOf<LoadState<Recording>>(LoadState.Loading) }
    var reload by remember(page.gen) { mutableIntStateOf(0) }
    fun load() {
        state = LoadState.Loading
        page.launch {
            try {
                val r = call(page, profileId) { api ->
                    Recording.read(api.obj("recordings/" + enc(recordingId), profile = profileId))
                }
                if (page.live) state = LoadState.Ready(r)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live) state = LoadState.Failed(messageOf(e))
            }
        }
    }
    val revision = dataRevision
    LaunchedEffect(page.gen, revision, reload) { load() }
    when (val current = state) {
        is LoadState.Loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            LanternText("Loading the recording…", color = colors.muted)
        }
        is LoadState.Failed -> Column(
            Modifier.fillMaxSize().padding(horizontal = dimens.gutter),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            LanternText(current.message, color = colors.danger, textAlign = TextAlign.Center)
            LanternSecondaryButton("Retry", { reload += 1 }, Modifier.padding(top = 12.dp).testTag("recording-retry"))
        }
        is LoadState.Ready -> {
            val r = current.value
            val title = if (r.restricted) "Restricted recording" else r.title.ifBlank { "Recording" }
            val resume = if (r.completed) 0.0 else r.position
            Column(
                Modifier.fillMaxSize().testTag("recording-detail"),
                verticalArrangement = Arrangement.Top,
            ) {
                LazyColumn(
                    Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(
                        horizontal = dimens.gutter,
                        vertical = if (tv) dimens.overscanVertical else 8.dp,
                    ),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    item(key = "header") {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            LanternText(title, Modifier.semantics { heading() }, type.headline, colors.text, maxLines = 2)
                            LanternText(recordingCaption(r), style = type.meta, color = colors.muted, maxLines = 2)
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                if (isRecordingActive(r.state)) {
                                    Box(Modifier.size(6.dp).clip(RoundedCornerShape(999.dp)).background(colors.danger))
                                }
                                LanternText(recordingStateLabel(r.state), style = type.meta, color = if (isRecordingActive(r.state)) colors.danger else colors.textSecondary)
                                if (!r.restricted && r.channelName.isNotBlank()) {
                                    LanternText("· ${r.channelName}", style = type.meta, color = colors.muted, maxLines = 1)
                                }
                                if (r.duration > 0.0) {
                                    LanternText("· ${clock(r.duration)}", style = type.meta, color = colors.muted, maxLines = 1)
                                }
                            }
                        }
                    }
                    if (!r.restricted && r.description.isNotBlank()) {
                        item(key = "description") {
                            LanternText(r.description, style = type.body, color = colors.textSecondary, maxLines = 8)
                        }
                    }
                    if (r.message.isNotBlank()) {
                        item(key = "message") {
                            LanternText(r.message, style = type.meta, color = colors.muted, maxLines = 4)
                        }
                    }
                    if (!r.own && r.ownerName.isNotBlank() && !r.restricted) {
                        item(key = "owner") {
                            LanternText("Scheduled by ${r.ownerName}", style = type.meta, color = colors.muted, maxLines = 1)
                        }
                    }
                    item(key = "actions") {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            when {
                                r.restricted -> LanternText("This recording is restricted for this profile.", style = type.body, color = colors.muted)
                                !r.available -> LanternText("This recording cannot be played right now.", style = type.body, color = colors.muted)
                                resume > 0.0 -> {
                                    LanternPrimaryButton(
                                        label = "Resume at ${clock(resume)}",
                                        onClick = { go { PlayerScreen.recording(this@RecordingScreen, r, resume) } },
                                        icon = LanternIcon.Play,
                                        modifier = Modifier.fillMaxWidth().testTag("recording-resume"),
                                    )
                                    LanternSecondaryButton(
                                        "Play from the beginning",
                                        { go { PlayerScreen.recording(this@RecordingScreen, r, 0.0) } },
                                        Modifier.fillMaxWidth().testTag("recording-restart"),
                                    )
                                }
                                else -> LanternPrimaryButton(
                                    label = "Play",
                                    onClick = { go { PlayerScreen.recording(this@RecordingScreen, r, 0.0) } },
                                    icon = LanternIcon.Play,
                                    modifier = Modifier.fillMaxWidth().testTag("recording-play"),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
