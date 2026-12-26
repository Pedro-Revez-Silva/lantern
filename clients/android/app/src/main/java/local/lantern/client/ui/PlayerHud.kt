package local.lantern.client.ui

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.indication
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import local.lantern.client.model.clock
import local.lantern.client.ui.components.LanternIcon
import local.lantern.client.ui.components.LanternIconImage
import local.lantern.client.ui.components.LanternPrimaryButton
import local.lantern.client.ui.components.LanternSecondaryButton
import local.lantern.client.ui.components.LanternSheet
import local.lantern.client.ui.components.LanternText
import local.lantern.client.ui.theme.DmSans
import local.lantern.client.ui.theme.FormFactor
import local.lantern.client.ui.theme.LanternTheme
import local.lantern.client.ui.theme.lanternFocus
import local.lantern.client.ui.theme.sidewaysFocusKept
import local.lantern.client.ui.theme.verticalFocusOnly

enum class HudFocus { None, PlayPause, Scrub, FirstOption, FirstMessage, Recovery }

sealed interface HudSheetEntry

data class HudSheetRow(
    val label: String,
    val selected: Boolean = false,
    val enabled: Boolean = true,
    val detail: String? = null,
    val onClick: () -> Unit,
) : HudSheetEntry

enum class HudTextKind { Notice, Meta, Body }

data class HudSheetText(val text: String, val kind: HudTextKind = HudTextKind.Meta) : HudSheetEntry

data class HudSheetButton(val label: String, val tag: String? = null, val danger: Boolean = false, val onClick: () -> Unit)

data class HudSheetState(
    val title: String,
    val entries: List<HudSheetEntry> = emptyList(),
    val buttons: List<HudSheetButton> = emptyList(),
)

data class HudAction(val label: String, val tag: String? = null, val onClick: () -> Unit)

class PlayerHudState {
    var visible by mutableStateOf(true)
    var title by mutableStateOf("")
    var subtitle by mutableStateOf("")
    var badge by mutableStateOf<String?>(null)
    var isLive by mutableStateOf(false)
    var isCatchup by mutableStateOf(false)
    var isVod by mutableStateOf(false)
    var playing by mutableStateOf(false)
    var buffering by mutableStateOf(false)
    var ended by mutableStateOf(false)
    var timeText by mutableStateOf("")
    var durationText by mutableStateOf("")
    var positionSeconds by mutableStateOf(0.0)
    var durationSeconds by mutableStateOf(0.0)
    var canSeek by mutableStateOf(false)
    var liveLabel by mutableStateOf("")
    var statusText by mutableStateOf("")
    var notes by mutableStateOf<List<String>>(emptyList())
    var captionText by mutableStateOf("")
    var messageText by mutableStateOf("")
    var messageActions by mutableStateOf<List<HudAction>>(emptyList())
    var messageTransient by mutableStateOf(false)
    var recoveryText by mutableStateOf<String?>(null)
    var recoveryActions by mutableStateOf<List<HudAction>>(emptyList())
    var sheet by mutableStateOf<HudSheetState?>(null)
    var livePaused by mutableStateOf(false)
    var liveCapAvailable by mutableStateOf(false)
    var liveCanPlayPause by mutableStateOf(false)
    var liveCanBack30 by mutableStateOf(false)
    var liveCanForward30 by mutableStateOf(false)
    var liveWindowOldest by mutableStateOf<Double?>(null)
    var liveWindowLive by mutableStateOf<Double?>(null)
    var liveWindowPosition by mutableStateOf<Double?>(null)
    var liveWindowBehind by mutableStateOf("")
    var liveWindowStartLabel by mutableStateOf("")
    var liveWindowLiveLabel by mutableStateOf("")
    var programmeProgress by mutableStateOf<Float?>(null)
    var programmeLabel by mutableStateOf<String?>(null)
    var showAudio by mutableStateOf(false)
    var showCaptions by mutableStateOf(true)
    var showQuality by mutableStateOf(false)
    var showVersion by mutableStateOf(false)
    var showMore by mutableStateOf(true)
    var showReturnLive by mutableStateOf(false)
    var dragActive by mutableStateOf(false)
    var cancelScrubToken by mutableIntStateOf(0)
    var focusEvent by mutableIntStateOf(0)
    var focusTarget by mutableStateOf(HudFocus.None)
}

class HudCallbacks(
    val back: () -> Unit,
    val togglePlay: () -> Unit,
    val seekBy: (Double) -> Unit,
    val seekCommit: (Double) -> Unit,
    val toggleControls: () -> Unit,
    val scrubDrag: (Boolean) -> Unit,
    val cancelScrub: () -> Unit,
    val livePause: () -> Unit,
    val liveMove: (Double) -> Unit,
    val liveReturn: () -> Unit,
    val audio: () -> Unit,
    val captions: () -> Unit,
    val quality: () -> Unit,
    val version: () -> Unit,
    val more: () -> Unit,
    val closeSheet: () -> Unit,
)

