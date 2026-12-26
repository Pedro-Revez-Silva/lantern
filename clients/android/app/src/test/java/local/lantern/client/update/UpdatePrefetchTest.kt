package local.lantern.client.update

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import local.lantern.client.net.LanternApi
import local.lantern.client.net.ServerOrigin
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.security.MessageDigest

class UpdatePrefetchTest {
    @get:Rule val files = TemporaryFolder()

    private val httpsOrigin = ServerOrigin("https", "lantern.example", 443)
    private val tokenA = "a".repeat(64)
    private val tokenB = "b".repeat(64)
    private val payload = "signed APK bytes".toByteArray()

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private inner class FakeConnectivity(var ok: Boolean = true) : PrefetchConnectivity {
        private var listener: (() -> Unit)? = null
        var starts = 0

        override var monitoring = false
            private set

        override fun isUnmeteredValidated(): Boolean = ok

        override fun start(onChange: () -> Unit) {
            starts += 1
            listener = onChange
            monitoring = true
        }

        override fun stop() {
            listener = null
            monitoring = false
        }

        fun set(value: Boolean) {
            ok = value
            listener?.invoke()
        }
    }

    private inner class FakeSource(private val bytes: ByteArray = payload) : ReleaseSource {
        val release = AndroidRelease(12, "2026.12.2", bytes.size.toLong(), sha256(bytes), 26)
        var checkResult: UpdateCheck = UpdateCheck.Available(release)
        var checkCalls = 0
        var downloadCalls = 0
        var downloadStarted: CompletableDeferred<Unit>? = null
        var downloadGate: CompletableDeferred<Unit>? = null

        override suspend fun check(installed: Long, sdk: Int): UpdateCheck {
            checkCalls += 1
            return checkResult
        }

        override suspend fun download(release: AndroidRelease, target: File) {
            downloadCalls += 1
            val gate = downloadGate
            if (gate != null) {
                target.writeBytes(bytes.copyOf(minOf(2, bytes.size)))
                downloadStarted?.complete(Unit)
                gate.await()
            }
            target.writeBytes(bytes)
        }
    }

    private inner class Harness(
        configuredOrigin: ServerOrigin = httpsOrigin,
        requireHttps: Boolean = true,
        trust: (ServerOrigin) -> Boolean = { it == configuredOrigin },
        monitor: PrefetchConnectivity? = null,
        storage: PrefetchStorage = DiskPrefetchStorage,
        custom: ReleaseSource? = null,
    ) {
        val origin = configuredOrigin
        val api = LanternApi(origin).apply { deviceToken = tokenA }
        var token: String? = tokenA
        var enabled = true
        var foreground = false
        var eligible = false
        var playback = false
        var installed = 11L
        var sdk = 36
        var now = 1_000_000L
        var verifierError: String? = null
        val verified = mutableListOf<File>()
        val unauthorized = mutableListOf<PrefetchConnection>()
        val connectivity = FakeConnectivity(true)
        val source = FakeSource()
        val dir = File(files.root, "prefetch-${System.nanoTime()}")
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val prefetch = UpdatePrefetch(
            cacheDir = { dir },
            enabled = { enabled },
            buildAllowed = { true },
            activeConnection = { token?.let { PrefetchConnection(api, it) } },
            activeOrigin = { origin },
            trustedHome = trust,
            installedCode = { installed },
            sdkInt = { sdk },
            connectivity = monitor ?: connectivity,
            sourceFactory = { _, _ -> custom ?: source },
            verifier = { file, release ->
                verified += file
                verifierError?.let { throw UpdateException(it) }
                if (file.length() != release.sizeBytes || !file.readBytes().contentEquals(payload)) {
                    throw UpdateException("The saved update did not match its SHA-256. Download it again.")
                }
            },
            scope = scope,
            nowMillis = { now },
            requireHttps = requireHttps,
            onUnauthorized = { unauthorized += it },
            storage = storage,
        )

        fun ready(): PrefetchState.Ready {
            foreground = true
            eligible = true
            startPrefetch()
            return prefetch.state.value as PrefetchState.Ready
        }

        fun startPrefetch() {
            prefetch.setForeground(foreground)
            prefetch.setEligible(eligible)
            prefetch.start()
        }

        fun close() {
            prefetch.close()
            scope.cancel()
        }

        fun filesNow(): List<String> = dir.listFiles()?.map { it.name }?.sorted().orEmpty()
    }

    private suspend fun awaitState(prefetch: UpdatePrefetch, timeout: Long = 3000, predicate: (PrefetchState) -> Boolean): PrefetchState =
        withTimeout(timeout) { prefetch.state.first(predicate) }

