package local.lantern.client.ui

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import local.lantern.client.model.MediaVersionList
import local.lantern.client.model.PlaceIdentity
import local.lantern.client.model.Title
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

private fun film(id: String, name: String): Title = Title.read(
    JSONObject()
        .put("id", id).put("name", name).put("kind", "movie").put("year", 2020)
        .put("available", true).put("fileId", "file-$id").put("playbackAction", "start"),
)

private fun series(id: String, name: String, episodeId: String): Title = Title.read(
    JSONObject()
        .put("id", id).put("name", name).put("kind", "series").put("year", 2021)
        .put("available", true).put("playEpisodeId", episodeId).put("playbackAction", "resume")
        .put(
            "episodes",
            JSONArray().put(
                JSONObject().put("id", episodeId).put("name", "Pilot").put("season", 1).put("number", 1).put("fileId", "file-$episodeId"),
            ),
        ),
)

private fun versions(titleId: String, episodeId: String? = null, unavailable: Boolean = false, empty: Boolean = false): MediaVersionList =
    MediaVersionList.read(
        JSONObject()
            .put("titleId", titleId).put("itemId", episodeId ?: titleId)
            .apply { if (episodeId != null) put("episodeId", episodeId) }
            .put("selectionUnavailable", unavailable)
            .put(
                "versions",
                JSONArray().apply {
                    if (!empty) {
                        put(
                            JSONObject().put("fileId", "file-${episodeId ?: titleId}").put("displayName", "Main")
                                .put("isDefault", true),
                        )
                    }
                },
            ),
    )

private class HomeWorld {
    var deferOpen: CompletableDeferred<Unit>? = null
    val adult = PlayVisit(7, PlaceIdentity("https://home.example", "device-a", "adult"), visibility = 1)
    var visit: PlayVisit? = adult
    val gates = LinkedHashMap<String, CompletableDeferred<MediaVersionList>>()
    val lookups = ArrayList<Pair<PlayVisit, String>>()
    val opened = ArrayList<PlayStep>()
    val posts = ArrayList<String>()
    val notices = ArrayList<String>()
    val prepared = ArrayList<String>()
    private val scope = CoroutineScope(Dispatchers.Unconfined + SupervisorJob())

    val play = HomePlay(
        visit = { visit },
        launch = { block -> scope.launch { block() } },
        versions = { at, path ->
            lookups += at to path
            gates.getOrPut(path) { CompletableDeferred() }.await()
        },
        open = { step, stillValid ->
            val gate = deferOpen
            if (gate != null) {
                scope.launch {
                    gate.await()
                    if (!stillValid()) return@launch
                    record(step)
                }
            } else if (stillValid()) {
                record(step)
            }
        },
        fail = { notices += it.message.orEmpty() },
    )

    private fun record(step: PlayStep) {
        opened += step
        if (step is PlayStep.Play) {
            prepared += step.title.name
            posts += "media-versions/${step.title.id}/playback"
        }
    }

    fun gate(path: String): CompletableDeferred<MediaVersionList> = gates.getValue(path)

    fun assertSilent() {
        assertTrue(opened.toString(), opened.isEmpty())
        assertTrue(posts.toString(), posts.isEmpty())
        assertTrue(notices.toString(), notices.isEmpty())
        assertTrue(prepared.toString(), prepared.isEmpty())
    }
}

class HomePlayTest {
    private val a = film("a", "Alpha")
    private val b = film("b", "Bravo")

    @Test
    fun aPlayableFilmLooksUpItsVersionsInTheTappedVisitAndPlaysThePreferredOne() {
        val world = HomeWorld()
        world.play.play(a)
        assertEquals(listOf(world.adult to "media-versions/a"), world.lookups)
        world.assertSilent()
        world.gate("media-versions/a").complete(versions("a"))
        val step = world.opened.single() as PlayStep.Play
        assertEquals("a", step.title.id)
        assertEquals("file-a", step.version.fileId)
        assertEquals(listOf("media-versions/a/playback"), world.posts)
        assertTrue(world.notices.isEmpty())
    }

    @Test
    fun aSeriesLooksUpItsNextEpisode() {
        val world = HomeWorld()
        world.play.play(series("s", "Saga", "e1"))
        assertEquals("media-versions/s?episode=e1", world.lookups.single().second)
        world.gate("media-versions/s?episode=e1").complete(versions("s", "e1"))
        val step = world.opened.single() as PlayStep.Play
        assertEquals("e1", step.episode?.id)
    }

    @Test
    fun titlesThatNeedAChoiceOpenDetailsWithoutALookup() {
        val world = HomeWorld()
        world.play.play(a.copy(playbackAction = "choose"))
        world.play.play(a.copy(available = false))
        world.play.play(a.copy(fileId = null))
        assertEquals(List(3) { PlayStep.Details("a") }, world.opened)
        assertTrue(world.lookups.isEmpty())
        assertTrue(world.posts.isEmpty())
    }

    @Test
    fun anUnusableVersionListOpensDetailsInstead() {
        for (list in listOf(versions("a", unavailable = true), versions("a", empty = true))) {
            val world = HomeWorld()
            world.play.play(a)
            world.gate("media-versions/a").complete(list)
            assertEquals(listOf(PlayStep.Details("a")), world.opened)
            assertTrue(world.posts.isEmpty())
        }
    }

    @Test
    fun anOwnedFailureIsReportedOnceOnTheSourcePage() {
        val world = HomeWorld()
        world.play.play(a)
        world.gate("media-versions/a").completeExceptionally(IllegalStateException("Cannot reach Lantern."))
        assertEquals(listOf("Cannot reach Lantern."), world.notices)
        assertTrue(world.opened.isEmpty())
    }

