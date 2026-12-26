package local.lantern.client.ui

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import local.lantern.client.model.MediaVersionList
import local.lantern.client.model.SeasonPresentation
import local.lantern.client.model.Title
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class Conflict : RuntimeException("This series changed. Review it again.")

private fun filmTitle(name: String = "Film", saved: Boolean = false, completed: Boolean = false): Title = Title.read(
    JSONObject()
        .put("id", "t").put("name", name).put("kind", "movie").put("year", 2020)
        .put("available", true).put("fileId", "file-t").put("inList", saved).put("completed", completed),
)

private fun seriesTitle(name: String = "Saga", watched: Set<String> = emptySet()): Title = Title.read(
    JSONObject()
        .put("id", "t").put("name", name).put("kind", "series").put("year", 2021).put("available", true)
        .put("playEpisodeId", "e1")
        .put(
            "seasons",
            JSONArray()
                .put(JSONObject().put("number", 1).put("name", "Season 1").put("episodeCount", 2).put("loaded", true))
                .put(JSONObject().put("number", 2).put("name", "Season 2").put("episodeCount", 1).put("loaded", true)),
        )
        .put(
            "episodes",
            JSONArray().apply {
                for ((id, season, number) in listOf(Triple("e1", 1, 1), Triple("e2", 1, 2), Triple("e3", 2, 1))) {
                    put(
                        JSONObject().put("id", id).put("name", "Episode $id").put("season", season).put("number", number)
                            .put("fileId", "file-$id").put("completed", id in watched),
                    )
                }
            },
        ),
)

private fun versionList(item: String, resumeAt: Double, extra: Boolean = false): MediaVersionList = MediaVersionList.read(
    JSONObject().put("titleId", "t").put("itemId", item)
        .put(
            "versions",
            JSONArray().apply {
                put(
                    JSONObject().put("fileId", "file-$item").put("displayName", "Main").put("isDefault", true)
                        .put(
                            "resume",
                            JSONObject().put("position", resumeAt).put("duration", 3600.0)
                                .put("basis", if (resumeAt > 0.0) "version" else "none"),
                        ),
                )
                if (extra) put(JSONObject().put("fileId", "alt-$item").put("displayName", "Alternate"))
            },
        ),
)

private class TitleBench(seasonMemory: Int? = null) {
    var live = true
    val titles = ArrayList<CompletableDeferred<Title>>()
    val versionReads = ArrayList<Pair<String?, CompletableDeferred<MediaVersionList>>>()
    val seasonReads = ArrayList<Pair<Int, CompletableDeferred<SeasonPresentation>>>()
    val watchLaterWrites = ArrayList<Pair<Boolean, CompletableDeferred<Unit>>>()
    val watchedWrites = ArrayList<Pair<Triple<Boolean, String?, List<String>?>, CompletableDeferred<Unit>>>()
    val notices = ArrayList<String>()
    var invalidations = 0
    private var remembered = seasonMemory
    private val scope = CoroutineScope(Dispatchers.Unconfined + SupervisorJob())

    val model = TitleModel(
        launch = { block -> scope.launch { block() } },
        live = { live },
        readTitle = { CompletableDeferred<Title>().also { titles += it }.await() },
        readVersions = { episode -> CompletableDeferred<MediaVersionList>().also { versionReads += episode to it }.await() },
        readSeason = { number -> CompletableDeferred<SeasonPresentation>().also { seasonReads += number to it }.await() },
        writeWatchLater = { saved -> CompletableDeferred<Unit>().also { watchLaterWrites += saved to it }.await() },
        writeWatched = { watched, episode, reviewed ->
            CompletableDeferred<Unit>().also { watchedWrites += Triple(watched, episode, reviewed) to it }.await()
        },
        say = { notices += it },
        describe = { it.message.orEmpty() },
        conflict = { it is Conflict },
        rememberedSeason = { remembered },
        saveSeason = { _, number -> remembered = number },
        invalidate = { invalidations += 1 },
    )

