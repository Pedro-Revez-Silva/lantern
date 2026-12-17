package local.lantern.client.update

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import local.lantern.client.net.LanternApi
import local.lantern.client.net.ServerOrigin
import org.json.JSONObject
import java.io.File

internal interface ReleaseSource {
    suspend fun check(installed: Long, sdk: Int): UpdateCheck
    suspend fun download(release: AndroidRelease, target: File)
}

internal class AndroidReleaseSourceAdapter(private val source: AndroidReleaseSource) : ReleaseSource {
    override suspend fun check(installed: Long, sdk: Int): UpdateCheck = source.check(installed, sdk)
    override suspend fun download(release: AndroidRelease, target: File) = source.download(release, target)
}

internal data class PrefetchConnection(val api: LanternApi, val token: String)

internal sealed interface PrefetchState {
    data object Idle : PrefetchState
    data object Checking : PrefetchState
    data class Downloading(val release: AndroidRelease) : PrefetchState
    data class Verifying(val release: AndroidRelease) : PrefetchState
    data class Ready(
        val origin: ServerOrigin,
        val release: AndroidRelease,
        val file: File,
        val verifiedAt: Long,
    ) : PrefetchState
    data class Failed(val message: String) : PrefetchState
}

internal interface PrefetchStorage {
    fun move(from: File, to: File)
    fun write(file: File, text: String)
}

internal object DiskPrefetchStorage : PrefetchStorage {
    override fun move(from: File, to: File) {
        if (!from.renameTo(to)) {
            from.copyTo(to, overwrite = true)
            from.delete()
        }
    }

    override fun write(file: File, text: String) = file.writeText(text)
}

internal fun trustedHomeOrigin(origin: ServerOrigin, home: ServerOrigin?): Boolean =
    home != null && origin == home && !origin.cleartext && origin.host.isNotEmpty()

