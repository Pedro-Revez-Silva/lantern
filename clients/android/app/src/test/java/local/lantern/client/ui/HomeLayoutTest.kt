package local.lantern.client.ui

import local.lantern.client.model.Recording
import local.lantern.client.model.Title
import local.lantern.client.ui.theme.PhoneDimens
import local.lantern.client.ui.theme.PhoneTypography
import local.lantern.client.ui.theme.TvDimens
import local.lantern.client.ui.theme.TvTypography
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private const val TV_HEIGHT = 540f
private const val PHONE_LANDSCAPE_HEIGHT = 360f
private const val PHONE_STATUS_BAR = 24f
private const val PHONE_TOP_BAR = 48f
private const val PHONE_BOTTOM_BAR = 64f
private const val RECORDINGS_CHIP = 44f

private fun shelf(id: String): Title = Title.read(
    JSONObject().put("id", id).put("name", id).put("kind", "movie").put("year", 2020).put("available", true).put("fileId", "f-$id"),
)

private fun recordingOf(id: String, restricted: Boolean): Recording = Recording(
    id, "Evening News", "", "Channel Nine", "", true, restricted, 1_700_000_000_000, 1_700_003_600_000,
    "complete", "", 3600.0, 0.0, false, true, null,
)

class HomeLayoutTest {
    private fun tv(scale: Float) = heroMetrics(TvTypography, TvDimens, tv = true, fontScale = scale)

    private fun phone(scale: Float) = heroMetrics(PhoneTypography, PhoneDimens, tv = false, fontScale = scale)

    private val phoneViewport = PHONE_LANDSCAPE_HEIGHT - PHONE_STATUS_BAR - PHONE_TOP_BAR - PHONE_BOTTOM_BAR

    @Test
    fun theTvHeroKeepsItsFullCopyAndItsActionsAt960By540() {
        val m = tv(1f)
        val limit = TV_HEIGHT * TV_HERO_SHARE
        val plan = heroPlan(limit, m, titleLines = 1, hasMeta = true, overviewLines = 2, hasProgress = false)
        assertEquals(HeroPlan(m.padding, true, 1, true, 2, false, plan.height), plan)
        assertTrue(plan.height <= limit)
        assertTrue(plan.height >= m.padding * 2 + m.actions)
        assertTrue(TV_HEIGHT - plan.height >= 200f)
    }

    @Test
    fun theTvHeroCollapsesCopyBeforeItsActionsAtLargeType() {
        val limit = TV_HEIGHT * TV_HERO_SHARE
        for (scale in listOf(1.3f, 1.5f, 2f)) {
            val m = tv(scale)
            val everything = HeroPlan(m.padding, true, 1, true, 2, false)
            val plan = heroPlan(limit, m, titleLines = 1, hasMeta = true, overviewLines = 2, hasProgress = false)
            assertTrue("scale $scale", plan.height <= limit)
            assertEquals("scale $scale", heroHeight(plan, m), plan.height, 0.001f)
            assertEquals("scale $scale", 1, plan.titleLines)
            if (heroHeight(everything, m) <= limit) assertEquals("scale $scale", everything.copy(height = plan.height), plan)
            assertTrue("scale $scale", plan.overviewLines == 2 || heroHeight(plan.copy(overviewLines = 2), m) > limit)
            assertTrue("scale $scale", TV_HEIGHT - plan.height >= 200f)
        }
        assertTrue(heroHeight(HeroPlan(tv(1.5f).padding, true, 1, true, 2, false), tv(1.5f)) > limit)
        val large = heroPlan(limit, tv(2f), 1, hasMeta = true, overviewLines = 2, hasProgress = false)
        assertEquals(0, large.overviewLines)
    }

    @Test
    fun aShortLandscapePhoneShowsPlayDetailsAndWatchLaterInsideTheFirstScreen() {
        assertEquals(0, heroPlan(phoneViewport - RECORDINGS_CHIP, phone(1f), 2, hasMeta = true, overviewLines = 2, hasProgress = true).overviewLines)
        for (limit in listOf(phoneViewport, phoneViewport - RECORDINGS_CHIP)) {
            val m = phone(1f)
            val everything = HeroPlan(m.padding, true, 2, true, 2, true)
            assertTrue(heroHeight(everything, m) > limit)
            val plan = heroPlan(limit, m, titleLines = 2, hasMeta = true, overviewLines = 2, hasProgress = true)
            assertTrue("limit $limit", plan.height <= limit)
            assertEquals("limit $limit", 1, plan.titleLines)
            assertTrue("limit $limit", plan.overviewLines <= 1)
            assertTrue("limit $limit", plan.availability)
            assertTrue("limit $limit", plan.height >= plan.padding * 2 + m.actions + m.titleLine)
        }
    }

