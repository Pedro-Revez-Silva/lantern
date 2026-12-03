package local.lantern.client.ui

import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.view.View
import android.widget.LinearLayout
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import local.lantern.client.net.LanternApi
import local.lantern.client.net.ServerOrigin
import local.lantern.client.update.AndroidRelease
import local.lantern.client.update.AndroidReleaseSource
import local.lantern.client.update.AndroidUpdateInstaller
import local.lantern.client.update.UpdateCheck
import local.lantern.client.update.UpdateException
import java.io.File

internal class UpdateScreens(private val activity: MainActivity) {
    private val installer = AndroidUpdateInstaller(activity)
    private val enabled = activity.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE == 0
    private var resumed = false
    private var watchJob: Job? = null
    private var watch: Watch? = null
    private var connection: Connection? = null
    private var knownOrigins = emptyList<ServerOrigin>()
    private var nextCheck = 0L
    private var offers = emptyList<Offer>()
    private var discardInstallerPage: (() -> Unit)? = null

    private data class Connection(val api: LanternApi, val token: String)
    private data class Offer(val connection: Connection, val release: AndroidRelease)
    private data class Watch(val page: MainActivity.Page, val slot: LinearLayout, val back: () -> Unit)

    private fun connection(): Connection? {
        val api = activity.app.api ?: return null
        return Connection(api, api.deviceToken ?: return null)
    }

    fun watch(page: MainActivity.Page, back: () -> Unit) {
        if (!enabled || connection() == null) return
        val slot = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        page.content.addView(slot)
        watch = Watch(page, slot, back)
        startWatching()
    }

    fun resume() {
        resumed = true
        startWatching()
    }

    fun pause() {
        resumed = false
        watchJob?.cancel()
        watchJob = null
    }

    fun leave() {
        watchJob?.cancel()
        watchJob = null
        watch = null
        discardInstallerPage?.invoke()
        discardInstallerPage = null
    }

    private fun startWatching() {
        val panel = watch ?: return
        if (!resumed || !panel.page.live || watchJob?.isActive == true) return
        val owner = connection() ?: return
        val origins = activity.app.servers.origins
        if (connection != owner || knownOrigins != origins) {
            connection = owner
            knownOrigins = origins
            nextCheck = 0
            offers = emptyList()
        }
        showOffers(panel, owner)
        watchJob = panel.page.launch {
            while (resumed && panel.page.live && connection() == owner) {
                val wait = nextCheck - SystemClock.elapsedRealtime()
                if (wait > 0) delay(wait)
                val results = checkServers(owner, origins)
                if (!resumed || !panel.page.live || connection() != owner) break
                offers = results.mapNotNull { (source, result) ->
                    (result as? UpdateCheck.Available)?.let { Offer(source, it.release) }
                }.sortedByDescending { it.release.versionCode }
                val delayMinutes = if (results.any { it.second == UpdateCheck.Unreachable }) 30 else 360
                nextCheck = SystemClock.elapsedRealtime() + delayMinutes * 60_000
                showOffers(panel, owner)
            }
        }
    }

    private suspend fun checkServers(owner: Connection, origins: List<ServerOrigin>) = coroutineScope {
        val installed = installer.installedCode()
        origins.map { origin ->
            async {
                val source = if (origin == owner.api.origin) owner else {
                    val saved = activity.app.readCredential(origin) ?: return@async null
                    Connection(LanternApi(origin), saved.token)
                }
                val result = withTimeoutOrNull(12_000) {
                    AndroidReleaseSource(source.api, source.token).check(installed, Build.VERSION.SDK_INT)
                } ?: UpdateCheck.Unreachable
                source to result
            }
        }.awaitAll().filterNotNull()
    }

    private fun showOffers(panel: Watch, owner: Connection) {
        if (panel.slot.tag == offers) return
        panel.slot.tag = offers
        panel.slot.removeAllViews()
        for (offer in offers) {
            val origin = offer.connection.api.origin
            val label = "Update available: ${offer.release.versionName}"
            val button = if (offers.size > 1 || origin != owner.api.origin) "$label · ${origin.value}" else label
            activity.ui.button(panel.slot, button) {
                if (panel.page.live && resumed && connection() == owner) showUpdate(owner, offer, panel.back)
            }
        }
    }

