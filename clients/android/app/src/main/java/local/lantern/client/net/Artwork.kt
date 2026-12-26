package local.lantern.client.net

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.LruCache
import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.util.concurrent.TimeUnit

class ArtworkBytes(val bytes: ByteArray, val mimeType: String)

class ArtworkSession(val api: LanternApi, val profileId: String)

sealed interface ArtworkTarget {
    val url: HttpUrl
    val cacheKey: String

    data class Public(override val url: HttpUrl) : ArtworkTarget {
        override val cacheKey: String get() = "public|$url"
    }

    data class Stored(override val url: HttpUrl, val origin: String, val profileId: String) : ArtworkTarget {
        override val cacheKey: String get() = "stored|$origin|$profileId|$url"
    }
}

/**
 * Separate, uncredentialed artwork loader: no device token, profile, cookie
 * or Lantern request header is ever attached. Only TMDB's HTTPS image CDN and
 * the configured server's own non-API artwork paths are fetched; redirects are
 * not followed. Images are cached in memory only (no disk media cache).
 */
class Artwork(private val origin: ServerOrigin, private val client: OkHttpClient = uncredentialedClient()) {
    private val memory by lazy {
        object : LruCache<String, Bitmap>(16 * 1024 * 1024) {
            override fun sizeOf(key: String, value: Bitmap) = value.allocationByteCount
        }
    }

    fun resolve(poster: String): HttpUrl? {
        val url = absolute(origin, poster) ?: return null
        return if (allowed(url)) url else null
    }

    fun allowed(url: HttpUrl): Boolean {
        if (url.username.isNotEmpty() || url.password.isNotEmpty()) return false
        val ownArt = origin.owns(url) && !url.encodedPath.startsWith("/api/")
        return isTmdb(url) || ownArt
    }

    fun call(url: HttpUrl): Call? =
        if (allowed(url)) client.newCall(Request.Builder().url(url).header("Accept", "image/*").build()) else null

    fun cached(url: HttpUrl): Bitmap? = memory.get(url.toString())

    /** Blocking; call off the main thread. Null on any failure (cards keep their text). */
    fun load(url: HttpUrl, maxWidth: Int): Bitmap? {
        memory.get(url.toString())?.let { return it }
        return try {
            val bytes = execute(call(url))?.bytes ?: return null
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            var sample = 1
            while (bounds.outWidth / (sample * 2) >= maxWidth) sample *= 2
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
                ?.also { memory.put(url.toString(), it) }
        } catch (_: Exception) {
            null
        }
    }

    companion object {
        const val MAX_BYTES = 5L * 1024 * 1024
        val TMDB_BUCKETS = listOf(185, 342, 500, 780, 1280)

        fun uncredentialedClient(): OkHttpClient = OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .cache(null)
            .cookieJar(okhttp3.CookieJar.NO_COOKIES)
            .callTimeout(20, TimeUnit.SECONDS)
            .build()

        fun absolute(origin: ServerOrigin, reference: String): HttpUrl? {
            if (reference.isBlank()) return null
            return if (reference.startsWith("/") && !reference.startsWith("//")) "${origin.value}$reference".toHttpUrlOrNull()
            else reference.toHttpUrlOrNull()
        }

        fun isTmdb(url: HttpUrl): Boolean = url.scheme == "https" && url.host == "image.tmdb.org" && url.port == 443

        fun tmdbSized(url: HttpUrl, widthPx: Int): HttpUrl {
            val segments = url.pathSegments
            if (!isTmdb(url) || widthPx <= 0 || segments.size != 4) return url
            if (segments[0] != "t" || segments[1] != "p" || segments[2].isEmpty() || segments[3].isEmpty()) return url
            val bucket = TMDB_BUCKETS.firstOrNull { it >= widthPx } ?: TMDB_BUCKETS.last()
            return url.newBuilder().setPathSegment(2, "w$bucket").build()
        }

        fun read(response: Response): ArtworkBytes? {
            if (!response.isSuccessful) return null
            val type = response.header("Content-Type").orEmpty()
            if (!type.startsWith("image/", ignoreCase = true)) return null
            val body = response.body ?: return null
            if (body.contentLength() > MAX_BYTES) return null
            val source = body.source()
            source.request(MAX_BYTES + 1)
            if (source.buffer.size > MAX_BYTES) return null
            return ArtworkBytes(source.buffer.readByteArray(), type.substringBefore(';').trim().lowercase())
        }

        fun execute(call: Call?): ArtworkBytes? = try {
            call?.execute()?.use(::read)
        } catch (_: IOException) {
            null
        }
    }
}

class StoredArtwork(private val origin: ServerOrigin) {
    fun allowed(url: HttpUrl): Boolean =
        origin.owns(url) && url.username.isEmpty() && url.password.isEmpty() &&
            url.query == null && url.fragment == null && PATH.matches(url.encodedPath)

    fun call(url: HttpUrl, profileId: String, session: ArtworkSession?): Call? {
        val token = session?.api?.deviceToken ?: return null
        if (session.api.origin != origin || session.profileId != profileId || !PROFILE.matches(profileId) || !allowed(url)) return null
        return session.api.http.newCall(
            Request.Builder().url(url)
                .header("Accept", "image/*")
                .header("Authorization", "LanternDevice $token")
                .header("X-Lantern-Profile", profileId)
                .header("X-Lantern-Request", "1")
                .build(),
        )
    }

    companion object {
        val PATH = Regex("^/api/artwork/[A-Za-z0-9._:-]{1,100}/(poster|backdrop)/[a-f0-9]{32}$")
        private val PROFILE = Regex("^[\\x21-\\x7E]{1,200}$")
    }
}

class ArtworkPipeline(val origin: ServerOrigin, client: OkHttpClient = Artwork.uncredentialedClient()) {
    val public = Artwork(origin, client)
    val stored = StoredArtwork(origin)

    fun target(reference: String, profileId: String?, widthPx: Int): ArtworkTarget? {
        val url = Artwork.absolute(origin, reference) ?: return null
        if (stored.allowed(url)) return profileId?.let { ArtworkTarget.Stored(url, origin.value, it) }
        return if (public.allowed(url)) ArtworkTarget.Public(Artwork.tmdbSized(url, widthPx)) else null
    }

    fun call(target: ArtworkTarget, session: ArtworkSession?): Call? = when (target) {
        is ArtworkTarget.Public -> public.call(target.url)
        is ArtworkTarget.Stored -> if (target.origin == origin.value) stored.call(target.url, target.profileId, session) else null
    }

    fun fetch(target: ArtworkTarget, session: ArtworkSession?): ArtworkBytes? = Artwork.execute(call(target, session))
}
