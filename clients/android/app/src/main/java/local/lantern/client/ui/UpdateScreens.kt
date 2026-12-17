package local.lantern.client.ui

import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import local.lantern.client.BuildConfig
import local.lantern.client.net.LanternApi
import local.lantern.client.net.ServerOrigin
import local.lantern.client.ui.components.LanternPrimaryButton
import local.lantern.client.ui.components.LanternSecondaryButton
import local.lantern.client.ui.components.LanternText
import local.lantern.client.ui.theme.LanternTheme
import local.lantern.client.update.AndroidRelease
import local.lantern.client.update.AndroidReleaseSource
import local.lantern.client.update.AndroidUpdateInstaller
import local.lantern.client.update.UpdateCheck
import local.lantern.client.update.UpdateException
import local.lantern.client.update.UpdateInstallReceiver
import java.io.File

internal data class Connection(val api: LanternApi, val token: String)

internal class UpdateOffer(
    val origin: ServerOrigin,
    val release: AndroidRelease,
    internal val source: Connection,
    internal val owner: Connection,
)

internal enum class ManualPhase { Idle, Downloading, Ready, Preparing, AwaitingConfirmation }

internal class ManualUpdate(val offer: UpdateOffer) {
    var phase by mutableStateOf(ManualPhase.Idle)
    var message by mutableStateOf<String?>(null)
    var file by mutableStateOf<File?>(null)
    var ready by mutableStateOf(false)
    var sessionId by mutableStateOf<Int?>(null)
    var confirming by mutableStateOf(false)
}

internal class UpdateScreens(private val activity: MainActivity) {
    private val installer = AndroidUpdateInstaller(activity)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val enabled = activity.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE == 0
    private var resumed = false
    private var eligible = false
    private var watchJob: Job? = null
    private var manualJob: Job? = null
    private var manualDiscard: (() -> Unit)? = null
    private var connection: Connection? = null
    private var knownOrigins = emptyList<ServerOrigin>()
    private var nextCheck = 0L

    var offers by mutableStateOf<List<UpdateOffer>>(emptyList())
        private set
    var checking by mutableStateOf(false)
        private set
    var manual by mutableStateOf<ManualUpdate?>(null)
        private set

    val updatesEnabled: Boolean get() = enabled

    private fun connection(): Connection? {
        val api = activity.app.api ?: return null
        return Connection(api, api.deviceToken ?: return null)
    }

    fun resume() {
        resumed = true
        startWatching()
    }

    fun pause() {
        resumed = false
        watchJob?.cancel()
        watchJob = null
        checking = false
    }

    fun leave() {
        watchJob?.cancel()
        watchJob = null
        checking = false
        discardManual()
    }

    fun dismissManual() {
        discardManual()
    }

    fun onScreen(visibleEligible: Boolean) {
        eligible = visibleEligible
        if (!visibleEligible) {
            watchJob?.cancel()
            watchJob = null
            checking = false
        } else {
            startWatching()
        }
    }

    fun checkNow() {
        if (!enabled) return
        discardManual()
        offers = emptyList()
        nextCheck = 0
        watchJob?.cancel()
        watchJob = null
        startWatching()
    }

