package local.lantern.client.ui

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.delete
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import local.lantern.client.model.Bootstrap
import local.lantern.client.model.Preferences
import local.lantern.client.model.Profile
import local.lantern.client.net.LanternApi
import local.lantern.client.net.NetworkException
import local.lantern.client.net.ServerOrigin
import local.lantern.client.playback.PlayerScreen
import local.lantern.client.ui.components.AvatarTint
import local.lantern.client.ui.components.LanternIcon
import local.lantern.client.ui.components.LanternIconImage
import local.lantern.client.ui.components.LanternPrimaryButton
import local.lantern.client.ui.components.LanternSecondaryButton
import local.lantern.client.ui.components.LanternSheet
import local.lantern.client.ui.components.LanternText
import local.lantern.client.ui.components.LanternTextField
import local.lantern.client.ui.components.LanternWordmark
import local.lantern.client.ui.components.ProfileAvatarFace
import local.lantern.client.ui.theme.FormFactor
import local.lantern.client.ui.theme.LanternTheme
import local.lantern.client.ui.theme.lanternFocus
import org.json.JSONObject

@Composable
internal fun LanternNoticeBanner(text: String, modifier: Modifier = Modifier) {
    if (text.isEmpty()) return
    val colors = LanternTheme.colors
    Box(
        modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(LanternTheme.dimens.cardRadius))
            .background(colors.surface2)
            .semantics { liveRegion = LiveRegionMode.Polite }
            .testTag("screen-notice")
            .padding(horizontal = 12.dp, vertical = 8.dp),
    ) {
        LanternText(text, style = LanternTheme.type.meta, color = colors.amber, maxLines = 5)
    }
}

@Composable
internal fun LanternToggleRow(
    label: String,
    checked: Boolean,
    onChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    tag: String = "",
    enabled: Boolean = true,
    detail: String? = null,
) {
    val colors = LanternTheme.colors
    val dimens = LanternTheme.dimens
    val source = remember { MutableInteractionSource() }
    val shape = RoundedCornerShape(dimens.cardRadius)
    Row(
        modifier
            .fillMaxWidth()
            .lanternFocus(source, dimens.cardRadius, focusedScale = 1f)
            .clip(shape)
            .drawBehind { drawRect(colors.surface2) }
            .toggleable(value = checked, interactionSource = source, indication = ripple(color = Color.White), enabled = enabled, role = Role.Switch) {
                onChange(it)
            }
            .semantics {
                if (!enabled) disabled()
                stateDescription = if (checked) "On" else "Off"
            }
            .then(if (tag.isNotEmpty()) Modifier.testTag(tag) else Modifier)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier
                .width(42.dp)
                .height(24.dp)
                .clip(RoundedCornerShape(999.dp))
                .background(if (checked) colors.amber else colors.surface4)
                .padding(3.dp),
            contentAlignment = if (checked) Alignment.CenterEnd else Alignment.CenterStart,
        ) {
            Box(Modifier.size(18.dp).clip(CircleShape).background(if (checked) colors.onAmber else colors.muted))
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            LanternText(label, style = LanternTheme.type.body.copy(fontWeight = FontWeight(600)), color = if (enabled) colors.text else colors.faint, maxLines = 3)
            if (!detail.isNullOrBlank()) {
                LanternText(detail, style = LanternTheme.type.meta, color = colors.muted, maxLines = 4)
            }
        }
    }
}

@Composable
private fun MainActivity.OnboardingScaffold(
    page: MainActivity.Page,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    val colors = LanternTheme.colors
    val dimens = LanternTheme.dimens
    val tv = LanternTheme.formFactor.tv
    Box(
        Modifier
            .fillMaxSize()
            .background(colors.bg)
            .semantics { testTagsAsResourceId = true }
            .windowInsetsPadding(WindowInsets.safeDrawing)
            .verticalScroll(rememberScrollState())
            .padding(
                horizontal = dimens.gutter,
                vertical = if (tv) dimens.overscanVertical else 16.dp,
            ),
        contentAlignment = Alignment.TopCenter,
    ) {
        Column(
            modifier
                .fillMaxWidth()
                .widthIn(max = if (tv) 820.dp else 460.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            LanternNoticeBanner(page.notice, Modifier.fillMaxWidth())
            content()
        }
    }
}

@Composable
private fun OnboardingHeading(title: String, eyebrow: String? = null, subtitle: String? = null) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    Column(
        Modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (!eyebrow.isNullOrBlank()) {
            LanternText(eyebrow.uppercase(), style = type.eyebrow, color = colors.amber, maxLines = 1)
        }
        LanternText(title, Modifier.semantics { heading() }, type.headline, colors.text, textAlign = TextAlign.Center, maxLines = 3)
        if (!subtitle.isNullOrBlank()) {
            LanternText(subtitle, style = type.body, color = colors.textSecondary, textAlign = TextAlign.Center, maxLines = 4)
        }
    }
}

@Composable
private fun OnboardingSpinner(size: Dp = 28.dp) {
    val colors = LanternTheme.colors
    val turn = rememberInfiniteTransition(label = "onboardingSpinner").animateFloat(
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(tween(1200, easing = LinearEasing)),
        label = "onboardingSpinnerTurn",
    )
    Canvas(Modifier.size(size)) {
        val width = 3.dp.toPx()
        drawArc(
            color = colors.amber,
            startAngle = turn.value,
            sweepAngle = 270f,
            useCenter = false,
            topLeft = Offset(width / 2, width / 2),
            size = Size(this.size.width - width, this.size.height - width),
            style = Stroke(width, cap = StrokeCap.Round),
        )
    }
}