@Composable
fun PlayerHudHost(state: PlayerHudState, callbacks: HudCallbacks, leanback: Boolean) {
    val widthDp = with(LocalDensity.current) { LocalWindowInfo.current.containerSize.width.toDp() }
    val formFactor = FormFactor.of(leanback, widthDp.value.toInt())
    LanternTheme(formFactor) {
        PlayerHud(state, callbacks)
    }
}

private val HudWhite = Color.White
private val HudWhiteSecondary = Color(0xFFC3C5CA)
private val HudTrack = Color.White.copy(alpha = 0.18f)
private val HudBuffered = Color.White.copy(alpha = 0.32f)
private val HudButtonFill = Color.Black.copy(alpha = 0.38f)
private val HudButtonBorder = Color.White.copy(alpha = 0.16f)

@Composable
private fun HudCircleButton(
    label: String,
    description: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    tag: String,
    size: Dp = 56.dp,
    icon: LanternIcon? = null,
    primary: Boolean = false,
) {
    val colors = LanternTheme.colors
    val tv = LanternTheme.formFactor.tv
    val source = remember { MutableInteractionSource() }
    val focused by source.collectIsFocusedAsState()
    val shape = CircleShape
    Column(
        modifier
            .alpha(if (enabled) 1f else 0.4f)
            .semantics { if (!enabled) disabled() }
            .clickable(source, null, enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = description }
            .testTag(tag),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(if (tv) 10.dp else 2.dp),
    ) {
        Box(
            Modifier
                .then(if (tv) Modifier.lanternFocus(source, 999.dp, focusedScale = 1.04f) else Modifier)
                .size(size)
                .clip(shape)
                .drawBehind { drawRect(if (primary) colors.amber else HudButtonFill) }
                .indication(source, ripple(color = Color.White))
                .border(1.dp, if (focused) colors.amber else HudButtonBorder, shape),
            contentAlignment = Alignment.Center,
        ) {
            if (icon != null) {
                LanternIconImage(icon, tint = if (primary) colors.onAmber else HudWhite, size = size * 0.42f, filled = true)
            } else {
                LanternText(
                    label,
                    style = LanternTheme.type.label.merge(androidx.compose.ui.text.TextStyle(fontSize = 13.sp, fontWeight = FontWeight(650))),
                    color = if (primary) colors.onAmber else HudWhite,
                    maxLines = 1,
                )
            }
        }
        if (icon != null) {
            LanternText(
                label,
                style = LanternTheme.type.meta.merge(androidx.compose.ui.text.TextStyle(fontSize = 11.sp)),
                color = HudWhiteSecondary,
                maxLines = 1,
            )
        }
    }
}