    @Test fun prefetchIsOffByDefaultAndRunsOnlyWhenAllConditionsHold() = runBlocking {
        val h = Harness()
        h.enabled = false
        h.foreground = true
        h.eligible = true
        h.startPrefetch()
        assertEquals(PrefetchState.Idle, h.prefetch.state.value)
        assertEquals(0, h.source.checkCalls)

        h.enabled = true
        h.connectivity.set(true)
        awaitState(h.prefetch) { it is PrefetchState.Ready }
        val ready = h.prefetch.state.value as PrefetchState.Ready
        assertEquals(h.source.release, ready.release)
        assertEquals(httpsOrigin, ready.origin)
        assertTrue(ready.file.isFile)
        assertTrue(h.source.checkCalls >= 1)
        assertEquals(1, h.source.downloadCalls)
        assertEquals(1, h.verified.size)
        val meta = File(h.dir, "prefetch.json")
        assertTrue(meta.isFile)
        assertFalse(meta.readText().contains(tokenA))
        assertNotNull(h.prefetch.recheckReady())
        h.close()
    }

    @Test fun untrustedCleartextOrMeteredHomeIsNeverPrefetched() = runBlocking {
        val cleartext = ServerOrigin("http", "192.168.1.20", 8080)
        val cleartextHarness = Harness(cleartext, requireHttps = true, trust = { true })
        cleartextHarness.enabled = true
        cleartextHarness.foreground = true
        cleartextHarness.eligible = true
        cleartextHarness.startPrefetch()
        cleartextHarness.connectivity.set(true)
        assertEquals(0, cleartextHarness.source.checkCalls)
        assertEquals(PrefetchState.Idle, cleartextHarness.prefetch.state.value)
        assertFalse(trustedHomeOrigin(cleartext, cleartext))
        assertTrue(trustedHomeOrigin(httpsOrigin, httpsOrigin))
        assertFalse(trustedHomeOrigin(httpsOrigin, ServerOrigin("https", "other.example", 443)))
        cleartextHarness.close()

        val h = Harness()
        h.foreground = true
        h.eligible = true
        h.connectivity.ok = false
        h.startPrefetch()
        assertEquals(0, h.source.checkCalls)
        h.connectivity.set(true)
        awaitState(h.prefetch) { it is PrefetchState.Ready }
        assertEquals(1, h.source.downloadCalls)
        h.close()
    }

    @Test fun playbackPauseMeteredAndAccountChangesCancelDownloadsAndCleanPartialFiles() = runBlocking {
        val playback = Harness()
        val playbackGate = CompletableDeferred<Unit>()
        playback.source.downloadGate = playbackGate
        playback.source.downloadStarted = CompletableDeferred()
        playback.foreground = true
        playback.eligible = true
        playback.startPrefetch()
        withTimeout(3000) { playback.source.downloadStarted!!.await() }
        assertTrue(playback.filesNow().any { it.endsWith(".part") })
        playback.prefetch.setPlaybackActive(true)
        assertEquals(PrefetchState.Idle, playback.prefetch.state.value)
        assertFalse(playback.filesNow().any { it.endsWith(".part") })
        assertTrue(playback.filesNow().isEmpty())
        playbackGate.complete(Unit)
        assertEquals(PrefetchState.Idle, playback.prefetch.state.value)
        playback.close()

        val paused = Harness()
        val pauseGate = CompletableDeferred<Unit>()
        paused.source.downloadGate = pauseGate
        paused.source.downloadStarted = CompletableDeferred()
        paused.foreground = true
        paused.eligible = true
        paused.startPrefetch()
        withTimeout(3000) { paused.source.downloadStarted!!.await() }
        paused.prefetch.setForeground(false)
        assertEquals(PrefetchState.Idle, paused.prefetch.state.value)
        assertTrue(paused.filesNow().isEmpty())
        pauseGate.complete(Unit)
        paused.close()

        val metered = Harness()
        val meteredGate = CompletableDeferred<Unit>()
        metered.source.downloadGate = meteredGate
        metered.source.downloadStarted = CompletableDeferred()
        metered.foreground = true
        metered.eligible = true
        metered.startPrefetch()
        withTimeout(3000) { metered.source.downloadStarted!!.await() }
        metered.connectivity.set(false)
        assertEquals(PrefetchState.Idle, metered.prefetch.state.value)
        assertTrue(metered.filesNow().isEmpty())
        meteredGate.complete(Unit)
        metered.close()

        val account = Harness()
        val accountGate = CompletableDeferred<Unit>()
        account.source.downloadGate = accountGate
        account.source.downloadStarted = CompletableDeferred()
        account.foreground = true
        account.eligible = true
        account.startPrefetch()
        withTimeout(3000) { account.source.downloadStarted!!.await() }
        account.token = null
        account.prefetch.onAccountOrServerChanged()
        assertEquals(PrefetchState.Idle, account.prefetch.state.value)
        assertTrue(account.filesNow().isEmpty())
        accountGate.complete(Unit)
        account.close()
    }

