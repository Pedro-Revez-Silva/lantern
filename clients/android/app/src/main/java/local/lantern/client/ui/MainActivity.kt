package local.lantern.client.ui

import android.annotation.SuppressLint
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import local.lantern.client.BuildConfig
import local.lantern.client.LanternApp
import local.lantern.client.model.Bootstrap
import local.lantern.client.model.PlaceIdentity
import local.lantern.client.model.Preferences
import local.lantern.client.model.Profile
import local.lantern.client.net.ApiException
import local.lantern.client.net.LanternApi
import local.lantern.client.net.NetworkException
import local.lantern.client.net.ServerOrigin
import local.lantern.client.net.firstLaunchHome
import local.lantern.client.net.suggestedServer
import local.lantern.client.playback.PlayerScreen
import local.lantern.client.ui.components.ArtworkScope
import local.lantern.client.ui.components.LocalArtwork
import local.lantern.client.ui.gallery.openDesignGallery
import local.lantern.client.ui.gallery.showDesignGallery
import local.lantern.client.ui.theme.FormFactor
import local.lantern.client.ui.theme.LanternTheme
import org.json.JSONObject

/**
 * Single-activity native client. Every screen is a [Page] with its own
 * coroutine scope and generation: leaving a page cancels its requests, and a
 * late reply that still arrives is dropped by the generation/profile check,
 * so it can never repaint another page or adopt another profile's data.
 */
class MainActivity : ComponentActivity() {
    lateinit var app: LanternApp
    lateinit var ui: Ui
    val scope = MainScope()
    private lateinit var frame: FrameLayout
    private lateinit var legacy: FrameLayout
    private lateinit var composed: ComposeView
    private var shown by mutableStateOf<Screen?>(null)
    var generation = 0
        private set
    private var current: Page? = null
    var player: PlayerScreen? = null
    private var started = false
    internal var lastTab: ShellTab = ShellTab.Home
    internal var dataRevision by mutableIntStateOf(0)
        private set
    private lateinit var updates: UpdateScreens

    inner class Page(val gen: Int, val content: LinearLayout, val message: TextView, val back: () -> Unit) {
        val job = SupervisorJob()
        val pageScope = CoroutineScope(Dispatchers.Main + job)
        val live get() = gen == generation && !job.isCancelled
        var notice by mutableStateOf("")
            private set

        fun say(text: String) {
            if (!live) return
            notice = text
            message.text = text
            message.visibility = if (text.isEmpty()) View.GONE else View.VISIBLE
            if (text.isNotEmpty()) message.announceForAccessibility(text)
        }

        fun launch(block: suspend CoroutineScope.() -> Unit): Job = pageScope.launch(block = block)
    }