@Composable
private fun HudPill(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    tag: String = "",
    primary: Boolean = false,
) {
    val colors = LanternTheme.colors
    val source = remember { MutableInteractionSource() }
    val focused by source.collectIsFocusedAsState()
    val shape = RoundedCornerShape(999.dp)
    Row(
        modifier
            .alpha(if (enabled) 1f else 0.42f)
            .semantics { if (!enabled) disabled() }
            .then(if (LanternTheme.formFactor.tv) Modifier.lanternFocus(source, 999.dp, focusedScale = 1.04f) else Modifier)
            .defaultMinSize(minHeight = if (LanternTheme.formFactor.tv) 44.dp else 36.dp)
            .clip(shape)
            .drawBehind { drawRect(if (primary) colors.amber else HudButtonFill) }
            .border(1.dp, if (primary) Color.Transparent else if (focused) colors.amber else HudButtonBorder, shape)
            .clickable(source, ripple(color = Color.White), enabled, role = Role.Button, onClick = onClick)
            .then(if (tag.isNotEmpty()) Modifier.testTag(tag) else Modifier)
            .padding(horizontal = 14.dp, vertical = 7.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        LanternText(
            label,
            style = LanternTheme.type.label.merge(androidx.compose.ui.text.TextStyle(fontSize = if (LanternTheme.formFactor.tv) 16.sp else 14.sp)),
            color = if (primary) colors.onAmber else HudWhite,
            maxLines = 1,
        )
    }
}

internal fun scrubPointerKey(canSeek: Boolean, durationSeconds: Double): Pair<Boolean, Boolean> =
    canSeek to (durationSeconds > 0.0)

internal fun scrubPositionFor(xPx: Float, widthPx: Int, durationSeconds: Double): Double? {
    if (widthPx <= 0 || durationSeconds <= 0.0) return null
    return (xPx / widthPx).coerceIn(0f, 1f) * durationSeconds
}

internal suspend fun runScrubDragScope(
    isDragging: () -> Boolean,
    cancelDrag: () -> Unit,
    block: suspend () -> Unit,
) {
    try {
        block()
    } finally {
        if (isDragging()) {
            cancelDrag()
        }
    }
}

@Composable
private fun HudScrubBar(
    state: PlayerHudState,
    callbacks: HudCallbacks,
    modifier: Modifier = Modifier,
) {
    val colors = LanternTheme.colors
    var preview by remember { mutableStateOf<Double?>(null) }
    var dragging by remember { mutableStateOf(false) }
    var widthPx by remember { mutableIntStateOf(0) }
    val source = remember { MutableInteractionSource() }
    val focused by source.collectIsFocusedAsState()
    val focus = remember { FocusRequester() }
    val duration = state.durationSeconds
    val currentDuration by rememberUpdatedState(duration)
    val currentWidthPx by rememberUpdatedState(widthPx)
    val currentCallbacks by rememberUpdatedState(callbacks)
    val pointerKey = scrubPointerKey(state.canSeek, duration)
    val position = preview ?: state.positionSeconds
    val fraction = if (duration > 0.0) (position / duration).coerceIn(0.0, 1.0).toFloat() else 0f
    LaunchedEffect(state.cancelScrubToken) {
        if (state.cancelScrubToken > 0 && (dragging || preview != null)) {
            dragging = false
            preview = null
            currentCallbacks.scrubDrag(false)
        }
    }
    Box(
        modifier
            .fillMaxWidth()
            .height(56.dp)
            .onSizeChangedCompat { widthPx = it }
            .focusRequester(focus)
            .focusable(interactionSource = source)
            .onKeyEvent { event ->
                if (event.type != KeyEventType.KeyDown) return@onKeyEvent false
                when (event.key) {
                    Key.DirectionLeft -> {
                        callbacks.seekBy(-10.0)
                        true
                    }
                    Key.DirectionRight -> {
                        callbacks.seekBy(30.0)
                        true
                    }
                    else -> false
                }
            }
            .pointerInput(pointerKey.first, pointerKey.second) {
                if (!pointerKey.first || !pointerKey.second) return@pointerInput
                runScrubDragScope(
                    isDragging = { dragging },
                    cancelDrag = {
                        dragging = false
                        preview = null
                        currentCallbacks.scrubDrag(false)
                    },
                ) {
                    detectDragGestures(
                        onDragStart = { offset ->
                            dragging = true
                            currentCallbacks.scrubDrag(true)
                            scrubPositionFor(offset.x, currentWidthPx, currentDuration)?.let {
                                preview = it
                            }
                        },
                        onDrag = { change, _ ->
                            if (!dragging) return@detectDragGestures
                            scrubPositionFor(change.position.x, currentWidthPx, currentDuration)?.let {
                                preview = it
                            }
                        },
                        onDragEnd = {
                            if (!dragging) return@detectDragGestures
                            val target = preview
                            dragging = false
                            preview = null
                            currentCallbacks.scrubDrag(false)
                            if (target != null) currentCallbacks.seekCommit(target)
                        },
                        onDragCancel = {
                            if (!dragging) return@detectDragGestures
                            dragging = false
                            preview = null
                            currentCallbacks.scrubDrag(false)
                        },
                    )
                }
            }
            .semantics {
                contentDescription = "Seek"
                progressBarRangeInfo = ProgressBarRangeInfo(fraction, 0f..1f)
                stateDescription = clock(position)
            }
            .testTag("scrub-bar"),
        contentAlignment = Alignment.CenterStart,
    ) {
        Canvas(Modifier.fillMaxWidth().height(56.dp)) {
            val trackHeight = if (focused || preview != null) 6.dp.toPx() else 4.dp.toPx()
            val cy = size.height / 2
            val radius = CornerRadius(trackHeight / 2, trackHeight / 2)
            drawRoundRect(
                color = HudTrack,
                topLeft = Offset(0f, cy - trackHeight / 2),
                size = Size(size.width, trackHeight),
                cornerRadius = radius,
            )
            if (state.canSeek) {
                drawRoundRect(
                    color = colors.amber,
                    topLeft = Offset(0f, cy - trackHeight / 2),
                    size = Size(size.width * fraction, trackHeight),
                    cornerRadius = radius,
                )
            }
            if (focused || preview != null) {
                val thumbRadius = 7.dp.toPx()
                drawCircle(
                    color = HudWhite,
                    radius = thumbRadius,
                    center = Offset(size.width * fraction, cy),
                )
                drawCircle(
                    color = colors.amber,
                    radius = thumbRadius - 2.dp.toPx(),
                    center = Offset(size.width * fraction, cy),
                )
            }
        }
        if (preview != null) {
            val previewFraction = fraction
            Box(
                Modifier
                    .fillMaxWidth()
                    .padding(bottom = 34.dp),
            ) {
                Box(
                    Modifier
                        .align(Alignment.TopStart)
                        .fillMaxWidth(previewFraction.coerceIn(0.02f, 0.98f)),
                    contentAlignment = Alignment.TopEnd,
                ) {
                    LanternText(
                        clock(preview ?: 0.0),
                        Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .background(Color.Black.copy(alpha = 0.82f))
                            .padding(horizontal = 8.dp, vertical = 3.dp),
                        LanternTheme.type.meta.merge(androidx.compose.ui.text.TextStyle(fontFamily = FontFamily.Monospace)),
                        HudWhite,
                        maxLines = 1,
                    )
                }
            }
        }
    }
}

private fun Modifier.onSizeChangedCompat(block: (Int) -> Unit): Modifier =
    this.onSizeChanged { block(it.width) }

@Composable
private fun HudLiveBar(state: PlayerHudState) {
    val colors = LanternTheme.colors
    val cap = state.liveCapAvailable
    val windowOldest = state.liveWindowOldest
    val windowLive = state.liveWindowLive
    val windowPosition = state.liveWindowPosition
    if (cap && windowOldest != null && windowLive != null && windowLive > windowOldest) {
        val fraction = windowPosition?.let { ((it - windowOldest) / (windowLive - windowOldest)).coerceIn(0.0, 1.0).toFloat() }
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Box(Modifier.fillMaxWidth().height(8.dp)) {
                Canvas(Modifier.fillMaxSize()) {
                    val cy = size.height / 2
                    val h = 4.dp.toPx()
                    val radius = CornerRadius(h / 2, h / 2)
                    drawRoundRect(HudTrack, Offset(0f, cy - h / 2), Size(size.width, h), radius)
                    if (fraction != null) {
                        drawRoundRect(colors.amber, Offset(0f, cy - h / 2), Size(size.width * fraction, h), radius)
                        drawCircle(HudWhite, 6.dp.toPx(), Offset(size.width * fraction, cy))
                        drawCircle(colors.amber, 4.dp.toPx(), Offset(size.width * fraction, cy))
                    }
                }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                if (state.liveWindowStartLabel.isNotEmpty()) {
                    LanternText(
                        state.liveWindowStartLabel,
                        Modifier.testTag("live-window-start"),
                        LanternTheme.type.meta.merge(androidx.compose.ui.text.TextStyle(fontFamily = FontFamily.Monospace)),
                        HudWhiteSecondary,
                        maxLines = 1,
                    )
                }
                if (state.liveWindowBehind.isNotEmpty()) {
                    LanternText(
                        state.liveWindowBehind,
                        Modifier.testTag("live-behind"),
                        LanternTheme.type.meta,
                        if (state.liveWindowBehind == "Live") colors.sage else colors.amber,
                        maxLines = 1,
                    )
                }
                if (state.liveWindowLiveLabel.isNotEmpty()) {
                    LanternText(
                        state.liveWindowLiveLabel,
                        Modifier.testTag("live-window-live"),
                        LanternTheme.type.meta.merge(androidx.compose.ui.text.TextStyle(fontFamily = FontFamily.Monospace)),
                        HudWhiteSecondary,
                        maxLines = 1,
                    )
                }
            }
        }
        return
    }
    val programme = state.programmeProgress
    if (programme != null) {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            LanternText(
                state.programmeLabel ?: "Now",
                style = LanternTheme.type.meta,
                color = HudWhiteSecondary,
                maxLines = 1,
            )
            Box(Modifier.fillMaxWidth().height(4.dp).clip(RoundedCornerShape(2.dp))) {
                Canvas(Modifier.fillMaxSize()) {
                    drawRect(HudTrack)
                    drawRect(colors.amber, size = Size(size.width * programme, size.height))
                }
            }
        }
    }
}

