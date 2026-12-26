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
import androidx.compose.runtime.collectAsState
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
import kotlinx.coroutines.cancel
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
import local.lantern.client.update.AndroidDefaultNetwork
import local.lantern.client.update.MonitoredConnectivity
import local.lantern.client.update.OfferKey
import local.lantern.client.update.OfferParty
import local.lantern.client.update.RevocationState
import local.lantern.client.update.pollServers
import local.lantern.client.update.sameOffer
import local.lantern.client.update.AndroidReleaseSourceAdapter
import local.lantern.client.update.AndroidUpdateInstaller
import local.lantern.client.update.PrefetchConnection
import local.lantern.client.update.PrefetchInstallCoordinator
import local.lantern.client.update.PrefetchState
import local.lantern.client.update.UpdatePrefetch
import local.lantern.client.update.UpdateStager
import local.lantern.client.update.trustedHomeOrigin
import local.lantern.client.update.UpdateCheck
import local.lantern.client.update.UpdateException
import local.lantern.client.update.UpdateInstallReceiver
import local.lantern.client.update.UpdateUnauthorizedException
import java.io.File

internal data class Connection(val api: LanternApi, val token: String)

internal class UpdateOffer(
    val origin: ServerOrigin,
    val release: AndroidRelease,
    internal val source: Connection,
    internal val owner: Connection,
) {
    val key = OfferKey(
        OfferParty(owner.api.origin, owner.token),
        OfferParty(source.api.origin, source.token),
        release,
    )
}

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
    private var prefetchJob: Job? = null
    private var prefetchSessionId: Int? = null
    private var prefetchConfirming = false
    private val revocations = RevocationState()

    var offers by mutableStateOf<List<UpdateOffer>>(emptyList())
        private set
    var checking by mutableStateOf(false)
        private set
    var manual by mutableStateOf<ManualUpdate?>(null)
        private set
    var prefetchEnabled by mutableStateOf(activity.app.updatePrefetchEnabled())
        private set
    var prefetchInstalling by mutableStateOf(false)
        private set
    var prefetchMessage by mutableStateOf<String?>(null)
        private set

    private val prefetch = UpdatePrefetch(
        cacheDir = { File(activity.cacheDir, "android-update-prefetch") },
        enabled = { prefetchEnabled },
        buildAllowed = { enabled },
        activeConnection = { prefetchConnection() },
        activeOrigin = { activity.app.origin },
        trustedHome = { trustedHomeOrigin(it, activity.app.homeServer) },
        installedCode = { installer.installedCode() },
        sdkInt = { Build.VERSION.SDK_INT },
        connectivity = MonitoredConnectivity(AndroidDefaultNetwork(activity)),
        sourceFactory = { api, token ->
            val conn = Connection(api, token)
            AndroidReleaseSourceAdapter(
                AndroidReleaseSource(api, token) { dispatchUnauthorized(conn, conn) },
            )
        },
        verifier = { file, release -> installer.verify(file, release) },
        scope = scope,
        onUnauthorized = {
            val conn = Connection(it.api, it.token)
            handleUnauthorized(conn, conn)
        },
    )

    private val prefetchCoordinator = PrefetchInstallCoordinator(
        prefetch,
        object : UpdateStager {
            override suspend fun stage(file: File, release: AndroidRelease): Int = installer.stage(file, release)
        },
    )

    init {
        activity.app.onSessionCleared = { prefetch.onAccountOrServerChanged() }
        prefetch.start()
    }

    val updatesEnabled: Boolean get() = enabled
    val prefetchStateFlow get() = prefetch.state

    private fun prefetchConnection(): PrefetchConnection? {
        val api = activity.app.api ?: return null
        val token = api.deviceToken ?: return null
        if (activity.app.origin != api.origin) return null
        return PrefetchConnection(api, token)
    }

    fun activePrefetchReady(view: PrefetchState = prefetch.state.value): PrefetchState.Ready? {
        val ready = view as? PrefetchState.Ready ?: return null
        val conn = connection() ?: return null
        val origin = conn.api.origin
        if (ready.origin != origin || ready.origin != activity.app.homeServer || ready.origin.cleartext) return null
        return ready
    }

    fun updatePrefetchEnabled(value: Boolean) {
        if (prefetchEnabled == value) return
        prefetchEnabled = value
        activity.app.setUpdatePrefetchEnabled(value)
        prefetch.onConditionsChanged()
    }

    fun onPlayback(active: Boolean) {
        prefetch.setPlaybackActive(active)
    }

    fun onSessionChanged() {
        prefetch.onAccountOrServerChanged()
    }

    private fun connection(): Connection? {
        val api = activity.app.api ?: return null
        return Connection(api, api.deviceToken ?: return null)
    }

    fun resume() {
        resumed = true
        prefetch.setForeground(true)
        startWatching()
    }

    fun pause() {
        resumed = false
        prefetch.setForeground(false)
        watchJob?.cancel()
        watchJob = null
        checking = false
    }

    fun leave() {
        watchJob?.cancel()
        watchJob = null
        checking = false
        discardManual()
        cancelPrefetchInstall()
    }

    fun dismissManual() {
        discardManual()
        cancelPrefetchInstall()
    }

    fun destroy() {
        leave()
        prefetch.close()
        activity.app.onSessionCleared = null
        scope.cancel()
    }

    fun onScreen(visibleEligible: Boolean) {
        eligible = visibleEligible
        prefetch.setEligible(visibleEligible)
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
        revocations.allowRetryRecovery()
        discardManual()
        cancelPrefetchInstall()
        offers = emptyList()
        nextCheck = 0
        watchJob?.cancel()
        watchJob = null
        startWatching()
        prefetch.forceCheck()
    }

    private fun dispatchUnauthorized(owner: Connection, source: Connection) {
        scope.launch { handleUnauthorized(owner, source) }
    }

    private fun handleUnauthorized(owner: Connection, source: Connection) {
        val current = connection()?.let { OfferParty(it.api.origin, it.token) }
        val ownerParty = OfferParty(owner.api.origin, owner.token)
        val sourceParty = OfferParty(source.api.origin, source.token)
        val manualParty = manual?.offer?.source?.let { OfferParty(it.api.origin, it.token) }
        val decision = revocations.record(current, ownerParty, sourceParty, manualParty)
        if (decision.dropOffersForSource) {
            offers = offers.filterNot { it.source.api.origin == source.api.origin && it.source.token == source.token }
        }
        if (decision.clearPrefetch) {
            prefetch.unauthorized(source.api.origin, source.token)
        }
        if (decision.clearManual) {
            discardManual()
            if (current == ownerParty && sourceParty == ownerParty) cancelPrefetchInstall()
        }
        if (decision.recoverActiveSession) {
            activity.accessEnded(owner.api, owner.token)
        }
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
                val outcome = try {
                    checkServers(owner, origins)
                } catch (e: CancellationException) {
                    checking = false
                    throw e
                } finally {
                    checking = false
                }
                if (!resumed || !eligible || connection() != owner) break
                val ownerParty = OfferParty(owner.api.origin, owner.token)
                offers = revocations.filterOffers(outcome.offers).map { UpdateOffer(it.source.api.origin, it.key.release, it.source, owner) }
                nextCheck = SystemClock.elapsedRealtime() + outcome.retryMinutes * 60_000L
                if (!outcome.activeUnauthorized && !revocations.isRevoked(ownerParty) && prefetchEnabled && enabled) {
                    prefetch.forceCheck()
                }
            }
        }
    }

    private suspend fun checkServers(owner: Connection, origins: List<ServerOrigin>) =
        pollServers(
            owner = OfferParty(owner.api.origin, owner.token),
            sources = origins.mapNotNull { origin ->
                val source = if (origin == owner.api.origin) owner else {
                    val saved = activity.app.readCredential(origin) ?: return@mapNotNull null
                    Connection(LanternApi(origin), saved.token)
                }
                source to OfferParty(source.api.origin, source.token)
            },
            check = { source, _, onUnauthorized ->
                withTimeoutOrNull(12_000) {
                    AndroidReleaseSource(source.api, source.token, onUnauthorized).check(installer.installedCode(), Build.VERSION.SDK_INT)
                } ?: UpdateCheck.Unreachable
            },
            onUnauthorized = { source, _ -> dispatchUnauthorized(owner, source) },
        )

    fun manualFor(offer: UpdateOffer): ManualUpdate? = sameOffer(manual, offer.key) { it.offer.key }

    fun download(offer: UpdateOffer) {
        if (!resumed || connection() != offer.owner) {
            val current = manualFor(offer)
            if (current != null) current.message = "Reconnect and try again."
            return
        }
        if (manualFor(offer)?.phase == ManualPhase.Downloading) return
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
                AndroidReleaseSource(offer.source.api, offer.source.token) {
                    dispatchUnauthorized(offer.owner, offer.source)
                }.download(offer.release, download)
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
            } catch (e: UpdateUnauthorizedException) {
                op.file?.delete()
                op.file = null
                op.ready = false
                op.phase = ManualPhase.Idle
                op.message = e.message ?: "This device’s sign-in ended or was revoked. Connect it again."
                handleUnauthorized(offer.owner, offer.source)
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
        val op = manualFor(offer) ?: return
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

    fun installPrefetched() {
        if (prefetchInstalling) return
        val ready = activePrefetchReady() ?: return
        if (!resumed) {
            prefetchMessage = "Reconnect and try again."
            return
        }
        prefetchInstalling = true
        prefetchMessage = "Checking the update is still current…"
        prefetchJob?.cancel()
        prefetchJob = scope.launch {
            try {
                val confirmed = prefetchCoordinator.recheck()
                if (!resumed || activePrefetchReady() == null) {
                    prefetchInstalling = false
                    prefetchMessage = "Select Install update to try again."
                    return@launch
                }
                if (!activity.packageManager.canRequestPackageInstalls()) {
                    prefetchInstalling = false
                    prefetchMessage = "Allow installs from Lantern in Android settings, then return and select Install update."
                    val settings = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.fromParts("package", activity.packageName, null))
                    try {
                        activity.startActivity(settings)
                    } catch (_: android.content.ActivityNotFoundException) {
                        prefetchMessage = "This device does not offer an install permission screen for Lantern."
                    }
                    return@launch
                }
                prefetchMessage = "Preparing Android’s installer…"
                val id = prefetchCoordinator.stage(confirmed)
                prefetchSessionId = id
                if (!resumed || activePrefetchReady() == null || !activity.visible) {
                    installer.abandon(id)
                    prefetchSessionId = null
                    prefetchInstalling = false
                    prefetchMessage = "Select Install update to try again."
                    return@launch
                }
                installer.commit(id) { status, confirmation ->
                    if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                        if (!resumed || activePrefetchReady() == null || confirmation == null) {
                            prefetchSessionId = null
                            prefetchConfirming = false
                            prefetchInstalling = false
                            prefetchMessage = "Select Install update to try again."
                            false
                        } else {
                            val launched = launchPrefetchConfirmation(confirmation)
                            if (!launched) {
                                prefetchSessionId = null
                                prefetchConfirming = false
                                prefetchInstalling = false
                            }
                            launched
                        }
                    } else {
                        prefetchSessionId = null
                        prefetchConfirming = false
                        prefetchInstalling = false
                        if (status == PackageInstaller.STATUS_SUCCESS) {
                            prefetch.discardReady()
                            prefetchMessage = "Lantern was updated."
                        } else {
                            prefetchMessage = "Android did not install the update. Select Install update to try again."
                        }
                        true
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                prefetchSessionId = null
                prefetchConfirming = false
                prefetchInstalling = false
                prefetchMessage = (e as? UpdateException)?.message ?: "The update could not be completed. Try again."
            }
        }
    }

    private fun launchPrefetchConfirmation(intent: Intent): Boolean = try {
        activity.startActivity(intent)
        prefetchConfirming = true
        true
    } catch (_: android.content.ActivityNotFoundException) {
        prefetchMessage = "Android’s installer is unavailable on this device."
        false
    } catch (_: SecurityException) {
        prefetchMessage = "Android blocked the installer. Check the install permission for Lantern."
        false
    }

    private fun cancelPrefetchInstall() {
        prefetchJob?.cancel()
        prefetchJob = null
        val id = prefetchSessionId
        prefetchSessionId = null
        if (id != null) {
            if (!prefetchConfirming) installer.abandon(id) else UpdateInstallReceiver.forget(id)
        }
        prefetchConfirming = false
        prefetchInstalling = false
        prefetchMessage = null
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
    val prefetchState by controller.prefetchStateFlow.collectAsState()
    val prefetchReady = controller.activePrefetchReady(prefetchState)
    val prefetchStatus = when (val state = prefetchState) {
        is PrefetchState.Checking -> "Checking for updates…"
        is PrefetchState.Downloading -> "Downloading verified update…"
        is PrefetchState.Verifying -> "Verifying update…"
        is PrefetchState.Failed -> "Automatic update check failed: ${state.message}"
        else -> null
    }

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
        LanternToggleRow(
            label = "Download verified updates on unmetered networks",
            checked = controller.prefetchEnabled,
            onChange = { controller.updatePrefetchEnabled(it) },
            tag = "prefetch-toggle",
            detail = "Checks only the active HTTPS home server on validated unmetered networks while a browsing screen is visible. It never installs automatically.",
        )
        if (prefetchStatus != null) {
            LanternText(
                prefetchStatus,
                Modifier.testTag("prefetch-status"),
                style = type.meta,
                color = if (prefetchState is PrefetchState.Failed) colors.danger else colors.muted,
                maxLines = 3,
            )
        }
        if (prefetchReady != null) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(dimens.cardRadius))
                    .drawBehind { drawRect(colors.surface2) }
                    .padding(12.dp)
                    .testTag("prefetch-ready"),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                LanternText(
                    "Lantern ${prefetchReady.release.versionName} is ready to install",
                    style = type.cardTitle,
                    color = colors.amber,
                    maxLines = 2,
                )
                LanternText(
                    "Downloaded and verified on an unmetered network · ${android.text.format.Formatter.formatShortFileSize(this@UpdateSection, prefetchReady.release.sizeBytes)}",
                    style = type.meta,
                    color = colors.muted,
                    maxLines = 3,
                )
                if (controller.prefetchInstalling) {
                    LanternPrimaryButton(
                        label = if (controller.prefetchMessage?.startsWith("Continue") == true) "Continue in Android’s installer" else "Preparing Android’s installer…",
                        onClick = {},
                        enabled = false,
                        modifier = Modifier.fillMaxWidth().testTag("prefetch-installing"),
                    )
                } else {
                    LanternPrimaryButton(
                        label = "Install update",
                        onClick = { controller.installPrefetched() },
                        modifier = Modifier.fillMaxWidth().testTag("prefetch-install"),
                    )
                }
                controller.prefetchMessage?.let { message ->
                    LanternText(message, Modifier.testTag("prefetch-message"), style = type.meta, color = colors.amber, maxLines = 4)
                }
            }
        } else {
            controller.prefetchMessage?.let { message ->
                LanternText(message, Modifier.testTag("prefetch-message"), style = type.meta, color = colors.amber, maxLines = 4)
            }
        }
        val visibleOffers = if (prefetchReady == null) offers else offers.filterNot {
            it.origin == prefetchReady.origin && it.release == prefetchReady.release
        }
        for (offer in visibleOffers) {
            val active = controller.manualFor(offer)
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