    private fun startWatching() {
        if (!enabled || !resumed || !eligible || watchJob?.isActive == true) return
        val owner = connection() ?: run {
            if (connection == null && offers.isNotEmpty()) offers = emptyList()
            connection = null
            knownOrigins = emptyList()
            nextCheck = 0
            return
        }
        val origins = activity.app.servers.origins
        if (connection != owner || knownOrigins != origins) {
            connection = owner
            knownOrigins = origins
            nextCheck = 0
            offers = emptyList()
        }
        watchJob = scope.launch {
            while (resumed && eligible && connection() == owner) {
                val wait = nextCheck - SystemClock.elapsedRealtime()
                if (wait > 0) delay(wait)
                if (!resumed || !eligible || connection() != owner) break
                checking = true
                val results = try {
                    checkServers(owner, origins)
                } catch (e: CancellationException) {
                    checking = false
                    throw e
                } finally {
                    checking = false
                }
                if (!resumed || !eligible || connection() != owner) break
                offers = results.mapNotNull { (source, result) ->
                    (result as? UpdateCheck.Available)?.let { UpdateOffer(source.api.origin, it.release, source, owner) }
                }.sortedByDescending { it.release.versionCode }
                val delayMinutes = if (results.any { it.second == UpdateCheck.Unreachable }) 30 else 360
                nextCheck = SystemClock.elapsedRealtime() + delayMinutes * 60_000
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

    private fun activeOffer(): Boolean = resumed && connection() != null

    fun download(offer: UpdateOffer) {
        if (!resumed || connection() != offer.owner) {
            val current = manual?.takeIf { it.offer === offer }
            if (current != null) current.message = "Reconnect and try again."
            return
        }
        if (manual?.offer === offer && manual?.phase == ManualPhase.Downloading) return
        discardManual()
        val op = ManualUpdate(offer)
        manual = op
        op.phase = ManualPhase.Downloading
        op.message = "Downloading and verifying…"
        manualJob = scope.launch {
            try {
                val download = File.createTempFile("lantern-", ".apk", activity.app.updateCache())
                op.file = download
                manualDiscard = {
                    download.delete()
                }
                AndroidReleaseSource(offer.source.api, offer.source.token).download(offer.release, download)
                if (!resumed || connection() != offer.owner || manual !== op) {
                    download.delete()
                    if (manual === op) manual = null
                    return@launch
                }
                op.ready = true
                op.phase = ManualPhase.Ready
                op.message = "Download verified. Select Install update to open Android’s installer."
            } catch (e: CancellationException) {
                op.file?.delete()
                if (manual === op) manual = null
                throw e
            } catch (e: Exception) {
                op.file?.delete()
                op.file = null
                op.ready = false
                op.phase = ManualPhase.Idle
                op.message = (e as? UpdateException)?.message ?: "The update could not be completed. Try again."
            }
        }
    }

    fun install(offer: UpdateOffer) {
        val op = manual?.takeIf { it.offer === offer } ?: return
        if (op.phase != ManualPhase.Ready || !op.ready) return
        if (!resumed || connection() != offer.owner) return
        if (!activity.packageManager.canRequestPackageInstalls()) {
            op.message = "Allow installs from Lantern in Android settings, then return and select Install update."
            val settings = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.fromParts("package", activity.packageName, null))
            try {
                activity.startActivity(settings)
            } catch (_: android.content.ActivityNotFoundException) {
                op.message = "This device does not offer an install permission screen for Lantern."
            }
            return
        }
        op.phase = ManualPhase.Preparing
        op.message = "Preparing Android’s installer…"
        manualJob = scope.launch {
            try {
                val file = op.file ?: throw UpdateException("Download the update again.")
                val id = installer.stage(file, offer.release)
                if (!resumed || connection() != offer.owner || manual !== op || !activity.visible) {
                    installer.abandon(id)
                    op.phase = ManualPhase.Ready
                    op.message = "Select Install update to try again."
                    return@launch
                }
                op.sessionId = id
                op.phase = ManualPhase.AwaitingConfirmation
                op.message = "Continue in Android’s installer."
                installer.commit(id) { status, confirmation ->
                    if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                        if (manual !== op || !resumed || connection() != offer.owner || confirmation == null) {
                            op.sessionId = null
                            op.phase = ManualPhase.Ready
                            op.message = "Select Install update to try again."
                            false
                        } else {
                            val launched = launchConfirmation(confirmation, op)
                            if (!launched) {
                                op.sessionId = null
                                op.confirming = false
                                op.phase = ManualPhase.Ready
                            }
                            launched
                        }
                    } else {
                        op.sessionId = null
                        op.confirming = false
                        if (manual === op) {
                            if (status == PackageInstaller.STATUS_SUCCESS) {
                                op.file?.delete()
                                op.file = null
                                op.ready = false
                                op.phase = ManualPhase.Idle
                                op.message = "Lantern was updated."
                            } else {
                                op.phase = ManualPhase.Ready
                                op.message = "Android did not install the update. Select Install update to try again."
                            }
                        }
                        true
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                op.sessionId = null
                if (e is UpdateException && op.ready) {
                    op.file?.delete()
                    op.file = null
                    op.ready = false
                    op.phase = ManualPhase.Idle
                } else {
                    op.phase = if (op.ready) ManualPhase.Ready else ManualPhase.Idle
                }
                op.message = (e as? UpdateException)?.message ?: "The update could not be completed. Try again."
            }
        }
    }

    private fun launchConfirmation(intent: Intent, op: ManualUpdate): Boolean = try {
        activity.startActivity(intent)
        op.confirming = true
        true
    } catch (_: android.content.ActivityNotFoundException) {
        op.message = "Android’s installer is unavailable on this device."
        false
    } catch (_: SecurityException) {
        op.message = "Android blocked the installer. Check the install permission for Lantern."
        false
    }

    private fun discardManual() {
        manualJob?.cancel()
        manualJob = null
        val op = manual
        manual = null
        if (op != null) {
            op.file?.delete()
            op.sessionId?.let { id ->
                if (!op.confirming) installer.abandon(id) else UpdateInstallReceiver.forget(id)
            }
        } else {
            manualDiscard?.invoke()
        }
        manualDiscard = null
    }
}

@Composable
internal fun MainActivity.UpdateSection(modifier: Modifier = Modifier) {
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    val dimens = LanternTheme.dimens
    val controller = updates
    val offers = controller.offers
    val manual = controller.manual
    val checking = controller.checking

    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            LanternText("Updates", Modifier.weight(1f).semantics { heading() }, type.title, colors.text, maxLines = 1)
            LanternSecondaryButton(
                label = if (checking) "Checking…" else "Check for updates",
                onClick = { controller.checkNow() },
                modifier = Modifier.testTag("check-updates"),
                enabled = controller.updatesEnabled && !checking,
            )
        }
        if (!controller.updatesEnabled) {
            LanternText("Update checks run in release builds.", style = type.meta, color = colors.muted, maxLines = 2)
        }
        for (offer in offers) {
            val active = manual?.takeIf { it.offer === offer }
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(dimens.cardRadius))
                    .drawBehind { drawRect(colors.surface2) }
                    .padding(12.dp)
                    .testTag("update-offer"),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                LanternText(
                    "Lantern ${offer.release.versionName} is available",
                    style = type.cardTitle,
                    color = colors.amber,
                    maxLines = 2,
                )
                val sourceLabel = when {
                    offers.size > 1 || offer.origin != app.origin -> "From ${offer.origin.value} · "
                    else -> ""
                }
                LanternText(
                    "$sourceLabel${android.text.format.Formatter.formatShortFileSize(this@UpdateSection, offer.release.sizeBytes)}",
                    style = type.meta,
                    color = colors.muted,
                    maxLines = 2,
                )
                when (active?.phase) {
                    ManualPhase.Downloading -> {
                        LanternPrimaryButton(
                            label = "Downloading…",
                            onClick = {},
                            enabled = false,
                            modifier = Modifier.fillMaxWidth().testTag("update-downloading"),
                        )
                    }
                    ManualPhase.Preparing -> {
                        LanternPrimaryButton(
                            label = "Preparing Android’s installer…",
                            onClick = {},
                            enabled = false,
                            modifier = Modifier.fillMaxWidth().testTag("update-preparing"),
                        )
                    }
                    ManualPhase.AwaitingConfirmation -> {
                        LanternPrimaryButton(
                            label = "Continue in Android’s installer",
                            onClick = {},
                            enabled = false,
                            modifier = Modifier.fillMaxWidth().testTag("update-confirming"),
                        )
                    }
                    ManualPhase.Ready -> {
                        LanternPrimaryButton(
                            label = "Install update",
                            onClick = { controller.install(offer) },
                            modifier = Modifier.fillMaxWidth().testTag("update-install"),
                        )
                    }
                    ManualPhase.Idle, null -> {
                        LanternPrimaryButton(
                            label = "Download update",
                            onClick = { controller.download(offer) },
                            modifier = Modifier.fillMaxWidth().testTag("update-download"),
                        )
                    }
                }
                active?.message?.let { message ->
                    LanternText(message, Modifier.testTag("update-message"), style = type.meta, color = colors.amber, maxLines = 4)
                }
            }
        }
    }
}
