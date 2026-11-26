package local.lantern.client.net

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.LruCache
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.util.concurrent.TimeUnit

/**
 * Separate, uncredentialed artwork loader: no device token, profile, cookie
 * or Lantern request header is ever attached. Only TMDB's HTTPS image CDN and
 * the configured server's own non-API artwork paths are fetched; redirects are
 * not followed. Images are cached in memory only (no disk media cache).
 */
class Artwork(private val origin: ServerOrigin) {
    private val client = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .cache(null)
        .cookieJar(okhttp3.CookieJar.NO_COOKIES)
        .callTimeout(20, TimeUnit.SECONDS)
        .build()
    private val memory = object : LruCache<String, Bitmap>(16 * 1024 * 1024) {
        override fun sizeOf(key: String, value: Bitmap) = value.allocationByteCount
    }

    fun resolve(poster: String): HttpUrl? {
        if (poster.isBlank()) return null
        val url = if (poster.startsWith("/") && !poster.startsWith("//")) "${origin.value}$poster".toHttpUrlOrNull()
        else poster.toHttpUrlOrNull()
        url ?: return null
        if (url.username.isNotEmpty() || url.password.isNotEmpty()) return null
        val tmdb = url.scheme == "https" && url.host == "image.tmdb.org" && url.port == 443
        val ownArt = origin.owns(url) && !url.encodedPath.startsWith("/api/")
        return if (tmdb || ownArt) url else null
    }

    fun cached(url: HttpUrl): Bitmap? = memory.get(url.toString())

    /** Blocking; call off the main thread. Null on any failure (cards keep their text). */
    fun load(url: HttpUrl, maxWidth: Int): Bitmap? {
        memory.get(url.toString())?.let { return it }
        return try {
            client.newCall(Request.Builder().url(url).header("Accept", "image/*").build()).execute().use { response ->
                if (!response.isSuccessful) return null
                val type = response.header("Content-Type") ?: ""
                if (!type.startsWith("image/")) return null
                val body = response.body ?: return null
                if (body.contentLength() > 5L * 1024 * 1024) return null
                val source = body.source()
                source.request(5L * 1024 * 1024 + 1)
                if (source.buffer.size > 5L * 1024 * 1024) return null
                val bytes = source.buffer.readByteArray()
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
                var sample = 1
                while (bounds.outWidth / (sample * 2) >= maxWidth) sample *= 2
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
                    ?.also { memory.put(url.toString(), it) }
            }
        } catch (_: Exception) {
            null
        }
    }
}