    val shown: Title get() = (model.title as LoadState.Ready<Title>).value

    fun film(title: Title = filmTitle(), resumeAt: Double = 0.0): TitleBench {
        model.start()
        titles.last().complete(title)
        versionReads.last().second.complete(versionList("t", resumeAt))
        return this
    }

    fun series(title: Title = seriesTitle()): TitleBench {
        model.start()
        titles.last().complete(title)
        seasonReads.last().second.complete(SeasonPresentation("ready", emptyList()))
        return this
    }

    fun resume(key: String): Double =
        (model.versions[key] as LoadState.Ready<MediaVersionList>).value.preferred()!!.resumePoint()
}

class TitleModelTest {
    @Test
    fun aFilmLoadsItsTitleThenItsVersions() {
        val bench = TitleBench().film(resumeAt = 120.0)
        assertEquals("Film", bench.shown.name)
        assertEquals(listOf<String?>(null), bench.versionReads.map { it.first })
        assertTrue(bench.model.canPlay(FILM_VERSIONS))
        assertEquals(120.0, bench.resume(FILM_VERSIONS), 0.0)
        assertNull(bench.model.pending)
    }

    @Test
    fun outOfOrderTitleReadsKeepTheNewestAndIgnoreTheOlderError() {
        val bench = TitleBench().film()
        bench.model.refresh()
        bench.model.refresh()
        val older = bench.titles[1]
        val newer = bench.titles[2]
        newer.complete(filmTitle("Newer"))
        older.complete(filmTitle("Older"))
        assertEquals("Newer", bench.shown.name)
        bench.model.refresh()
        bench.model.refresh()
        bench.titles[4].complete(filmTitle("Newest"))
        bench.titles[3].completeExceptionally(IllegalStateException("old failure"))
        assertEquals("Newest", bench.shown.name)
        assertTrue(bench.notices.isEmpty())
    }

    @Test
    fun outOfOrderSeasonReadsCannotConfuseAReturnToTheFirstSeason() {
        val bench = TitleBench()
        bench.model.start()
        bench.titles.last().complete(seriesTitle())
        assertEquals(1, bench.model.selectedSeason)
        bench.model.selectSeason(2)
        bench.model.selectSeason(1)
        assertEquals(listOf(1, 2, 1), bench.seasonReads.map { it.first })
        val fresh = SeasonPresentation("ready", emptyList())
        val stale = SeasonPresentation("unavailable", emptyList())
        bench.seasonReads[2].second.complete(fresh)
        bench.seasonReads[0].second.complete(stale)
        bench.seasonReads[1].second.completeExceptionally(IllegalStateException("season two failed"))
        assertEquals(LoadState.Ready(fresh), bench.model.season)
        assertEquals(1, bench.model.selectedSeason)
    }

    @Test
    fun aBookmarkDuringTheWatchedRefreshWaitsForTheOlderTitleSnapshot() {
        val bench = TitleBench().film()
        bench.model.markFilm()
        assertTrue(bench.shown.completed)
        bench.watchedWrites.single().second.complete(Unit)
        assertEquals("watched:t", bench.model.pending)
        assertEquals(2, bench.titles.size)
        assertEquals(2, bench.versionReads.size)
        bench.model.toggleWatchLater()
        assertTrue(bench.watchLaterWrites.isEmpty())
        assertFalse(bench.shown.inList)
        bench.titles[1].complete(filmTitle(completed = true))
        assertEquals("watched:t", bench.model.pending)
        bench.versionReads[1].second.complete(versionList("t", 0.0))
        assertNull(bench.model.pending)
        bench.model.toggleWatchLater()
        assertTrue(bench.shown.inList)
        bench.watchLaterWrites.single().second.complete(Unit)
        assertTrue(bench.shown.inList)
        assertTrue(bench.shown.completed)
        assertNull(bench.model.pending)
        assertEquals(2, bench.titles.size)
    }

