package local.lantern.client.ui

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import local.lantern.client.model.Feed
import local.lantern.client.model.Title
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private fun card(id: String, saved: Boolean = false): Title = Title.read(
    JSONObject()
        .put("id", id).put("name", id.uppercase()).put("kind", "movie").put("year", 2020)
        .put("available", true).put("fileId", "file-$id").put("inList", saved),
)

private fun feedOf(
    recent: List<Title> = emptyList(),
    watchLater: List<Title>? = emptyList(),
    featured: Title? = null,
): Feed = Feed(featured, emptyList(), emptyList(), emptyList(), emptyList(), emptyList(), recent, watchLater)

private class HomeBench {
    var live = true
    val feeds = ArrayList<CompletableDeferred<Feed>>()
    val lists = ArrayList<CompletableDeferred<List<Title>>>()
    val writes = ArrayList<Pair<String, Boolean>>()
    val acks = ArrayList<CompletableDeferred<Unit>>()
    val notices = ArrayList<String>()
    private val scope = CoroutineScope(Dispatchers.Unconfined + SupervisorJob())

    val model = HomeModel(
        launch = { block -> scope.launch { block() } },
        live = { live },
        feed = { CompletableDeferred<Feed>().also { feeds += it }.await() },
        savedList = { CompletableDeferred<List<Title>>().also { lists += it }.await() },
        setWatchLater = { id, saved ->
            writes += id to saved
            CompletableDeferred<Unit>().also { acks += it }.await()
        },
        say = { notices += it },
        describe = { it.message.orEmpty() },
    )

    fun ready(feed: Feed): HomeBench {
        model.load()
        feeds.last().complete(feed)
        return this
    }

    val shelf: List<String> get() = model.shelves?.watchLater.orEmpty().map { it.id }
}

class HomeModelTest {
    @Test
    fun saveThenImmediateRemoveOnTheSamePreviewSendsOppositeValues() {
        val bench = HomeBench().ready(feedOf(recent = listOf(card("a"), card("b"))))
        val previewId = "a"
        assertFalse(bench.model.find(previewId)!!.inList)
        bench.model.toggleWatchLater(previewId)
        bench.acks.last().complete(Unit)
        assertTrue(bench.model.find(previewId)!!.inList)
        assertEquals(listOf("a"), bench.shelf)
        assertNull(bench.model.savingId)
        bench.model.toggleWatchLater(previewId)
        bench.acks.last().complete(Unit)
        assertEquals(listOf("a" to true, "a" to false), bench.writes)
        assertFalse(bench.model.find(previewId)!!.inList)
        assertTrue(bench.shelf.isEmpty())
        assertEquals(listOf("Saved to Watch later.", "Removed from Watch later."), bench.notices)
    }

    @Test
    fun aSecondPressWhileSavingIsIgnored() {
        val bench = HomeBench().ready(feedOf(recent = listOf(card("a"))))
        bench.model.toggleWatchLater("a")
        assertEquals("a", bench.model.savingId)
        bench.model.toggleWatchLater("a")
        bench.model.toggleWatchLater("a")
        assertEquals(listOf("a" to true), bench.writes)
    }

    @Test
    fun removingTheFinalItemEmptiesTheShelfAndKeepsThePreviewUsable() {
        val bench = HomeBench().ready(feedOf(watchLater = listOf(card("x", saved = true))))
        assertEquals(listOf("x"), bench.shelf)
        bench.model.toggleWatchLater("x")
        bench.acks.last().complete(Unit)
        assertTrue(bench.shelf.isEmpty())
        val preview = bench.model.find("x")
        assertNotNull(preview)
        assertFalse(preview!!.inList)
        bench.model.toggleWatchLater("x")
        bench.acks.last().complete(Unit)
        assertEquals(listOf("x" to false, "x" to true), bench.writes)
        assertEquals(listOf("x"), bench.shelf)
        assertTrue(bench.model.find("x")!!.inList)
        assertTrue(bench.model.shelves!!.detached.isEmpty())
    }

    @Test
    fun savingInsertsNewestFirstAndRemovingKeepsTheRemainingOrder() {
        val bench = HomeBench().ready(
            feedOf(
                recent = listOf(card("n")),
                watchLater = listOf(card("p", true), card("q", true), card("r", true)),
            ),
        )
        bench.model.toggleWatchLater("n")
        bench.acks.last().complete(Unit)
        assertEquals(listOf("n", "p", "q", "r"), bench.shelf)
        bench.model.toggleWatchLater("q")
        bench.acks.last().complete(Unit)
        assertEquals(listOf("n", "p", "r"), bench.shelf)
        assertTrue(bench.model.shelves!!.watchLater.all { it.inList })
        assertTrue(bench.model.shelves!!.feed.recent.single().inList)
    }

    @Test
    fun aFeaturedTitleKeepsOneFlagAcrossEveryRail() {
        val a = card("a")
        val bench = HomeBench().ready(feedOf(recent = listOf(a), featured = a))
        bench.model.toggleWatchLater("a")
        bench.acks.last().complete(Unit)
        val shelves = bench.model.shelves!!
        assertTrue(shelves.feed.featured!!.inList)
        assertTrue(shelves.feed.recent.single().inList)
        assertEquals(listOf("a"), bench.shelf)
    }

