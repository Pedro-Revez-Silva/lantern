package local.lantern.client.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import local.lantern.client.model.Feed
import local.lantern.client.model.Title

internal fun Feed.mapTitles(transform: (Title) -> Title): Feed = copy(
    featured = featured?.let(transform),
    continuing = continuing.map(transform),
    nextUp = nextUp.map(transform),
    ready = ready.map(transform),
    recommended = recommended.map(transform),
    family = family.map(transform),
    recent = recent.map(transform),
    watchLater = watchLater?.map(transform),
)

internal suspend fun <T> fetchCurrent(revision: () -> Int, fetch: suspend () -> T): T {
    while (true) {
        val ticket = revision()
        val value = try {
            fetch()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (revision() == ticket) throw e
            continue
        }
        if (revision() == ticket) return value
    }
}

internal data class HomeShelves(
    val feed: Feed,
    val fallback: List<Title>? = null,
    val detached: Map<String, Title> = emptyMap(),
) {
    val watchLater: List<Title> get() = feed.watchLater ?: fallback.orEmpty()

    private fun railed(id: String): Title? =
        feed.featured?.takeIf { it.id == id }
            ?: sequenceOf(feed.continuing, feed.nextUp, feed.ready, feed.recommended, feed.family, feed.recent)
                .flatten().firstOrNull { it.id == id }

    fun find(id: String): Title? = railed(id) ?: watchLater.firstOrNull { it.id == id } ?: detached[id]

    fun saved(title: Title, saved: Boolean): HomeShelves {
        val flagged = feed.mapTitles { if (it.id == title.id) it.copy(inList = saved) else it }
        fun List<Title>.reconciled(): List<Title> = when {
            !saved -> filterNot { it.id == title.id }
            any { it.id == title.id } -> map { if (it.id == title.id) it.copy(inList = true) else it }
            else -> listOf(title.copy(inList = true)) + this
        }
        val next = copy(feed = flagged.copy(watchLater = flagged.watchLater?.reconciled()), fallback = fallback?.reconciled())
        val orphaned = !saved && next.railed(title.id) == null
        return next.copy(
            detached = if (orphaned) detached + (title.id to title.copy(inList = false)) else detached - title.id,
        )
    }

    fun withFallback(list: List<Title>): HomeShelves = copy(fallback = list)
}

internal class HomeModel(
    private val launch: (suspend () -> Unit) -> Unit,
    private val live: () -> Boolean,
    private val feed: suspend () -> Feed,
    private val savedList: suspend () -> List<Title>,
    private val setWatchLater: suspend (String, Boolean) -> Unit,
    private val say: (String) -> Unit,
    private val describe: (Throwable) -> String,
) {
    var state by mutableStateOf<LoadState<HomeShelves>>(LoadState.Loading)
        private set
    var savingId by mutableStateOf<String?>(null)
        private set

    private var revision = 0
    private var loads = 0

    val shelves: HomeShelves? get() = (state as? LoadState.Ready<HomeShelves>)?.value

    fun find(id: String?): Title? = id?.let { shelves?.find(it) }

    fun load() {
        loads += 1
        val load = loads
        state = LoadState.Loading
        launch {
            try {
                val loaded = fetchCurrent({ revision }, feed)
                if (!live() || load != loads) return@launch
                state = LoadState.Ready(HomeShelves(loaded))
                if (loaded.watchLater != null) return@launch
                val saved = try {
                    fetchCurrent({ revision }, savedList)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    emptyList()
                }
                if (!live() || load != loads) return@launch
                shelves?.let { state = LoadState.Ready(it.withFallback(saved)) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (live() && load == loads) state = LoadState.Failed(describe(e))
            }
        }
    }

    fun toggleWatchLater(id: String) {
        if (savingId != null || !live()) return
        val title = find(id) ?: return
        val target = !title.inList
        savingId = id
        revision += 1
        launch {
            try {
                setWatchLater(id, target)
                revision += 1
                if (!live()) return@launch
                shelves?.let { state = LoadState.Ready(it.saved(title, target)) }
                say(if (target) "Saved to Watch later." else "Removed from Watch later.")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                revision += 1
                if (live()) say(describe(e))
            } finally {
                if (live()) savingId = null
            }
        }
    }
}