    @Test
    fun aTitleReadThatOverlapsABookmarkIsDroppedAndReadAgain() {
        val bench = TitleBench().film()
        bench.model.refresh()
        val overlapping = bench.titles.last()
        bench.model.toggleWatchLater()
        bench.watchLaterWrites.single().second.complete(Unit)
        assertEquals(3, bench.titles.size)
        assertEquals("watch-later", bench.model.pending)
        overlapping.complete(filmTitle("Older", saved = false))
        assertTrue(bench.shown.inList)
        assertEquals("Film", bench.shown.name)
        bench.titles.last().complete(filmTitle("Current", saved = true))
        assertEquals("Current", bench.shown.name)
        assertTrue(bench.shown.inList)
        assertNull(bench.model.pending)
    }

    @Test
    fun aTitleReadThatReturnsWhileTheWriteIsStillInFlightIsNotApplied() {
        val bench = TitleBench().film()
        bench.model.refresh()
        bench.model.toggleWatchLater()
        bench.titles[1].complete(filmTitle("Mid-write", saved = false))
        assertTrue(bench.shown.inList)
        assertEquals("Film", bench.shown.name)
        bench.watchLaterWrites.single().second.complete(Unit)
        assertEquals(3, bench.titles.size)
        bench.titles[2].complete(filmTitle("Settled", saved = true))
        assertEquals("Settled", bench.shown.name)
        assertNull(bench.model.pending)
    }

    @Test
    fun oppositeWatchedWritesAreSerializedThroughTheirRefreshes() {
        val bench = TitleBench().film(resumeAt = 300.0)
        bench.model.markFilm()
        bench.watchedWrites[0].second.complete(Unit)
        bench.model.markFilm()
        assertEquals(1, bench.watchedWrites.size)
        bench.versionReads[1].second.complete(versionList("t", 0.0))
        bench.titles[1].complete(filmTitle(completed = true))
        assertNull(bench.model.pending)
        bench.model.markFilm()
        assertEquals(listOf(true, false), bench.watchedWrites.map { it.first.first })
        bench.watchedWrites[1].second.complete(Unit)
        bench.titles[2].complete(filmTitle(completed = false))
        bench.versionReads[2].second.complete(versionList("t", 0.0))
        assertFalse(bench.shown.completed)
        assertEquals(listOf("Marked watched.", "Marked unwatched."), bench.notices)
        assertEquals(2, bench.invalidations)
    }

    @Test
    fun aPlainWriteFailureRevertsAndReloadsNothing() {
        val bench = TitleBench().film()
        bench.model.markFilm()
        bench.watchedWrites.single().second.completeExceptionally(IllegalStateException("Cannot reach Lantern."))
        assertFalse(bench.shown.completed)
        assertEquals(listOf("Cannot reach Lantern."), bench.notices)
        assertNull(bench.model.pending)
        assertEquals(1, bench.titles.size)
        assertEquals(1, bench.versionReads.size)
        assertTrue(bench.model.canPlay(FILM_VERSIONS))
    }

    @Test
    fun aFailedRefreshAfterASeriesConflictKeepsConfirmationOffUntilAReloadSucceeds() {
        val bench = TitleBench().series()
        val ids = listOf("e1", "e2", "e3")
        bench.model.markSeries(true, ids)
        bench.watchedWrites.single().second.completeExceptionally(Conflict())
        assertTrue(bench.model.seriesReviewStale)
        assertEquals("watched-series:t", bench.model.pending)
        bench.titles[1].completeExceptionally(IllegalStateException("Cannot reach Lantern."))
        bench.seasonReads[1].second.complete(SeasonPresentation("ready", emptyList()))
        assertNull(bench.model.pending)
        assertTrue(bench.model.seriesReviewStale)
        bench.model.markSeries(true, ids)
        assertEquals(1, bench.watchedWrites.size)
        bench.model.reloadForReview()
        assertEquals("refresh", bench.model.pending)
        bench.model.markSeries(true, ids)
        assertEquals(1, bench.watchedWrites.size)
        bench.titles[2].complete(seriesTitle("Saga reloaded"))
        bench.seasonReads[2].second.complete(SeasonPresentation("ready", emptyList()))
        assertFalse(bench.model.seriesReviewStale)
        assertNull(bench.model.pending)
        bench.model.markSeries(true, ids)
        assertEquals(2, bench.watchedWrites.size)
        assertEquals(Triple(true, null, ids), bench.watchedWrites[1].first)
    }