@Composable
internal fun MainActivity.ConnectScreen(page: MainActivity.Page, suggestion: String?) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val tv = LanternTheme.formFactor.tv
    val address = rememberTextFieldState(initialText = suggestion.orEmpty())
    var cleartext by remember(page.gen) { mutableStateOf(false) }
    var problem by remember(page.gen) { mutableStateOf<String?>(null) }
    val fieldFocus = remember(page.gen) { FocusRequester() }
    var serversRevision by remember(page.gen) { mutableIntStateOf(0) }

    OnboardingScaffold(page) {
        LanternWordmark(textSize = if (tv) 34.sp else 28.sp, flameSize = if (tv) 30.dp else 25.dp)
        OnboardingHeading("Connect to your Lantern", subtitle = "Enter the address of your Lantern server. Use https:// for normal connections.")
        LanternTextField(
            state = address,
            placeholder = "https://lantern.example.net",
            description = "Lantern server address",
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
            onSubmit = { submitConnect(page, address, cleartext, onProblem = { problem = it }) },
            modifier = Modifier.fillMaxWidth().focusRequester(fieldFocus).testTag("server-address"),
        )
        if (problem != null) {
            LanternText(problem ?: "", Modifier.fillMaxWidth().testTag("server-error"), style = type.meta, color = colors.danger, maxLines = 4)
        }
        LanternToggleRow(
            label = "Allow unencrypted local network connection (http:// on a home network only)",
            checked = cleartext,
            onChange = {
                cleartext = it
                problem = null
            },
            tag = "allow-cleartext",
        )
        LanternText(
            "Unencrypted connections can be read by other devices on the same network. Lantern allows them only for local addresses such as 192.168.x.x, 10.x.x.x or a .local name, and never follows a redirect to another server.",
            style = type.meta,
            color = colors.muted,
            maxLines = 6,
        )
        LanternPrimaryButton(
            label = "Continue",
            onClick = { submitConnect(page, address, cleartext, onProblem = { problem = it }) },
            modifier = Modifier.fillMaxWidth().testTag("connect"),
        )
        Spacer(Modifier.height(4.dp))
        SavedServersSection(page, serversRevision = serversRevision, onChanged = { serversRevision += 1 })
    }
    if (tv) {
        LaunchedEffect(page.gen) {
            withFrameNanos { }
            if (suggestion.isNullOrEmpty()) runCatching { fieldFocus.requestFocus() }
        }
    }
}

private fun MainActivity.submitConnect(
    page: MainActivity.Page,
    address: TextFieldState,
    cleartext: Boolean,
    onProblem: (String) -> Unit,
) {
    val result = ServerOrigin.parse(address.text.toString(), cleartext)
    val origin = result.origin
    if (origin == null) {
        onProblem(result.problem?.message ?: "Check the address.")
        return
    }
    app.useOrigin(origin)
    start()
}

@Composable
internal fun MainActivity.ConnectingScreen(page: MainActivity.Page, origin: ServerOrigin) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val tv = LanternTheme.formFactor.tv
    var failedMessage by remember(page.gen) { mutableStateOf<String?>(null) }
    var attempt by remember(page.gen) { mutableIntStateOf(0) }

    LaunchedEffect(page.gen, attempt) {
        failedMessage = null
        val currentAttempt = attempt
        page.launch {
            val saved = app.readCredential(origin)
            if (!page.live || currentAttempt != attempt) return@launch
            if (saved != null) {
                api.deviceToken = saved.token
                try {
                    val next = Bootstrap.read(api.obj("bootstrap"))
                    if (!page.live || currentAttempt != attempt) return@launch
                    if (next.profiles.isNotEmpty()) {
                        val cleared = Bootstrap.read(api.obj("profiles/clear", "POST", JSONObject()))
                        if (!page.live || currentAttempt != attempt) return@launch
                        app.bootstrap = cleared
                        app.profile = null
                        profiles()
                        return@launch
                    }
                    app.forgetCredential(origin)
                    if (!page.live || currentAttempt != attempt) return@launch
                    app.clearSession()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    if (!page.live || currentAttempt != attempt) return@launch
                    android.util.Log.w("Lantern", "Saved sign-in check failed: " + e.javaClass.name + (if (e is local.lantern.client.net.ApiException) " " + e.status else ""))
                    failedMessage = "Cannot reach Lantern. Your saved sign-in is kept on this device. Retry when the server is available."
                    return@launch
                }
            }
            if (page.live && currentAttempt == attempt) {
                app.clearSession()
                pairing()
            }
        }
    }

    OnboardingScaffold(page) {
        LanternWordmark(textSize = if (tv) 34.sp else 28.sp, flameSize = if (tv) 30.dp else 25.dp)
        OnboardingHeading("Connecting to ${origin.host}")
        if (failedMessage == null) {
            Box(Modifier.padding(vertical = 18.dp), contentAlignment = Alignment.Center) {
                OnboardingSpinner(34.dp)
            }
            LanternText("Connecting…", style = type.meta, color = colors.muted)
        } else {
            LanternText(failedMessage ?: "", style = type.body, color = colors.amber, textAlign = TextAlign.Center, maxLines = 5)
            LanternPrimaryButton("Retry connection", { attempt += 1 }, Modifier.fillMaxWidth().testTag("retry-connection"))
            LanternSecondaryButton("Use another address", { connect() }, Modifier.fillMaxWidth().testTag("use-another-address"))
            LanternSecondaryButton("Servers", { serverList() }, Modifier.fillMaxWidth().testTag("connecting-servers"))
        }
    }
}