    @Test fun accountChangeClearsVerifiedFileEvenWithoutAnActiveJob() = runBlocking {
        val h = Harness()
        h.foreground = true
        h.eligible = true
        h.startPrefetch()
        awaitState(h.prefetch) { it is PrefetchState.Ready }
        val readyFile = (h.prefetch.state.value as PrefetchState.Ready).file
        assertTrue(readyFile.isFile)
        h.api.deviceToken = tokenB
        h.token = tokenB
        h.connectivity.set(false)
        h.prefetch.onConditionsChanged()
        assertEquals(PrefetchState.Idle, h.prefetch.state.value)
        assertFalse(readyFile.exists())
        assertTrue(h.filesNow().isEmpty())
        h.close()
    }

    @Test fun shortAndExtraDownloadsFailAndDeleteEveryPartialFile() = runBlocking {
        suspend fun scenario(body: String, chunked: Boolean) {
            val server = MockWebServer()
            server.start()
            try {
                val origin = ServerOrigin.parse("http://127.0.0.1:${server.port}", true).origin!!
                val api = LanternApi(origin).apply { deviceToken = tokenA }
                val release = AndroidRelease(12, "2026.12.2", payload.size.toLong(), sha256(payload), 26)
                val json = JSONObject()
                    .put("schemaVersion", 1)
                    .put("packageName", AndroidRelease.PACKAGE)
                    .put("versionCode", release.versionCode)
                    .put("versionName", release.versionName)
                    .put("sizeBytes", release.sizeBytes)
                    .put("sha256", release.sha256)
                    .put("minSdk", release.minSdk)
                    .put("apkPath", release.apkPath)
                server.enqueue(MockResponse().setBody(json.toString()))
                val download = MockResponse().addHeader("Content-Type", AndroidRelease.APK_TYPE)
                if (chunked) download.setChunkedBody(body, 4) else download.setBody(body)
                server.enqueue(download)
                val dir = File(files.root, "real-${System.nanoTime()}")
                val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
                var verified = 0
                val prefetch = UpdatePrefetch(
                    cacheDir = { dir },
                    enabled = { true },
                    activeConnection = { PrefetchConnection(api, tokenA) },
                    activeOrigin = { origin },
                    trustedHome = { it == origin },
                    installedCode = { 11 },
                    sdkInt = { 36 },
                    connectivity = FakeConnectivity(true),
                    sourceFactory = { a, t -> AndroidReleaseSourceAdapter(AndroidReleaseSource(a, t)) },
                    verifier = { _, _ -> verified += 1 },
                    scope = scope,
                    nowMillis = { 1_000_000L },
                    requireHttps = false,
                )
                prefetch.setForeground(true)
                prefetch.setEligible(true)
                prefetch.start()
                awaitState(prefetch, 5000) { it is PrefetchState.Failed }
                assertEquals(0, verified)
                val state = prefetch.state.value as PrefetchState.Failed
                assertTrue(state.message.isNotBlank())
                val leftovers = dir.listFiles()?.toList().orEmpty()
                assertTrue(leftovers.isEmpty())
                prefetch.close()
                scope.cancel()
            } finally {
                server.shutdown()
            }
        }
        scenario(String(payload, Charsets.UTF_8).substring(0, 4), chunked = true)
        scenario(String(payload, Charsets.UTF_8) + "EXTRA", chunked = true)
        scenario(String(payload, Charsets.UTF_8).substring(0, 4), chunked = false)
    }

    @Test fun wrongIdentitySignerAndDowngradeFailVerificationAndCleanFiles() = runBlocking {
        val release = AndroidRelease(12, "2026.12.2", 10, "a".repeat(64), 26)
        val installedSigners = setOf("signer-a")
        val good = PackageIdentity("local.lantern.client", "2026.12.2", 12, installedSigners)
        assertNull(packageIdentityProblem("local.lantern.client", 11, installedSigners, good, release))
        assertEquals(UPDATE_IDENTITY_MESSAGE, packageIdentityProblem("local.lantern.client", 11, installedSigners, null, release))
        assertEquals(UPDATE_IDENTITY_MESSAGE, packageIdentityProblem("local.lantern.client", 11, installedSigners, good.copy(packageName = "other.package"), release))
        assertEquals(UPDATE_IDENTITY_MESSAGE, packageIdentityProblem("local.lantern.client", 11, installedSigners, good.copy(versionName = "1.0"), release))
        assertEquals(UPDATE_IDENTITY_MESSAGE, packageIdentityProblem("local.lantern.client", 11, installedSigners, good.copy(versionCode = 11), release))
        assertEquals(UPDATE_IDENTITY_MESSAGE, packageIdentityProblem("local.lantern.client", 12, installedSigners, good, release))
        assertEquals(UPDATE_IDENTITY_MESSAGE, packageIdentityProblem("local.lantern.client", 11, emptySet(), good, release))
        assertEquals(UPDATE_IDENTITY_MESSAGE, packageIdentityProblem("local.lantern.client", 11, installedSigners, good.copy(signers = setOf("signer-b")), release))

        val h = Harness()
        h.verifierError = UPDATE_IDENTITY_MESSAGE
        h.foreground = true
        h.eligible = true
        h.startPrefetch()
        val failed = awaitState(h.prefetch) { it is PrefetchState.Failed } as PrefetchState.Failed
        assertEquals(UPDATE_IDENTITY_MESSAGE, failed.message)
        assertEquals(1, h.verified.size)
        assertTrue(h.verified.single().let { !it.exists() })
        assertTrue(h.filesNow().isEmpty())
        h.close()
    }