    @Test
    fun aSuccessfulReloadAfterASeriesConflictAllowsARenewedConfirmation() {
        val bench = TitleBench().series()
        bench.model.markSeries(false, listOf("e1", "e2", "e3"))
        bench.watchedWrites.single().second.completeExceptionally(Conflict())
        assertTrue(bench.model.seriesReviewStale)
        bench.titles[1].complete(seriesTitle("Saga", watched = setOf("e1")))
        assertFalse(bench.model.seriesReviewStale)
        bench.seasonReads[1].second.complete(SeasonPresentation("ready", emptyList()))
        assertNull(bench.model.pending)
        assertEquals(listOf("This series changed. Review it again."), bench.notices)
    }

    @Test
    fun markingAnEpisodeWatchedWithItsSheetOpenReplacesTheObsoleteResumePoint() {
        val bench = TitleBench().series()
        bench.model.openVersions("e1", fresh = true)
        bench.versionReads.single().second.complete(versionList("e1", 600.0, extra = true))
        assertEquals(600.0, bench.resume("e1"), 0.0)
        assertTrue(bench.model.canPlay("e1"))
        bench.model.markEpisode("e1")
        assertFalse(bench.model.canPlay("e1"))
        assertTrue(bench.shown.episodes.first { it.id == "e1" }.completed)
        bench.watchedWrites.single().second.complete(Unit)
        assertEquals(Triple(true, "e1", null), bench.watchedWrites.single().first)
        assertTrue(bench.model.versions["e1"] is LoadState.Loading)
        assertFalse(bench.model.canPlay("e1"))
        assertEquals(listOf<String?>("e1", "e1"), bench.versionReads.map { it.first })
        bench.versionReads[1].second.complete(versionList("e1", 0.0, extra = true))
        assertFalse(bench.model.canPlay("e1"))
        bench.titles[1].complete(seriesTitle(watched = setOf("e1")))
        bench.seasonReads[1].second.complete(SeasonPresentation("ready", emptyList()))
        assertTrue(bench.model.canPlay("e1"))
        assertEquals(0.0, bench.resume("e1"), 0.0)
    }

    @Test
    fun markingAnEpisodeUnwatchedWithItsSheetOpenReloadsItsVersionsToo() {
        val bench = TitleBench().series(seriesTitle(watched = setOf("e1")))
        bench.model.openVersions("e1", fresh = true)
        bench.versionReads.single().second.complete(versionList("e1", 0.0))
        bench.model.markEpisode("e1")
        bench.watchedWrites.single().second.complete(Unit)
        assertEquals(Triple(false, "e1", null), bench.watchedWrites.single().first)
        assertTrue(bench.model.versions["e1"] is LoadState.Loading)
        bench.versionReads[1].second.complete(versionList("e1", 0.0))
        bench.titles[1].complete(seriesTitle())
        bench.seasonReads[1].second.complete(SeasonPresentation("ready", emptyList()))
        assertTrue(bench.model.canPlay("e1"))
        assertFalse(bench.shown.episodes.first { it.id == "e1" }.completed)
    }

