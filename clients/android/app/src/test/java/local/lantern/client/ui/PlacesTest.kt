package local.lantern.client.ui

import local.lantern.client.model.PlaceAnchor
import local.lantern.client.model.PlaceCache
import local.lantern.client.model.PlaceIdentity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PlacesTest {
    private val visit = PlaceIdentity("https://home.example", "device-a", "adult")
    private val catalogue = (0 until 200).map { "t-$it" }
    private val page = 48

    private fun restore(anchor: PlaceAnchor, all: List<String>, headers: Int = 1): Pair<AnchorPlan, Int> {
        var loaded = all.take(page)
        var fetches = 1
        while (true) {
            val plan = planAnchor(anchor, loaded, canLoadMore = loaded.size < all.size, headers = headers, margin = page)
            if (plan != AnchorPlan.LoadMore) return plan to fetches
            loaded = all.take(loaded.size + page)
            fetches += 1
        }
    }

    @Test
    fun anchorsKeepStableIdsAndOffsetsForTheVisit() {
        val cache = PlaceCache()
        cache.activate(visit)
        val anchor = PlaceAnchor("t-120", 121, 37, focusId = "t-125", focusIndex = 125)
        assertTrue(cache.saveAnchor(visit, "library:grid", anchor))
        assertEquals(anchor, cache.anchor(visit, "library:grid"))
        cache.saveAnchor(visit, "saved:grid", PlaceAnchor("s-1", -4, -9))
        assertEquals(PlaceAnchor("s-1", 0, 0), cache.anchor(visit, "saved:grid"))
        cache.clearAnchor(visit, "saved:grid")
        assertNull(cache.anchor(visit, "saved:grid"))
        assertEquals(anchor, cache.anchor(visit, "library:grid"))
    }

    @Test
    fun aChangedProfileDeviceOrServerDiscardsEveryAnchor() {
        val others = listOf(
            visit.copy(profileId = "child"),
            visit.copy(token = "device-b"),
            visit.copy(origin = "https://other.example"),
        )
        for (next in others) {
            val cache = PlaceCache()
            cache.activate(visit)
            cache.saveAnchor(visit, "library:grid", PlaceAnchor("t-120", 121, 37, "t-125", 125))
            cache.saveAnchor(visit, "home:list", PlaceAnchor("rail-recent", 4, 0, "rail-recent", 4))
            cache.saveAnchor(visit, "home:row:rail-recent", PlaceAnchor("t-3", 3, 12, "t-4", 4))
            assertNull(cache.anchor(next, "library:grid"))
            assertFalse(cache.saveAnchor(next, "library:grid", PlaceAnchor("x", 1, 1)))
            cache.activate(next)
            for (name in listOf("library:grid", "home:list", "home:row:rail-recent")) {
                assertNull(cache.anchor(next, name))
                assertNull(cache.anchor(visit, name))
            }
            cache.activate(visit)
            assertNull(cache.anchor(visit, "library:grid"))
        }
    }

    @Test
    fun clearingTheCacheDropsAnchors() {
        val cache = PlaceCache()
        cache.activate(visit)
        cache.saveAnchor(visit, "library:grid", PlaceAnchor("t-1", 2, 3))
        cache.clear()
        assertNull(cache.anchor(visit, "library:grid"))
    }

    @Test
    fun railNavigationKeepsScrollButReleasesFocus() {
        val cache = PlaceCache()
        cache.activate(visit)
        cache.saveAnchor(visit, "library:grid", PlaceAnchor("t-120", 121, 37, "t-125", 125))
        cache.saveAnchor(visit, "saved:grid", PlaceAnchor("s-1", 1, 0))
        cache.releaseFocus(visit)
        assertEquals(PlaceAnchor("t-120", 121, 37), cache.anchor(visit, "library:grid"))
        assertEquals(PlaceAnchor("s-1", 1, 0), cache.anchor(visit, "saved:grid"))
    }

    @Test
    fun backFromLibraryPageThreeFetchesThroughTheAnchorThenScrollsAndFocuses() {
        val anchor = PlaceAnchor("t-120", 121, 37, focusId = "t-125", focusIndex = 125)
        val (plan, fetches) = restore(anchor, catalogue)
        assertEquals(AnchorPlan.Restore(index = 121, offset = 37, focusId = "t-125", focusIndex = 126, exact = true), plan)
        assertEquals(3, fetches)
    }

    @Test
    fun aFirstPageAnchorRestoresWithoutExtraFetches() {
        val (plan, fetches) = restore(PlaceAnchor("t-12", 13, 5, "t-14", 14), catalogue)
        assertEquals(AnchorPlan.Restore(13, 5, "t-14", 15, true), plan)
        assertEquals(1, fetches)
    }

    @Test
    fun aDeletedAnchorFallsBackToTheNearestItemAfterBoundedPaging() {
        val anchor = PlaceAnchor("gone", 121, 37, focusId = "gone-too", focusIndex = 125)
        val (plan, fetches) = restore(anchor, catalogue)
        assertEquals(AnchorPlan.Restore(index = 121, offset = 0, focusId = "t-125", focusIndex = 126, exact = false), plan)
        assertEquals(4, fetches)
    }

    @Test
    fun aDeletedAnchorInAShrunkenListClampsToTheLastItem() {
        val shrunk = catalogue.take(60)
        val (plan, fetches) = restore(PlaceAnchor("gone", 121, 37, "gone-too", 125), shrunk)
        assertEquals(AnchorPlan.Restore(index = 60, offset = 0, focusId = "t-59", focusIndex = 60, exact = false), plan)
        assertEquals(2, fetches)
    }

    @Test
    fun aDeletedFocusKeepsTheExactScrollAndFocusesItsNeighbour() {
        val list = catalogue.take(40).filterNot { it == "t-14" }
        val plan = planAnchor(PlaceAnchor("t-12", 13, 5, "t-14", 14), list, canLoadMore = false, headers = 1)
        assertEquals(AnchorPlan.Restore(13, 5, "t-15", 15, false), plan)
    }

    @Test
    fun anEmptyListRestoresNothingToFocus() {
        val plan = planAnchor(PlaceAnchor("gone", 5, 9, "gone", 4), emptyList(), canLoadMore = false, headers = 1)
        assertEquals(AnchorPlan.Restore(0, 0, null, -1, false), plan)
        assertEquals(AnchorPlan.None, planAnchor(null, emptyList(), canLoadMore = true))
    }

    @Test
    fun aHeaderAnchorRestoresTheHeaderPosition() {
        val plan = planAnchor(PlaceAnchor(null, 0, 64), catalogue.take(48), canLoadMore = true, headers = 1, margin = page)
        assertEquals(AnchorPlan.Restore(0, 64, null, -1, true), plan)
    }

    @Test
    fun placeholdersNeverPlanOrWriteAnAnchor() {
        val anchor = PlaceAnchor("t-120", 121, 37, "t-125", 125)
        assertEquals(AnchorPlan.Wait, planAnchor(anchor, null, canLoadMore = false, headers = 1, margin = page))
        assertNull(anchorToSave(settled = false, ids = emptyList(), headers = 1, firstIndex = 0, offset = 0, focusId = null))
        assertNull(anchorToSave(settled = false, ids = catalogue.take(48), headers = 1, firstIndex = 0, offset = 0, focusId = null))
        val cache = PlaceCache()
        cache.activate(visit)
        cache.saveAnchor(visit, "library:grid", anchor)
        anchorToSave(false, emptyList(), 1, 0, 0, null)?.let { cache.saveAnchor(visit, "library:grid", it) }
        assertEquals(anchor, cache.anchor(visit, "library:grid"))
    }

    @Test
    fun aSettledListSavesTheFirstVisibleIdItsOffsetAndTheFocusedId() {
        val ids = catalogue.take(144)
        assertEquals(
            PlaceAnchor("t-120", 121, 37, "t-125", 125),
            anchorToSave(true, ids, headers = 1, firstIndex = 121, offset = 37, focusId = "t-125"),
        )
        assertEquals(PlaceAnchor(null, 0, 20), anchorToSave(true, ids, headers = 1, firstIndex = 0, offset = 20, focusId = null))
        assertEquals(PlaceAnchor("t-3", 4, 0), anchorToSave(true, ids, headers = 1, firstIndex = 4, offset = 0, focusId = "not-listed"))
    }

    @Test
    fun aSavedAnchorRoundTripsThroughThePlan() {
        val ids = catalogue.take(144)
        val saved = anchorToSave(true, ids, headers = 1, firstIndex = 97, offset = 12, focusId = "t-101")!!
        assertEquals(AnchorPlan.Restore(97, 12, "t-101", 102, true), planAnchor(saved, ids, canLoadMore = true, headers = 1, margin = page))
    }

    @Test
    fun returningFromAnOlderCatchupProgrammeScrollsToItAndFocusesIt() {
        val ids = (0 until 60).map { "p-$it" }
        val anchor = catchupAnchor(ids, focus = 45, headers = 1, tv = true, grew = true)
        assertEquals(PlaceAnchor("p-45", 46, 0, "p-45", 45), anchor)
        assertEquals(AnchorPlan.Restore(46, 0, "p-45", 46, true), planAnchor(anchor, ids, canLoadMore = false, headers = 1, focusable = ids))
    }

    @Test
    fun aCatchupProgrammeThatStoppedBeingPlayableFocusesTheNearestPlayableOne() {
        val ids = (0 until 60).map { "p-$it" }
        val playable = ids.filterNot { it == "p-45" || it == "p-44" }
        val plan = planAnchor(catchupAnchor(ids, 45, 1, tv = true, grew = false), ids, false, headers = 1, focusable = playable)
        assertEquals(AnchorPlan.Restore(46, 0, "p-46", 47, false), plan)
    }

    @Test
    fun catchupFocusesTheFirstProgrammeOnTvAndLeavesThePhoneListAlone() {
        val ids = (0 until 10).map { "p-$it" }
        assertEquals(PlaceAnchor("p-0", 1, 0, "p-0", 0), catchupAnchor(ids, focus = -1, headers = 1, tv = true, grew = false))
        assertNull(catchupAnchor(ids, focus = -1, headers = 0, tv = false, grew = false))
        assertEquals(PlaceAnchor("p-7", 7, 0, "p-7", 7), catchupAnchor(ids, focus = 7, headers = 0, tv = false, grew = false))
        assertNull(catchupAnchor(ids, focus = 7, headers = 0, tv = false, grew = true))
        assertNull(catchupAnchor(emptyList(), focus = 0, headers = 1, tv = true, grew = false))
        assertNull(catchupAnchor(null, focus = 0, headers = 1, tv = true, grew = false))
    }

    @Test
    fun explicitSearchEntrySuppressesPageThreeRestoreSoHeaderStaysVisible() {
        val cache = PlaceCache()
        cache.activate(visit)
        val anchor = PlaceAnchor("t-120", 121, 37, "t-125", 125)
        cache.saveAnchor(visit, "library:grid", anchor)
        val searchAnchor = prepareLibraryEntry(cache, visit, openAsNewest = false, focusSearch = true)
        assertNull(searchAnchor)
        assertEquals(AnchorPlan.None, planAnchor(searchAnchor, catalogue.take(48), canLoadMore = true, headers = 1, margin = page))
        val backAnchor = prepareLibraryEntry(cache, visit, openAsNewest = false, focusSearch = false)
        assertEquals(anchor, backAnchor)
        assertEquals(AnchorPlan.LoadMore, planAnchor(backAnchor, catalogue.take(48), canLoadMore = true, headers = 1, margin = page))
    }

    @Test
    fun openingLibraryAsNewestClearsThePriorSortAnchor() {
        val cache = PlaceCache()
        cache.activate(visit)
        cache.saveCatalogue(visit, local.lantern.client.model.CatalogueCriteria(sort = local.lantern.client.model.CatalogueCriteria.SORT_NAME))
        cache.saveAnchor(visit, "library:grid", PlaceAnchor("t-120", 121, 37, "t-125", 125))
        val newestAnchor = prepareLibraryEntry(cache, visit, openAsNewest = true, focusSearch = false)
        assertNull(newestAnchor)
        assertEquals(local.lantern.client.model.CatalogueCriteria.SORT_NEWEST, cache.catalogue(visit)?.sort)
        assertNull(cache.anchor(visit, "library:grid"))
        assertEquals(AnchorPlan.None, planAnchor(newestAnchor, catalogue.take(48), canLoadMore = true, headers = 1, margin = page))
    }
}
