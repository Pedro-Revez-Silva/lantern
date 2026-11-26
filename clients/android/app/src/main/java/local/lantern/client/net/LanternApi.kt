package local.lantern.client.net

import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** A reply from Lantern itself. [message] is the server's safe viewer text. */
class ApiException(val status: Int, message: String, val code: String? = null) : Exception(message)

/**
 * The server could not be reached or replied with something that is not a
 * Lantern answer. It never proves that a saved credential is invalid.
 */
open class NetworkException(message: String) : Exception(message)

/** The socket failed before a reply arrived (the only case a read is retried once). */
class ConnectionException : NetworkException("Cannot reach Lantern. Check the connection and try again.")

/** Refused before sending: a URL outside the configured origin's `/api/` paths. */
class OriginException : Exception("Lantern refused a resource outside this server.")

/**
 * Interceptor shared by every credentialed client: the request must target
 * exactly the configured origin and an `/api/` path, carry no URL credentials,
 * and any redirect reply is turned into an error instead of being followed.
 */
class SameOriginApiInterceptor(private val origin: ServerOrigin) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val url = chain.request().url
        if (!allowed(origin, url)) throw OriginGuardIOException()
        val response = chain.proceed(chain.request())
        if (response.code in 300..399) {
            response.close()
            throw RedirectGuardIOException()
        }
        return response
    }

    companion object {
        fun allowed(origin: ServerOrigin, url: HttpUrl) =
            origin.owns(url) && url.username.isEmpty() && url.password.isEmpty() &&
                url.encodedPath.startsWith("/api/") && !url.encodedPath.contains("/../")
    }
}

class OriginGuardIOException : IOException("Lantern refused a resource outside this server.")
class RedirectGuardIOException : IOException("Lantern refused a redirect.")

/**
 * Native-contract HTTP client. Requests use `LanternDevice`/`LanternPair`
 * bearer authorization, `X-Lantern-Request: 1` and the captured
 * `X-Lantern-Profile`. No cookies, no cache, no redirects, no logging.
 */
class LanternApi(val origin: ServerOrigin, client: OkHttpClient? = null) {
    val http: OkHttpClient = client ?: baseClient(origin)

    /** Device token for the current connection; memory only (see CredentialStore). */
    @Volatile
    var deviceToken: String? = null

    fun url(path: String): HttpUrl {
        // Relative API paths are prefixed; any other absolute path or scheme is refused.
        if (path.startsWith("/") && !path.startsWith("/api/")) throw OriginException()
        if (path.contains("://")) throw OriginException()
        val absolute = if (path.startsWith("/api/")) path else "/api/$path"
        val url = (origin.value + absolute).toHttpUrlOrNull() ?: throw OriginException()
        if (!SameOriginApiInterceptor.allowed(origin, url)) throw OriginException()
        return url
    }

    suspend fun json(
        path: String,
        method: String = "GET",
        body: JSONObject? = null,
        profile: String? = null,
        authorization: String? = null,
    ): Any {
        val text = text(path, method, body, profile, authorization)
        return try {
            JSONTokener(text.ifEmpty { "null" }).nextValue()
        } catch (_: Exception) {
            throw NetworkException("Lantern sent a reply this app cannot read.")
        }
    }

    suspend fun obj(path: String, method: String = "GET", body: JSONObject? = null, profile: String? = null, authorization: String? = null): JSONObject =
        json(path, method, body, profile, authorization) as? JSONObject
            ?: throw NetworkException("Lantern sent a reply this app cannot read.")

    suspend fun array(path: String, profile: String?): JSONArray =
        json(path, "GET", null, profile) as? JSONArray
            ?: throw NetworkException("Lantern sent a reply this app cannot read.")

    suspend fun text(
        path: String,
        method: String = "GET",
        body: JSONObject? = null,
        profile: String? = null,
        authorization: String? = null,
    ): String {
        val builder = Request.Builder().url(url(path))
            .header("X-Lantern-Request", "1")
            .header("Accept", "application/json")
            .header("Cache-Control", "no-store")
        val auth = authorization ?: deviceToken?.let { "LanternDevice $it" }
        if (auth != null) builder.header("Authorization", auth)
        if (profile != null) builder.header("X-Lantern-Profile", profile)
        val payload = when {
            body != null -> body.toString().toRequestBody(JSON)
            method == "GET" || method == "HEAD" -> null
            else -> "{}".toRequestBody(JSON)
        }
        builder.method(method, payload)
        val built = builder.build()
        val reply = try {
            execute(http.newCall(built))
        } catch (e: ConnectionException) {
            // Reads are idempotent: one fresh attempt after a stale/broken pooled socket.
            if (method != "GET") throw e
            execute(http.newCall(built))
        }
        val text = String(reply.body, Charsets.UTF_8)
        if (reply.code !in 200..299) {
            val error = try {
                JSONObject(text)
            } catch (_: Exception) {
                null
            }
            val message = error?.optString("error")?.takeIf { m -> m.isNotBlank() && m.length <= 500 }
            if (message == null && reply.code >= 500)
                throw ApiException(reply.code, "Lantern could not complete this request. Try again.")
            throw ApiException(
                reply.code,
                message ?: "Lantern could not complete this request. Check your connection and profile.",
                error?.optString("code")?.takeIf { c -> c.matches(Regex("^[a-z0-9-]{1,40}$")) },
            )
        }
        return text
    }

    /** Status and bounded body, read on OkHttp's thread (never the main thread). */
    class Reply(val code: Int, val body: ByteArray)

    companion object {
        val JSON = "application/json".toMediaType()
        const val MAX_BODY = 8L * 1024 * 1024

        fun baseClient(origin: ServerOrigin): OkHttpClient = OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            // Writes are never replayed silently: a network-uncertain POST surfaces to the
            // viewer, who retries it explicitly. Idle sockets are dropped before common
            // server keep-alive limits (Node: 5 s) so a stale pooled socket is rarely used.
            .retryOnConnectionFailure(false)
            .connectionPool(okhttp3.ConnectionPool(4, 2, TimeUnit.SECONDS))
            .cache(null)
            .cookieJar(okhttp3.CookieJar.NO_COOKIES)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(65, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .callTimeout(75, TimeUnit.SECONDS)
            .addInterceptor(SameOriginApiInterceptor(origin))
            .build()

        private fun readBounded(response: Response): ByteArray {
            val body = response.body ?: return ByteArray(0)
            if (body.contentLength() > MAX_BODY) throw NetworkException("Lantern sent a reply that is too large.")
            val source = body.source()
            source.request(MAX_BODY + 1)
            if (source.buffer.size > MAX_BODY) throw NetworkException("Lantern sent a reply that is too large.")
            return source.buffer.readByteArray()
        }

        private fun failure(e: IOException): Exception = when (e) {
            is OriginGuardIOException -> OriginException()
            is RedirectGuardIOException -> NetworkException("Lantern refused a redirect from this server. Check the server address.")
            // Exception text can carry host details; it is never shown or logged.
            else -> ConnectionException()
        }

        suspend fun execute(call: Call): Reply = suspendCancellableCoroutine { continuation ->
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    if (continuation.isActive) continuation.resumeWithException(failure(e))
                }

                override fun onResponse(call: Call, response: Response) {
                    val reply = try {
                        response.use { Reply(it.code, readBounded(it)) }
                    } catch (e: NetworkException) {
                        if (continuation.isActive) continuation.resumeWithException(e)
                        return
                    } catch (e: IOException) {
                        if (continuation.isActive) continuation.resumeWithException(failure(e))
                        return
                    }
                    if (continuation.isActive) continuation.resume(reply)
                }
            })
        }
    }
}