@Composable
internal fun MainActivity.PairingScreen(page: MainActivity.Page, origin: ServerOrigin) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val tv = LanternTheme.formFactor.tv
    val pairingApi = api
    val credentials = app.credentialStore(origin)
    var pairToken by remember(page.gen) { mutableStateOf<String?>(null) }
    var code by remember(page.gen) { mutableStateOf("") }
    var expiresAt by remember(page.gen) { mutableStateOf(0L) }
    var pairAttempt by remember(page.gen) { mutableIntStateOf(0) }
    var failure by remember(page.gen) { mutableStateOf<String?>(null) }
    var expired by remember(page.gen) { mutableStateOf(false) }
    var expiredMessage by remember(page.gen) { mutableStateOf<String?>(null) }
    var rememberDevice by remember(page.gen) { mutableStateOf(true) }
    var statusText by remember(page.gen) { mutableStateOf("Connecting…") }
    var halfMinuteTick by remember(page.gen) { mutableIntStateOf(0) }
    val firstAction = remember(page.gen) { FocusRequester() }

    LaunchedEffect(page.gen, pairAttempt) {
        pairToken = null
        code = ""
        expiresAt = 0L
        expired = false
        expiredMessage = null
        failure = null
        statusText = "Connecting…"
        val label = if (app.leanback) "Lantern for Android TV" else "Lantern for Android"
        val pair = try {
            withTimeoutOrNull(12_000) { pairingApi.obj("tv-pairing", "POST", JSONObject().put("label", label)) }
                ?: throw NetworkException("Connection timed out.")
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (page.live) {
                failure = if (e is local.lantern.client.net.ApiException) e.message ?: "Cannot connect to ${origin.value}." else "Cannot connect to ${origin.value}. Check that the server is running and this device is on the right network."
            }
            return@LaunchedEffect
        }
        if (!page.live) return@LaunchedEffect
        val token = pair.optString("token")
        val nextCode = pair.optString("code")
        val nextExpires = pair.optLong("expiresAt")
        if (!Regex("^[a-f0-9]{64}$").matches(token) || !Regex("^[A-Z2-9]{8}$").matches(nextCode)) {
            failure = "Lantern sent a pairing reply this app cannot read."
            return@LaunchedEffect
        }
        pairToken = token
        code = nextCode
        expiresAt = nextExpires
        statusText = "Waiting for approval…"
        while (page.live && pairToken == token) {
            if (System.currentTimeMillis() >= expiresAt) {
                expired = true
                statusText = "This connection code expired. Get a new code to connect."
                page.say("This code expired. Get a new code to connect.")
                return@LaunchedEffect
            }
            try {
                val status = pairingApi.obj("tv-pairing/status", authorization = "LanternPair $token")
                if (!page.live || pairToken != token) return@LaunchedEffect
                if (status.optString("state") == "approved") {
                    val next = Bootstrap.read(pairingApi.obj("bootstrap", authorization = "LanternDevice $token"))
                    if (!page.live || pairToken != token) return@LaunchedEffect
                    val grantExpiry = status.optLong("expiresAt")
                    val shouldRemember = rememberDevice
                    val remembered = if (shouldRemember) withContext(Dispatchers.IO) {
                        credentials.remember(origin.value, token, grantExpiry)
                    } else {
                        app.forgetCredential(origin)
                        false
                    }
                    if (!page.live) return@LaunchedEffect
                    app.keepForVisit(origin, token, grantExpiry)
                    pairingApi.deviceToken = token
                    app.bootstrap = next
                    profiles(if (shouldRemember && !remembered) "Connected for this visit. Secure storage could not remember this device." else null)
                    return@LaunchedEffect
                }
                val waiting = "Waiting for approval…"
                if (statusText != waiting) statusText = waiting
            } catch (e: CancellationException) {
                throw e
            } catch (e: local.lantern.client.net.ApiException) {
                if (e.status == 401) {
                    expired = true
                    expiredMessage = e.message ?: "This connection code expired. Request a new code."
                    statusText = "This connection code expired. Request a new code."
                    page.say(e.message ?: "This connection code expired. Request a new code.")
                    return@LaunchedEffect
                }
                val waiting = "Waiting for the server. The code is still shown above."
                if (statusText != waiting) statusText = waiting
            } catch (_: Exception) {
                val waiting = "Waiting for the server. Check your connection; the code is still shown above."
                if (statusText != waiting) statusText = waiting
            }
            delay(2500)
        }
    }
    LaunchedEffect(page.gen) {
        while (isActive) {
            delay(30_000)
            halfMinuteTick += 1
        }
    }

    OnboardingScaffold(page) {
        LanternWordmark(textSize = if (tv) 34.sp else 28.sp, flameSize = if (tv) 30.dp else 25.dp)
        OnboardingHeading("Connect this device", eyebrow = "CONNECT THIS DEVICE")
        LanternText("Server: ${origin.value}", style = type.meta, color = colors.muted, maxLines = 2)
        if (failure != null) {
            LanternText(failure ?: "", style = type.body, color = colors.amber, textAlign = TextAlign.Center, maxLines = 6)
            LanternPrimaryButton(
                "Retry",
                { pairAttempt += 1 },
                Modifier.fillMaxWidth().focusRequester(firstAction).testTag("pair-retry"),
            )
            LanternSecondaryButton("Use another address", { connect() }, Modifier.fillMaxWidth().testTag("pair-another-address"))
            LanternSecondaryButton("Servers", { serverList() }, Modifier.fillMaxWidth().testTag("pair-servers"))
            if (tv) LaunchedEffect(failure) {
                withFrameNanos { }
                runCatching { firstAction.requestFocus() }
            }
            return@OnboardingScaffold
        }
        if (code.isEmpty()) {
            Box(Modifier.padding(vertical = 24.dp), contentAlignment = Alignment.Center) { OnboardingSpinner(34.dp) }
            LanternText("Connecting…", style = type.meta, color = colors.muted)
            return@OnboardingScaffold
        }
        LanternText(
            "On your phone or computer, open Lantern → Library and settings → Connect a device, and enter this code.",
            style = type.body,
            color = colors.textSecondary,
            textAlign = TextAlign.Center,
            maxLines = 4,
        )
        Box(
            Modifier
                .padding(vertical = 8.dp)
                .alpha(if (expired) 0.4f else 1f)
                .clearAndSetSemantics { contentDescription = "Connection code ${code.toCharArray().joinToString(" ")}" }
                .testTag("pair-code"),
            contentAlignment = Alignment.Center,
        ) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(if (tv) 12.dp else 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                CodeGroup(code.substring(0, 4), tv)
                Box(Modifier.width(if (tv) 18.dp else 10.dp))
                CodeGroup(code.substring(4), tv)
            }
        }
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.Center,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            val now = System.currentTimeMillis() + 0 * halfMinuteTick
            val remainingFraction = ((expiresAt - now).toFloat() / 300_000f).coerceIn(0f, 1f)
            val minutesLeft = maxOf(1, kotlin.math.ceil((expiresAt - now) / 60_000.0).toInt())
            Box(
                Modifier.size(34.dp).drawBehind {
                    val width = 3.dp.toPx()
                    drawArc(
                        color = colors.progressTrack,
                        startAngle = -90f,
                        sweepAngle = 360f,
                        useCenter = false,
                        topLeft = Offset(width / 2, width / 2),
                        size = Size(this.size.width - width, this.size.height - width),
                        style = Stroke(width, cap = StrokeCap.Round),
                    )
                    drawArc(
                        color = colors.amber,
                        startAngle = -90f,
                        sweepAngle = 360f * remainingFraction,
                        useCenter = false,
                        topLeft = Offset(width / 2, width / 2),
                        size = Size(this.size.width - width, this.size.height - width),
                        style = Stroke(width, cap = StrokeCap.Round),
                    )
                },
            )
            Spacer(Modifier.width(10.dp))
            val whenText = if (expired) "Expired" else if (minutesLeft == 1) "Expires in about 1 minute" else "Expires in about $minutesLeft minutes"
            LanternText(whenText, Modifier.testTag("pair-expiry"), style = type.meta, color = if (expired) colors.danger else colors.muted, maxLines = 1)
        }
        LanternText(statusText, Modifier.testTag("pair-status"), style = type.meta, color = if (expired) colors.danger else colors.amber, textAlign = TextAlign.Center, maxLines = 3)
        if (expiredMessage != null) {
            LanternText(expiredMessage ?: "", style = type.meta, color = colors.danger, textAlign = TextAlign.Center, maxLines = 3)
        }
        LanternText("Only approve a code you can see on this screen. It expires in five minutes.", style = type.meta, color = colors.muted, textAlign = TextAlign.Center, maxLines = 3)
        LanternToggleRow(
            label = "Remember this device securely",
            checked = rememberDevice,
            onChange = { rememberDevice = it },
            tag = "remember",
        )
        if (expired) {
            LanternPrimaryButton(
                "Regenerate code",
                { pairAttempt += 1 },
                Modifier.fillMaxWidth().testTag("pair-regenerate"),
            )
        } else {
            LanternSecondaryButton(
                "Get a new code",
                { pairAttempt += 1 },
                Modifier.fillMaxWidth().testTag("new-code"),
            )
        }
        LanternSecondaryButton("Use another address", { connect() }, Modifier.fillMaxWidth().testTag("pair-another-address"))
        LanternSecondaryButton("Servers", { serverList() }, Modifier.fillMaxWidth().testTag("pair-servers"))
    }
}

