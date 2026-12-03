package local.lantern.client

import android.app.Application
import android.content.Context
import android.content.pm.PackageManager
import local.lantern.client.model.Bootstrap
import local.lantern.client.model.Preferences
import local.lantern.client.model.Profile
import local.lantern.client.net.LanternApi
import local.lantern.client.net.ServerOrigin
import local.lantern.client.store.CredentialStore
import local.lantern.client.store.KeystoreBox
import java.io.File

/**
 * Process-wide connection state. The device token lives only in memory here
 * (inside [LanternApi]) and, when the viewer chose to remember this device,
 * sealed in [CredentialStore]. A process restart never re-selects a profile.
 */
class LanternApp : Application() {
    lateinit var credentials: CredentialStore
        private set
    var origin: ServerOrigin? = null
        private set
    var api: LanternApi? = null
        private set
    var bootstrap: Bootstrap? = null
    var profile: Profile? = null
    var preferences: Preferences? = null
    var remembered = false

    /** Hardware-agnostic TV detection (FEATURE_LEANBACK), never build properties. */
    val leanback: Boolean by lazy { packageManager.hasSystemFeature(PackageManager.FEATURE_LEANBACK) }

    override fun onCreate() {
        super.onCreate()
        credentials = CredentialStore(File(noBackupFilesDir, "device-credential.bin"), KeystoreBox())
        File(cacheDir, "android-update").deleteRecursively()
        origin = settings().getString(ORIGIN, null)?.let { ServerOrigin.restore(it) }
        origin?.let { api = LanternApi(it) }
    }

    internal fun updateCache(): File = File(cacheDir, "android-update").also {
        if (!it.isDirectory && !it.mkdirs()) throw java.io.IOException("Cannot create the Android update cache.")
    }

    private fun settings() = getSharedPreferences("lantern.settings", Context.MODE_PRIVATE)

    /** Switching servers forgets everything bound to the previous origin. */
    fun useOrigin(next: ServerOrigin) {
        if (next != origin) {
            credentials.forget()
            remembered = false
        }
        origin = next
        api = LanternApi(next)
        clearSession()
        settings().edit().putString(ORIGIN, next.value).apply()
    }

    fun clearSession() {
        api?.deviceToken = null
        bootstrap = null
        profile = null
        preferences = null
    }

    fun forgetOrigin() {
        credentials.forget()
        remembered = false
        clearSession()
        origin = null
        api = null
        settings().edit().remove(ORIGIN).apply()
    }

    companion object {
        private const val ORIGIN = "origin"
    }
}