    @Test fun verifiedFileSurvivesWithin24HoursExpiresAndStraysAreCleanedOnLaunch() = runBlocking {
        val h = Harness()
        h.now = 5_000_000L
        h.foreground = true
        h.eligible = true
        h.startPrefetch()
        awaitState(h.prefetch) { it is PrefetchState.Ready }
        val ready = h.prefetch.state.value as PrefetchState.Ready
        val readyFile = ready.file
        assertTrue(readyFile.isFile)
        h.prefetch.setForeground(false)
        h.prefetch.close()

        val strayPart = File(h.dir, "prefetch-stray.part").apply { writeText("partial") }
        val strayOld = File(h.dir, "old.apk").apply { writeText("old") }
        val reloaded = UpdatePrefetch(
            cacheDir = { h.dir },
            enabled = { false },
            activeConnection = { PrefetchConnection(h.api, tokenA) },
            activeOrigin = { h.origin },
            trustedHome = { it == h.origin },
            installedCode = { 11 },
            sdkInt = { 36 },
            connectivity = FakeConnectivity(true),
            sourceFactory = { _, _ -> h.source },
            verifier = { _, _ -> },
            scope = h.scope,
            nowMillis = { 5_000_000L + 60 * 60 * 1000L },
        )
        reloaded.cleanupOnLaunch()
        val restored = reloaded.state.value as PrefetchState.Ready
        assertEquals(ready.release, restored.release)
        assertTrue(restored.file.isFile)
        assertFalse(strayPart.exists())
        assertFalse(strayOld.exists())

        val expired = UpdatePrefetch(
            cacheDir = { h.dir },
            enabled = { false },
            activeConnection = { PrefetchConnection(h.api, tokenA) },
            activeOrigin = { h.origin },
            trustedHome = { it == h.origin },
            installedCode = { 11 },
            sdkInt = { 36 },
            connectivity = FakeConnectivity(true),
            sourceFactory = { _, _ -> h.source },
            verifier = { _, _ -> },
            scope = h.scope,
            nowMillis = { 5_000_000L + UpdatePrefetch.MAX_AGE_MS + 1 },
        )
        expired.cleanupOnLaunch()
        assertEquals(PrefetchState.Idle, expired.state.value)
        assertTrue(h.filesNow().isEmpty())
        h.scope.cancel()
    }

    @Test fun stagingIsExplicitRechecksFreshMetadataAndRepeatsVerification() = runBlocking {
        val h = Harness()
        val stager = object : UpdateStager {
            var stages = 0
            var received: File? = null
            var failure: UpdateException? = null
            override suspend fun stage(file: File, release: AndroidRelease): Int {
                stages += 1
                received = file
                failure?.let { throw it }
                verifyUpdateFileContents(file, release)
                return 7
            }
        }
        val coordinator = PrefetchInstallCoordinator(h.prefetch, stager)
        h.foreground = true
        h.eligible = true
        h.startPrefetch()
        awaitState(h.prefetch) { it is PrefetchState.Ready }
        val prefetchChecks = h.source.checkCalls
        assertEquals(0, stager.stages)
        val ready = coordinator.recheck()
        assertEquals(prefetchChecks + 1, h.source.checkCalls)
        assertEquals(0, stager.stages)
        val session = coordinator.stage(ready)
        assertEquals(7, session)
        assertEquals(1, stager.stages)
        assertTrue(stager.received?.isFile == true)
        verifyUpdateFileContents(stager.received!!, ready.release)

        h.source.checkResult = UpdateCheck.Current
        try {
            coordinator.recheck()
            fail()
        } catch (_: UpdateException) {
        }
        assertEquals(PrefetchState.Idle, h.prefetch.state.value)
        assertTrue(h.filesNow().isEmpty())
        assertEquals(1, stager.stages)
        h.close()
    }