@Composable
private fun HudCaptions(state: PlayerHudState, visible: Boolean) {
    val tv = LanternTheme.formFactor.tv
    if (state.captionText.isEmpty()) return
    BoxWithConstraints(
        Modifier
            .fillMaxSize()
            .padding(horizontal = if (tv) 96.dp else 24.dp),
        contentAlignment = Alignment.BottomCenter,
    ) {
        val lifted = animateDpAsState(
            if (visible) maxHeight / 2 + (if (tv) 60.dp else 56.dp) else (if (tv) 64.dp else 48.dp),
            label = "captionLift",
        )
        Box(
            Modifier
                .padding(bottom = lifted.value)
                .clip(RoundedCornerShape(4.dp))
                .background(Color.Black.copy(alpha = 0.62f))
                .padding(horizontal = 12.dp, vertical = 5.dp),
        ) {
            BasicText(
                text = state.captionText,
                style = LanternTheme.type.body.merge(
                    androidx.compose.ui.text.TextStyle(
                        fontFamily = DmSans,
                        fontWeight = FontWeight(600),
                        fontSize = if (tv) 28.sp else 18.sp,
                        lineHeight = if (tv) 36.sp else 24.sp,
                        color = HudWhite,
                        textAlign = TextAlign.Center,
                    ),
                ),
                modifier = Modifier.testTag("captions-text"),
            )
        }
    }
}