    @Test
    fun anEpisodeConflictAlsoInvalidatesTheOpenSheet() {
        val bench = TitleBench().series()
        bench.model.openVersions("e1", fresh = true)
        bench.versionReads.single().second.complete(versionList("e1", 600.0))
        bench.model.markEpisode("e1")
        bench.watchedWrites.single().second.completeExceptionally(Conflict())
        assertFalse(bench.shown.episodes.first { it.id == "e1" }.completed)
        assertTrue(bench.model.versions["e1"] is LoadState.Loading)
        assertFalse(bench.model.canPlay("e1"))
        assertEquals(2, bench.versionReads.size)
        bench.versionReads[1].second.complete(versionList("e1", 0.0))
        bench.titles[1].complete(seriesTitle(watched = setOf("e1")))
        bench.seasonReads[1].second.complete(SeasonPresentation("ready", emptyList()))
        assertTrue(bench.model.canPlay("e1"))
        assertEquals(0.0, bench.resume("e1"), 0.0)
    }

    @Test
    fun aDelayedVersionResponseFromBeforeTheWriteNeverReplacesTheFreshOne() {
        val bench = TitleBench().series()
        bench.model.openVersions("e1", fresh = true)
        val delayed = bench.versionReads.single().second
        bench.model.markEpisode("e1")
        bench.watchedWrites.single().second.complete(Unit)
        assertEquals(2, bench.versionReads.size)
        bench.versionReads[1].second.complete(versionList("e1", 0.0))
        bench.titles[1].complete(seriesTitle(watched = setOf("e1")))
        bench.seasonReads[1].second.complete(SeasonPresentation("ready", emptyList()))
        delayed.complete(versionList("e1", 600.0))
        assertEquals(0.0, bench.resume("e1"), 0.0)
        assertTrue(bench.model.canPlay("e1"))
    }

    @Test
    fun aVersionResponseThatLandsMidWriteIsDiscardedAndRequestedAgain() {
        val bench = TitleBench().series()
        bench.model.openVersions("e1", fresh = true)
        bench.model.markEpisode("e1")
        bench.versionReads[0].second.complete(versionList("e1", 600.0))
        assertTrue(bench.model.versions["e1"] is LoadState.Loading)
        assertFalse(bench.model.canPlay("e1"))
        bench.watchedWrites.single().second.complete(Unit)
        assertEquals(2, bench.versionReads.size)
        bench.versionReads[1].second.complete(versionList("e1", 0.0))
        bench.titles[1].complete(seriesTitle(watched = setOf("e1")))
        bench.seasonReads[1].second.complete(SeasonPresentation("ready", emptyList()))
        assertEquals(0.0, bench.resume("e1"), 0.0)
    }

    @Test
    fun everyVersionRowStaysGatedFromTheTapUntilCurrentDataArrives() {
        val bench = TitleBench().series()
        bench.model.openVersions("e1", fresh = true)
        bench.versionReads.single().second.complete(versionList("e1", 600.0, extra = true))
        val gate = ArrayList<Boolean>()
        gate += bench.model.canPlay("e1")
        bench.model.markEpisode("e1")
        gate += bench.model.canPlay("e1")
        bench.watchedWrites.single().second.complete(Unit)
        gate += bench.model.canPlay("e1")
        bench.titles[1].complete(seriesTitle(watched = setOf("e1")))
        gate += bench.model.canPlay("e1")
        bench.seasonReads[1].second.complete(SeasonPresentation("ready", emptyList()))
        gate += bench.model.canPlay("e1")
        bench.versionReads[1].second.complete(versionList("e1", 0.0, extra = true))
        gate += bench.model.canPlay("e1")
        assertEquals(listOf(true, false, false, false, false, true), gate)
    }

    @Test
    fun aSeriesWideWriteReloadsTheOpenEpisodeSheet() {
        val bench = TitleBench().series()
        bench.model.openVersions("e2", fresh = true)
        bench.versionReads.single().second.complete(versionList("e2", 900.0))
        bench.model.markSeries(true, listOf("e1", "e2", "e3"))
        bench.watchedWrites.single().second.complete(Unit)
        assertTrue(bench.model.versions["e2"] is LoadState.Loading)
        assertEquals(listOf<String?>("e2", "e2"), bench.versionReads.map { it.first })
    }