    @Test fun failedStagingDiscardsVerifiedFileAndNoInstallerActionOccursBeforeTap() = runBlocking {
        val h = Harness()
        val stager = object : UpdateStager {
            var stages = 0
            override suspend fun stage(file: File, release: AndroidRelease): Int {
                stages += 1
                throw UpdateException("The saved update did not match its SHA-256. Download it again.")
            }
        }
        val coordinator = PrefetchInstallCoordinator(h.prefetch, stager)
        h.foreground = true
        h.eligible = true
        h.startPrefetch()
        awaitState(h.prefetch) { it is PrefetchState.Ready }
        assertEquals(0, stager.stages)
        val ready = coordinator.recheck()
        assertEquals(0, stager.stages)
        try {
            coordinator.stage(ready)
            fail()
        } catch (_: UpdateException) {
        }
        assertEquals(1, stager.stages)
        assertEquals(PrefetchState.Idle, h.prefetch.state.value)
        assertTrue(h.filesNow().isEmpty())
        h.close()
    }

    @Test fun verificationChecksLengthAndDigestBeforeStaging() {
        val release = AndroidRelease(12, "2026.12.2", payload.size.toLong(), sha256(payload), 26)
        val good = files.newFile("good.apk").apply { writeBytes(payload) }
        verifyUpdateFileContents(good, release)
        val short = files.newFile("short.apk").apply { writeBytes(payload.copyOf(3)) }
        try {
            verifyUpdateFileContents(short, release)
            fail()
        } catch (e: UpdateException) {
            assertTrue(e.message!!.contains("size"))
        }
        val wrong = files.newFile("wrong.apk").apply { writeBytes(ByteArray(payload.size) { 1 }) }
        try {
            verifyUpdateFileContents(wrong, release)
            fail()
        } catch (e: UpdateException) {
            assertTrue(e.message!!.contains("SHA-256"))
        }
    }

    @Test fun metadataAndReadyRequireTheActiveConfiguredHomeAndCompatibleRelease() = runBlocking {
        val h = Harness()
        h.foreground = true
        h.eligible = true
        h.startPrefetch()
        awaitState(h.prefetch) { it is PrefetchState.Ready }
        assertEquals(PrefetchState.Ready::class, h.prefetch.state.value::class)
        h.installed = 12
        h.now += 1_000_000L
        h.connectivity.set(false)
        h.prefetch.cleanupOnLaunch()
        assertEquals(PrefetchState.Idle, h.prefetch.state.value)
        assertTrue(h.filesNow().isEmpty())
        h.close()
    }

    @Test fun aRevokedDeviceOnTheAutomaticCheckDeletesTheVerifiedFileAndReportsTheConnection() = runBlocking {
        val h = Harness()
        val ready = h.ready()
        assertTrue(ready.file.isFile)
        h.source.checkResult = UpdateCheck.Unauthorized
        h.prefetch.forceCheck()
        assertEquals(PrefetchState.Idle, h.prefetch.state.value)
        assertFalse(ready.file.exists())
        assertTrue(h.filesNow().isEmpty())
        assertEquals(listOf(PrefetchConnection(h.api, tokenA)), h.unauthorized)
        assertEquals(1, h.source.downloadCalls)
        try {
            h.prefetch.recheckReady()
            fail()
        } catch (e: UpdateException) {
            assertEquals("Download the update again.", e.message)
        }
        h.close()
    }

    @Test fun aRevokedDeviceOnTheTapTimeRecheckDeletesTheVerifiedFileAndReportsTheConnection() = runBlocking {
        val h = Harness()
        val ready = h.ready()
        h.source.checkResult = UpdateCheck.Unauthorized
        try {
            h.prefetch.recheckReady()
            fail()
        } catch (e: UpdateException) {
            assertTrue(e.message!!.contains("revoked"))
        }
        assertEquals(PrefetchState.Idle, h.prefetch.state.value)
        assertFalse(ready.file.exists())
        assertTrue(h.filesNow().isEmpty())
        assertEquals(listOf(PrefetchConnection(h.api, tokenA)), h.unauthorized)
        h.close()
    }

    @Test fun aRevokedOtherServerLeavesTheActiveServersVerifiedFileIntact() = runBlocking {
        val h = Harness()
        val ready = h.ready()
        val other = ServerOrigin("https", "friend.example", 443)
        val outcome = pollOutcome(
            OfferParty(httpsOrigin, tokenA),
            listOf(
                PollResult("home", OfferParty(httpsOrigin, tokenA), UpdateCheck.Available(h.source.release)),
                PollResult("friend", OfferParty(other, tokenB), UpdateCheck.Unauthorized),
            ),
        )
        assertFalse(outcome.activeUnauthorized)
        assertEquals(listOf(other), outcome.revoked)
        assertEquals(listOf("home"), outcome.offers.map { it.source })
        outcome.revoked.forEach { h.prefetch.unauthorized(it) }
        assertEquals(ready, h.prefetch.state.value)
        assertTrue(ready.file.isFile)
        assertEquals(ready, h.prefetch.recheckReady())
        assertTrue(h.unauthorized.isEmpty())

        h.prefetch.unauthorized(httpsOrigin)
        assertEquals(PrefetchState.Idle, h.prefetch.state.value)
        assertTrue(h.filesNow().isEmpty())
        h.close()
    }