internal class UpdatePrefetch(
    private val cacheDir: () -> File,
    private val enabled: () -> Boolean,
    private val buildAllowed: () -> Boolean = { true },
    private val activeConnection: () -> PrefetchConnection?,
    private val activeOrigin: () -> ServerOrigin?,
    private val trustedHome: (ServerOrigin) -> Boolean,
    private val installedCode: () -> Long,
    private val sdkInt: () -> Int,
    private val connectivity: PrefetchConnectivity,
    private val sourceFactory: (LanternApi, String) -> ReleaseSource,
    private val verifier: suspend (File, AndroidRelease) -> Unit,
    private val scope: CoroutineScope,
    private val nowMillis: () -> Long = System::currentTimeMillis,
    private val requireHttps: Boolean = true,
    private val onUnauthorized: (PrefetchConnection) -> Unit = {},
    private val storage: PrefetchStorage = DiskPrefetchStorage,
) {
    private val stateFlow = MutableStateFlow<PrefetchState>(PrefetchState.Idle)
    val state: StateFlow<PrefetchState> = stateFlow.asStateFlow()

    private var ready: PrefetchState.Ready? = null
    private var boundSession: PrefetchConnection? = null
    private var job: Job? = null
    private var activeTemp: File? = null
    private var started = false
    private var foreground = false
    private var eligible = false
    private var playbackActive = false
    private var forceCheck = false
    private var lastMetadataAt = 0L
    private var run = 0

    companion object {
        const val MAX_AGE_MS = 24L * 60 * 60 * 1000
        const val METADATA_INTERVAL_MS = 6L * 60 * 60 * 1000
        private const val META = "prefetch.json"
        private const val META_TMP = "prefetch.json.tmp"
        private const val SCHEMA = 1
        private val HASH = Regex("^[0-9a-f]{64}$")
        private val NAME = Regex("^[a-zA-Z0-9._+-]{1,64}$")

        fun fileNameFor(release: AndroidRelease): String = "lantern-update-${release.versionCode}-${release.sha256}.apk"
    }

    fun start() {
        if (!started) {
            started = true
            cleanupOnLaunch()
        }
        monitor()
        evaluate()
    }

    private fun monitor() {
        if (started && !connectivity.monitoring) connectivity.start { onConditionsChanged() }
    }

    fun stop() {
        started = false
        connectivity.stop()
        cancelActive()
    }

    fun close() {
        stop()
    }

    fun setForeground(active: Boolean) {
        if (foreground == active) return
        foreground = active
        if (active) monitor()
        onConditionsChanged()
    }

    fun setEligible(value: Boolean) {
        if (eligible == value) return
        eligible = value
        onConditionsChanged()
    }

    fun setPlaybackActive(active: Boolean) {
        if (playbackActive == active) return
        playbackActive = active
        if (active) {
            cancelActive()
            onConditionsChanged()
        } else {
            onConditionsChanged()
        }
    }

    fun onConditionsChanged() {
        cleanupExpiredReady()
        if (!qualifies()) cancelActive()
        evaluate()
    }

    fun onAccountOrServerChanged() {
        cancelActive()
        clearReady()
        lastMetadataAt = 0
        forceCheck = false
        stateFlow.value = PrefetchState.Idle
        evaluate()
    }

    fun forceCheck() {
        if (job?.isActive == true && inFlight(stateFlow.value)) return
        forceCheck = true
        lastMetadataAt = 0
        onConditionsChanged()
    }

    fun unauthorized(origin: ServerOrigin, token: String? = null) {
        val current = activeConnection()
        val tokenMatchesActive = current?.api?.origin != origin || token == null || current.token == token
        val active = current?.api?.origin == origin && (token == null || current.token == token)
        val held = ready?.origin == origin && tokenMatchesActive && (token == null || boundSession == null || boundSession?.token == token)
        if (!active && !held) return
        if (active) cancelActive()
        if (held) clearReady()
        stateFlow.value = ready ?: PrefetchState.Idle
    }

    private fun inFlight(state: PrefetchState): Boolean =
        state is PrefetchState.Checking || state is PrefetchState.Downloading || state is PrefetchState.Verifying

    fun discardReady() {
        clearReady()
        stateFlow.value = PrefetchState.Idle
    }

    fun cleanupOnLaunch() {
        val dir = cacheDir()
        if (!dir.exists()) {
            ready = null
            boundSession = null
            if (stateFlow.value is PrefetchState.Ready) stateFlow.value = PrefetchState.Idle
            return
        }
        val loaded = parseMetadata(File(dir, META), dir)
        val keep = if (loaded != null && keepReadyBase(loaded)) loaded else null
        dir.listFiles()?.forEach { file ->
            if (keep == null || (file != keep.file && file.name != META)) file.deleteRecursively()
        }
        if (keep != null) {
            ready = keep
            boundSession = null
            if (job?.isActive != true) stateFlow.value = keep
        } else {
            ready = null
            boundSession = null
            if (job?.isActive != true && stateFlow.value !is PrefetchState.Failed) {
                stateFlow.value = PrefetchState.Idle
            }
        }
    }

    suspend fun recheckReady(): PrefetchState.Ready {
        val current = ready ?: throw UpdateException("Download the update again.")
        cleanupExpiredReady()
        if (ready !== current) throw UpdateException("This update expired. Download it again.")
        val conn = activeConnection() ?: throw UpdateException("Reconnect to your Lantern server and try again.")
        val origin = conn.api.origin
        if (!baseOriginAllowed(origin) || activeOrigin() != origin || conn.api.deviceToken != conn.token) {
            discardReady()
            throw UpdateException("Reconnect to your Lantern server and try again.")
        }
        if (current.origin != origin || boundSession != null && boundSession != conn || !keepReadyBase(current)) {
            discardReady()
            throw UpdateException("This update is no longer available. Check again.")
        }
        val source = sourceFactory(conn.api, conn.token)
        val check = withTimeoutOrNull(12_000) { source.check(installedCode(), sdkInt()) } ?: UpdateCheck.Unreachable
        if (check == UpdateCheck.Unreachable) throw UpdateException("Cannot check whether this update is still available. Try again.")
        if (check == UpdateCheck.Unauthorized) {
            discardReady()
            lastMetadataAt = nowMillis()
            onUnauthorized(conn)
            throw UpdateException("This device’s sign-in ended or was revoked. Connect it again.")
        }
        if (check !is UpdateCheck.Available || check.release != current.release) {
            discardReady()
            throw UpdateException("This update is no longer available. Check again.")
        }
        if (!current.file.isFile || current.file.length() != current.release.sizeBytes) {
            discardReady()
            throw UpdateException("The downloaded update is incomplete. Download it again.")
        }
        boundSession = conn
        return current
    }

    private fun qualifies(): Boolean {
        if (!enabled() || !buildAllowed() || !foreground || !eligible || playbackActive) return false
        val conn = activeConnection() ?: return false
        val origin = conn.api.origin
        if (origin.cleartext && requireHttps) return false
        if (!trustedHome(origin)) return false
        if (activeOrigin() != origin) return false
        if (conn.api.deviceToken != conn.token) return false
        if (!connectivity.monitoring || !connectivity.isUnmeteredValidated()) return false
        return true
    }

    private fun conditionsStillValid(conn: PrefetchConnection, id: Int): Boolean =
        id == run && qualifies() && activeConnection() == conn

    private fun show(id: Int, state: PrefetchState) {
        if (id == run) stateFlow.value = state
    }

    private fun baseOriginAllowed(origin: ServerOrigin): Boolean =
        trustedHome(origin) && !(requireHttps && origin.cleartext)

    private fun keepReadyBase(candidate: PrefetchState.Ready): Boolean {
        if (!baseOriginAllowed(candidate.origin)) return false
        if (activeOrigin() != candidate.origin) return false
        if (candidate.release.versionCode <= installedCode()) return false
        if (candidate.release.minSdk > sdkInt()) return false
        val now = nowMillis()
        val age = now - candidate.verifiedAt
        if (age < 0 || age > MAX_AGE_MS) return false
        if (!candidate.file.isFile || candidate.file.length() != candidate.release.sizeBytes) return false
        if (candidate.file.name != fileNameFor(candidate.release)) return false
        return metadataMatches(candidate)
    }

    private fun cleanupExpiredReady() {
        val current = ready ?: return
        if (!keepReadyBase(current) || (boundSession != null && boundSession != activeConnection())) {
            clearReady()
            if (stateFlow.value is PrefetchState.Ready) stateFlow.value = PrefetchState.Idle
        }
    }

    private fun clearReady() {
        val current = ready
        ready = null
        boundSession = null
        if (current != null) {
            current.file.delete()
            val dir = cacheDir()
            File(dir, META).delete()
            File(dir, META_TMP).delete()
        }
    }

    private fun cancelActive() {
        val active = job
        if (active?.isActive == true) {
            run += 1
            active.cancel()
            activeTemp?.delete()
            activeTemp = null
            job = null
            stateFlow.value = ready ?: PrefetchState.Idle
        }
    }

    private fun evaluate() {
        if (!started) return
        if (!qualifies()) {
            cancelActive()
            return
        }
        if (job?.isActive == true) return
        run += 1
        val id = run
        job = scope.launch {
            runEvaluation(id)
        }
    }

    private suspend fun runEvaluation(id: Int) {
        val forced = forceCheck
        forceCheck = false
        try {
            val conn = activeConnection() ?: return
            if (!conditionsStillValid(conn, id)) return
            val dir = prepareDir()
            cleanupStray(dir, ready?.file)
            val existing = ready
            if (existing != null && !keepReadyBase(existing)) clearReady()
            val stillReady = ready
            if (stillReady != null && boundSession == null) boundSession = conn
            if (stillReady != null && boundSession != conn) clearReady()
            val current = ready
            val now = nowMillis()
            if (!forced && lastMetadataAt != 0L && now - lastMetadataAt in 0..METADATA_INTERVAL_MS) {
                show(id, current ?: PrefetchState.Idle)
                return
            }
            show(id, PrefetchState.Checking)
            val source = sourceFactory(conn.api, conn.token)
            val check = withTimeoutOrNull(12_000) { source.check(installedCode(), sdkInt()) } ?: UpdateCheck.Unreachable
            if (!conditionsStillValid(conn, id)) {
                show(id, ready ?: PrefetchState.Idle)
                return
            }
            when (check) {
                is UpdateCheck.Available -> {
                    val release = check.release
                    if (release.versionCode <= installedCode() || release.minSdk > sdkInt()) {
                        clearReady()
                        show(id, PrefetchState.Idle)
                        return
                    }
                    val already = ready
                    if (already != null && already.release == release && keepReadyBase(already)) {
                        lastMetadataAt = nowMillis()
                        boundSession = conn
                        show(id, already)
                        return
                    }
                    if (already != null) clearReady()
                    cleanupStray(dir, null)
                    show(id, PrefetchState.Downloading(release))
                    val temp = File.createTempFile("prefetch-", ".part", dir)
                    activeTemp = temp
                    try {
                        source.download(release, temp)
                        if (!conditionsStillValid(conn, id)) {
                            temp.delete()
                            show(id, ready ?: PrefetchState.Idle)
                            return
                        }
                        show(id, PrefetchState.Verifying(release))
                        verifier(temp, release)
                        if (!conditionsStillValid(conn, id)) {
                            temp.delete()
                            show(id, ready ?: PrefetchState.Idle)
                            return
                        }
                        if (!temp.isFile || temp.length() != release.sizeBytes) {
                            throw UpdateException("The update size does not match the release.")
                        }
                        val finalFile = File(dir, fileNameFor(release))
                        val verifiedAt = nowMillis()
                        val readyNew = PrefetchState.Ready(conn.api.origin, release, finalFile, verifiedAt)
                        try {
                            if (finalFile.exists()) finalFile.delete()
                            storage.move(temp, finalFile)
                            writeMetadata(dir, readyNew)
                        } catch (e: Exception) {
                            discardUnpublished(dir, finalFile)
                            throw e
                        }
                        ready = readyNew
                        boundSession = conn
                        lastMetadataAt = verifiedAt
                        show(id, readyNew)
                    } catch (e: CancellationException) {
                        temp.delete()
                        if (activeTemp === temp) activeTemp = null
                        show(id, ready ?: PrefetchState.Idle)
                        throw e
                    } catch (_: UpdateUnauthorizedException) {
                        temp.delete()
                        if (activeTemp === temp) activeTemp = null
                        val current = activeConnection()
                        if (current == conn || id == run) {
                            clearReady()
                            cleanupStray(dir, null)
                            show(id, PrefetchState.Idle)
                        }
                        if (current == conn) onUnauthorized(conn)
                    } catch (e: Exception) {
                        temp.delete()
                        if (activeTemp === temp) activeTemp = null
                        if (id == run) {
                            lastMetadataAt = nowMillis()
                            stateFlow.value = PrefetchState.Failed(
                                (e as? UpdateException)?.message ?: "The update could not be downloaded and verified.",
                            )
                        }
                    } finally {
                        if (activeTemp === temp) activeTemp = null
                    }
                }
                UpdateCheck.Unreachable -> {
                    lastMetadataAt = nowMillis()
                    val kept = ready
                    show(id, if (kept != null && keepReadyBase(kept)) kept else PrefetchState.Idle)
                }
                UpdateCheck.Unauthorized -> {
                    clearReady()
                    cleanupStray(dir, null)
                    lastMetadataAt = nowMillis()
                    show(id, PrefetchState.Idle)
                    onUnauthorized(conn)
                }
                else -> {
                    clearReady()
                    lastMetadataAt = nowMillis()
                    show(id, PrefetchState.Idle)
                }
            }
        } catch (e: CancellationException) {
            show(id, ready ?: PrefetchState.Idle)
            throw e
        } catch (e: Exception) {
            if (id == run) {
                activeTemp?.delete()
                activeTemp = null
                lastMetadataAt = nowMillis()
                stateFlow.value = PrefetchState.Failed(
                    (e as? UpdateException)?.message ?: "The update could not be downloaded and verified.",
                )
            }
        }
    }

    private fun discardUnpublished(dir: File, target: File) {
        target.delete()
        File(dir, META).delete()
        File(dir, META_TMP).delete()
    }

    private fun prepareDir(): File {
        val dir = cacheDir()
        if (!dir.isDirectory && !dir.mkdirs() && !dir.isDirectory) {
            throw UpdateException("Cannot prepare the update cache.")
        }
        return dir
    }

    private fun cleanupStray(dir: File, keep: File?) {
        dir.listFiles()?.forEach { file ->
            if (file != keep && (keep == null || file.name != META)) file.deleteRecursively()
        }
    }

    private fun writeMetadata(dir: File, update: PrefetchState.Ready) {
        val json = JSONObject()
            .put("schemaVersion", SCHEMA)
            .put("origin", update.origin.value)
            .put("versionCode", update.release.versionCode)
            .put("versionName", update.release.versionName)
            .put("sizeBytes", update.release.sizeBytes)
            .put("sha256", update.release.sha256)
            .put("minSdk", update.release.minSdk)
            .put("verifiedAt", update.verifiedAt)
            .put("fileName", update.file.name)
        val tmp = File(dir, META_TMP)
        val target = File(dir, META)
        storage.write(tmp, json.toString())
        storage.move(tmp, target)
    }

    private fun parseMetadata(meta: File, dir: File): PrefetchState.Ready? {
        if (!meta.isFile) return null
        return try {
            val json = JSONObject(meta.readText())
            if (json.optInt("schemaVersion") != SCHEMA) return null
            val origin = ServerOrigin.restore(json.optString("origin")) ?: return null
            val versionCode = json.optLong("versionCode").takeIf { it in 1..2100000000L } ?: return null
            val versionName = json.optString("versionName").takeIf { NAME.matches(it) } ?: return null
            val size = json.optLong("sizeBytes").takeIf { it in 1..(256L * 1024 * 1024) } ?: return null
            val sha = json.optString("sha256").takeIf { HASH.matches(it) } ?: return null
            val minSdk = json.optInt("minSdk").takeIf { it in 26..10000 } ?: return null
            val verifiedAt = json.optLong("verifiedAt").takeIf { it > 0L } ?: return null
            val fileName = json.optString("fileName")
            val release = AndroidRelease(versionCode, versionName, size, sha, minSdk)
            if (fileName != fileNameFor(release)) return null
            val file = File(dir, fileName)
            if (!file.isFile || file.length() != size) return null
            PrefetchState.Ready(origin, release, file, verifiedAt)
        } catch (_: Exception) {
            null
        }
    }

    private fun metadataMatches(candidate: PrefetchState.Ready): Boolean {
        val parsed = parseMetadata(File(cacheDir(), META), cacheDir()) ?: return false
        return parsed == candidate
    }
}

internal interface UpdateStager {
    suspend fun stage(file: File, release: AndroidRelease): Int
}

internal class PrefetchInstallCoordinator(
    private val prefetch: UpdatePrefetch,
    private val stager: UpdateStager,
) {
    suspend fun recheck(): PrefetchState.Ready = prefetch.recheckReady()

    suspend fun stage(ready: PrefetchState.Ready): Int = try {
        stager.stage(ready.file, ready.release)
    } catch (e: UpdateException) {
        prefetch.discardReady()
        throw e
    }
}