    @Test
    fun twoOutOfOrderTapsPlayOnlyTheLatestTitle() {
        val world = HomeWorld()
        world.play.play(a)
        world.play.play(b)
        world.gate("media-versions/b").complete(versions("b"))
        assertEquals(listOf("Bravo"), world.prepared)
        world.gate("media-versions/a").complete(versions("a"))
        assertEquals(listOf("Bravo"), world.prepared)
        assertEquals(listOf("media-versions/b/playback"), world.posts)
        assertTrue(world.notices.isEmpty())
    }

    @Test
    fun aSlowFirstTapNeverOverridesTheSecondEvenWhenItAnswersFirst() {
        val world = HomeWorld()
        world.play.play(a)
        world.play.play(b)
        world.gate("media-versions/a").complete(versions("a"))
        world.assertSilent()
        world.gate("media-versions/b").complete(versions("b"))
        assertEquals(listOf("Bravo"), world.prepared)
    }

    @Test
    fun aStaleFailureAfterANewerTapRaisesNoNotice() {
        val world = HomeWorld()
        world.play.play(a)
        world.play.play(b)
        world.gate("media-versions/a").completeExceptionally(IllegalStateException("Alpha failed"))
        world.assertSilent()
    }

    @Test
    fun aTapThatOpensDetailsSupersedesAnEarlierLookup() {
        val world = HomeWorld()
        world.play.play(a)
        world.play.play(b.copy(playbackAction = "choose"))
        world.gate("media-versions/a").complete(versions("a"))
        assertEquals(listOf(PlayStep.Details("b")), world.opened)
        assertTrue(world.posts.isEmpty())
    }

    @Test
    fun backWhileTheLookupIsInFlightDropsItsSuccessAndItsFailure() {
        for (failing in listOf(false, true)) {
            val world = HomeWorld()
            world.play.play(a)
            world.visit = null
            if (failing) world.gate("media-versions/a").completeExceptionally(IllegalStateException("Alpha failed"))
            else world.gate("media-versions/a").complete(versions("a"))
            world.assertSilent()
        }
    }

    @Test
    fun aReplacementPlaybackPageWinsOverTheOlderLookup() {
        for (failing in listOf(false, true)) {
            val world = HomeWorld()
            world.play.play(a)
            world.visit = world.adult.copy(page = 8)
            if (failing) world.gate("media-versions/a").completeExceptionally(IllegalStateException("Alpha failed"))
            else world.gate("media-versions/a").complete(versions("a"))
            world.assertSilent()
        }
    }

    @Test
    fun aChildProfileSwitchMidLookupSeesNothingFromTheAdultTap() {
        for (failing in listOf(false, true)) {
            val world = HomeWorld()
            world.play.play(a)
            world.visit = world.adult.copy(place = world.adult.place.copy(profileId = "child"))
            if (failing) world.gate("media-versions/a").completeExceptionally(IllegalStateException("Alpha failed"))
            else world.gate("media-versions/a").complete(versions("a"))
            world.assertSilent()
        }
    }

    @Test
    fun aServerSwitchMidLookupSendsNothingToTheNewOrigin() {
        for (failing in listOf(false, true)) {
            val world = HomeWorld()
            world.play.play(a)
            world.visit = PlayVisit(7, PlaceIdentity("https://other.example", "device-b", "adult"))
            if (failing) world.gate("media-versions/a").completeExceptionally(IllegalStateException("Alpha failed"))
            else world.gate("media-versions/a").complete(versions("a"))
            world.assertSilent()
            assertEquals(listOf(world.adult to "media-versions/a"), world.lookups)
        }
    }

    @Test
    fun aTapOnADeadPageDoesNothing() {
        val world = HomeWorld()
        world.visit = null
        world.play.play(a)
        world.play.play(a.copy(playbackAction = "choose"))
        world.assertSilent()
        assertTrue(world.lookups.isEmpty())
    }

    @Test
    fun stoppingWhileALookupIsInFlightDropsSuccessAndFailure() {
        for (failing in listOf(false, true)) {
            val world = HomeWorld()
            world.play.play(a)
            world.visit = null
            if (failing) world.gate("media-versions/a").completeExceptionally(IllegalStateException("Alpha failed"))
            else world.gate("media-versions/a").complete(versions("a"))
            world.assertSilent()
        }
    }

    @Test
    fun aRapidStopAndStartInvalidatesAnEarlierLookup() {
        for (failing in listOf(false, true)) {
            val world = HomeWorld()
            world.play.play(a)
            world.visit = null
            world.visit = world.adult.copy(visibility = world.adult.visibility + 2)
            if (failing) world.gate("media-versions/a").completeExceptionally(IllegalStateException("Alpha failed"))
            else world.gate("media-versions/a").complete(versions("a"))
            world.assertSilent()
        }
    }

    @Test
    fun queuedNavigationRechecksOwnershipAfterSuspending() {
        for (reason in listOf("stop", "stopStart", "newerTap")) {
            val world = HomeWorld()
            val navGate = CompletableDeferred<Unit>()
            world.deferOpen = navGate
            world.play.play(a)
            world.gate("media-versions/a").complete(versions("a"))
            world.assertSilent()
            when (reason) {
                "stop" -> world.visit = null
                "stopStart" -> world.visit = world.adult.copy(visibility = world.adult.visibility + 2)
                "newerTap" -> world.play.invalidate()
            }
            navGate.complete(Unit)
            world.assertSilent()
        }
    }
}
