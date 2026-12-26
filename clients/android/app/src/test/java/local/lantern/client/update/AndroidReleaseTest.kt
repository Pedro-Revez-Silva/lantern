package local.lantern.client.update

import kotlinx.coroutines.runBlocking
import local.lantern.client.net.LanternApi
import local.lantern.client.net.ServerOrigin
import local.lantern.client.net.suggestedServer
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.security.MessageDigest

class AndroidReleaseTest {
    @get:Rule val files = TemporaryFolder()

    private val payload = "signed APK"
    private val hash = MessageDigest.getInstance("SHA-256").digest(payload.toByteArray()).joinToString("") { "%02x".format(it) }
    private val release = AndroidRelease(12, "2026.12.2", payload.length.toLong(), hash, 26)

    @Test fun onlyANewerCompatibleReleaseIsOffered() = runBlocking {
        MockWebServer().use { server ->
            val source = source(server)
            repeat(4) { server.enqueue(MockResponse().setBody(description().toString())) }
            assertEquals(UpdateCheck.Available(release), source.check(11, 26))
            assertEquals(UpdateCheck.Current, source.check(12, 36))
            assertEquals(UpdateCheck.Current, source.check(13, 36))
            assertEquals(UpdateCheck.Current, source.check(11, 25))
            assertEquals("/api/android-app/release", server.takeRequest().path)
        }
    }