    @Test fun aRevokedActiveServerCancelsItsTransferInFlight() = runBlocking {
        val h = Harness()
        h.source.downloadGate = CompletableDeferred()
        h.source.downloadStarted = CompletableDeferred()
        h.foreground = true
        h.eligible = true
        h.startPrefetch()
        withTimeout(3000) { h.source.downloadStarted!!.await() }
        h.prefetch.unauthorized(ServerOrigin("https", "friend.example", 443))
        assertTrue(h.prefetch.state.value is PrefetchState.Downloading)
        h.prefetch.unauthorized(httpsOrigin)
        assertEquals(PrefetchState.Idle, h.prefetch.state.value)
        assertTrue(h.filesNow().isEmpty())
        h.source.downloadGate!!.complete(Unit)
        assertEquals(0, h.verified.size)
        h.close()
    }

    @Test fun aTransientlyUnreachableServerStillRetainsTheVerifiedFile() = runBlocking {
        val h = Harness()
        val ready = h.ready()
        h.source.checkResult = UpdateCheck.Unreachable
        h.prefetch.forceCheck()
        assertEquals(ready, h.prefetch.state.value)
        assertTrue(ready.file.isFile)
        try {
            h.prefetch.recheckReady()
            fail()
        } catch (e: UpdateException) {
            assertTrue(e.message!!.startsWith("Cannot check"))
        }
        assertEquals(ready, h.prefetch.state.value)
        assertTrue(ready.file.isFile)
        assertTrue(h.unauthorized.isEmpty())
        h.source.checkResult = UpdateCheck.Available(h.source.release)
        assertEquals(ready, h.prefetch.recheckReady())
        h.close()
    }

    @Test fun aFailedCallbackRegistrationRefusesAutomaticDownloadsUntilAForegroundRetrySucceeds() = runBlocking {
        for (failure in listOf(SecurityException("denied"), IllegalStateException("too many callbacks"))) {
            val network = FakeNetwork()
            network.failure = failure
            val h = Harness(monitor = MonitoredConnectivity(network))
            h.foreground = true
            h.eligible = true
            h.startPrefetch()
            network.emit(NetworkStatus(validated = true, unmetered = true))
            h.prefetch.onConditionsChanged()
            h.prefetch.forceCheck()
            assertEquals(PrefetchState.Idle, h.prefetch.state.value)
            assertEquals(0, h.source.checkCalls)
            assertEquals(0, h.source.downloadCalls)
            assertEquals(0, network.registrations)

            MockWebServer().use { server ->
                val origin = ServerOrigin.parse(server.url("/").toString(), allowLocalCleartext = true).origin!!
                val manual = AndroidReleaseSource(LanternApi(origin), "paired")
                val target = files.newFile()
                server.enqueue(MockResponse().addHeader("Content-Type", AndroidRelease.APK_TYPE).setBody(String(payload)))
                manual.download(h.source.release, target)
                assertTrue(target.readBytes().contentEquals(payload))
            }
            assertEquals(PrefetchState.Idle, h.prefetch.state.value)
            assertEquals(0, h.source.downloadCalls)

            network.failure = null
            h.prefetch.setForeground(false)
            h.prefetch.setForeground(true)
            assertEquals(1, network.registrations)
            assertEquals(0, h.source.checkCalls)
            network.emit(NetworkStatus(validated = true, unmetered = true))
            assertTrue(h.prefetch.state.value is PrefetchState.Ready)
            assertEquals(1, h.source.downloadCalls)
            h.close()
        }
    }

    @Test fun aRegisteredCallbackThatHasNotReportedCapabilitiesIsNotTrusted() = runBlocking {
        val network = FakeNetwork()
        val h = Harness(monitor = MonitoredConnectivity(network))
        h.foreground = true
        h.eligible = true
        h.startPrefetch()
        assertEquals(1, network.registrations)
        h.prefetch.forceCheck()
        assertEquals(0, h.source.checkCalls)
        network.emit(NetworkStatus(validated = false, unmetered = true))
        network.emit(NetworkStatus(validated = true, unmetered = false))
        network.emit(null)
        assertEquals(0, h.source.checkCalls)
        assertEquals(PrefetchState.Idle, h.prefetch.state.value)
        h.close()
    }