@Composable
private fun HudSpinner(modifier: Modifier = Modifier) {
    val colors = LanternTheme.colors
    val turn = rememberInfiniteTransition(label = "hudSpinner").animateFloatCompat()
    Canvas(modifier.size(44.dp)) {
        val width = 3.dp.toPx()
        rotate(turn()) {
            drawArc(
                color = colors.amber,
                startAngle = 0f,
                sweepAngle = 270f,
                useCenter = false,
                topLeft = Offset(width / 2, width / 2),
                size = Size(size.width - width, size.height - width),
                style = Stroke(width, cap = StrokeCap.Round),
            )
        }
    }
}

@Composable
private fun androidx.compose.animation.core.InfiniteTransition.animateFloatCompat(): () -> Float {
    val value = animateFloat(
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(tween(1000, easing = LinearEasing)),
        label = "hudSpinnerTurn",
    )
    return { value.value }
}

@Composable
private fun HudSheetView(
    sheet: HudSheetState,
    callbacks: HudCallbacks,
    tv: Boolean,
) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dismiss: () -> Unit = callbacks.closeSheet
    val first = remember(sheet.title, sheet.entries.size, sheet.buttons.size) { FocusRequester() }
    LaunchedEffect(sheet.title, sheet.entries.size, sheet.buttons.size) {
        if (!tv) return@LaunchedEffect
        withFrameNanos { }
        runCatching { first.requestFocus() }
    }
    val focusRow = hudSheetFocusRow(sheet)
    LanternSheet(sheet.title, onDismiss = dismiss) {
        var rowIndex = 0
        var focusAttached = focusRow >= 0
        for (entry in sheet.entries) {
            when (entry) {
                is HudSheetText -> {
                    val color = when (entry.kind) {
                        HudTextKind.Notice -> colors.amber
                        HudTextKind.Meta -> colors.muted
                        HudTextKind.Body -> colors.textSecondary
                    }
                    LanternText(entry.text, style = if (entry.kind == HudTextKind.Body) type.body else type.meta, color = color)
                }
                is HudSheetRow -> {
                    val index = rowIndex++
                    val source = remember(index, entry.label) { MutableInteractionSource() }
                    val shape = RoundedCornerShape(LanternTheme.dimens.cardRadius)
                    val ink = when {
                        !entry.enabled -> colors.faint
                        entry.selected -> colors.amber
                        else -> colors.text
                    }
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .then(if (index == focusRow) Modifier.focusRequester(first) else Modifier)
                            .alpha(if (entry.enabled) 1f else 0.48f)
                            .semantics { if (!entry.enabled) disabled() }
                            .lanternFocus(source, LanternTheme.dimens.cardRadius, focusedScale = 1f)
                            .clip(shape)
                            .drawBehind { drawRect(if (entry.selected) colors.amberTint else colors.surface2) }
                            .clickable(source, ripple(color = Color.White), entry.enabled, role = Role.Button) {
                                entry.onClick()
                            }
                            .testTag("sheet-option-$index")
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(3.dp),
                    ) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            LanternText(entry.label, Modifier.weight(1f), type.label, ink, maxLines = 3)
                            if (entry.selected) LanternIconImage(LanternIcon.Check, tint = colors.amber, size = 18.dp)
                        }
                        if (!entry.detail.isNullOrBlank()) {
                            LanternText(entry.detail, style = type.meta, color = colors.muted, maxLines = 3)
                        }
                    }
                }
            }
        }
        for (button in sheet.buttons) {
            val tag = button.tag
            val mod = if (!focusAttached) Modifier.focusRequester(first) else Modifier
            if (button.danger) {
                LanternSecondaryButton(
                    button.label,
                    button.onClick,
                    mod.fillMaxWidth().then(if (tag != null) Modifier.testTag(tag) else Modifier),
                    danger = true,
                )
            } else {
                LanternSecondaryButton(
                    button.label,
                    button.onClick,
                    mod.fillMaxWidth().then(if (tag != null) Modifier.testTag(tag) else Modifier),
                )
            }
            focusAttached = true
        }
    }
}