@Composable
private fun CodeGroup(code: String, tv: Boolean) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    Row(horizontalArrangement = Arrangement.spacedBy(if (tv) 8.dp else 4.dp)) {
        for (ch in code) {
            Box(
                Modifier
                    .width(if (tv) 58.dp else 38.dp)
                    .height(if (tv) 78.dp else 54.dp)
                    .clip(RoundedCornerShape(if (tv) 12.dp else 10.dp))
                    .background(colors.surface2)
                    .border(1.dp, colors.line, RoundedCornerShape(if (tv) 12.dp else 10.dp)),
                contentAlignment = Alignment.Center,
            ) {
                LanternText(
                    ch.toString(),
                    style = type.code.merge(androidx.compose.ui.text.TextStyle(fontFamily = FontFamily.Monospace)),
                    color = colors.amber,
                    maxLines = 1,
                )
            }
        }
    }
}

@Composable
internal fun MainActivity.ProfilesScreen(page: MainActivity.Page) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val formFactor = LanternTheme.formFactor
    val tv = formFactor.tv
    val profiles = app.bootstrap?.profiles.orEmpty()
    val accounts = profiles.map { it.accountName }.distinct()
    val firstFocus = remember(page.gen) { FocusRequester() }

    OnboardingScaffold(page) {
        OnboardingHeading(
            title = "Who’s watching?",
            eyebrow = "A SPACE FOR EVERYONE",
            subtitle = "Pick your profile. We’ll take it from here.",
        )
        if (profiles.isEmpty()) {
            LanternText(
                "No profiles are available for this device. Ask the household manager to check its access.",
                style = type.body,
                color = colors.textSecondary,
                textAlign = TextAlign.Center,
            )
            LanternPrimaryButton("Retry", { start() }, Modifier.fillMaxWidth().testTag("profiles-retry"))
        } else {
            ProfileGrid(profiles, accounts, tv, firstFocus, page)
        }
        val offers = updates.offers
        if (offers.isNotEmpty()) {
            val top = offers.first()
            Box(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(dimens.cardRadius))
                    .background(colors.surface2)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    LanternText(
                        "Lantern ${top.release.versionName} is available",
                        style = type.cardTitle,
                        color = colors.amber,
                        maxLines = 2,
                    )
                    LanternText(
                        if (offers.size > 1 || top.origin != app.origin) "From ${top.origin.value} · Choose a profile to install" else "Choose a profile to install",
                        style = type.meta,
                        color = colors.muted,
                        maxLines = 2,
                    )
                }
            }
        }
        LanternSecondaryButton("Switch server", { serverList() }, Modifier.fillMaxWidth().testTag("profiles-servers"))
        LanternSecondaryButton(
            "Disconnect this device",
            { disconnect() },
            Modifier.fillMaxWidth().testTag("profiles-disconnect"),
            danger = true,
        )
    }
    if (tv && profiles.isNotEmpty()) {
        LaunchedEffect(page.gen, profiles.map { it.id }) {
            withFrameNanos { }
            runCatching { firstFocus.requestFocus() }
        }
    }
}

