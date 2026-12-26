package local.lantern.client.net

import kotlinx.coroutines.suspendCancellableCoroutine
import local.lantern.client.model.CatalogueCriteria
import local.lantern.client.model.CatalogueFacets
import local.lantern.client.model.CataloguePage
import local.lantern.client.model.Feed
import local.lantern.client.model.Recording
import local.lantern.client.model.Recordings
import local.lantern.client.model.SeasonPresentation
import local.lantern.client.model.Title
import local.lantern.client.model.TitlePresentation
import local.lantern.client.model.WatchedRules
import local.lantern.client.model.bool
import local.lantern.client.model.encodeQueryComponent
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

    suspend fun feed(profile: String): Feed =
        Feed.read(obj("feed", profile = profile))

    suspend fun cataloguePage(profile: String, criteria: CatalogueCriteria, offset: Int, limit: Int): CataloguePage =
        CataloguePage.read(obj(criteria.queryPath(offset, limit), profile = profile))

    suspend fun catalogueFacets(profile: String): CatalogueFacets =
        CatalogueFacets.read(obj("catalogue/facets", profile = profile))

    suspend fun savedList(profile: String): List<Title> =
        Title.readList(array("list", profile))

    suspend fun titlePresentation(titleId: String, profile: String): TitlePresentation =
        TitlePresentation.read(obj("titles/${encodeQueryComponent(titleId)}/presentation", profile = profile))

    suspend fun seasonPresentation(titleId: String, seasonNumber: Int, profile: String): SeasonPresentation {
        require(seasonNumber in 0..999) { "Choose a valid season." }
        return SeasonPresentation.read(
            obj("titles/${encodeQueryComponent(titleId)}/presentation/seasons/$seasonNumber", profile = profile),
        )
    }

    suspend fun setWatchLater(titleId: String, saved: Boolean, profile: String): Boolean {
        val body = JSONObject().put("saved", saved)
        val reply = obj("titles/${encodeQueryComponent(titleId)}/watch-later", "POST", body, profile)
        val echoed = reply.bool("saved")
        if (echoed != saved) throw NetworkException("Lantern did not confirm the Watch later change. Refresh and try again.")
        return echoed
    }

    suspend fun setWatched(
        titleId: String,
        watched: Boolean,
        profile: String,
        episodeId: String? = null,
        reviewedEpisodeIds: List<String>? = null,
    ): Boolean {
        WatchedRules.reviewedProblem(episodeId, reviewedEpisodeIds)?.let { throw IllegalArgumentException(it) }
        val body = JSONObject().put("watched", watched)
        if (episodeId != null) body.put("episodeId", episodeId)
        if (reviewedEpisodeIds != null) body.put("reviewedEpisodeIds", JSONArray(reviewedEpisodeIds))
        val reply = obj("watched/${encodeQueryComponent(titleId)}", "POST", body, profile)
        if (!reply.bool("ok")) throw NetworkException("Lantern did not confirm this change. Refresh and try again.")
        return true
    }

    suspend fun setTvFavorite(channelId: String, favorite: Boolean, profile: String): Boolean {
        val reply = obj(
            "tv/favorite/${encodeQueryComponent(channelId)}",
            "POST",
            JSONObject().put("favorite", favorite),
            profile,
        )
        if (!reply.bool("ok")) throw NetworkException("Lantern did not confirm this favorite change. Refresh and try again.")
        return true
    }

    suspend fun recordingsContinue(profile: String, limit: Int = 12): List<Recording> {
        require(limit in 1..100) { "Choose a recording page size from 1 to 100." }
        val items = LinkedHashMap<String, Recording>()
        var cursor: String? = null
        var pages = 0
        while (pages < 3) {
            val current = cursor
            val path = buildString {
                append("recordings?continue=true&limit=").append(limit)
                if (current != null) append("&cursor=").append(encodeQueryComponent(current))
            }
            val page = Recordings.read(obj(path, profile = profile))
            pages += 1
            for (item in page.items) items.putIfAbsent(item.id, item)
            val next = page.nextCursor
            if (!page.configured || !page.more || next.isNullOrBlank() || next == current) break
            cursor = next
        }
        return items.values.toList()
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