    @Test
    fun aShortLandscapePhoneStillFitsAtLargeType() {
        for (scale in listOf(1.3f, 1.5f, 2f)) {
            val m = phone(scale)
            val limit = phoneViewport - RECORDINGS_CHIP
            val plan = heroPlan(limit, m, titleLines = 2, hasMeta = true, overviewLines = 2, hasProgress = true)
            assertTrue("scale $scale", plan.height <= limit)
            assertTrue("scale $scale", plan.height >= plan.padding * 2 + m.actions)
            assertEquals("scale $scale", 0, plan.overviewLines)
        }
    }

    @Test
    fun aTallPhoneKeepsTheFullHero() {
        val m = phone(1f)
        val plan = heroPlan(640f, m, titleLines = 2, hasMeta = true, overviewLines = 2, hasProgress = true)
        assertEquals(HeroPlan(m.padding, true, 2, true, 2, true, plan.height), plan)
    }

    @Test
    fun copyCollapsesInOrderSynopsisFirstThenSecondaryLines() {
        val m = phone(1f)
        val full = heroHeight(HeroPlan(m.padding, true, 2, true, 2, true), m)
        var previous = heroPlan(full, m, 2, hasMeta = true, overviewLines = 2, hasProgress = true)
        var limit = full - 1f
        var sawSynopsisGone = false
        while (limit > 0f) {
            val plan = heroPlan(limit, m, 2, hasMeta = true, overviewLines = 2, hasProgress = true)
            if (plan.overviewLines == 0) sawSynopsisGone = true
            if (!plan.meta || !plan.availability) assertTrue("limit $limit", plan.overviewLines <= 1)
            if (plan.titleLines == 0) assertFalse("limit $limit", plan.meta || plan.availability || plan.overviewLines > 0)
            assertTrue("limit $limit", plan.height <= previous.height)
            previous = plan
            limit -= 4f
        }
        assertTrue(sawSynopsisGone)
        assertEquals(HeroPlan(m.compactPadding, false, 0, false, 0, false, m.compactPadding * 2 + m.actions), previous)
    }

    @Test
    fun railsKeepTheirOrderKeysAndHeaders() {
        val rails = homeRails(
            continuing = listOf(shelf("a")),
            nextUp = emptyList(),
            recordings = listOf(recordingOf("r1", restricted = false)),
            watchLater = listOf(shelf("b")),
            recommended = emptyList(),
            family = listOf(shelf("c")),
            recent = listOf(shelf("d")),
            ready = listOf(shelf("e")),
            profileName = "Ana",
        )
        assertEquals(
            listOf("rail-continuing", "rail-recordings", "rail-watch-later", "rail-family", "rail-recent", "rail-ready"),
            rails.map { it.key },
        )
        assertEquals(
            listOf("rail-continuing-header", "rail-continuing", "rail-recordings-header", "rail-recordings"),
            homeRailKeys(rails).take(4),
        )
        assertEquals(listOf("r1"), rails[1].ids)
        assertEquals(HomeSeeAll.Saved, rails[2].seeAll)
        assertEquals(HomeSeeAll.Newest, rails[4].seeAll)
        assertTrue(rails.take(2).all { it.landscape })
        assertTrue(homeRails(emptyList(), emptyList(), emptyList(), emptyList(), emptyList(), emptyList(), emptyList(), emptyList(), "Ana").isEmpty())
    }

    @Test
    fun aRestrictedRecordingNeverNamesItsChannel() {
        val open = recordingOf("r1", restricted = false)
        val restricted = recordingOf("r2", restricted = true)
        assertEquals("Channel Nine", recordingRailCaption(open))
        assertNull(recordingRailCaption(restricted))
        assertTrue(recordingCaption(open).startsWith("Channel Nine · "))
        assertFalse(recordingCaption(restricted).contains("Channel Nine"))
    }

    @Test
    fun heroActionsDropRemainingDetailBeforeSqueezingBookmarkOn360dpPhoneAndExpandedTvRail() {
        val phonePlain = 40 + 26 + 58
        val phoneWithDetail = phonePlain + 8 + 80
        val phoneDetails = 40 + 2 + 50
        val phoneBookmark = 48
        val phoneNarrow = planHeroActions(328, phoneWithDetail, phonePlain, phoneDetails, phoneBookmark, 10)
        assertFalse(phoneNarrow.includeDetail)
        assertFalse(phoneNarrow.wrapped)
        assertTrue(phoneNarrow.primaryMaxWidth >= phonePlain)
        assertTrue(phonePlain + 10 + phoneDetails + 10 + phoneBookmark <= 328)

        val phoneWide = planHeroActions(460, phoneWithDetail, phonePlain, phoneDetails, phoneBookmark, 10)
        assertTrue(phoneWide.includeDetail)
        assertFalse(phoneWide.wrapped)

        val tvPlain = 40 + 26 + 76
        val tvWithDetail = tvPlain + 8 + 104
        val tvDetails = 40 + 2 + 66
        val tvBookmark = 52
        val tvExpandedRail = planHeroActions(350, tvWithDetail, tvPlain, tvDetails, tvBookmark, 10)
        assertFalse(tvExpandedRail.includeDetail)
        assertFalse(tvExpandedRail.wrapped)
        assertTrue(tvPlain + 10 + tvDetails + 10 + tvBookmark <= 350)

        val tvCollapsedRail = planHeroActions(480, tvWithDetail, tvPlain, tvDetails, tvBookmark, 10)
        assertTrue(tvCollapsedRail.includeDetail)
        assertFalse(tvCollapsedRail.wrapped)
    }