    @Test fun losingUnmeteredOrValidatedOnTheActiveCallbackCancelsTheDownloadMidBody() = runBlocking {
        val losses = listOf(
            NetworkStatus(validated = true, unmetered = false),
            NetworkStatus(validated = false, unmetered = true),
            null,
        )
        for (loss in losses) {
            val network = FakeNetwork()
            val h = Harness(monitor = MonitoredConnectivity(network))
            val gate = CompletableDeferred<Unit>()
            h.source.downloadGate = gate
            h.source.downloadStarted = CompletableDeferred()
            h.foreground = true
            h.eligible = true
            h.startPrefetch()
            network.emit(NetworkStatus(validated = true, unmetered = true))
            withTimeout(3000) { h.source.downloadStarted!!.await() }
            assertTrue("$loss", h.prefetch.state.value is PrefetchState.Downloading)
            assertTrue("$loss", h.filesNow().any { it.endsWith(".part") })

            network.emit(loss)
            assertEquals("$loss", PrefetchState.Idle, h.prefetch.state.value)
            assertTrue("$loss", h.filesNow().isEmpty())
            gate.complete(Unit)
            assertEquals("$loss", PrefetchState.Idle, h.prefetch.state.value)
            assertTrue("$loss", h.filesNow().isEmpty())
            assertEquals("$loss", 0, h.verified.size)
            assertEquals("$loss", 1, h.source.downloadCalls)

            network.emit(NetworkStatus(validated = true, unmetered = true))
            assertTrue("$loss", h.prefetch.state.value is PrefetchState.Ready)
            assertEquals("$loss", 2, h.source.downloadCalls)
            h.close()
        }
    }

    @Test fun aStorageFailureAfterTheRenameLeavesNoOrphanedPackageOrMetadata() = runBlocking {
        val metadataWrite = object : PrefetchStorage {
            override fun move(from: File, to: File) = DiskPrefetchStorage.move(from, to)
            override fun write(file: File, text: String) {
                file.writeText(text.take(5))
                throw java.io.IOException("No space left on device")
            }
        }
        val metadataMove = object : PrefetchStorage {
            override fun move(from: File, to: File) {
                if (to.name == "prefetch.json") throw java.io.IOException("Read-only file system")
                DiskPrefetchStorage.move(from, to)
            }
            override fun write(file: File, text: String) = DiskPrefetchStorage.write(file, text)
        }
        val packageCopy = object : PrefetchStorage {
            override fun move(from: File, to: File) {
                to.writeBytes(from.readBytes().copyOf(3))
                throw java.io.IOException("No space left on device")
            }
            override fun write(file: File, text: String) = DiskPrefetchStorage.write(file, text)
        }
        for ((name, storage) in listOf("metadata write" to metadataWrite, "metadata move" to metadataMove, "package copy" to packageCopy)) {
            val h = Harness(storage = storage)
            h.foreground = true
            h.eligible = true
            h.startPrefetch()
            val failed = h.prefetch.state.value
            assertTrue(name, failed is PrefetchState.Failed)
            assertEquals(name, "The update could not be downloaded and verified.", (failed as PrefetchState.Failed).message)
            assertEquals(name, emptyList<String>(), h.filesNow())
            assertEquals(name, 1, h.verified.size)
            try {
                h.prefetch.recheckReady()
                fail(name)
            } catch (e: UpdateException) {
                assertEquals(name, "Download the update again.", e.message)
            }
            h.close()
        }
    }

    @Test fun orphanedPackagesAndMetadataAreRemovedOnLaunchAndOnTheNextEvaluation() = runBlocking {
        val launch = Harness()
        launch.dir.mkdirs()
        File(launch.dir, UpdatePrefetch.fileNameFor(launch.source.release)).writeBytes(payload)
        File(launch.dir, "prefetch.json.tmp").writeText("{")
        launch.connectivity.ok = false
        launch.startPrefetch()
        assertEquals(emptyList<String>(), launch.filesNow())
        assertEquals(PrefetchState.Idle, launch.prefetch.state.value)
        launch.close()

        val h = Harness()
        val ready = h.ready()
        File(h.dir, "prefetch.json.tmp").writeText("{")
        File(h.dir, "lantern-update-11-${"0".repeat(64)}.apk").writeText("orphan")
        h.prefetch.forceCheck()
        assertEquals(ready, h.prefetch.state.value)
        assertEquals(listOf(ready.file.name, "prefetch.json").sorted(), h.filesNow())
        h.close()
    }