    private class Screen(val page: Page, val artwork: ArtworkScope, val content: @Composable (Page) -> Unit)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        app = application as LanternApp
        ui = Ui(this, app.leanback)
        updates = UpdateScreens(this)
        frame = FrameLayout(this).apply { setBackgroundColor(ui.background) }
        legacy = FrameLayout(this)
        composed = ComposeView(this).apply {
            visibility = View.GONE
            setContent { ScreenHost() }
        }
        frame.addView(composed, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        frame.addView(legacy, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        applyLegacyInsets(true)
        setContentView(frame)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = goBack()
        })
        // A recreated activity in a living process continues the same visit;
        // a new process always restarts at pairing/profile choice.
        val suggestion = connectionSuggestion(intent)
        val home = app.homeServer?.takeIf { it in app.servers.origins }
        firstLaunchHome(app.origin, suggestion, home?.value.orEmpty())?.let(app::useOrigin)
        when {
            BuildConfig.DESIGN_GALLERY && intent.action == DESIGN_GALLERY_ACTION -> showDesignGallery()
            suggestion != null -> connect(suggestion = suggestion)
            else -> serverLanding()
        }
        started = true
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (BuildConfig.DESIGN_GALLERY && intent.action == DESIGN_GALLERY_ACTION) return openDesignGallery()
        val suggestion = connectionSuggestion(intent) ?: return
        go { connect(suggestion = suggestion) }
    }

    private fun connectionSuggestion(intent: Intent): String? =
        if (intent.action == Intent.ACTION_VIEW) {
            intent.dataString?.let(::suggestedServer)?.takeUnless { it == app.origin?.value }
        } else null

    override fun onResume() {
        super.onResume()
        updates.resume()
    }

    override fun onPause() {
        updates.pause()
        super.onPause()
    }

    fun goBack() {
        val p = current
        if (player?.handleBack() == true) return
        p?.back?.invoke() ?: finish()
    }

    @SuppressLint("RestrictedApi")
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (player?.handleKey(event) == true) return true
        return super.dispatchKeyEvent(event)
    }

    /** False between onStop and onStart: tracked VOD never attaches media while hidden. */
    var visible = false
        private set

    override fun onStop() {
        visible = false
        super.onStop()
        // Hiding pauses and saves VOD and releases a live lease; nothing resumes by itself.
        player?.onHidden()
    }

    override fun onStart() {
        visible = true
        super.onStart()
        if (started) player?.onShown()
    }

    override fun onDestroy() {
        updates.leave()
        player?.closeNow()
        player = null
        current?.job?.cancel()
        scope.cancel()
        super.onDestroy()
    }

    // ------------------------------------------------------------------ pages

    private fun applyLegacyInsets(enabled: Boolean) {
        if (Build.VERSION.SDK_INT < 35) {
            legacy.setPadding(0, 0, 0, 0)
            return
        }
        if (enabled) {
            legacy.setOnApplyWindowInsetsListener { view, insets ->
                val bars = insets.getInsets(android.view.WindowInsets.Type.systemBars() or android.view.WindowInsets.Type.displayCutout())
                val ime = insets.getInsets(android.view.WindowInsets.Type.ime())
                view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
                insets
            }
        } else {
            legacy.setPadding(0, 0, 0, 0)
            legacy.setOnApplyWindowInsetsListener { _, insets -> insets }
        }
        legacy.requestApplyInsets()
    }

    private fun showLegacy() {
        shown = null
        legacy.removeAllViews()
        composed.visibility = View.GONE
        legacy.visibility = View.VISIBLE
    }

    @Composable
    private fun ScreenHost() {
        val widthDp = with(LocalDensity.current) { LocalWindowInfo.current.containerSize.width.toDp() }
        val formFactor = FormFactor.of(app.leanback, widthDp.value.toInt())
        LanternTheme(formFactor) {
            val colors = LanternTheme.colors
            Box(Modifier.fillMaxSize().background(colors.bg).semantics { testTagsAsResourceId = true }) {
                shown?.let { active ->
                    key(active.page.gen) {
                        CompositionLocalProvider(LocalArtwork provides active.artwork) { active.content(active.page) }
                    }
                }
            }
        }
    }

    fun screen(back: (() -> Unit)? = null, content: @Composable (Page) -> Unit): Page {
        updates.leave()
        releaseOrphan()
        generation++
        current?.job?.cancel()
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        legacy.removeAllViews()
        legacy.visibility = View.GONE
        val page = Page(generation, LinearLayout(this), TextView(this).apply { visibility = View.GONE }, back ?: { finish() })
        current = page
        shown = Screen(page, ArtworkScope(app.artwork, app.profile?.id), content)
        composed.visibility = View.VISIBLE
        return page
    }

    /** Opens a new screen: invalidates the previous one and every pending reply it owns. */
    fun page(title: String, back: (() -> Unit)? = null, menu: Boolean = false): Page {
        updates.leave()
        releaseOrphan()
        generation++
        current?.job?.cancel()
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        showLegacy()
        applyLegacyInsets(true)
        val scroll = ScrollView(this).apply { isFillViewport = true; isFocusable = false }
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val side = ui.dp(if (ui.tv) 48f else 16f)
            setPadding(side, ui.dp(if (ui.tv) 27f else 16f), side, ui.dp(24f))
        }
        scroll.addView(column, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        legacy.addView(scroll, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        ui.heading(column, title)
        val message = ui.text(column, "", color = ui.accent).apply { visibility = View.GONE; tag = "message" }
        val page = Page(generation, column, message, back ?: { finish() })
        current = page
        if (menu) {
            menu(page)
            unsavedNotice(page)
        }
        return page
    }

    /** Full-screen container for the player; still a page with its own generation. */
    fun playerPage(back: () -> Unit): Pair<Page, FrameLayout> {
        updates.leave()
        releaseOrphan()
        generation++
        current?.job?.cancel()
        showLegacy()
        applyLegacyInsets(false)
        val holder = FrameLayout(this).apply { setBackgroundColor(android.graphics.Color.BLACK) }
        legacy.addView(holder, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        val message = TextView(this).apply { visibility = View.GONE }
        val page = Page(generation, LinearLayout(this), message, back)
        current = page
        return page to holder
    }

    fun focusFirst(page: Page) {
        if (!page.live) return
        page.content.post {
            if (!page.live) return@post
            val target = page.content.getFocusables(View.FOCUS_DOWN).firstOrNull { v -> v.isEnabled && v.isShown }
            target?.requestFocus()
        }
    }

    /**
     * Invariant: a page is never replaced under a live player. Normal navigation
     * closes playback first through [go]; anything that still finds a player here
     * closes it (save, ownership renewal stop, session stop) instead of orphaning
     * its ExoPlayer, renewal or save ticker.
     */
    private fun releaseOrphan() {
        val orphan = player ?: return
        player = null
        android.util.Log.w("Lantern", "Closing a player left under a replaced page")
        orphan.closeNow()
    }

    /** The one current player; any different one still registered is closed first. */
    fun adoptPlayer(screen: PlayerScreen) {
        val previous = player
        if (previous != null && previous !== screen) previous.closeNow()
        player = screen
    }

    /** Leaves playback first (saving its own verified position), then runs [next]. */
    fun go(next: suspend () -> Unit) {
        val from = current
        val version = generation
        val profile = app.profile?.id
        val device = app.api?.deviceToken
        scope.launch {
            closePlayback()
            // A final save can wait on the LAN. Back, a new player or a changed
            // sign-in wins; the old close must never navigate over that state.
            if (version != generation || current !== from || profile != app.profile?.id || device != app.api?.deviceToken) return@launch
            try {
                next()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                current?.say(messageOf(e))
            }
        }
    }

    suspend fun closePlayback() {
        val p = player ?: return
        player = null
        p.close()
    }

    fun messageOf(e: Throwable): String = when (e) {
        is ApiException -> e.message ?: "Lantern refused this request."
        is NetworkException -> e.message ?: "Cannot reach Lantern."
        is local.lantern.client.net.OriginException -> e.message ?: "Lantern refused a resource outside this server."
        is IllegalStateException -> e.message ?: "Something went wrong."
        else -> {
            // Class name only: exception messages can carry URLs or server details.
            android.util.Log.w("Lantern", "Unexpected failure: " + e.javaClass.name)
            "Something went wrong (${e.javaClass.simpleName}). Try again."
        }
    }

    val api: LanternApi get() = app.api ?: throw IllegalStateException("Choose your Lantern server first.")
    val profile: Profile get() = app.profile ?: throw IllegalStateException("Choose your profile again.")

    /**
     * Runs one private request for the captured profile. 401/403/409 replies
     * re-read the bootstrap: a revoked grant returns to pairing and another
     * active profile returns to the picker, never adopting its data.
     */
    suspend fun <T> call(page: Page, profileId: String?, block: suspend (LanternApi) -> T): T {
        val api = api
        val token = api.deviceToken
        try {
            return block(api)
        } catch (e: ApiException) {
            if (e.status in listOf(401, 403, 409) && token != null && api.deviceToken == token && page.live)
                recoverAccess(page, api, token, profileId)
            throw e
        }
    }

    private suspend fun recoverAccess(page: Page, api: LanternApi, token: String, profileId: String?) {
        val next = try {
            Bootstrap.read(api.obj("bootstrap"))
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            return // Unreachable server: keep everything and let the viewer retry.
        }
        if (!page.live || api.deviceToken != token) return
        if (next.profiles.isNotEmpty() && next.activeProfile?.id == profileId) return
        closePlayback()
        if (!page.live) return
        app.profile = null
        app.preferences = null
        if (next.profiles.isNotEmpty()) {
            app.bootstrap = next
            profiles("Your profile changed on the server. Choose your profile again.")
        } else {
            app.forgetCredential(api.origin)
            if (!page.live) return
            app.clearSession()
            pairing("This device’s sign-in ended or was revoked. Connect it again.")
        }
    }

    /** Standard honest loading: text while waiting, then content or an explicit error with Retry. */
    fun load(page: Page, what: String, retry: () -> Unit, block: suspend () -> Unit) {
        val waiting = ui.text(page.content, "Loading $what…", color = ui.muted)
        page.launch {
            try {
                block()
                if (page.live) page.content.removeView(waiting)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (!page.live) return@launch
                page.content.removeView(waiting)
                page.say(messageOf(e))
                ui.button(page.content, "Retry", retry)
                focusFirst(page)
            }
        }
    }

    // ------------------------------------------------------------- connection

    fun start() {
        val origin = app.origin
        if (origin == null) return connect()
        val page = page("Connecting to Lantern", back = { finish() })
        ui.text(page.content, "Server: ${origin.value}", small = true, color = ui.muted)
        ui.button(page.content, "Servers") { serverList() }
        page.launch {
            val saved = app.readCredential(origin)
            if (!page.live) return@launch
            if (saved != null) {
                api.deviceToken = saved.token
                try {
                    val next = Bootstrap.read(api.obj("bootstrap"))
                    if (!page.live) return@launch
                    if (next.profiles.isNotEmpty()) {
                        // A restart never silently re-selects a previous or PIN-protected profile.
                        val cleared = Bootstrap.read(api.obj("profiles/clear", "POST", JSONObject()))
                        if (!page.live) return@launch
                        app.bootstrap = cleared
                        app.profile = null
                        profiles()
                        return@launch
                    }
                    app.forgetCredential(origin)
                    if (!page.live) return@launch
                    app.clearSession()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    if (!page.live) return@launch
                    android.util.Log.w("Lantern", "Saved sign-in check failed: " + e.javaClass.name + (if (e is ApiException) " " + e.status else ""))
                    // A timeout or outage never proves the credential invalid.
                    page.say("Cannot reach Lantern. Your saved sign-in is kept on this device. Retry when the server is available.")
                    ui.button(page.content, "Retry connection") { start() }
                    ui.button(page.content, "Use another address") { connect() }
                    focusFirst(page)
                    return@launch
                }
            }
            if (page.live) {
                app.clearSession()
                pairing()
            }
        }
    }

    private fun connect(suggestion: String? = null, back: (() -> Unit)? = null) {
        val returnTo = back ?: app.origin?.let { { serverLanding() } }
        val page = page("Connect to Lantern", back = returnTo)
        ui.text(page.content, "Enter the address of your Lantern server. Use https:// for normal connections.")
        val address = ui.field(page.content, "https://lantern.example.net", uri = true)
        address.setText(suggestion.orEmpty())
        address.contentDescription = "Lantern server address"
        val cleartext = ui.checkbox(page.content, "Allow unencrypted local network connection (http:// on a home network only)", false)
        ui.text(
            page.content,
            "Unencrypted connections can be read by other devices on the same network. Lantern allows them only for local addresses such as 192.168.x.x, 10.x.x.x or a .local name, and never follows a redirect to another server.",
            small = true, color = ui.muted,
        )
        ui.button(page.content, "Continue") {
            val result = ServerOrigin.parse(address.text.toString(), cleartext.isChecked)
            val origin = result.origin
            if (origin == null) {
                page.say(result.problem?.message ?: "Check the address.")
                return@button
            }
            app.useOrigin(origin)
            start()
        }
        if (returnTo != null) ui.button(page.content, "Back", returnTo)
        focusFirst(page)
    }

    private fun serverLanding() {
        when {
            app.profile != null && app.api?.deviceToken != null -> home()
            app.bootstrap != null && app.api?.deviceToken != null -> profiles()
            else -> start()
        }
    }

    private fun serverList() {
        val page = page("Servers", back = ::serverLanding)
        for (origin in app.servers.origins) {
            val label = listOfNotNull("Home server".takeIf { origin == app.homeServer }, "Current server".takeIf { origin == app.origin })
            if (label.isNotEmpty()) ui.text(page.content, label.joinToString(" · "), small = true, color = ui.muted)
            ui.button(page.content, origin.value) {
                if (origin != app.origin) app.useOrigin(origin)
                serverLanding()
            }
            ui.button(page.content, "Remove ${origin.value}") { confirmRemoveServer(origin) }
        }
        ui.button(page.content, "Add server") { connect(back = ::serverList) }
        ui.button(page.content, "Back", ::serverLanding)
        focusFirst(page)
    }

    private fun confirmRemoveServer(origin: ServerOrigin) {
        var removing = false
        val page = page("Remove this server?", back = { if (!removing) serverList() })
        ui.text(page.content, origin.value)
        ui.text(page.content, "Lantern will remove the server and its saved sign-in from this device. You can add it again by address.")
        ui.button(page.content, "Remove server") {
            if (removing) return@button
            removing = true
            page.launch {
                val wasSelected = origin == app.origin
                app.removeOrigin(origin)
                PlayerScreen.unsaved.remove(origin)
                if (page.live) {
                    if (wasSelected) serverLanding() else serverList()
                }
            }
        }
        val cancel = ui.button(page.content, "Cancel") { if (!removing) serverList() }
        if (ui.tv) cancel.requestFocus()
    }

    fun pairing(notice: String? = null) {
        val page = page("Connect this device")
        if (notice != null) page.say(notice)
        val origin = app.origin ?: return connect()
        val pairingApi = api
        val credentials = app.credentialStore(origin)
        ui.text(page.content, "Server: ${origin.value}", small = true, color = ui.muted)
        val alternate = ui.button(page.content, "Use another address") { connect() }
        val waiting = ui.text(page.content, "Connecting…", color = ui.muted)
        focusFirst(page)
        page.launch {
            val label = if (app.leanback) "Lantern for Android TV" else "Lantern for Android"
            val pair = try {
                withTimeoutOrNull(12_000) { pairingApi.obj("tv-pairing", "POST", JSONObject().put("label", label)) }
                    ?: throw NetworkException("Connection timed out.")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (!page.live) return@launch
                page.content.removeView(waiting)
                page.say("Cannot connect to ${origin.value}. Check that the server is running and this device is on the right network.")
                ui.button(page.content, "Retry") { pairing() }.requestFocus()
                ui.button(page.content, "Servers") { serverList() }
                return@launch
            }
            if (!page.live) return@launch
            page.content.removeView(waiting)
            // The pairing token is held only in this coroutine until approval.
            val pairToken = pair.optString("token")
            val code = pair.optString("code")
            val expiresAt = pair.optLong("expiresAt")
            if (!Regex("^[a-f0-9]{64}$").matches(pairToken) || !Regex("^[A-Z2-9]{8}$").matches(code)) {
                page.say("Lantern sent a pairing reply this app cannot read.")
                ui.button(page.content, "Retry") { pairing() }.requestFocus()
                return@launch
            }
            page.content.removeView(alternate)
            ui.text(page.content, "On your phone or computer, open Lantern → Library and settings → Connect a device, and enter this code.")
            val codeView = ui.text(page.content, code.substring(0, 4) + " " + code.substring(4)).apply {
                textSize = if (ui.tv) 56f else 40f
                letterSpacing = 0.12f
                gravity = Gravity.CENTER_HORIZONTAL
                contentDescription = "Connection code ${code.toCharArray().joinToString(" ")}"
                tag = "pair-code"
            }
            codeView.setTextColor(ui.accent)
            ui.text(page.content, "Only approve a code you can see on this screen. It expires in five minutes.", small = true, color = ui.muted)
            val remember = ui.checkbox(page.content, "Remember this device securely", true)
            ui.button(page.content, "Get a new code") { pairing() }
            ui.button(page.content, "Use another address") { connect() }
            ui.button(page.content, "Servers") { serverList() }
            focusFirst(page)
            while (page.live) {
                if (System.currentTimeMillis() >= expiresAt) {
                    page.say("This code expired. Get a new code to connect.")
                    return@launch
                }
                try {
                    val status = pairingApi.obj("tv-pairing/status", authorization = "LanternPair $pairToken")
                    if (!page.live) return@launch
                    if (status.optString("state") == "approved") {
                        val next = Bootstrap.read(pairingApi.obj("bootstrap", authorization = "LanternDevice $pairToken"))
                        if (!page.live) return@launch
                        val grantExpiry = status.optLong("expiresAt")
                        val shouldRemember = remember.isChecked
                        val remembered = if (shouldRemember) withContext(Dispatchers.IO) {
                            credentials.remember(origin.value, pairToken, grantExpiry)
                        } else {
                            app.forgetCredential(origin)
                            false
                        }
                        if (!page.live) return@launch
                        app.keepForVisit(origin, pairToken, grantExpiry)
                        pairingApi.deviceToken = pairToken
                        app.bootstrap = next
                        profiles(if (shouldRemember && !remembered) "Connected for this visit. Secure storage could not remember this device." else null)
                        return@launch
                    }
                    page.say("")
                } catch (e: CancellationException) {
                    throw e
                } catch (e: ApiException) {
                    if (e.status == 401) {
                        page.say(e.message ?: "This connection code expired. Request a new code.")
                        return@launch
                    }
                    page.say("Waiting for the server. The code is still shown above.")
                } catch (e: Exception) {
                    page.say("Waiting for the server. Check your connection; the code is still shown above.")
                }
                delay(2500)
            }
        }
    }

    // ---------------------------------------------------------------- profiles

    fun profiles(notice: String? = null) {
        val page = page("Who’s watching?", back = { finish() })
        if (notice != null) page.say(notice)
        ui.text(page.content, "Server: ${api.origin.value}", small = true, color = ui.muted)
        val list = app.bootstrap?.profiles.orEmpty()
        if (list.isEmpty()) {
            ui.text(page.content, "No profiles are available for this device. Ask the household manager to check its access.")
            ui.button(page.content, "Retry") { start() }
        }
        for (profile in list) {
            val suffix = listOfNotNull(
                if (profile.locked) "PIN" else null,
                profile.ageLimit?.let { "up to age $it" },
                profile.accountName.takeIf { it.isNotEmpty() && list.map { p -> p.accountName }.distinct().size > 1 },
            )
            ui.button(page.content, profile.name + if (suffix.isEmpty()) "" else " · " + suffix.joinToString(" · ")) {
                if (profile.locked) pin(profile) else selectProfile(profile, null, page)
            }
        }
        ui.button(page.content, "Servers") { serverList() }
        ui.button(page.content, "Disconnect this device") { disconnect() }
        watchForUpdates(page) { profiles() }
        focusFirst(page)
    }

    private fun pin(profile: Profile) {
        val page = page("PIN for ${profile.name}", back = { profiles() })
        val field = ui.field(page.content, "Profile PIN", secret = true, numeric = true)
        field.contentDescription = "PIN for ${profile.name}"
        field.filters = arrayOf(android.text.InputFilter.LengthFilter(8))
        ui.button(page.content, "Unlock profile") {
            val value = field.text.toString()
            field.setText("")
            selectProfile(profile, value, page)
        }
        focusFirst(page)
    }

    private fun selectProfile(profile: Profile, pin: String?, page: Page) {
        page.launch {
            try {
                val body = JSONObject().put("profileId", profile.id)
                if (pin != null) body.put("pin", pin)
                // A revoked or expired grant answers 401 here: recovery returns to pairing.
                val next = call(page, null) { api -> Bootstrap.read(api.obj("profiles/select", "POST", body)) }
                if (!page.live) return@launch
                val active = next.activeProfile ?: throw IllegalStateException("Choose a valid profile.")
                if (active.id != profile.id) throw IllegalStateException("Choose a valid profile.")
                val prefs = Preferences.read(api.obj("preferences", profile = active.id))
                if (!page.live) return@launch
                app.bootstrap = next
                app.profile = active
                app.preferences = prefs
                home()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                page.say(messageOf(e))
            }
        }
    }

    fun switchProfile(): Unit = go {
        val page = page("Switching profile", back = { home() })
        try {
            val cleared = Bootstrap.read(api.obj("profiles/clear", "POST", JSONObject()))
            if (!page.live) return@go
            app.bootstrap = cleared
            app.profile = null
            app.preferences = null
            if (page.live) profiles()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            page.say(messageOf(e))
            ui.button(page.content, "Retry") { switchProfile() }
            ui.button(page.content, "Back") { home() }
            focusFirst(page)
        }
    }

    /** Revoking is explicit: a stray remote press on Disconnect only opens this confirmation. */
    fun disconnect(): Unit = go {
        val back = { if (app.profile != null) home() else profiles() }
        val page = page("Disconnect this device?", back = back)
        ui.text(page.content, "This revokes this device’s sign-in on the server and removes it from this device. Connecting again needs a new code approved by a household manager.")
        ui.button(page.content, "Disconnect") { confirmDisconnect() }
        ui.button(page.content, "Cancel") { back() }
        focusFirst(page)
    }

    private fun confirmDisconnect(): Unit = go {
        val page = page("Disconnect this device", back = { if (app.profile != null) home() else profiles() })
        val api = api
        try {
            api.obj("tv-devices/disconnect", "POST", JSONObject())
            finishDisconnect(page, api, "This device was disconnected. Its sign-in was revoked and removed.")
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            if (e.status != 401) return@go disconnectFailed(page, e)
            // The server no longer accepts this sign-in: nothing is left to revoke there.
            finishDisconnect(page, api, "This device’s sign-in had already ended. Its saved sign-in was removed.")
        } catch (e: Exception) {
            disconnectFailed(page, e)
        }
    }

    private suspend fun finishDisconnect(page: Page, api: LanternApi, notice: String) {
        app.forgetCredential(api.origin)
        PlayerScreen.unsaved.remove(api.origin)
        if (!page.live) return
        app.clearSession()
        pairing(notice)
    }

    private fun disconnectFailed(page: Page, e: Exception) {
        run {
            if (!page.live) return
            page.say("${messageOf(e)} The server sign-in was not revoked.")
            ui.text(page.content, "You can retry, or remove the saved sign-in from this device only. A household manager can still revoke it from Manage household → devices.")
            ui.button(page.content, "Retry disconnect") { confirmDisconnect() }
            ui.button(page.content, "Remove from this device only") {
                go {
                    finishDisconnect(page, api, "The saved sign-in was removed from this device. The server grant was not revoked.")
                }
            }
            focusFirst(page)
        }
    }

    /** A final position save that failed is offered once, as an exact retry for the same profile. */
    private fun unsavedNotice(page: Page) {
        val origin = app.origin ?: return
        val pending = PlayerScreen.unsaved[origin] ?: return
        if (pending.profileId != app.profile?.id) {
            PlayerScreen.unsaved.remove(origin)
            return
        }
        ui.text(page.content, "Your last playback position could not be saved.", color = ui.accent)
        lateinit var retry: View
        retry = ui.button(page.content, "Retry saving position") {
            page.launch {
                try {
                    api.obj(pending.request.first, "POST", pending.request.second, pending.profileId)
                    if (PlayerScreen.unsaved[origin] === pending) PlayerScreen.unsaved.remove(origin)
                    if (!page.live) return@launch
                    page.content.removeView(retry)
                    page.say("Position saved.")
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    page.say(messageOf(e))
                }
            }
        }
        ui.button(page.content, "Discard unsaved position") {
            if (PlayerScreen.unsaved[origin] === pending) PlayerScreen.unsaved.remove(origin)
            page.content.removeView(retry)
            page.say("")
        }
    }

    // -------------------------------------------------------------------- home

    private fun menu(page: Page) {
        val row = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        page.content.addView(row)
        val p = app.profile ?: return
        ui.text(row, "Profile: ${p.name}" + (p.ageLimit?.let { " · up to age $it" } ?: ""), small = true, color = ui.muted)
        ui.text(row, "Server: ${api.origin.value}", small = true, color = ui.muted)
        val items = ui.row(row)
        ui.chip(items, "Library") { go { library() } }
        ui.chip(items, "Live TV") { go { channels() } }
        ui.chip(items, "Recordings") { go { recordings() } }
        ui.chip(items, "Switch profile") { switchProfile() }
        ui.chip(items, "Servers") { go { serverList() } }
        ui.chip(items, "Disconnect") { disconnect() }
    }

    fun watchForUpdates(page: Page, back: () -> Unit) = updates.watch(page, back)

    fun openServers() = serverList()

    fun invalidateData() {
        dataRevision += 1
    }

    fun placeIdentity(): PlaceIdentity? {
        val origin = app.origin?.value ?: return null
        val token = app.api?.deviceToken ?: return null
        val profileId = app.profile?.id ?: return null
        return PlaceIdentity(origin, token, profileId)
    }

    fun home() {
        if (app.profile == null) return profiles()
        lastTab = ShellTab.Home
        placeIdentity()?.let { app.places.activate(it) }
        screen(back = { finish() }) { page ->
            Shell(page, ShellTab.Home, "Home", onSearch = { go { library(focusSearch = true) } }) {
                HomeScreen(page)
            }
        }
    }

    companion object {
        const val DESIGN_GALLERY_ACTION = "local.lantern.client.DESIGN_GALLERY"
    }
}