    @Test fun absentAndUnreachableAreDifferentResults() = runBlocking {
        MockWebServer().use { server ->
            val source = source(server)
            server.enqueue(MockResponse().setResponseCode(404))
            assertEquals(UpdateCheck.NoPackage, source.check(11, 36))
            server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START))
            assertEquals(UpdateCheck.Unreachable, source.check(11, 36))
        }
    }

    @Test fun aRevokedDeviceIsReportedApartFromAnUnreachableServer() = runBlocking {
        MockWebServer().use { server ->
            val source = source(server)
            server.enqueue(MockResponse().setResponseCode(401).setBody("{\"error\":\"unauthorized\"}"))
            assertEquals(UpdateCheck.Unauthorized, source.check(11, 36))
            assertEquals("LanternDevice paired", server.takeRequest().getHeader("Authorization"))
            for (status in listOf(403, 429, 500, 503)) {
                server.enqueue(MockResponse().setResponseCode(status))
                assertEquals(UpdateCheck.Unreachable, source.check(11, 36))
            }
        }
    }

    @Test fun staleSchemaAndUntrustedPathsAreRefused() = runBlocking {
        MockWebServer().use { server ->
            val source = source(server)
            for ((field, value) in listOf(
                "apkPath" to "https://example.test/lantern.apk",
                "versionCode" to "12",
                "packageName" to "org.example.other",
                "sha256" to "abcdef",
                "schemaVersion" to 2,
            )) {
                server.enqueue(MockResponse().setBody(description().put(field, value).toString()))
                assertEquals(UpdateCheck.Unreachable, source.check(11, 36))
            }
            server.enqueue(MockResponse().setResponseCode(302).addHeader("Location", "/api/another-feed"))
            assertEquals(UpdateCheck.Unreachable, source.check(11, 36))
            assertEquals(6, server.requestCount)
        }
    }

    @Test fun downloadUsesThePairedCredentialAndVerifiesBytes() = runBlocking {
        MockWebServer().use { server ->
            val source = source(server)
            val target = files.newFile("lantern.apk")
            server.enqueue(apk(payload))
            source.download(release, target)
            assertEquals(payload, target.readText())
            val request = server.takeRequest()
            assertEquals(release.apkPath, request.path)
            assertEquals("LanternDevice paired", request.getHeader("Authorization"))
            assertNull(request.getHeader("Cookie"))
        }
    }

    @Test fun wrongHashAndInterruptedDownloadsAreDeletedAndCanBeRetried() = runBlocking {
        MockWebServer().use { server ->
            val source = source(server)
            val wrong = files.newFile("wrong.apk")
            server.enqueue(apk("wrong-sign"))
            val failure = runCatching { source.download(release, wrong) }.exceptionOrNull()
            assertTrue(failure is UpdateException && failure.message.orEmpty().contains("SHA-256"))
            assertFalse(wrong.exists())

            val interrupted = files.newFile("interrupted.apk")
            server.enqueue(apk(payload).setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY))
            assertTrue(runCatching { source.download(release, interrupted) }.isFailure)
            assertFalse(interrupted.exists())

            val retried = files.newFile("retried.apk")
            server.enqueue(apk(payload))
            source.download(release, retried)
            assertEquals(payload, retried.readText())
        }
    }

    @Test fun shortAndOversizedDownloadsAreDeletedAndRefused() = runBlocking {
        MockWebServer().use { server ->
            val source = source(server)
            val short = files.newFile("short.apk")
            server.enqueue(apk("sign"))
            val shortFailure = runCatching { source.download(release, short) }.exceptionOrNull()
            assertTrue(shortFailure is UpdateException)
            assertFalse(short.exists())

            val chunkedShort = files.newFile("chunked-short.apk")
            server.enqueue(MockResponse().addHeader("Content-Type", AndroidRelease.APK_TYPE).setChunkedBody("sign", 2))
            assertTrue(runCatching { source.download(release, chunkedShort) }.isFailure)
            assertFalse(chunkedShort.exists())

            val chunkedExtra = files.newFile("chunked-extra.apk")
            server.enqueue(MockResponse().addHeader("Content-Type", AndroidRelease.APK_TYPE).setChunkedBody(payload + "EXTRA", 3))
            assertTrue(runCatching { source.download(release, chunkedExtra) }.isFailure)
            assertFalse(chunkedExtra.exists())
        }
    }

    @Test fun aConnectionLinkCanSuggestOnlyACleanHttpsOrigin() {
        assertEquals("https://lantern.example.net", suggestedServer("lantern://connect?server=https%3A%2F%2Flantern.example.net"))
        assertNull(suggestedServer("lantern://connect?server=http%3A%2F%2F127.0.0.1"))
        assertNull(suggestedServer("lantern://connect?server=https%3A%2F%2Flantern.example.net%2Fapi"))
        assertNull(suggestedServer("lantern://connect?server=https%3A%2F%2Fname%40lantern.example.net"))
        assertNull(suggestedServer("lantern://connect?server=https%3A%2F%2Flantern.example.net&server=anything"))
    }

    @Test fun packageDownloadDistinguishesRevoked401FromTransient503() = runBlocking {
        MockWebServer().use { server ->
            val source = source(server)
            val revokedFile = files.newFile("revoked.apk")
            server.enqueue(MockResponse().setResponseCode(401))
            val revokedError = runCatching { source.download(release, revokedFile) }.exceptionOrNull()
            assertTrue(revokedError is UpdateUnauthorizedException)
            assertFalse(revokedFile.exists())

            val transientFile = files.newFile("transient.apk")
            server.enqueue(MockResponse().setResponseCode(503))
            val transientError = runCatching { source.download(release, transientFile) }.exceptionOrNull()
            assertTrue(transientError is UpdateException)
            assertFalse(transientError is UpdateUnauthorizedException)
            assertFalse(transientFile.exists())
        }
    }

    private fun source(server: MockWebServer): AndroidReleaseSource {
        val origin = ServerOrigin.parse(server.url("/").toString(), allowLocalCleartext = true).origin!!
        return AndroidReleaseSource(LanternApi(origin), "paired")
    }

    private fun description() = JSONObject()
        .put("schemaVersion", 1)
        .put("packageName", AndroidRelease.PACKAGE)
        .put("versionCode", release.versionCode)
        .put("versionName", release.versionName)
        .put("sizeBytes", release.sizeBytes)
        .put("sha256", release.sha256)
        .put("minSdk", release.minSdk)
        .put("apkPath", release.apkPath)

    private fun apk(text: String) = MockResponse().addHeader("Content-Type", AndroidRelease.APK_TYPE).setBody(text)
}
