package local.lantern.client.model

import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder

internal fun encodeQueryComponent(value: String): String =
    URLEncoder.encode(value, "UTF-8").replace("+", "%20")

internal fun JSONObject.strictStringList(key: String): List<String> {
    if (!has(key) || opt(key) == JSONObject.NULL) return emptyList()
    val array = opt(key) as? JSONArray ?: unreadable()
    return (0 until array.length()).map { array.opt(it) as? String ?: unreadable() }
}

private fun dedupeTitles(list: List<Title>): List<Title> {
    val seen = HashSet<String>()
    return list.filter { seen.add(it.id) }
}

data class Feed(
    val featured: Title?,
    val continuing: List<Title>,
    val nextUp: List<Title>,
    val ready: List<Title>,
    val recommended: List<Title>,
    val family: List<Title>,
    val recent: List<Title>,
    val watchLater: List<Title>?,
) {
    companion object {
        fun read(o: JSONObject): Feed {
            val featured = if (!o.has("featured") || o.opt("featured") == JSONObject.NULL) {
                null
            } else {
                o.objOrNull("featured")?.let(Title::read) ?: unreadable()
            }
            return Feed(
                featured,
                dedupeTitles(o.arr("continuing").mapObjects(Title::read)),
                dedupeTitles(o.arr("nextUp").mapObjects(Title::read)),
                dedupeTitles(o.arr("ready").mapObjects(Title::read)),
                dedupeTitles(o.arr("recommended").mapObjects(Title::read)),
                dedupeTitles(o.arr("family").mapObjects(Title::read)),
                dedupeTitles(o.arr("recent").mapObjects(Title::read)),
                if (o.has("watchLater")) dedupeTitles(o.arr("watchLater").mapObjects(Title::read)) else null,
            )
        }
    }
}

data class CatalogueCriteria(
    val q: String = "",
    val kind: String = KINDS_ALL,
    val available: Boolean = false,
    val genre: String = "",
    val sort: String = SORT_NEWEST,
    val year: Int? = null,
    val watched: String = WATCHED_ALL,
    val liked: Boolean = false,
    val sourceLibrary: String = "",
    val library: String = "",
) {
    fun secondaryFilterCount(): Int = listOf(
        genre.isNotBlank(),
        year != null,
        sourceLibrary.isNotBlank(),
        available,
        liked,
        watched != WATCHED_ALL,
    ).count { it }

    fun withoutSecondaryFilters(): CatalogueCriteria = copy(
        available = false,
        genre = "",
        year = null,
        watched = WATCHED_ALL,
        liked = false,
        sourceLibrary = "",
        sort = SORT_NEWEST,
    )

    fun queryPath(offset: Int, limit: Int): String {
        require(offset in 0..MAX_OFFSET) { "Choose a valid catalogue page." }
        require(limit in 1..MAX_LIMIT) { "Choose a valid catalogue page." }
        require(kind in KINDS) { "Choose valid catalogue filters." }
        require(sort in SORTS) { "Choose valid catalogue filters." }
        require(watched in WATCHED_STATES) { "Choose valid catalogue filters." }
        val params = buildList {
            q.trim().takeIf { it.isNotEmpty() }?.let { add("q" to it) }
            if (kind != KINDS_ALL) add("kind" to kind)
            if (available) add("available" to "true")
            genre.takeIf { it.isNotBlank() }?.let { add("genre" to it) }
            if (liked) add("liked" to "true")
            if (watched != WATCHED_ALL) add("watched" to watched)
            add("sort" to sort)
            year?.let { add("year" to it.toString()) }
            library.takeIf { it.isNotBlank() }?.let { add("library" to it) }
            sourceLibrary.takeIf { it.isNotBlank() }?.let { add("sourceLibrary" to it) }
            add("offset" to offset.toString())
            add("limit" to limit.toString())
        }
        return "catalogue/page?" + params.joinToString("&") { (key, value) -> "$key=${encodeQueryComponent(value)}" }
    }

    companion object {
        const val KINDS_ALL = "all"
        const val KIND_MOVIE = "movie"
        const val KIND_SERIES = "series"
        const val SORT_NEWEST = "newest"
        const val SORT_OLDEST = "oldest"
        const val SORT_NAME = "name"
        const val WATCHED_ALL = "all"
        const val WATCHED_UNWATCHED = "unwatched"
        const val WATCHED_PROGRESS = "progress"
        const val WATCHED_WATCHED = "watched"
        const val MAX_OFFSET = 1_000_000
        const val MAX_LIMIT = 60
        val KINDS = setOf(KINDS_ALL, KIND_MOVIE, KIND_SERIES)
        val SORTS = listOf(SORT_NEWEST, SORT_OLDEST, SORT_NAME)
        val WATCHED_STATES = listOf(WATCHED_ALL, WATCHED_UNWATCHED, WATCHED_PROGRESS, WATCHED_WATCHED)
    }
}

