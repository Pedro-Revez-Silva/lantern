package local.lantern.client.update

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.suspendCancellableCoroutine
import local.lantern.client.net.LanternApi
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Request
import okhttp3.Response
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.file.Files
import java.nio.file.StandardOpenOption
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal data class AndroidRelease(
    val versionCode: Long,
    val versionName: String,
    val sizeBytes: Long,
    val sha256: String,
    val minSdk: Int,
) {
    val apkPath get() = "/api/android-app/$versionCode-$sha256.apk"

    companion object {
        const val PACKAGE = "local.lantern.client"
        const val APK_TYPE = "application/vnd.android.package-archive"
        private const val MAX_APK = 256L * 1024 * 1024
        private val nameShape = Regex("[a-zA-Z0-9._+-]{1,64}")
        private val hashShape = Regex("[0-9a-f]{64}")

        fun read(json: JSONObject): AndroidRelease {
            val name = json.opt("versionName") as? String
            val hash = json.opt("sha256") as? String
            val code = number(json, "versionCode")
            val size = number(json, "sizeBytes")
            val minSdk = number(json, "minSdk")
            if (number(json, "schemaVersion") != 1L || json.opt("packageName") != PACKAGE ||
                code !in 1..2100000000L || size !in 1..MAX_APK || minSdk !in 26..10000 ||
                name == null || !nameShape.matches(name) || hash == null || !hashShape.matches(hash)) {
                throw UpdateException("Lantern sent an invalid Android release.")
            }
            val release = AndroidRelease(code, name, size, hash, minSdk.toInt())
            if (json.opt("apkPath") != release.apkPath) {
                throw UpdateException("Lantern sent an invalid Android package address.")
            }
            return release
        }

        private fun number(json: JSONObject, field: String): Long = when (val value = json.opt(field)) {
            is Int -> value.toLong()
            is Long -> value
            else -> -1
        }
    }
}

internal sealed interface UpdateCheck {
    data class Available(val release: AndroidRelease) : UpdateCheck
    data object Current : UpdateCheck
    data object NoPackage : UpdateCheck
    data object Unreachable : UpdateCheck
    data object Unauthorized : UpdateCheck
}

internal open class UpdateException(message: String) : IOException(message)

internal class UpdateUnauthorizedException(
    message: String = "This device’s sign-in ended or was revoked. Connect it again.",
) : UpdateException(message)

internal class AndroidReleaseSource(
    private val api: LanternApi,
    private val token: String,
    private val onUnauthorized: (() -> Unit)? = null,
) {
    private val http = api.http.newBuilder().callTimeout(10, TimeUnit.MINUTES).build()

    suspend fun check(installed: Long, sdk: Int): UpdateCheck = try {
        request("/api/android-app/release", "application/json") { response ->
            when (response.code) {
                404 -> UpdateCheck.NoPackage
                401 -> {
                    onUnauthorized?.invoke()
                    UpdateCheck.Unauthorized
                }
                200 -> {
                    val source = response.body?.source() ?: throw UpdateException("Lantern sent an empty Android release.")
                    if (source.request(4097)) throw UpdateException("Lantern sent an oversized Android release.")
                    val release = AndroidRelease.read(JSONObject(source.readUtf8()))
                    if (release.versionCode > installed && release.minSdk <= sdk) UpdateCheck.Available(release)
                    else UpdateCheck.Current
                }
                else -> UpdateCheck.Unreachable
            }
        }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        UpdateCheck.Unreachable
    }

    suspend fun download(release: AndroidRelease, target: File) {
        try {
            request(release.apkPath, AndroidRelease.APK_TYPE) { response ->
                val body = response.body
                if (response.code == 401) {
                    onUnauthorized?.invoke()
                    throw UpdateUnauthorizedException()
                }
                if (response.code == 404) throw UpdateException("This update is no longer available. Go back and check again.")
                if (response.code != 200 || body == null || body.contentType()?.toString() != AndroidRelease.APK_TYPE) {
                    throw UpdateException("Lantern could not provide the Android package. Try again.")
                }
                if (body.contentLength() >= 0 && body.contentLength() != release.sizeBytes) {
                    throw UpdateException("The update size does not match the release.")
                }
                Files.newOutputStream(target.toPath(), StandardOpenOption.WRITE, StandardOpenOption.TRUNCATE_EXISTING).use { output ->
                    if (!verifyUpdateBytes(release, body.byteStream(), output)) {
                        throw UpdateException("The update did not match its SHA-256. Download it again.")
                    }
                }
            }
        } catch (e: Exception) {
            target.delete()
            throw e
        }
    }

    private suspend fun <T> request(path: String, accept: String, read: (Response) -> T): T =
        suspendCancellableCoroutine { continuation ->
            val request = Request.Builder().url(api.url(path))
                .header("Authorization", "LanternDevice $token")
                .header("Cache-Control", "no-store")
                .header("Accept", accept)
                .header("Accept-Encoding", "identity")
                .build()
            val call = (if (accept == AndroidRelease.APK_TYPE) http else api.http).newCall(request)
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    if (continuation.isActive) continuation.resumeWithException(UpdateException("Cannot reach Lantern. Try again."))
                }

                override fun onResponse(call: Call, response: Response) {
                    val result = runCatching { response.use(read) }
                    continuation.resumeWith(result)
                }
            })
        }
}

internal fun verifyUpdateBytes(release: AndroidRelease, input: InputStream, output: OutputStream? = null): Boolean {
    val hash = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(64 * 1024)
    var remaining = release.sizeBytes
    while (remaining > 0) {
        val count = input.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt())
        if (count < 0) return false
        remaining -= count
        hash.update(buffer, 0, count)
        output?.write(buffer, 0, count)
    }
    val actual = hash.digest().joinToString("") { "%02x".format(it) }
    return input.read() == -1 && actual == release.sha256
}