    @Test
    fun heroActionsWrapCleanlyAtLargeTypeAndReserveTwoRowHeight() {
        val largePlain = 40 + 26 + 116
        val largeWithDetail = largePlain + 8 + 160
        val largeDetails = 40 + 2 + 100
        val bookmark = 48
        val wrapped = planHeroActions(288, largeWithDetail, largePlain, largeDetails, bookmark, 10)
        assertTrue(wrapped.wrapped)
        assertEquals(288, wrapped.primaryMaxWidth)
        val singleMetrics = heroMetrics(PhoneTypography, PhoneDimens, tv = false, fontScale = 2f, wrappedActions = false)
        val wrappedMetrics = heroMetrics(PhoneTypography, PhoneDimens, tv = false, fontScale = 2f, wrappedActions = true)
        assertTrue(wrappedMetrics.actions > singleMetrics.actions * 2f)
        val plan = heroPlan(360f, wrappedMetrics, titleLines = 2, hasMeta = true, overviewLines = 2, hasProgress = true)
        assertTrue(plan.height <= 360f)
        assertTrue(plan.height >= plan.padding * 2 + wrappedMetrics.actions)
    }

    @Test
    fun heroActionPlacementReflowsCleanlyAcross854dpAnd960dpTvRailTransitions() {
        val tvPlain = 40 + 26 + 70
        val tvDetails = 40 + 2 + 61
        val tvBookmark = 56
        val expanded854 = planHeroActions(284, tvPlain + 8 + 104, tvPlain, tvDetails, tvBookmark, 10)
        val collapsed854 = planHeroActions(388, tvPlain + 8 + 104, tvPlain, tvDetails, tvBookmark, 10)
        assertTrue(expanded854.wrapped)
        assertFalse(collapsed854.wrapped)

        val wrappedPlaced = placeHeroActions(
            maxWidth = 284,
            gap = 10,
            wrapped = expanded854.wrapped,
            primaryWidth = tvPlain,
            primaryHeight = 56,
            detailsWidth = tvDetails,
            detailsHeight = 56,
            hasDetails = true,
            bookmarkWidth = tvBookmark,
            bookmarkHeight = 56,
        )
        assertEquals(0, wrappedPlaced.primary.y)
        assertEquals(66, wrappedPlaced.details!!.y)
        assertEquals(66, wrappedPlaced.bookmark.y)
        assertTrue(wrappedPlaced.bookmark.x + wrappedPlaced.bookmark.width <= 284)
        assertEquals(56, wrappedPlaced.bookmark.width)

        val singlePlaced = placeHeroActions(
            maxWidth = 388,
            gap = 10,
            wrapped = collapsed854.wrapped,
            primaryWidth = tvPlain,
            primaryHeight = 56,
            detailsWidth = tvDetails,
            detailsHeight = 56,
            hasDetails = true,
            bookmarkWidth = tvBookmark,
            bookmarkHeight = 56,
        )
        assertEquals(0, singlePlaced.primary.y)
        assertEquals(0, singlePlaced.details!!.y)
        assertEquals(0, singlePlaced.bookmark.y)
        assertTrue(singlePlaced.primary.x + singlePlaced.primary.width + 10 == singlePlaced.details.x)
        assertTrue(singlePlaced.details.x + singlePlaced.details.width + 10 == singlePlaced.bookmark.x)
        assertTrue(singlePlaced.bookmark.x + singlePlaced.bookmark.width <= 388)
        assertEquals(56, singlePlaced.bookmark.width)
    }

    @Test fun heroWithoutDetailsGivesFullNonTrailingBudgetToPrimary() {
        val noDetails = planHeroActions(
            availableWidth = 200,
            primaryWithDetail = 134,
            primaryWithoutDetail = 134,
            detailsWidth = 0,
            bookmarkWidth = 56,
            gap = 10,
        )
        assertEquals(HeroActionLayout(includeDetail = true, wrapped = false, primaryMaxWidth = 134), noDetails)
    }
}
