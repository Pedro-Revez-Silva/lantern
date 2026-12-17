package local.lantern.client

import android.app.Application
import android.content.Context
import android.content.pm.PackageManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import local.lantern.client.model.Bootstrap
import local.lantern.client.model.PlaceCache
import local.lantern.client.model.Preferences
import local.lantern.client.model.Profile
import local.lantern.client.net.ArtworkImages
import local.lantern.client.net.ArtworkSession
import local.lantern.client.net.LanternApi
import local.lantern.client.net.ServerOrigin
import local.lantern.client.store.CredentialStore
import local.lantern.client.store.KeystoreBox
import local.lantern.client.store.ServerList
import java.io.File
import java.security.MessageDigest

/**
 * Process-wide connection state. The device token lives only in memory here
 * (inside [LanternApi]) and, when the viewer chose to remember this device,
 * sealed in [CredentialStore]. A process restart never re-selects a profile.
 */
class LanternApp : Application() {
    internal lateinit var servers: ServerList
        private set
    internal val homeServer = ServerOrigin.parse(BuildConfig.HOME_SERVER, allowLocalCleartext = false).origin
    private val credentialStores = mutableMapOf<ServerOrigin, CredentialStore>()
    private val visitGrants = mutableMapOf<ServerOrigin, CredentialStore.Saved>()
    var origin: ServerOrigin? = null
        private set
    @Volatile
    var api: LanternApi? = null
        private set
    var bootstrap: Bootstrap? = null

    @Volatile
    var profile: Profile? = null
        set(value) {
            val changed = field?.id != value?.id
            field = value
            if (changed) {
                artwork.clear()
                places.clear()
            }
        }
    var preferences: Preferences? = null
    internal var onSessionCleared: (() -> Unit)? = null
    val places = PlaceCache()
    val artwork: ArtworkImages by lazy { ArtworkImages(this, ::artworkSession) }

    /** Hardware-agnostic TV detection (FEATURE_LEANBACK), never build properties. */
    val leanback: Boolean by lazy { packageManager.hasSystemFeature(PackageManager.FEATURE_LEANBACK) }

    override fun onCreate() {
        super.onCreate()
        File(cacheDir, "android-update").deleteRecursively()
        val settings = settings()
        val saved = settings.getString(SERVERS, null)
        servers = ServerList.load(saved, settings.getString(ORIGIN, null), homeServer)
        if (saved == null) saveServers()
        installSelection()
    }

    internal fun updateCache(): File = File(cacheDir, "android-update").also {
        if (!it.isDirectory && !it.mkdirs()) throw java.io.IOException("Cannot create the Android update cache.")
    }

    private fun settings() = getSharedPreferences("lantern.settings", Context.MODE_PRIVATE)

    fun updatePrefetchEnabled(): Boolean = settings().getBoolean(PREFETCH_UNMETERED, false)

    fun setUpdatePrefetchEnabled(enabled: Boolean) {
        settings().edit().putBoolean(PREFETCH_UNMETERED, enabled).apply()
    }

    fun useOrigin(next: ServerOrigin) {
        servers = servers.select(next)
        installSelection()
        saveServers()
    }

    internal suspend fun removeOrigin(removed: ServerOrigin) = withContext(NonCancellable) {
        forgetCredential(removed)
        servers = servers.remove(removed)
        if (removed == origin) installSelection()
        saveServers()
    }

    private fun saveServers() {
        settings().edit().putString(SERVERS, servers.encode()).apply()
    }

    private fun installSelection() {
        origin = servers.selected
        api = origin?.let { LanternApi(it) }
        artwork.use(origin)
        clearSession()
    }

    private fun artworkSession(origin: ServerOrigin): ArtworkSession? {
        val current = api?.takeIf { it.origin == origin } ?: return null
        return profile?.let { ArtworkSession(current, it.id) }
    }

    internal fun credentialStore(origin: ServerOrigin): CredentialStore = credentialStores.getOrPut(origin) {
        if (origin == servers.legacy) {
            CredentialStore(File(noBackupFilesDir, "device-credential.bin"), KeystoreBox())
        } else {
            val digest = MessageDigest.getInstance("SHA-256").digest(origin.value.toByteArray(Charsets.UTF_8))
            val id = digest.joinToString("") { "%02x".format(it) }
            CredentialStore(File(noBackupFilesDir, "servers/$id.bin"), KeystoreBox("lantern.server.$id"))
        }
    }

    internal suspend fun readCredential(origin: ServerOrigin): CredentialStore.Saved? {
        visitGrants[origin]?.takeIf { it.expiresAt > System.currentTimeMillis() }?.let { return it }
        val store = credentialStore(origin)
        return withContext(Dispatchers.IO) { store.read(origin.value) }
    }

    internal fun keepForVisit(origin: ServerOrigin, token: String, expiresAt: Long) {
        visitGrants[origin] = CredentialStore.Saved(origin.value, token, expiresAt)
    }

    internal suspend fun forgetCredential(origin: ServerOrigin) {
        visitGrants.remove(origin)
        val store = credentialStore(origin)
        withContext(Dispatchers.IO) { store.forget() }
    }

    fun clearSession() {
        api?.deviceToken = null
        bootstrap = null
        profile = null
        preferences = null
        places.clear()
        artwork.clear()
        onSessionCleared?.invoke()
    }

    companion object {
        private const val ORIGIN = "origin"
        private const val SERVERS = "servers"
        private const val PREFETCH_UNMETERED = "update-prefetch-unmetered"
    }
}