@Composable
private fun MainActivity.ProfileGrid(
    profiles: List<Profile>,
    accounts: List<String>,
    tv: Boolean,
    firstFocus: FocusRequester,
    page: MainActivity.Page,
) {
    val dimens = LanternTheme.dimens
    val formFactor = LanternTheme.formFactor
    val tile = when {
        tv -> 128.dp
        else -> dimens.avatarTile
    }
    BoxWithConstraints(Modifier.fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
        val maxColumns = when (formFactor) {
            FormFactor.Tv -> 6
            FormFactor.Tablet -> 5
            FormFactor.Phone -> 3
        }
        val spacing = when (formFactor) {
            FormFactor.Tv -> 12.dp
            FormFactor.Phone -> 16.dp
            else -> 20.dp
        }
        val columns = when {
            formFactor == FormFactor.Phone -> if (maxWidth >= 400.dp) maxColumns else 2
            else -> minOf(maxColumns, maxOf(1, profiles.size))
        }
        val rows = profiles.chunked(columns)
        Column(verticalArrangement = Arrangement.spacedBy(if (tv) 14.dp else 12.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            rows.forEachIndexed { rowIndex, rowProfiles ->
                Row(
                    horizontalArrangement = Arrangement.spacedBy(spacing),
                    verticalAlignment = Alignment.Top,
                ) {
                    rowProfiles.forEachIndexed { columnIndex, profile ->
                        val index = rowIndex * columns + columnIndex
                        val label = profileLabel(profile, accounts)
                        val source = remember(profile.id) { MutableInteractionSource() }
                        val focused by source.collectIsFocusedAsState()
                        Column(
                            Modifier
                                .width(tile + spacing)
                                .then(if (index == 0) Modifier.focusRequester(firstFocus) else Modifier)
                                .clickable(source, null, role = Role.Button) {
                                    if (profile.locked) pin(profile) else selectProfile(profile, null, page)
                                }
                                .semantics { contentDescription = label }
                                .testTag("profile-${profile.name}")
                                .padding(vertical = 8.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Box(Modifier.size(tile)) {
                                Box(Modifier.matchParentSize().lanternFocus(source, dimens.avatarRadius, focusedScale = 1f)) {
                                    ProfileAvatarFace(
                                        tint = AvatarTint.of(profile.avatar),
                                        size = tile,
                                        cornerRadius = dimens.avatarRadius,
                                    )
                                }
                                if (profile.locked) {
                                    Box(
                                        Modifier
                                            .align(Alignment.TopEnd)
                                            .offset(x = 6.dp, y = (-6).dp)
                                            .size(if (tv) 30.dp else 24.dp)
                                            .clip(CircleShape)
                                            .background(LanternTheme.colors.surface1)
                                            .border(1.dp, LanternTheme.colors.amber, CircleShape)
                                            .semantics { contentDescription = "PIN protected" },
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        LanternIconImage(
                                            LanternIcon.Lock,
                                            tint = LanternTheme.colors.amber,
                                            size = if (tv) 16.dp else 13.dp,
                                        )
                                    }
                                }
                            }
                            LanternText(
                                profile.name,
                                style = LanternTheme.type.cardTitle,
                                color = if (focused) LanternTheme.colors.amber else LanternTheme.colors.text,
                                textAlign = TextAlign.Center,
                                maxLines = 2,
                            )
                            val meta = profileMeta(profile, accounts)
                            if (meta.isNotEmpty()) {
                                LanternText(meta, style = LanternTheme.type.meta, color = LanternTheme.colors.muted, textAlign = TextAlign.Center, maxLines = 2)
                            }
                        }
                    }
                }
            }
        }
    }
}

internal fun profileLabel(profile: Profile, accounts: List<String>): String = listOfNotNull(
    profile.name,
    "PIN".takeIf { profile.locked },
    profile.ageLimit?.let { "up to age $it" },
    profile.accountName.takeIf { it.isNotEmpty() && accounts.distinct().size > 1 },
).joinToString(" · ")

internal fun profileMeta(profile: Profile, accounts: List<String>): String = listOfNotNull(
    profile.ageLimit?.let { "Ages $it and under" },
    profile.accountName.takeIf { it.isNotEmpty() && accounts.distinct().size > 1 && profile.ageLimit == null },
).joinToString(" · ")

@Composable
internal fun MainActivity.PinScreen(page: MainActivity.Page, profile: Profile) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val tv = LanternTheme.formFactor.tv
    val pinState = rememberTextFieldState()
    val fieldFocus = remember(page.gen) { FocusRequester() }
    var submitting by remember(page.gen) { mutableStateOf(false) }
    val submit: () -> Unit = {
        if (!submitting) {
            val value = pinState.text.toString()
            if (value.isNotEmpty()) {
                submitting = true
                pinState.edit { replace(0, length, "") }
                selectProfile(profile, value, page)
                page.launch {
                    delay(PIN_SUBMIT_GUARD_MS)
                    if (page.live) submitting = false
                }
            }
        }
    }

    DisposableEffect(page.gen) {
        clearSensitiveInput = { pinState.edit { replace(0, length, "") } }
        onDispose {
            clearSensitiveInput = null
            pinState.edit { replace(0, length, "") }
        }
    }
    LaunchedEffect(pinState) {
        snapshotFlow { pinState.text.toString() }.collectLatest { raw ->
            val digits = raw.filter { it.isDigit() }.take(8)
            if (digits != raw) pinState.edit { replace(0, length, digits) }
        }
    }

    val identity: @Composable () -> Unit = {
        ProfileAvatarFace(
            tint = AvatarTint.of(profile.avatar),
            size = if (tv) 88.dp else 72.dp,
            cornerRadius = dimens.avatarRadius,
        )
        OnboardingHeading("PIN for ${profile.name}", subtitle = "Enter the PIN for ${profile.name}")
        LanternTextField(
            state = pinState,
            placeholder = "Profile PIN",
            description = "Profile PIN",
            secure = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword, imeAction = ImeAction.Done),
            onSubmit = submit,
            modifier = Modifier
                .fillMaxWidth()
                .focusRequester(fieldFocus)
                .onPreviewKeyEvent { event ->
                    if (event.type == KeyEventType.KeyDown && (event.key == Key.Enter || event.key == Key.NumPadEnter)) {
                        submit()
                        true
                    } else false
                }
                .testTag("pin"),
        )
    }
    val keypad: @Composable () -> Unit = {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            val rows = listOf(
                listOf("1", "2", "3"),
                listOf("4", "5", "6"),
                listOf("7", "8", "9"),
                listOf("Delete", "0", "Confirm"),
            )
            val keySize = if (tv) 76.dp else 64.dp
            val glyph = if (tv) 30.dp else 26.dp
            for (row in rows) {
                Row(horizontalArrangement = Arrangement.spacedBy(if (tv) 18.dp else 14.dp)) {
                    for (label in row) {
                        val isConfirm = label == "Confirm"
                        val isDelete = label == "Delete"
                        val source = remember(label) { MutableInteractionSource() }
                        Box(
                            Modifier
                                .size(keySize)
                                .lanternFocus(source, 999.dp, focusedScale = 1f)
                                .clip(CircleShape)
                                .drawBehind { drawRect(if (isConfirm) colors.amber else colors.surface2) }
                                .clickable(source, ripple(color = if (isConfirm) colors.onAmber else Color.White), role = Role.Button) {
                                    if (submitting) return@clickable
                                    when {
                                        isConfirm -> submit()
                                        isDelete -> if (pinState.text.isNotEmpty()) pinState.edit { delete(length - 1, length) }
                                        else -> if (pinState.text.length < 8) pinState.edit { append(label) }
                                    }
                                }
                                .then(if (isConfirm || isDelete) Modifier.semantics { contentDescription = label } else Modifier)
                                .then(
                                    when {
                                        isConfirm -> Modifier.testTag("pin-confirm")
                                        isDelete -> Modifier.testTag("pin-delete")
                                        else -> Modifier.testTag("pin-key-$label")
                                    },
                                ),
                            contentAlignment = Alignment.Center,
                        ) {
                            when {
                                isConfirm -> LanternIconImage(LanternIcon.Check, tint = colors.onAmber, size = glyph, strokeWidth = 2.5f)
                                isDelete -> LanternIconImage(LanternIcon.Backspace, tint = colors.text, size = glyph)
                                else -> LanternText(
                                    label,
                                    style = type.title.merge(androidx.compose.ui.text.TextStyle(fontFamily = FontFamily.Monospace)),
                                    color = colors.text,
                                    maxLines = 1,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
    val cancel: @Composable () -> Unit = {
        LanternSecondaryButton("Cancel", { profiles() }, Modifier.fillMaxWidth().testTag("pin-cancel"))
    }

    OnboardingScaffold(page) {
        if (tv) {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(48.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(
                    Modifier.weight(1f),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    identity()
                    cancel()
                }
                keypad()
            }
        } else {
            identity()
            keypad()
            cancel()
        }
    }
    if (tv) {
        LaunchedEffect(page.gen) {
            withFrameNanos { }
            runCatching { fieldFocus.requestFocus() }
        }
    }
}

private const val PIN_SUBMIT_GUARD_MS = 400L

@Composable
internal fun MainActivity.SavedServersSection(
    page: MainActivity.Page,
    serversRevision: Int,
    onChanged: () -> Unit,
) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val origins = remember(serversRevision, app.servers.origins) { app.servers.origins }
    var removing by remember(page.gen) { mutableStateOf<ServerOrigin?>(null) }
    if (origins.isEmpty()) return
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        LanternText("Saved servers", Modifier.semantics { heading() }, type.title, colors.text, maxLines = 1)
        for (origin in origins) {
            val selected = origin == app.origin
            val isHome = origin == app.homeServer
            val source = remember(origin.value) { MutableInteractionSource() }
            Column(
                Modifier
                    .fillMaxWidth()
                    .lanternFocus(source, dimens.cardRadius, focusedScale = 1f)
                    .clip(RoundedCornerShape(dimens.cardRadius))
                    .drawBehind { drawRect(colors.surface2) }
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    LanternIconImage(
                        if (origin.cleartext) LanternIcon.Lock else LanternIcon.Check,
                        tint = if (origin.cleartext) colors.amber else colors.sage,
                        size = 16.dp,
                    )
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                        LanternText(origin.host, style = type.cardTitle, maxLines = 1)
                        LanternText(
                            listOfNotNull(
                                if (origin.cleartext) "Local HTTP" else "HTTPS",
                                if (selected) "Current" else null,
                                if (isHome) "Home server" else null,
                            ).joinToString(" · "),
                            style = type.meta,
                            color = if (selected) colors.amber else colors.muted,
                            maxLines = 1,
                        )
                        LanternText(origin.value, style = type.meta, color = colors.muted, maxLines = 2)
                    }
                    if (selected) {
                        LanternIconImage(LanternIcon.Check, tint = colors.amber, size = 18.dp)
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (!selected) {
                        LanternPrimaryButton(
                            label = "Connect",
                            onClick = {
                                app.useOrigin(origin)
                                serverLanding()
                            },
                            modifier = Modifier.weight(1f).testTag("server-connect-${origin.host}"),
                        )
                    }
                    LanternSecondaryButton(
                        label = "Remove",
                        onClick = { removing = origin },
                        modifier = Modifier.weight(1f).testTag("server-remove-${origin.host}"),
                        danger = true,
                    )
                }
            }
        }
    }
    val target = removing
    if (target != null) {
        LanternSheet("Remove this server?", onDismiss = { removing = null }) {
            LanternText(target.value, style = type.meta, color = colors.muted, maxLines = 2)
            LanternText(
                "Lantern will remove the server and its saved sign-in from this device. You can add it again by address.",
                style = type.body,
                color = colors.textSecondary,
            )
            LanternSecondaryButton(
                "Remove server",
                {
                    removing = null
                    page.launch {
                        val wasSelected = target == app.origin
                        app.removeOrigin(target)
                        PlayerScreen.unsaved.remove(target)
                        if (!page.live) return@launch
                        if (wasSelected) serverLanding() else onChanged()
                    }
                },
                Modifier.fillMaxWidth().testTag("confirm-remove-server"),
                danger = true,
            )
            LanternSecondaryButton(
                "Cancel",
                { removing = null },
                Modifier.fillMaxWidth().testTag("cancel-remove-server"),
            )
        }
    }
}

@Composable
internal fun MainActivity.ServersScreen(page: MainActivity.Page) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    var serversRevision by remember(page.gen) { mutableIntStateOf(0) }
    OnboardingScaffold(page) {
        LanternWordmark(textSize = 26.sp, flameSize = 23.dp)
        OnboardingHeading("Servers")
        SavedServersSection(page, serversRevision = serversRevision, onChanged = { serversRevision += 1 })
        LanternPrimaryButton("Add server", { connect(back = { serverList() }) }, Modifier.fillMaxWidth().testTag("servers-add"))
        LanternSecondaryButton("Back", { serverLanding() }, Modifier.fillMaxWidth().testTag("servers-back"))
    }
}

@Composable
internal fun MainActivity.DisconnectScreen(page: MainActivity.Page, skipConfirm: Boolean = false) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    var busy by remember(page.gen) { mutableStateOf(skipConfirm) }
    var failure by remember(page.gen) { mutableStateOf<String?>(null) }
    val api = api
    val tv = LanternTheme.formFactor.tv
    val confirmFocus = remember(page.gen) { FocusRequester() }
    val backAction: () -> Unit = { if (app.profile != null) home() else profiles() }

    suspend fun performDisconnect() {
        busy = true
        failure = null
        try {
            api.obj("tv-devices/disconnect", "POST", JSONObject())
            finishDisconnect(page, api, "This device was disconnected. Its sign-in was revoked and removed.")
        } catch (e: CancellationException) {
            throw e
        } catch (e: local.lantern.client.net.ApiException) {
            if (e.status == 401) {
                finishDisconnect(page, api, "This device’s sign-in had already ended. Its saved sign-in was removed.")
            } else {
                failure = "${messageOf(e)} The server sign-in was not revoked."
            }
        } catch (e: Exception) {
            failure = "${messageOf(e)} The server sign-in was not revoked."
        } finally {
            if (page.live) busy = false
        }
    }

    if (skipConfirm) {
        LaunchedEffect(page.gen) {
            page.launch { performDisconnect() }
        }
    }

    OnboardingScaffold(page) {
        LanternWordmark(textSize = 26.sp, flameSize = 23.dp)
        if (failure != null) {
            OnboardingHeading("Disconnect this device")
            LanternText(failure ?: "", style = type.body, color = colors.amber, textAlign = TextAlign.Center, maxLines = 5)
            LanternText(
                "You can retry, or remove the saved sign-in from this device only. A household manager can still revoke it from Manage household → devices.",
                style = type.body,
                color = colors.textSecondary,
                textAlign = TextAlign.Center,
                maxLines = 6,
            )
            LanternPrimaryButton(
                label = "Retry disconnect",
                onClick = { if (!busy) page.launch { performDisconnect() } },
                enabled = !busy,
                modifier = Modifier.fillMaxWidth().testTag("retry-disconnect"),
            )
            LanternSecondaryButton(
                label = "Remove from this device only",
                onClick = {
                    if (!busy) page.launch {
                        finishDisconnect(page, api, "The saved sign-in was removed from this device. The server grant was not revoked.")
                    }
                },
                modifier = Modifier.fillMaxWidth().testTag("disconnect-local-only"),
                danger = true,
            )
            LanternSecondaryButton("Back", { backAction() }, Modifier.fillMaxWidth().testTag("disconnect-back"))
        } else if (skipConfirm) {
            OnboardingHeading("Disconnect this device")
            Box(Modifier.padding(vertical = 18.dp), contentAlignment = Alignment.Center) { OnboardingSpinner(34.dp) }
            LanternText("Disconnecting…", style = type.meta, color = colors.muted)
        } else {
            OnboardingHeading("Disconnect this device?")
            LanternText(
                "This revokes this device’s sign-in on the server and removes it from this device. Connecting again needs a new code approved by a household manager.",
                style = type.body,
                color = colors.textSecondary,
                textAlign = TextAlign.Center,
                maxLines = 6,
            )
            LanternPrimaryButton(
                label = "Disconnect",
                onClick = { if (!busy) page.launch { performDisconnect() } },
                enabled = !busy,
                modifier = Modifier.fillMaxWidth().focusRequester(confirmFocus).testTag("confirm-disconnect"),
            )
            LanternSecondaryButton("Cancel", { if (!busy) backAction() }, Modifier.fillMaxWidth().testTag("cancel-disconnect"))
            if (tv) {
                LaunchedEffect(page.gen) {
                    withFrameNanos { }
                    runCatching { confirmFocus.requestFocus() }
                }
            }
        }
    }
}

@Composable
internal fun MainActivity.SwitchProfileScreen(page: MainActivity.Page) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    var failure by remember(page.gen) { mutableStateOf<String?>(null) }
    var attempt by remember(page.gen) { mutableIntStateOf(0) }

    LaunchedEffect(page.gen, attempt) {
        failure = null
        page.launch {
            try {
                val cleared = Bootstrap.read(api.obj("profiles/clear", "POST", JSONObject()))
                if (!page.live) return@launch
                app.bootstrap = cleared
                app.profile = null
                app.preferences = null
                profiles()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (page.live) failure = messageOf(e)
            }
        }
    }

    OnboardingScaffold(page) {
        LanternWordmark(textSize = 26.sp, flameSize = 23.dp)
        if (failure == null) {
            OnboardingHeading("Switching profile")
            Box(Modifier.padding(vertical = 18.dp), contentAlignment = Alignment.Center) { OnboardingSpinner(34.dp) }
        } else {
            OnboardingHeading("Switching profile")
            LanternText(failure ?: "", style = type.body, color = colors.amber, textAlign = TextAlign.Center, maxLines = 5)
            LanternPrimaryButton("Retry", { attempt += 1 }, Modifier.fillMaxWidth().testTag("switch-retry"))
            LanternSecondaryButton("Back", { home() }, Modifier.fillMaxWidth().testTag("switch-back"))
        }
    }
}
