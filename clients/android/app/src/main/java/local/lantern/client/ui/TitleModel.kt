package local.lantern.client.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import local.lantern.client.model.MediaVersionList
import local.lantern.client.model.SeasonPresentation
import local.lantern.client.model.Title

internal const val FILM_VERSIONS = ""

internal fun seriesSeasons(title: Title): List<Int> =
    (title.seasons.map { it.number } + title.episodes.map { it.season }).distinct().sortedWith(compareBy({ it == 0 }, { it }))

internal class TitleModel(
    private val launch: (suspend () -> Unit) -> Unit,
    private val live: () -> Boolean,
    private val readTitle: suspend () -> Title,
    private val readVersions: suspend (String?) -> MediaVersionList,
    private val readSeason: suspend (Int) -> SeasonPresentation,
    private val writeWatchLater: suspend (Boolean) -> Unit,
    private val writeWatched: suspend (Boolean, String?, List<String>?) -> Unit,
    private val say: (String) -> Unit,
    private val describe: (Throwable) -> String,
    private val conflict: (Throwable) -> Boolean,
    private val rememberedSeason: (Title) -> Int?,
    private val saveSeason: (Title, Int) -> Unit,
    private val invalidate: () -> Unit,
    initialSeason: Int? = null,
) {
    var title by mutableStateOf<LoadState<Title>>(LoadState.Loading)
        private set
    var versions by mutableStateOf<Map<String, LoadState<MediaVersionList>>>(emptyMap())
        private set
    var season by mutableStateOf<LoadState<SeasonPresentation>?>(null)
        private set
    var selectedSeason by mutableStateOf(initialSeason)
        private set
    var pending by mutableStateOf<String?>(null)
        private set
    var seriesReviewStale by mutableStateOf(false)
        private set

    private val tickets = HashMap<String, Int>()
    private val inFlight = HashSet<String>()
    private val dropped = HashSet<String>()
    private var epoch = 0
    private var writing = false

    private val ready: Title? get() = (title as? LoadState.Ready<Title>)?.value

    fun canPlay(key: String): Boolean = pending == null && versions[key] is LoadState.Ready

    fun start() = launch { loadTitle(loud = true) }

    fun refresh() = launch { loadTitle(loud = false) }

    fun refreshSeason() {
        val number = selectedSeason ?: return
        launch { loadSeason(number) }
    }

    fun selectSeason(number: Int) {
        if (number == selectedSeason) return
        selectedSeason = number
        ready?.let { saveSeason(it, number) }
        launch { loadSeason(number) }
    }

    fun openVersions(key: String, fresh: Boolean) {
        val known = versions[key]
        if (!fresh && (known is LoadState.Ready || known is LoadState.Loading)) return
        launch { loadVersions(key) }
    }

    fun closeVersions(key: String) {
        if (key == FILM_VERSIONS) return
        val resource = versionsResource(key)
        tickets[resource] = (tickets[resource] ?: 0) + 1
        inFlight -= resource
        dropped -= resource
        versions = versions - key
    }

    fun toggleWatchLater() {
        val current = ready ?: return
        val target = !current.inList
        mutate(
            token = "watch-later",
            optimistic = { update { it.copy(inList = target) } },
            revert = { update { it.copy(inList = !target) } },
            write = { writeWatchLater(target) },
            done = if (target) "Saved to Watch later." else "Removed from Watch later.",
            watched = false,
        )
    }

    fun markFilm() {
        val current = ready ?: return
        val target = !current.completed
        mutate(
            token = "watched:${current.id}",
            optimistic = { update { it.copy(completed = target) } },
            revert = { update { it.copy(completed = !target) } },
            write = { writeWatched(target, null, null) },
            done = if (target) "Marked watched." else "Marked unwatched.",
            watched = true,
        )
    }

    fun markSeries(watched: Boolean, episodeIds: List<String>) {
        val current = ready ?: return
        if (seriesReviewStale) return
        mutate(
            token = "watched-series:${current.id}",
            optimistic = {},
            revert = {},
            write = { writeWatched(watched, null, episodeIds) },
            done = if (watched) "Marked series watched." else "Marked series unwatched.",
            watched = true,
        )
    }

    fun markEpisode(episodeId: String) {
        val episode = ready?.episodes?.firstOrNull { it.id == episodeId } ?: return
        val target = !episode.completed
        fun flag(value: Boolean) = update { current ->
            current.copy(episodes = current.episodes.map { if (it.id == episodeId) it.copy(completed = value) else it })
        }
        mutate(
            token = "watched-episode:$episodeId",
            optimistic = { flag(target) },
            revert = { flag(!target) },
            write = { writeWatched(target, episodeId, null) },
            done = if (target) "Marked episode watched." else "Marked episode unwatched.",
            watched = true,
        )
    }

    fun reloadForReview() {
        if (pending != null || !live()) return
        pending = "refresh"
        launch {
            try {
                reconcile(watchedResources())
            } finally {
                if (live()) pending = null
            }
        }
    }

    private fun update(transform: (Title) -> Title) {
        val current = ready ?: return
        title = LoadState.Ready(transform(current))
    }

    private fun mutate(
        token: String,
        optimistic: () -> Unit,
        revert: () -> Unit,
        write: suspend () -> Unit,
        done: String,
        watched: Boolean,
    ) {
        if (pending != null || !live()) return
        pending = token
        epoch += 1
        writing = true
        optimistic()
        launch {
            var reload = emptySet<String>()
            try {
                write()
                writing = false
                epoch += 1
                if (!live()) return@launch
                say(done)
                invalidate()
                if (watched) reload = watchedResources()
            } catch (e: CancellationException) {
                writing = false
                throw e
            } catch (e: Exception) {
                writing = false
                epoch += 1
                if (!live()) return@launch
                revert()
                say(describe(e))
                if (watched && conflict(e)) {
                    seriesReviewStale = ready?.isSeries == true
                    invalidate()
                    reload = watchedResources()
                }
            }
            try {
                reconcile(reload)
            } finally {
                if (live()) pending = null
            }
        }
    }

    private fun watchedResources(): Set<String> = buildSet {
        add(TITLE)
        if (ready?.isSeries == true) {
            if (selectedSeason != null) add(SEASON)
        } else {
            add(versionsResource(FILM_VERSIONS))
        }
        versions.keys.forEach { add(versionsResource(it)) }
    }

    private suspend fun reconcile(requested: Set<String>) {
        val all = requested + dropped + inFlight
        dropped.clear()
        for (resource in all) {
            if (resource.startsWith(VERSIONS)) versions = versions + (resource.removePrefix(VERSIONS) to LoadState.Loading)
        }
        coroutineScope {
            for (resource in all) launch { reload(resource) }
        }
    }

    private suspend fun reload(resource: String) {
        when {
            resource == TITLE -> loadTitle(loud = ready == null)
            resource == SEASON -> selectedSeason?.let { loadSeason(it) }
            else -> loadVersions(resource.removePrefix(VERSIONS))
        }
    }

    private suspend fun <T> read(resource: String, fetch: suspend () -> T, apply: (Result<T>) -> Unit) {
        val ticket = (tickets[resource] ?: 0) + 1
        tickets[resource] = ticket
        val started = epoch
        val startedDuringWrite = writing
        inFlight += resource
        val result = try {
            Result.success(fetch())
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Result.failure(e)
        }
        if (tickets[resource] != ticket) return
        inFlight -= resource
        if (!live()) return
        if (startedDuringWrite || writing || started != epoch) {
            dropped += resource
            return
        }
        apply(result)
    }

    private suspend fun loadTitle(loud: Boolean) {
        if (loud) title = LoadState.Loading
        read(TITLE, readTitle) { result ->
            val loaded = result.getOrElse { error ->
                if (loud) title = LoadState.Failed(describe(error)) else say(describe(error))
                return@read
            }
            title = LoadState.Ready(loaded)
            seriesReviewStale = false
            if (loaded.isSeries) adoptSeason(loaded) else openVersions(FILM_VERSIONS, fresh = false)
        }
    }

    private fun adoptSeason(loaded: Title) {
        val available = seriesSeasons(loaded)
        val remembered = rememberedSeason(loaded)
        val current = selectedSeason
        val next = when {
            remembered != null && remembered in available -> remembered
            current != null && current in available -> current
            loaded.playSeason != null && loaded.playSeason in available -> loaded.playSeason
            else -> available.firstOrNull { it != 0 } ?: available.firstOrNull()
        } ?: return
        saveSeason(loaded, next)
        val unloaded = season == null
        if (next != current) selectedSeason = next
        if (next != current || unloaded) launch { loadSeason(next) }
    }

    private suspend fun loadSeason(number: Int) {
        season = LoadState.Loading
        read(SEASON, { readSeason(number) }) { result ->
            if (selectedSeason != number) return@read
            season = result.fold({ LoadState.Ready(it) }, { LoadState.Failed(describe(it)) })
        }
    }

    private suspend fun loadVersions(key: String) {
        versions = versions + (key to LoadState.Loading)
        read(versionsResource(key), { readVersions(key.ifEmpty { null }) }) { result ->
            versions = versions + (key to result.fold({ LoadState.Ready(it) }, { LoadState.Failed(describe(it)) }))
        }
    }

    private companion object {
        const val TITLE = "title"
        const val SEASON = "season"
        const val VERSIONS = "versions:"

        fun versionsResource(key: String) = VERSIONS + key
    }
}
