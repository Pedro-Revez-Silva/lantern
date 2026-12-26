package local.lantern.client.net

import android.content.Context
import coil3.ImageLoader
import coil3.decode.DataSource
import coil3.decode.ImageSource
import coil3.fetch.FetchResult
import coil3.fetch.Fetcher
import coil3.fetch.SourceFetchResult
import coil3.key.Keyer
import coil3.memory.MemoryCache
import coil3.request.Options
import coil3.request.crossfade
import coil3.serviceLoaderEnabled
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Response
import okio.Buffer
import java.io.IOException
import kotlin.coroutines.resume

class ArtworkUnavailable : IOException("Artwork is not available.")

class ArtworkImages(context: Context, private val session: (ServerOrigin) -> ArtworkSession?) {
    private var pipeline: ArtworkPipeline? = null

    val loader: ImageLoader = ImageLoader.Builder(context.applicationContext)
        .serviceLoaderEnabled(false)
        .components {
            add(ArtworkKeyer(), ArtworkTarget::class)
            add(ArtworkFetcherFactory(::fetch), ArtworkTarget::class)
        }
        .memoryCache { MemoryCache.Builder().maxSizePercent(context.applicationContext, MEMORY_SHARE).build() }
        .diskCache(null)
        .crossfade(CROSSFADE_MILLIS)
        .build()

    @Synchronized
    fun use(origin: ServerOrigin?) {
        pipeline = origin?.let { ArtworkPipeline(it) }
        clear()
    }

    fun clear() {
        loader.memoryCache?.clear()
    }

    @Synchronized
    fun target(reference: String, profileId: String?, widthPx: Int): ArtworkTarget? =
        pipeline?.target(reference, profileId, widthPx)

    private suspend fun fetch(target: ArtworkTarget): ArtworkBytes {
        val call = synchronized(this) {
            val current = pipeline ?: return@synchronized null
            current.call(target, session(current.origin))
        }
        return call?.awaitArtwork() ?: throw ArtworkUnavailable()
    }

    companion object {
        const val MEMORY_SHARE = 0.15
        const val CROSSFADE_MILLIS = 180
    }
}

private class ArtworkKeyer : Keyer<ArtworkTarget> {
    override fun key(data: ArtworkTarget, options: Options): String = data.cacheKey
}

private class ArtworkFetcherFactory(private val load: suspend (ArtworkTarget) -> ArtworkBytes) : Fetcher.Factory<ArtworkTarget> {
    override fun create(data: ArtworkTarget, options: Options, imageLoader: ImageLoader): Fetcher = object : Fetcher {
        override suspend fun fetch(): FetchResult {
            val art = load(data)
            return SourceFetchResult(
                source = ImageSource(Buffer().write(art.bytes), options.fileSystem),
                mimeType = art.mimeType,
                dataSource = DataSource.NETWORK,
            )
        }
    }
}

private suspend fun Call.awaitArtwork(): ArtworkBytes? = suspendCancellableCoroutine { continuation ->
    continuation.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
            if (continuation.isActive) continuation.resume(null)
        }

        override fun onResponse(call: Call, response: Response) {
            val art = try {
                response.use(Artwork::read)
            } catch (_: IOException) {
                null
            }
            if (continuation.isActive) continuation.resume(art)
        }
    })
}
