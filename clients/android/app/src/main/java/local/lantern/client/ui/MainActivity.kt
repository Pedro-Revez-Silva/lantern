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
import local.lantern.client.model.PlaceAnchor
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
    internal lateinit var updates: UpdateScreens
    internal var clearSensitiveInput: (() -> Unit)? = null
    internal data class TitlePlace(val titleId: String, val episodeId: String?)
    internal var currentTitlePlace: TitlePlace? = null
    internal val titleBackStack = ArrayList<TitlePlace>()

    internal fun clearTitleHistory() {
        titleBackStack.clear()
        currentTitlePlace = null
    }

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
        p?.back?.invoke() ?: exitApp()
    }

    private fun exitApp() {
        leaving = true
        current?.job?.cancel()
        finish()
    }

    @SuppressLint("RestrictedApi")
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (player?.handleKey(event) == true) return true
        return super.dispatchKeyEvent(event)
    }

    /** False between onStop and onStart: tracked VOD never attaches media while hidden. */
    var visible = false
        private set
    private var visibleEpoch = 0
    private var leaving = false

    override fun onStop() {
        visible = false
        visibleEpoch += 1
        clearSensitiveInput?.invoke()
        super.onStop()
        // Hiding pauses and saves VOD and releases a live lease; nothing resumes by itself.
        player?.onHidden()
    }

    override fun onStart() {
        visible = true
        leaving = false
        visibleEpoch += 1
        super.onStart()
        if (started) player?.onShown()
    }

    override fun onDestroy() {
        updates.destroy()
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

    fun screen(back: (() -> Unit)? = null, allowUpdates: Boolean = true, content: @Composable (Page) -> Unit): Page {
        updates.leave()
        releaseOrphan()
        updates.onPlayback(false)
        generation++
        current?.job?.cancel()
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        legacy.removeAllViews()
        legacy.visibility = View.GONE
        val page = Page(generation, LinearLayout(this), TextView(this).apply { visibility = View.GONE }, back ?: { exitApp() })
        current = page
        shown = Screen(page, ArtworkScope(app.artwork, app.profile?.id), content)
        composed.visibility = View.VISIBLE
        updates.onScreen(allowUpdates)
        return page
    }

    fun page(title: String, back: (() -> Unit)? = null): Page {
        updates.leave()
        releaseOrphan()
        updates.onPlayback(false)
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
        val page = Page(generation, column, message, back ?: { exitApp() })
        current = page
        updates.onScreen(false)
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
        updates.onScreen(false)
        updates.onPlayback(true)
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
        val p = player
        if (p == null) {
            updates.onPlayback(false)
            return
        }
        player = null
        try {
            p.close()
        } finally {
            updates.onPlayback(false)
        }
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

    internal fun accessEnded(api: LanternApi, token: String) {
        val page = current ?: return
        if (app.api !== api || api.deviceToken != token || !page.live) return
        val profileId = app.profile?.id
        page.launch { recoverAccess(page, api, token, profileId) }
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

    // ------------------------------------------------------------- connection

    fun start() {
        clearTitleHistory()
        val origin = app.origin
        if (origin == null) return connect()
        screen(back = { exitApp() }, allowUpdates = false) { page ->
            ConnectingScreen(page, origin)
        }
    }

    internal fun connect(suggestion: String? = null, back: (() -> Unit)? = null) {
        clearTitleHistory()
        val returnTo = back ?: app.origin?.let { { serverLanding() } }
        screen(back = returnTo ?: { exitApp() }, allowUpdates = false) { page ->
            ConnectScreen(page, suggestion)
        }
    }

    internal fun serverLanding() {
        when {
            app.profile != null && app.api?.deviceToken != null -> home()
            app.bootstrap != null && app.api?.deviceToken != null -> profiles()
            else -> start()
        }
    }

    internal fun serverList() {
        screen(back = { serverLanding() }, allowUpdates = false) { page ->
            ServersScreen(page)
        }
    }

    // ---------------------------------------------------------------- profiles

    fun pairing(notice: String? = null) {
        clearTitleHistory()
        val origin = app.origin ?: return connect()
        screen(back = { exitApp() }, allowUpdates = false) { page ->
            if (notice != null) page.say(notice)
            PairingScreen(page, origin)
        }
    }

    fun profiles(notice: String? = null) {
        clearTitleHistory()
        screen(back = { exitApp() }, allowUpdates = true) { page ->
            if (notice != null) page.say(notice)
            ProfilesScreen(page)
        }
    }

    internal fun pin(profile: Profile) {
        screen(back = { profiles() }, allowUpdates = false) { page ->
            PinScreen(page, profile)
        }
    }

    internal fun selectProfile(profile: Profile, pin: String?, page: Page) {
        page.launch {
            try {
                val body = JSONObject().put("profileId", profile.id)
                if (pin != null) body.put("pin", pin)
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
        screen(back = { if (app.profile != null) home() else profiles() }, allowUpdates = false) { page ->
            SwitchProfileScreen(page)
        }
    }

    /** Revoking is explicit: a stray remote press on Disconnect only opens this confirmation. */
    fun disconnect(confirmFirst: Boolean = true): Unit = go {
        screen(
            back = { if (app.profile != null) home() else profiles() },
            allowUpdates = false,
        ) { page ->
            DisconnectScreen(page, skipConfirm = !confirmFirst)
        }
    }

    internal suspend fun finishDisconnect(page: Page, api: LanternApi, notice: String) {
        app.forgetCredential(api.origin)
        PlayerScreen.unsaved.remove(api.origin)
        updates.leave()
        if (!page.live) return
        app.clearSession()
        pairing(notice)
    }

    // -------------------------------------------------------------------- home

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

    internal fun placeAnchor(name: String): PlaceAnchor? = placeIdentity()?.let { app.places.anchor(it, name) }

    internal fun savePlaceAnchor(identity: PlaceIdentity?, name: String, anchor: PlaceAnchor) {
        if (identity != null) app.places.saveAnchor(identity, name, anchor)
    }

    internal fun playVisit(page: Page): PlayVisit? {
        if (!page.live || !visible || leaving || isFinishing) return null
        return placeIdentity()?.let { PlayVisit(page.gen, it, visibleEpoch) }
    }

    fun home() {
        if (app.profile == null) return profiles()
        clearTitleHistory()
        lastTab = ShellTab.Home
        placeIdentity()?.let { app.places.activate(it) }
        val restoresFocus = placeAnchor(HOME_PLACE)?.focusId != null
        screen(back = { exitApp() }) { page ->
            Shell(page, ShellTab.Home, "Home", onSearch = { go { library(focusSearch = true) } }, restoresFocus = restoresFocus) {
                HomeScreen(page)
            }
        }
    }

    companion object {
        const val DESIGN_GALLERY_ACTION = "local.lantern.client.DESIGN_GALLERY"
    }
}