    private fun showUpdate(owner: Connection, offer: Offer, back: () -> Unit) {
        val page = activity.page("Lantern update", back)
        val ui = activity.ui
        val release = offer.release
        val source = AndroidReleaseSource(offer.connection.api, offer.connection.token)
        ui.text(page.content, "Lantern ${release.versionName}")
        ui.text(page.content, "Server: ${offer.connection.api.origin.value}", small = true, color = ui.muted)
        ui.text(page.content, android.text.format.Formatter.formatShortFileSize(activity, release.sizeBytes), small = true, color = ui.muted)

        var file: File? = null
        var ready = false
        var sessionId: Int? = null
        var confirming = false
        discardInstallerPage = {
            file?.delete()
            sessionId?.let { id ->
                if (!confirming) installer.abandon(id)
                else local.lantern.client.update.UpdateInstallReceiver.forget(id)
            }
        }

        lateinit var action: android.widget.Button
        action = ui.button(page.content, "Download update") {
            if (!page.live || !resumed || connection() != owner || sessionId != null) return@button
            if (ready && !activity.packageManager.canRequestPackageInstalls()) {
                page.say("Allow installs from Lantern in Android settings, then return and select Install update.")
                val settings = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.fromParts("package", activity.packageName, null))
                try {
                    activity.startActivity(settings)
                } catch (_: android.content.ActivityNotFoundException) {
                    page.say("This device does not offer an install permission screen for Lantern.")
                }
                return@button
            }
            action.isEnabled = false
            page.launch {
                try {
                    if (!ready) {
                        page.say("Downloading and verifying…")
                        val download = File.createTempFile("lantern-", ".apk", activity.app.updateCache())
                        file = download
                        source.download(release, download)
                        ready = true
                        action.text = "Install update"
                        page.say("Download verified. Select Install update to open Android’s installer.")
                    } else {
                        page.say("Preparing Android’s installer…")
                        val id = installer.stage(checkNotNull(file), release)
                        if (!page.live || !resumed || connection() != owner) {
                            installer.abandon(id)
                            if (page.live) page.say("Select Install update to try again.")
                            return@launch
                        }
                        sessionId = id
                        installer.commit(id) { status, confirmation ->
                            if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                                if (!page.live || !resumed || connection() != owner || confirmation == null) {
                                    sessionId = null
                                    action.isEnabled = true
                                    page.say("Select Install update to try again.")
                                    false
                                } else {
                                    confirming = launchConfirmation(confirmation, page)
                                    if (!confirming) {
                                        sessionId = null
                                        action.isEnabled = true
                                    }
                                    confirming
                                }
                            } else {
                                sessionId = null
                                confirming = false
                                if (page.live) {
                                    if (status == PackageInstaller.STATUS_SUCCESS) page.say("Lantern was updated.")
                                    else {
                                        page.say("Android did not install the update. Select Install update to try again.")
                                        action.isEnabled = true
                                    }
                                }
                                true
                            }
                        }
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    sessionId = null
                    if (e is UpdateException && ready) {
                        file?.delete()
                        file = null
                        ready = false
                        action.text = "Download update"
                    }
                    page.say((e as? UpdateException)?.message ?: "The update could not be completed. Try again.")
                } finally {
                    if (page.live && sessionId == null) action.isEnabled = true
                }
            }
        }
        ui.button(page.content, "Check again") {
            nextCheck = 0
            offers = emptyList()
            back()
        }
        ui.button(page.content, "Back", back)
        if (ui.tv) action.post { if (page.live && action.visibility == View.VISIBLE) action.requestFocus() }
    }

    private fun launchConfirmation(intent: Intent, page: MainActivity.Page): Boolean = try {
        activity.startActivity(intent)
        true
    } catch (_: android.content.ActivityNotFoundException) {
        page.say("Android’s installer is unavailable on this device.")
        false
    } catch (_: SecurityException) {
        page.say("Android blocked the installer. Check the install permission for Lantern.")
        false
    }
}