    @Test
    fun aDelayedFallbackListFromBeforeAToggleIsDiscardedAndFetchedAgain() {
        val bench = HomeBench().ready(feedOf(recent = listOf(card("a")), watchLater = null))
        assertEquals(1, bench.lists.size)
        bench.model.toggleWatchLater("a")
        bench.acks.last().complete(Unit)
        assertTrue(bench.model.find("a")!!.inList)
        bench.lists[0].complete(listOf(card("old", true)))
        assertTrue(bench.shelf.isEmpty())
        assertEquals(2, bench.lists.size)
        bench.lists[1].complete(listOf(card("a", true), card("old", true)))
        assertEquals(listOf("a", "old"), bench.shelf)
    }

    @Test
    fun aFallbackListThatLandsWhileAWriteIsInFlightIsNotTrusted() {
        val bench = HomeBench().ready(feedOf(recent = listOf(card("a")), watchLater = null))
        bench.model.toggleWatchLater("a")
        bench.lists[0].complete(emptyList())
        assertNull(bench.model.shelves!!.fallback)
        assertEquals(2, bench.lists.size)
        bench.acks.last().complete(Unit)
        bench.lists[1].complete(emptyList())
        assertNull(bench.model.shelves!!.fallback)
        assertEquals(3, bench.lists.size)
        bench.lists[2].complete(listOf(card("a", true)))
        assertEquals(listOf("a"), bench.shelf)
    }

    @Test
    fun aStaleFallbackFailureIsRetriedInsteadOfEmptyingTheShelf() {
        val bench = HomeBench().ready(feedOf(recent = listOf(card("a")), watchLater = null))
        bench.model.toggleWatchLater("a")
        bench.acks.last().complete(Unit)
        bench.lists[0].completeExceptionally(IllegalStateException("timeout"))
        assertNull(bench.model.shelves!!.fallback)
        bench.lists[1].complete(listOf(card("a", true)))
        assertEquals(listOf("a"), bench.shelf)
    }

    @Test
    fun aCurrentFallbackFailureLeavesAnEmptyShelfThatStillReconciles() {
        val bench = HomeBench().ready(feedOf(recent = listOf(card("a")), watchLater = null))
        bench.lists[0].completeExceptionally(IllegalStateException("timeout"))
        assertEquals(emptyList<Title>(), bench.model.shelves!!.fallback)
        bench.model.toggleWatchLater("a")
        bench.acks.last().complete(Unit)
        assertEquals(listOf("a"), bench.shelf)
        bench.model.toggleWatchLater("a")
        bench.acks.last().complete(Unit)
        assertTrue(bench.shelf.isEmpty())
    }

    @Test
    fun aFeedReadFromBeforeAToggleIsFetchedAgain() {
        val bench = HomeBench().ready(feedOf(recent = listOf(card("a"))))
        bench.model.load()
        bench.model.toggleWatchLater("a")
        assertEquals(emptyList<Pair<String, Boolean>>(), bench.writes)
        val reloading = bench.feeds.last()
        bench.model.load()
        reloading.complete(feedOf(recent = listOf(card("stale"))))
        assertTrue(bench.model.state is LoadState.Loading)
        bench.feeds.last().complete(feedOf(recent = listOf(card("fresh"))))
        assertEquals("fresh", bench.model.shelves!!.feed.recent.single().id)
    }

    @Test
    fun aFeedReadThatOverlapsAnAcknowledgedWriteIsReplaced() {
        val bench = HomeBench()
        bench.model.load()
        bench.feeds[0].complete(feedOf(recent = listOf(card("a"))))
        bench.model.toggleWatchLater("a")
        bench.model.load()
        val overlapping = bench.feeds.last()
        bench.acks.last().complete(Unit)
        overlapping.complete(feedOf(recent = listOf(card("a", saved = false))))
        assertTrue(bench.model.state is LoadState.Loading)
        assertEquals(3, bench.feeds.size)
        bench.feeds.last().complete(feedOf(recent = listOf(card("a", saved = true)), watchLater = listOf(card("a", true))))
        assertTrue(bench.model.find("a")!!.inList)
        assertEquals(listOf("a"), bench.shelf)
    }

    @Test
    fun aRefusedWriteChangesNothingAndUnlocksTheButton() {
        val bench = HomeBench().ready(feedOf(recent = listOf(card("a"))))
        bench.model.toggleWatchLater("a")
        bench.acks.last().completeExceptionally(IllegalStateException("Lantern refused this request."))
        assertFalse(bench.model.find("a")!!.inList)
        assertTrue(bench.shelf.isEmpty())
        assertNull(bench.model.savingId)
        assertEquals(listOf("Lantern refused this request."), bench.notices)
    }

    @Test
    fun aLeftPageIgnoresTheAcknowledgement() {
        val bench = HomeBench().ready(feedOf(recent = listOf(card("a"))))
        bench.model.toggleWatchLater("a")
        bench.live = false
        bench.acks.last().complete(Unit)
        assertFalse(bench.model.find("a")!!.inList)
        assertTrue(bench.notices.isEmpty())
        bench.model.toggleWatchLater("a")
        assertEquals(1, bench.writes.size)
    }

    @Test
    fun fetchCurrentRepeatsUntilNoRevisionMovedDuringTheRead() {
        var revision = 0
        var calls = 0
        val scope = CoroutineScope(Dispatchers.Unconfined + SupervisorJob())
        var result: String? = null
        scope.launch {
            result = fetchCurrent({ revision }) {
                calls += 1
                if (calls < 3) revision += 1
                "read-$calls"
            }
        }
        assertEquals("read-3", result)
        assertEquals(3, calls)
    }
}