@Composable
private fun HudActionButtons(
    actions: List<HudAction>,
    focusTarget: HudFocus,
    focusEvent: Int,
) {
    if (actions.isEmpty()) return
    val focus = remember(actions) { FocusRequester() }
    LaunchedEffect(focusEvent, focusTarget, actions.size) {
        if (focusTarget == HudFocus.FirstMessage || focusTarget == HudFocus.Recovery) {
            withFrameNanos { }
            runCatching { focus.requestFocus() }
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        actions.forEachIndexed { index, action ->
            val mod = Modifier
                .fillMaxWidth()
                .then(if (index == 0) Modifier.focusRequester(focus) else Modifier)
                .then(if (action.tag != null) Modifier.testTag(action.tag) else Modifier)
            LanternPrimaryButton(
                label = action.label,
                onClick = action.onClick,
                modifier = mod,
            )
        }
    }
}

@Composable
fun PlayerHud(state: PlayerHudState, callbacks: HudCallbacks) {
    val colors = LanternTheme.colors
    val tv = LanternTheme.formFactor.tv
    val gutter = if (tv) 48.dp else 16.dp
    val vertical = if (tv) 27.dp else 12.dp
    val playPauseFocus = remember { FocusRequester() }
    val optionsFocus = remember { FocusRequester() }
    LaunchedEffect(state.focusEvent, state.focusTarget, state.visible, state.sheet != null) {
        if (state.sheet != null) return@LaunchedEffect
        withFrameNanos { }
        when (state.focusTarget) {
            HudFocus.PlayPause -> {
                val reached = runCatching { playPauseFocus.requestFocus() }.getOrDefault(false)
                if (!reached) runCatching { optionsFocus.requestFocus() }
            }
            HudFocus.Scrub, HudFocus.FirstOption, HudFocus.FirstMessage, HudFocus.Recovery, HudFocus.None -> Unit
        }
    }
    Box(
        Modifier
            .fillMaxSize()
            .semantics { testTagsAsResourceId = true }
            .then(if (!state.visible) Modifier.semantics { contentDescription = "Show playback controls" } else Modifier)
            .pointerInput(state.visible, state.ended) {
                detectTapGestures { callbacks.toggleControls() }
            },
    ) {
        HudCaptions(state, state.visible)
        if (state.buffering && state.sheet == null) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Box(
                    Modifier
                        .size(72.dp)
                        .clip(CircleShape)
                        .background(Color.Black.copy(alpha = 0.45f)),
                    contentAlignment = Alignment.Center,
                ) {
                    HudSpinner()
                }
            }
        }
        if (state.visible) {
            Box(
                Modifier
                    .fillMaxSize()
                    .testTag("player-hud"),
            ) {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(if (tv) 112.dp else 104.dp)
                        .background(
                            Brush.verticalGradient(
                                listOf(Color.Black.copy(alpha = 0.72f), Color.Transparent),
                            ),
                        ),
                )
                val recovery = state.recoveryText
                val message = state.messageText
                val choices = if (!recovery.isNullOrEmpty()) state.recoveryActions else state.messageActions
                val modal = !recovery.isNullOrEmpty() || (message.isNotEmpty() && choices.isNotEmpty())
                Column(
                    Modifier
                        .fillMaxWidth()
                        .align(Alignment.TopStart)
                        .windowInsetsPadding(WindowInsets.safeDrawing)
                        .padding(horizontal = gutter, vertical = vertical),
                    verticalArrangement = Arrangement.spacedBy(if (tv) 14.dp else 8.dp),
                ) {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        val backSource = remember { MutableInteractionSource() }
                        Box(
                            Modifier
                                .verticalFocusOnly()
                                .then(if (tv) Modifier.lanternFocus(backSource, 999.dp, focusedScale = 1.04f) else Modifier)
                                .size(44.dp)
                                .clip(CircleShape)
                                .background(Color.Black.copy(alpha = 0.35f))
                                .clickable(backSource, ripple(color = Color.White), role = Role.Button, onClick = callbacks.back)
                                .semantics { contentDescription = "Back" }
                                .testTag("player-back"),
                            contentAlignment = Alignment.Center,
                        ) {
                            LanternIconImage(LanternIcon.Back, tint = HudWhite, size = 24.dp)
                        }
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                            LanternText(state.title, style = LanternTheme.type.cardTitle.merge(androidx.compose.ui.text.TextStyle(fontSize = if (tv) 20.sp else 15.sp)), color = HudWhite, maxLines = 1)
                            if (state.subtitle.isNotBlank()) {
                                LanternText(state.subtitle, style = LanternTheme.type.meta, color = HudWhiteSecondary, maxLines = 1)
                            }
                        }
                        if (!state.badge.isNullOrBlank()) {
                            Row(
                                Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(Color.Black.copy(alpha = 0.45f))
                                    .border(1.dp, if (state.badge == "LIVE") colors.amber else HudButtonBorder, RoundedCornerShape(999.dp))
                                    .padding(horizontal = 10.dp, vertical = 4.dp),
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                if (state.badge == "LIVE") {
                                    Box(Modifier.size(6.dp).clip(CircleShape).background(colors.amber))
                                }
                                LanternText(
                                    state.badge ?: "",
                                    style = LanternTheme.type.meta,
                                    color = if (state.badge == "LIVE") colors.amber else HudWhite,
                                    maxLines = 1,
                                )
                            }
                        }
                    }
                }
                if (!modal) {
                    Box(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing), contentAlignment = Alignment.Center) {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(if (tv) 28.dp else 22.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            when {
                                state.isLive && state.liveCapAvailable -> {
                                    HudCircleButton(
                                        label = "−30s",
                                        description = "−30s",
                                        onClick = { callbacks.liveMove(-30.0) },
                                        enabled = state.liveCanBack30,
                                        tag = "seek-back",
                                    )
                                    HudCircleButton(
                                        label = if (state.livePaused) "Play" else "Pause",
                                        description = if (state.livePaused) "Play" else "Pause",
                                        onClick = callbacks.livePause,
                                        modifier = Modifier.focusRequester(playPauseFocus),
                                        enabled = state.liveCanPlayPause,
                                        tag = "play-pause",
                                        size = if (tv) 72.dp else 64.dp,
                                        icon = if (state.livePaused) LanternIcon.Play else LanternIcon.Pause,
                                        primary = true,
                                    )
                                    HudCircleButton(
                                        label = "+30s",
                                        description = "+30s",
                                        onClick = { callbacks.liveMove(30.0) },
                                        enabled = state.liveCanForward30,
                                        tag = "seek-forward",
                                    )
                                }
                                state.isLive -> {
                                    HudCircleButton(
                                        label = if (state.livePaused) "Play" else "Pause",
                                        description = if (state.livePaused) "Play" else "Pause",
                                        onClick = callbacks.livePause,
                                        modifier = Modifier.focusRequester(playPauseFocus),
                                        enabled = false,
                                        tag = "play-pause",
                                        size = if (tv) 72.dp else 64.dp,
                                        icon = if (state.livePaused) LanternIcon.Play else LanternIcon.Pause,
                                        primary = false,
                                    )
                                }
                                else -> {
                                    HudCircleButton(
                                        label = "−10s",
                                        description = "−10s",
                                        onClick = { callbacks.seekBy(-10.0) },
                                        enabled = state.canSeek,
                                        tag = "seek-back",
                                    )
                                    HudCircleButton(
                                        label = if (state.playing) "Pause" else "Play",
                                        description = if (state.playing) "Pause" else "Play",
                                        onClick = callbacks.togglePlay,
                                        modifier = Modifier.focusRequester(playPauseFocus),
                                        enabled = !state.ended,
                                        tag = "play-pause",
                                        size = if (tv) 72.dp else 64.dp,
                                        icon = if (state.playing) LanternIcon.Pause else LanternIcon.Play,
                                        primary = true,
                                    )
                                    HudCircleButton(
                                        label = "+30s",
                                        description = "+30s",
                                        onClick = { callbacks.seekBy(30.0) },
                                        enabled = state.canSeek,
                                        tag = "seek-forward",
                                    )
                                }
                            }
                        }
                    }
                }
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(if (tv) 270.dp else 240.dp)
                        .align(Alignment.BottomStart)
                        .background(
                            Brush.verticalGradient(
                                listOf(Color.Transparent, Color.Black.copy(alpha = 0.55f), Color.Black.copy(alpha = 0.86f)),
                            ),
                        ),
                )
                Column(
                    Modifier
                        .fillMaxWidth()
                        .align(Alignment.BottomStart)
                        .windowInsetsPadding(WindowInsets.safeDrawing)
                        .padding(horizontal = gutter, vertical = vertical),
                    verticalArrangement = Arrangement.spacedBy(if (tv) 8.dp else 6.dp),
                ) {
                    if (state.isLive) {
                        Row(
                            Modifier.fillMaxWidth().height(24.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            LanternText(
                                state.liveLabel,
                                Modifier.testTag("position"),
                                LanternTheme.type.meta.merge(androidx.compose.ui.text.TextStyle(fontFamily = FontFamily.Monospace)),
                                HudWhite,
                                maxLines = 1,
                            )
                            if (state.liveLabel.startsWith("Live")) {
                                LanternText(
                                    "LIVE",
                                    Modifier.testTag("live-pill"),
                                    LanternTheme.type.meta,
                                    colors.amber,
                                    maxLines = 1,
                                )
                            }
                        }
                        HudLiveBar(state)
                    } else {
                        Row(
                            Modifier.fillMaxWidth().height(24.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            LanternText(
                                state.timeText,
                                Modifier.testTag("position"),
                                LanternTheme.type.meta.merge(androidx.compose.ui.text.TextStyle(fontFamily = FontFamily.Monospace)),
                                HudWhite,
                                maxLines = 1,
                            )
                            LanternText(
                                state.durationText,
                                style = LanternTheme.type.meta.merge(androidx.compose.ui.text.TextStyle(fontFamily = FontFamily.Monospace)),
                                color = HudWhite,
                                maxLines = 1,
                            )
                        }
                        if (state.canSeek) {
                            HudScrubBar(state, callbacks)
                        } else {
                            Box(Modifier.fillMaxWidth().height(4.dp).clip(RoundedCornerShape(2.dp)).background(HudTrack))
                        }
                    }
                    FlowRow(
                        Modifier.fillMaxWidth().focusRequester(optionsFocus).sidewaysFocusKept(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        itemVerticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (state.showReturnLive) {
                            HudPill(
                                label = "Return to live",
                                onClick = callbacks.liveReturn,
                                primary = true,
                                tag = "return-live",
                            )
                        }
                        if (state.showAudio) {
                            HudPill("Audio", callbacks.audio, enabled = true, tag = "audio")
                        }
                        if (state.showCaptions) {
                            HudPill("Captions", callbacks.captions, enabled = true, tag = "captions")
                        }
                        if (state.showQuality) {
                            HudPill("Quality", callbacks.quality, enabled = true, tag = "quality")
                        }
                        if (state.showVersion) {
                            HudPill("Version", callbacks.version, enabled = true, tag = "version")
                        }
                        if (state.showMore) {
                            HudPill("More", callbacks.more, enabled = true, tag = "more")
                        }
                    }
                    if (state.statusText.isNotBlank()) {
                        LanternText(
                            state.statusText,
                            Modifier.testTag("player-status"),
                            LanternTheme.type.meta,
                            HudWhiteSecondary,
                            maxLines = 3,
                        )
                    }
                    if (state.notes.isNotEmpty()) {
                        state.notes.forEach { note ->
                            LanternText(note, style = LanternTheme.type.meta, color = HudWhiteSecondary, maxLines = 2)
                        }
                    }
                }
                if (modal) {
                    Box(
                        Modifier
                            .fillMaxSize()
                            .background(Color.Black.copy(alpha = 0.34f))
                            .windowInsetsPadding(WindowInsets.safeDrawing)
                            .padding(horizontal = gutter),
                        contentAlignment = Alignment.Center,
                    ) {
                        Column(
                            Modifier
                                .width(if (tv) 520.dp else 360.dp)
                                .clip(RoundedCornerShape(LanternTheme.dimens.cardRadius))
                                .background(colors.surface1.copy(alpha = 0.94f))
                                .border(1.dp, colors.lineStrong, RoundedCornerShape(LanternTheme.dimens.cardRadius))
                                .padding(16.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            if (!recovery.isNullOrEmpty()) {
                                LanternText(recovery, Modifier.testTag("player-recovery-message"), style = LanternTheme.type.body, color = colors.amber, textAlign = TextAlign.Center)
                            }
                            if (message.isNotEmpty()) {
                                LanternText(message, Modifier.testTag("player-message"), style = LanternTheme.type.body, color = if (recovery == null) colors.amber else colors.textSecondary, textAlign = TextAlign.Center)
                            }
                            HudActionButtons(
                                actions = choices,
                                focusTarget = state.focusTarget,
                                focusEvent = state.focusEvent,
                            )
                        }
                    }
                }
            }
        }
        if (hudNoticeShown(state)) {
            Box(
                Modifier
                    .align(Alignment.TopStart)
                    .windowInsetsPadding(WindowInsets.safeDrawing)
                    .padding(start = gutter, end = gutter, top = vertical + 44.dp + if (tv) 14.dp else 8.dp),
            ) {
                LanternText(
                    state.messageText,
                    Modifier
                        .widthIn(max = if (tv) 520.dp else 360.dp)
                        .clip(RoundedCornerShape(LanternTheme.dimens.cardRadius))
                        .background(colors.surface1.copy(alpha = 0.94f))
                        .border(1.dp, colors.lineStrong, RoundedCornerShape(LanternTheme.dimens.cardRadius))
                        .padding(horizontal = 16.dp, vertical = 12.dp)
                        .testTag("player-message"),
                    style = LanternTheme.type.body,
                    color = colors.amber,
                )
            }
        }
        val sheet = state.sheet
        if (sheet != null) {
            HudSheetView(sheet, callbacks, tv)
        }
    }
}

internal fun hudSheetFocusRow(sheet: HudSheetState): Int =
    sheet.entries.filterIsInstance<HudSheetRow>().indexOfFirst { it.enabled }

internal fun hudNoticeShown(state: PlayerHudState): Boolean =
    state.messageText.isNotEmpty() && state.messageActions.isEmpty() && state.recoveryText.isNullOrEmpty()