data class CatalogueCard(
    val id: String,
    val name: String,
    val kind: String,
    val year: Int,
    val genres: List<String>,
    val poster: String,
    val backdrop: String,
    val available: Boolean,
    val requested: Boolean,
    val reason: String?,
    val resumeProgress: Double?,
    val library: String?,
) {
    val isSeries get() = kind == "series"

    companion object {
        fun read(o: JSONObject): CatalogueCard {
            val kind = o.str("kind")
            if (kind != "movie" && kind != "series") unreadable()
            val resumeProgress = when {
                !o.has("resumeProgress") || o.opt("resumeProgress") == JSONObject.NULL -> null
                else -> o.numOrNull("resumeProgress") ?: unreadable()
            }
            return CatalogueCard(
                id = o.str("id"),
                name = o.str("name"),
                kind = kind,
                year = o.int("year"),
                genres = o.strictStringList("genres"),
                poster = o.optString("poster"),
                backdrop = o.optString("backdrop"),
                available = o.bool("available"),
                requested = o.boolOr("requested", false),
                reason = o.strOrNull("reason"),
                resumeProgress = resumeProgress,
                library = o.strOrNull("library")?.takeIf { it.isNotEmpty() },
            )
        }
    }
}

data class CataloguePage(
    val items: List<CatalogueCard>,
    val total: Int,
    val offset: Int,
    val limit: Int,
) {
    companion object {
        fun read(o: JSONObject): CataloguePage {
            val total = o.exactIntOrNull("total")?.takeIf { it >= 0 } ?: unreadable()
            val offset = o.exactIntOrNull("offset")?.takeIf { it in 0..CatalogueCriteria.MAX_OFFSET } ?: unreadable()
            val limit = o.exactIntOrNull("limit")?.takeIf { it in 1..CatalogueCriteria.MAX_LIMIT } ?: unreadable()
            return CataloguePage(o.arr("items").mapObjects(CatalogueCard::read), total, offset, limit)
        }
    }
}

data class CatalogueLibrary(val id: String, val name: String, val kind: String, val available: Boolean) {
    companion object {
        fun read(o: JSONObject) = CatalogueLibrary(
            o.str("id"), o.optString("name"), o.optString("kind"), o.boolOr("available", false),
        )
    }
}

data class CatalogueFacets(
    val genres: List<String>,
    val years: List<Int>,
    val libraries: List<CatalogueLibrary>,
) {
    companion object {
        fun read(o: JSONObject): CatalogueFacets {
            val yearArray = o.arr("years")
            val years = (0 until yearArray.length()).map { index ->
                (yearArray.opt(index) as? Number)?.toDouble()?.takeIf { it.isFinite() && it % 1.0 == 0.0 && it >= 0 && it <= 9999.0 }
                    ?.toInt() ?: unreadable()
            }
            return CatalogueFacets(
                o.strictStringList("genres"),
                years,
                o.arr("libraries").mapObjects(CatalogueLibrary::read),
            )
        }
    }
}

data class CatalogueRequest(val revision: Int, val offset: Int, val limit: Int)

sealed interface CatalogueOutcome {
    data class Accepted(val added: List<CatalogueCard>, val total: Int, val exhausted: Boolean) : CatalogueOutcome
    data class Stale(val revision: Int) : CatalogueOutcome
    data class Rejected(val reason: String) : CatalogueOutcome
}

class CataloguePager(val limit: Int = DEFAULT_LIMIT) {
    init {
        require(limit in 1..CatalogueCriteria.MAX_LIMIT) { "Choose a valid catalogue page." }
    }

    var revision = 0
        private set
    var loaded: List<CatalogueCard> = emptyList()
        private set
    var total = 0
        private set
    var exhausted = false
        private set
    private var nextOffset = 0
    private val seen = LinkedHashSet<String>()

    val nextOffsetValue: Int get() = nextOffset

    fun reset(): Int {
        revision += 1
        loaded = emptyList()
        total = 0
        exhausted = false
        nextOffset = 0
        seen.clear()
        return revision
    }

    fun nextRequest(): CatalogueRequest? {
        if (exhausted || nextOffset > CatalogueCriteria.MAX_OFFSET) return null
        return CatalogueRequest(revision, nextOffset, limit)
    }

    fun accept(request: CatalogueRequest, page: CataloguePage): CatalogueOutcome {
        if (request.revision != revision) return CatalogueOutcome.Stale(request.revision)
        if (request.limit != limit || request.limit !in 1..CatalogueCriteria.MAX_LIMIT) {
            return CatalogueOutcome.Rejected("Choose a valid catalogue page.")
        }
        if (request.offset !in 0..CatalogueCriteria.MAX_OFFSET) return CatalogueOutcome.Rejected("Choose a valid catalogue page.")
        if (request.offset != nextOffset) return CatalogueOutcome.Rejected("This catalogue page is out of order.")
        if (page.offset != request.offset || page.limit != request.limit) {
            return CatalogueOutcome.Rejected("Lantern sent a catalogue page that did not match this request.")
        }
        if (page.items.size > page.limit) return CatalogueOutcome.Rejected("Lantern sent a catalogue page larger than its limit.")
        val rawCount = page.items.size
        val fresh = page.items.filter { seen.add(it.id) }
        loaded = loaded + fresh
        total = page.total
        nextOffset = request.offset + rawCount
        exhausted = rawCount == 0 || nextOffset >= page.total || nextOffset > CatalogueCriteria.MAX_OFFSET ||
            (rawCount < page.limit && nextOffset >= page.total)
        return CatalogueOutcome.Accepted(fresh, total, exhausted)
    }

    companion object {
        const val DEFAULT_LIMIT = 48
    }
}