    @Test fun repeatedChecksWhileATransferIsInFlightNeverCancelOrRestartIt() = runBlocking {
        val h = Harness()
        val gate = CompletableDeferred<Unit>()
        h.source.downloadGate = gate
        h.source.downloadStarted = CompletableDeferred()
        h.foreground = true
        h.eligible = true
        h.startPrefetch()
        withTimeout(3000) { h.source.downloadStarted!!.await() }
        val part = h.filesNow()
        repeat(3) { h.prefetch.forceCheck() }
        assertTrue(h.prefetch.state.value is PrefetchState.Downloading)
        assertEquals(part, h.filesNow())
        assertEquals(1, h.source.checkCalls)
        assertEquals(1, h.source.downloadCalls)
        gate.complete(Unit)
        assertTrue(h.prefetch.state.value is PrefetchState.Ready)
        assertEquals(1, h.source.downloadCalls)
        assertEquals(1, h.verified.size)
        h.prefetch.forceCheck()
        assertEquals(2, h.source.checkCalls)
        assertEquals(1, h.source.downloadCalls)
        h.close()
    }

    @Test fun aCancelledTransferThatFinishesLateNeverPublishesOverItsReplacement() = runBlocking {
        val gates = listOf(CompletableDeferred<Unit>(), CompletableDeferred())
        val started = listOf(CompletableDeferred<Unit>(), CompletableDeferred())
        val release = AndroidRelease(12, "2026.12.2", payload.size.toLong(), sha256(payload), 26)
        val stubborn = object : ReleaseSource {
            var downloads = 0
            override suspend fun check(installed: Long, sdk: Int): UpdateCheck = UpdateCheck.Available(release)
            override suspend fun download(release: AndroidRelease, target: File) {
                val mine = downloads
                downloads += 1
                started[mine].complete(Unit)
                kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) { gates[mine].await() }
                target.writeBytes(payload)
            }
        }
        val h = Harness(custom = stubborn)
        h.foreground = true
        h.eligible = true
        h.startPrefetch()
        withTimeout(3000) { started[0].await() }
        h.connectivity.set(false)
        assertEquals(PrefetchState.Idle, h.prefetch.state.value)
        h.connectivity.set(true)
        withTimeout(3000) { started[1].await() }
        assertTrue(h.prefetch.state.value is PrefetchState.Downloading)

        gates[0].complete(Unit)
        assertTrue(h.prefetch.state.value is PrefetchState.Downloading)
        assertEquals(0, h.verified.size)
        assertFalse(h.filesNow().any { it.endsWith(".apk") || it == "prefetch.json" })

        gates[1].complete(Unit)
        assertTrue(h.prefetch.state.value is PrefetchState.Ready)
        assertEquals(1, h.verified.size)
        assertEquals(2, stubborn.downloads)
        assertEquals(listOf(UpdatePrefetch.fileNameFor(release), "prefetch.json").sorted(), h.filesNow())
        h.close()
    }

    @Test fun aRevokedPackageDownloadClearsPriorReadyFileAndNotifiesWithoutThrottling() = runBlocking {
        val v1 = AndroidRelease(12, "2026.12.2", payload.size.toLong(), sha256(payload), 26)
        val v2 = AndroidRelease(13, "2026.12.3", payload.size.toLong(), sha256(payload), 26)
        var currentRelease = v1
        var failDownloadWith: Exception? = null
        val custom = object : ReleaseSource {
            var checks = 0
            override suspend fun check(installed: Long, sdk: Int): UpdateCheck {
                checks += 1
                return UpdateCheck.Available(currentRelease)
            }
            override suspend fun download(release: AndroidRelease, target: File) {
                failDownloadWith?.let { throw it }
                target.writeBytes(payload)
            }
        }
        val h = Harness(custom = custom)
        h.foreground = true
        h.eligible = true
        h.startPrefetch()
        awaitState(h.prefetch) { it is PrefetchState.Ready }
        val prior = h.prefetch.state.value as PrefetchState.Ready
        assertTrue(prior.file.isFile)

        currentRelease = v2
        failDownloadWith = UpdateUnauthorizedException()
        h.prefetch.forceCheck()
        assertEquals(PrefetchState.Idle, h.prefetch.state.value)
        assertFalse(prior.file.exists())
        assertTrue(h.filesNow().isEmpty())
        assertEquals(listOf(PrefetchConnection(h.api, tokenA)), h.unauthorized)

        failDownloadWith = UpdateException("Lantern could not provide the Android package. Try again.")
        h.prefetch.forceCheck()
        assertTrue(h.prefetch.state.value is PrefetchState.Failed)
        assertEquals(1, h.unauthorized.size)
        h.close()
    }

    @Test fun aStaleCredentialRevocationDoesNotClearAReplacedActiveCredentialsReadyFile() = runBlocking {
        val h = Harness()
        val ready = h.ready()
        assertTrue(ready.file.isFile)
        h.prefetch.unauthorized(httpsOrigin, tokenB)
        assertEquals(ready, h.prefetch.state.value)
        assertTrue(ready.file.isFile)
        h.prefetch.unauthorized(httpsOrigin, tokenA)
        assertEquals(PrefetchState.Idle, h.prefetch.state.value)
        assertTrue(h.filesNow().isEmpty())
        h.close()
    }
}
