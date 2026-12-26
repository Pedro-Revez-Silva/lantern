package local.lantern.client.net

import okhttp3.Headers
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ArtworkTest {
    private lateinit var server: MockWebServer
    private lateinit var origin: ServerOrigin
    private lateinit var api: LanternApi
    private val token = "a".repeat(64)
    private val hash = "0123456789abcdef0123456789abcdef"
    private val seen = mutableListOf<Request>()
    private val recording = OkHttpClient.Builder().addInterceptor { chain ->
        seen += chain.request()
        Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(200).message("OK")
            .header("Content-Type", "image/jpeg").body(ByteArray(3).toResponseBody()).build()
    }.build()

    @Before fun start() {
        server = MockWebServer()
        server.start()
        origin = ServerOrigin.parse("http://127.0.0.1:${server.port}", true).origin!!
        api = LanternApi(origin)
        api.deviceToken = token
    }

    @After fun stop() = server.shutdown()

    private fun pipeline(client: OkHttpClient = Artwork.uncredentialedClient()) = ArtworkPipeline(origin, client)

    private fun session(profile: String = "kids") = ArtworkSession(api, profile)

    private fun image(size: Int = 4, type: String? = "image/png"): MockResponse {
        val reply = MockResponse().setBody(Buffer().write(ByteArray(size)))
        return if (type == null) reply else reply.setHeader("Content-Type", type)
    }

    private fun assertUncredentialed(headers: Headers) {
        for (name in listOf("Authorization", "X-Lantern-Profile", "X-Lantern-Request", "Cookie")) assertNull(name, headers[name])
    }

    @Test fun storedArtworkSendsTheDeviceTokenAndProfileToItsOwnServer() {
        for (slot in listOf("poster", "backdrop")) {
            val path = "/api/artwork/tt0111161:v2.a_b-c/$slot/$hash"
            server.enqueue(image(7))
            val target = pipeline().target(path, "kids", 300)
            assertTrue(target is ArtworkTarget.Stored)
            val art = pipeline().fetch(target!!, session())
            assertEquals(7, art!!.bytes.size)
            assertEquals("image/png", art.mimeType)
            val sent = server.takeRequest()
            assertEquals(path, sent.path)
            assertEquals("LanternDevice $token", sent.getHeader("Authorization"))
            assertEquals("kids", sent.getHeader("X-Lantern-Profile"))
            assertEquals("1", sent.getHeader("X-Lantern-Request"))
            assertEquals("image/*", sent.getHeader("Accept"))
            assertNull(sent.getHeader("Cookie"))
        }
    }

    @Test fun absoluteSameOriginStoredArtworkIsAcceptedAndWidthNeverRewritesIt() {
        val absolute = "${origin.value}/api/artwork/t1/poster/$hash"
        val small = pipeline().target(absolute, "kids", 100)
        val large = pipeline().target("/api/artwork/t1/poster/$hash", "kids", 4000)
        assertTrue(small is ArtworkTarget.Stored)
        assertEquals(small, large)
    }

    @Test fun storedCacheKeysAreIsolatedByOriginAndProfile() {
        val path = "/api/artwork/t1/poster/$hash"
        val kids = pipeline().target(path, "kids", 300)!!
        val partner = pipeline().target(path, "partner", 300)!!
        val elsewhere = ArtworkPipeline(ServerOrigin("https", "lantern.example.net", 443)).target(path, "kids", 300)!!
        assertEquals(kids.cacheKey, pipeline().target(path, "kids", 780)!!.cacheKey)
        assertNotEquals(kids.cacheKey, partner.cacheKey)
        assertNotEquals(kids.cacheKey, elsewhere.cacheKey)
        assertNotEquals(kids, partner)
        assertEquals("stored|${origin.value}|kids|${origin.value}$path", kids.cacheKey)
        assertFalse(listOf(kids, partner, elsewhere).any { it.cacheKey.contains(token) })
        assertNull(pipeline().target(path, null, 300))
    }

    @Test fun storedArtworkNeedsTheMatchingProfileTokenAndServer() {
        val target = pipeline().target("/api/artwork/t1/backdrop/$hash", "kids", 300)!!
        assertNull(pipeline().fetch(target, null))
        assertNull(pipeline().fetch(target, session("partner")))
        val elsewhere = ArtworkSession(LanternApi(ServerOrigin("https", "lantern.example.net", 443)).also { it.deviceToken = token }, "kids")
        assertNull(pipeline().call(target, elsewhere))
        assertNull(pipeline().fetch(target, elsewhere))
        assertNull(pipeline().call(target, session("partner")))
        assertNull(ArtworkPipeline(ServerOrigin("https", "lantern.example.net", 443)).fetch(target, session()))
        api.deviceToken = null
        assertNull(pipeline().fetch(target, session()))
        assertEquals(0, server.requestCount)
    }

    @Test fun publicArtworkNeverCarriesCredentials() {
        server.enqueue(image())
        val own = pipeline().target("/art/poster.jpg", "kids", 300)
        assertEquals(ArtworkTarget.Public("${origin.value}/art/poster.jpg".toHttpUrl()), own)
        assertNotNull(pipeline().fetch(own!!, session()))
        val sent = server.takeRequest()
        assertEquals("/art/poster.jpg", sent.path)
        assertUncredentialed(sent.headers)
        assertEquals("image/*", sent.getHeader("Accept"))

        val tmdb = pipeline(recording).target("https://image.tmdb.org/t/p/w500/abc.jpg", "kids", 300)
        assertTrue(tmdb is ArtworkTarget.Public)
        assertNotNull(pipeline(recording).fetch(tmdb!!, session()))
        assertEquals("https://image.tmdb.org/t/p/w342/abc.jpg", seen.single().url.toString())
        assertUncredentialed(seen.single().headers)
        assertEquals(1, server.requestCount)
    }

    @Test fun anythingButTheExactStoredPathNeverReceivesCredentials() {
        val port = server.port
        val refused = listOf(
            "/api/titles/t1",
            "/api/preferences",
            "/api/artwork",
            "/api/artwork/t1/poster",
            "/api/artwork/t1/poster/$hash/extra",
            "/api/artwork/t1/poster/${hash.uppercase()}",
            "/api/artwork/t1/poster/${hash.dropLast(1)}",
            "/api/artwork/t1/poster/${hash}0",
            "/api/artwork/t1/poster/${hash.dropLast(1)}g",
            "/api/artwork/t1/still/$hash",
            "/api/artwork/t1/poster/$hash?size=large",
            "/api/artwork/t1/poster/$hash/",
            "/api/artwork//poster/$hash",
            "/api/artwork/${"a".repeat(101)}/poster/$hash",
            "/api/artwork/t1%2Fx/poster/$hash",
            "/api/artwork/t 1/poster/$hash",
            "/api/artwork/t1/poster/../../../preferences",
            "/api/artwork/%2e%2e/poster/$hash",
            "/api/artwork/../poster/$hash",
            "/api/artwork/t1/../../poster/$hash",
            "/api/artwork/../../secret/poster/$hash",
            "/art/../api/titles/t1",
            "/API/artwork/t1/poster/$hash",
            "//127.0.0.1:$port/api/artwork/t1/poster/$hash",
            "http://user:secret@127.0.0.1:$port/api/artwork/t1/poster/$hash",
            "http://127.0.0.1:${port + 1}/api/artwork/t1/poster/$hash",
            "https://127.0.0.1:$port/api/artwork/t1/poster/$hash",
            "http://localhost:$port/api/artwork/t1/poster/$hash",
            "https://evil.example/api/artwork/t1/poster/$hash",
            "https://image.tmdb.org/api/artwork/t1/poster/$hash",
            "https://image.tmdb.org/t/p/w500/abc.jpg",
            "ftp://127.0.0.1/api/artwork/t1/poster/$hash",
            "api/artwork/t1/poster/$hash",
            "",
        )
        val art = pipeline(recording)
        for (reference in refused) {
            val target = art.target(reference, "kids", 300)
            assertFalse(reference, target is ArtworkTarget.Stored)
            if (target != null) art.fetch(target, session())
        }
        assertEquals(0, server.requestCount)
        assertTrue(seen.isNotEmpty())
        for (request in seen) assertUncredentialed(request.headers)
    }

    @Test fun forgedStoredTargetsAreRefusedBeforeAnyRequest() {
        val art = pipeline(recording)
        val forged = listOf(
            "https://image.tmdb.org/t/p/w500/abc.jpg",
            "https://evil.example/api/artwork/t1/poster/$hash",
            "${origin.value}/api/preferences",
            "${origin.value}/art/poster.jpg",
            "${origin.value}/api/artwork/t1/poster/$hash?download=1",
        ).map { it.toHttpUrl() }
        for (url in forged) {
            assertNull(art.fetch(ArtworkTarget.Stored(url, origin.value, "kids"), session()))
            assertNull(art.stored.call(url, "kids", session()))
        }
        val real = "${origin.value}/api/artwork/t1/poster/$hash".toHttpUrl()
        assertNull(art.fetch(ArtworkTarget.Stored(real, "https://evil.example", "kids"), session()))
        assertNull(art.fetch(ArtworkTarget.Stored(real, origin.value, "kids\nX-Evil: 1"), session("kids\nX-Evil: 1")))
        assertNull(art.fetch(ArtworkTarget.Public(real), session()))
        assertNull(art.fetch(ArtworkTarget.Public("https://evil.example/poster.jpg".toHttpUrl()), session()))
        assertEquals(0, server.requestCount)
        assertTrue(seen.isEmpty())
    }

    @Test fun redirectsAreRefusedAndNeverFollowed() {
        val stored = pipeline().target("/api/artwork/t1/poster/$hash", "kids", 300)!!
        server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "/api/artwork/t2/poster/$hash"))
        assertNull(pipeline().fetch(stored, session()))
        server.enqueue(MockResponse().setResponseCode(307).setHeader("Location", "https://evil.example/poster.jpg"))
        assertNull(pipeline().fetch(stored, session()))
        val public = pipeline().target("/art/poster.jpg", null, 300)!!
        server.enqueue(MockResponse().setResponseCode(301).setHeader("Location", "/art/other.jpg"))
        assertNull(pipeline().fetch(public, null))
        assertEquals(3, server.requestCount)
    }

    @Test fun onlySuccessfulImageRepliesAreAccepted() {
        val stored = pipeline().target("/api/artwork/t1/poster/$hash", "kids", 300)!!
        val public = pipeline().target("/art/poster.jpg", null, 300)!!
        for (type in listOf("text/html", "application/json", "application/octet-stream", "imagery/png", null)) {
            server.enqueue(image(type = type))
            assertNull(type, pipeline().fetch(stored, session()))
            server.enqueue(image(type = type))
            assertNull(type, pipeline().fetch(public, null))
        }
        for (status in listOf(304, 401, 403, 404, 500)) {
            server.enqueue(image().setResponseCode(status))
            assertNull(pipeline().fetch(stored, session()))
            server.enqueue(image().setResponseCode(status))
            assertNull(pipeline().fetch(public, null))
        }
        server.enqueue(image(type = "IMAGE/WebP; charset=binary"))
        assertEquals("image/webp", pipeline().fetch(stored, session())!!.mimeType)
    }

    @Test fun bodiesOverFiveMebibytesAreRefused() {
        val limit = Artwork.MAX_BYTES.toInt()
        assertEquals(5 * 1024 * 1024, limit)
        val stored = pipeline().target("/api/artwork/t1/backdrop/$hash", "kids", 1280)!!
        val public = pipeline().target("/art/backdrop.jpg", null, 1280)!!
        server.enqueue(image(limit + 1))
        assertNull(pipeline().fetch(stored, session()))
        server.enqueue(image(limit + 1))
        assertNull(pipeline().fetch(public, null))
        server.enqueue(MockResponse().setHeader("Content-Type", "image/png").setChunkedBody(Buffer().write(ByteArray(limit + 1)), 64 * 1024))
        assertNull(pipeline().fetch(stored, session()))
        server.enqueue(MockResponse().setHeader("Content-Type", "image/png").setChunkedBody(Buffer().write(ByteArray(limit + 1)), 64 * 1024))
        assertNull(pipeline().fetch(public, null))
        server.enqueue(image(limit))
        assertEquals(limit, pipeline().fetch(stored, session())!!.bytes.size)
        server.enqueue(MockResponse().setHeader("Content-Type", "image/png").setChunkedBody(Buffer().write(ByteArray(limit)), 64 * 1024))
        assertEquals(limit, pipeline().fetch(public, null)!!.bytes.size)
    }

    @Test fun tmdbSizeBucketIsTheSmallestThatCoversTheView() {
        val url = "https://image.tmdb.org/t/p/original/abc.jpg".toHttpUrl()
        val expected = mapOf(
            1 to "w185", 185 to "w185", 186 to "w342", 342 to "w342", 343 to "w500", 500 to "w500",
            501 to "w780", 780 to "w780", 781 to "w1280", 1280 to "w1280", 1281 to "w1280", 4000 to "w1280",
        )
        assertEquals(expected, expected.keys.associateWith { Artwork.tmdbSized(url, it).pathSegments[2] })
        assertEquals("https://image.tmdb.org/t/p/w342/abc.jpg", Artwork.tmdbSized("https://image.tmdb.org/t/p/w1280/abc.jpg".toHttpUrl(), 300).toString())
        assertEquals("https://image.tmdb.org/t/p/w780/abc.jpg?v=2", Artwork.tmdbSized("https://image.tmdb.org/t/p/h632/abc.jpg?v=2".toHttpUrl(), 600).toString())
        assertEquals(
            ArtworkTarget.Public("https://image.tmdb.org/t/p/w185/abc.jpg".toHttpUrl()),
            pipeline().target("https://image.tmdb.org/t/p/w500/abc.jpg", null, 120),
        )
    }

    @Test fun sizeBucketsLeaveEverythingElseUntouched() {
        val untouched = listOf(
            "https://image.tmdb.org/t/p/w500/abc.jpg" to 0,
            "https://image.tmdb.org/t/p/w500/abc.jpg" to -5,
            "https://image.tmdb.org/t/p/w500" to 300,
            "https://image.tmdb.org/t/p/w500/" to 300,
            "https://image.tmdb.org/t/p/w500/a/b.jpg" to 300,
            "https://image.tmdb.org/other/p/w500/abc.jpg" to 300,
            "https://image.tmdb.org/t/x/w500/abc.jpg" to 300,
            "http://image.tmdb.org/t/p/w500/abc.jpg" to 300,
            "https://image.tmdb.org:8443/t/p/w500/abc.jpg" to 300,
            "https://images.tmdb.org/t/p/w500/abc.jpg" to 300,
            "${origin.value}/t/p/w500/abc.jpg" to 300,
            "${origin.value}/art/w500/poster.jpg" to 300,
        )
        for ((text, width) in untouched) assertEquals(text, Artwork.tmdbSized(text.toHttpUrl(), width).toString())
        assertEquals(
            ArtworkTarget.Public("${origin.value}/t/p/w500/abc.jpg".toHttpUrl()),
            pipeline().target("/t/p/w500/abc.jpg", null, 120),
        )
        assertNull(pipeline().target("http://image.tmdb.org/t/p/w500/abc.jpg", null, 120))
        assertNull(pipeline().target("https://image.tmdb.org:8443/t/p/w500/abc.jpg", null, 120))
        assertNull(pipeline().target("https://user:pw@image.tmdb.org/t/p/w500/abc.jpg", null, 120))
    }

    @Test fun legacyLoaderStaysUncredentialedAndRefusesApiPaths() {
        val legacy = Artwork(origin, recording)
        assertNull(legacy.resolve("/api/artwork/t1/poster/$hash"))
        assertNull(legacy.resolve("/api/titles/t1"))
        assertNull(legacy.resolve("https://evil.example/poster.jpg"))
        assertNull(legacy.resolve("https://user@image.tmdb.org/t/p/w342/abc.jpg"))
        assertNull(legacy.resolve("https://:pass@image.tmdb.org/t/p/w342/abc.jpg"))
        assertNull(legacy.call("${origin.value}/api/artwork/t1/poster/$hash".toHttpUrl()))
        assertEquals("${origin.value}/art/poster.jpg", legacy.resolve("/art/poster.jpg").toString())
        assertEquals("https://image.tmdb.org/t/p/w342/abc.jpg", legacy.resolve("https://image.tmdb.org/t/p/w342/abc.jpg").toString())
        assertNotNull(Artwork.execute(legacy.call(legacy.resolve("/art/poster.jpg")!!)))
        assertUncredentialed(seen.single().headers)
    }
}