    @Test
    fun closingTheSheetForgetsItsVersionsAndIgnoresALateAnswer() {
        val bench = TitleBench().series()
        bench.model.openVersions("e1", fresh = true)
        bench.model.closeVersions("e1")
        bench.versionReads.single().second.complete(versionList("e1", 600.0))
        assertNull(bench.model.versions["e1"])
        assertFalse(bench.model.canPlay("e1"))
        bench.model.markEpisode("e1")
        bench.watchedWrites.single().second.complete(Unit)
        assertEquals(1, bench.versionReads.size)
    }

    @Test
    fun aLeftPageAppliesNothing() {
        val bench = TitleBench().film()
        bench.model.markFilm()
        bench.live = false
        bench.watchedWrites.single().second.complete(Unit)
        assertTrue(bench.notices.isEmpty())
        assertEquals(1, bench.titles.size)
        bench.model.toggleWatchLater()
        assertTrue(bench.watchLaterWrites.isEmpty())
    }

    @Test
    fun aRetryWhollyInsideABookmarkWriteDoesNotUndoTheSavedBookmark() {
        val bench = TitleBench().series()
        assertFalse(bench.shown.inList)
        bench.model.toggleWatchLater()
        assertTrue(bench.shown.inList)
        bench.model.refresh()
        bench.model.refreshSeason()
        bench.titles[1].complete(seriesTitle("Stale").copy(inList = false))
        bench.seasonReads[1].second.complete(SeasonPresentation("ready", emptyList()))
        assertTrue(bench.shown.inList)
        assertEquals("Saga", bench.shown.name)
        bench.watchLaterWrites.single().second.complete(Unit)
        assertEquals(3, bench.titles.size)
        assertEquals(3, bench.seasonReads.size)
        assertEquals("watch-later", bench.model.pending)
        bench.titles[2].complete(seriesTitle("Reconciled").copy(inList = true))
        bench.seasonReads[2].second.complete(SeasonPresentation("ready", emptyList()))
        assertTrue(bench.shown.inList)
        assertEquals("Reconciled", bench.shown.name)
        assertNull(bench.model.pending)
        bench.model.toggleWatchLater()
        assertEquals(listOf(true, false), bench.watchLaterWrites.map { it.first })
    }

    @Test
    fun aStaleRetryFailureWhollyInsideABookmarkWriteIsDroppedAndReconciled() {
        val bench = TitleBench().series()
        bench.model.toggleWatchLater()
        bench.model.refresh()
        bench.model.refreshSeason()
        bench.titles[1].completeExceptionally(IllegalStateException("Stale timeout"))
        bench.seasonReads[1].second.completeExceptionally(IllegalStateException("Stale season timeout"))
        assertTrue(bench.notices.isEmpty())
        assertTrue(bench.shown.inList)
        bench.watchLaterWrites.single().second.complete(Unit)
        assertEquals(listOf("Saved to Watch later."), bench.notices)
        assertEquals(3, bench.titles.size)
        assertEquals(3, bench.seasonReads.size)
        bench.titles[2].complete(seriesTitle("Recovered").copy(inList = true))
        bench.seasonReads[2].second.complete(SeasonPresentation("ready", emptyList()))
        assertTrue(bench.shown.inList)
        assertEquals("Recovered", bench.shown.name)
        assertNull(bench.model.pending)
    }

    @Test
    fun selectingTheAlreadySelectedSeasonDoesNotRefetch() {
        val bench = TitleBench().series()
        val before = bench.seasonReads.size
        bench.model.selectSeason(1)
        assertEquals(before, bench.seasonReads.size)
        assertEquals(
            "So",
            local.lantern.client.model.PresentationPerson("Solo", "Cast", "").initials(),
        )
        assertEquals(
            "AB",
            local.lantern.client.model.PresentationPerson("Alice Baker", "Cast", "").initials(),
        )
        val related = local.lantern.client.model.RelatedTitle.read(
            org.json.JSONObject().put("titleId", "s1").put("name", "Show").put("kind", "series"),
        )
        assertEquals("series", related?.kind)
    }
}
