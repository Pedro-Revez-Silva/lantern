package local.lantern.client.ui

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import local.lantern.client.model.PlaceAnchor
import kotlin.math.abs

internal sealed interface AnchorPlan {
    data object Wait : AnchorPlan
    data object LoadMore : AnchorPlan
    data object None : AnchorPlan
    data class Restore(
        val index: Int,
        val offset: Int,
        val focusId: String?,
        val focusIndex: Int,
        val exact: Boolean,
    ) : AnchorPlan
}

internal fun planAnchor(
    anchor: PlaceAnchor?,
    ids: List<String>?,
    canLoadMore: Boolean,
    headers: Int = 0,
    margin: Int = 0,
    focusable: List<String>? = null,
): AnchorPlan {
    if (anchor == null) return AnchorPlan.None
    if (ids == null) return AnchorPlan.Wait
    val wanted = listOfNotNull(anchor.itemId, anchor.focusId)
    val reach = maxOf(anchor.index - headers, anchor.focusIndex, 0) + 1 + margin
    if (canLoadMore && ids.size < reach && wanted.any { it !in ids }) return AnchorPlan.LoadMore
    val last = headers + ids.size - 1
    val at = anchor.itemId?.let { ids.indexOf(it) } ?: -1
    val index: Int
    val offset: Int
    val exact: Boolean
    when {
        at >= 0 -> {
            index = headers + at
            offset = anchor.offset
            exact = true
        }
        anchor.itemId == null && anchor.index <= maxOf(last, 0) -> {
            index = anchor.index
            offset = anchor.offset
            exact = true
        }
        else -> {
            index = anchor.index.coerceIn(0, maxOf(last, 0))
            offset = 0
            exact = false
        }
    }
    val eligible = focusable ?: ids
    val focusId = when {
        anchor.focusId == null -> null
        anchor.focusId in eligible -> anchor.focusId
        else -> {
            val around = if (anchor.focusIndex >= 0) anchor.focusIndex else index - headers
            eligible.minByOrNull { abs(ids.indexOf(it) - around) }
        }
    }
    val focusIndex = focusId?.let { headers + ids.indexOf(it) } ?: -1
    return AnchorPlan.Restore(index, offset, focusId, focusIndex, exact && focusId == anchor.focusId)
}

internal fun anchorToSave(
    settled: Boolean,
    ids: List<String>,
    headers: Int,
    firstIndex: Int,
    offset: Int,
    focusId: String?,
): PlaceAnchor? {
    if (!settled) return null
    val focusIndex = focusId?.let { ids.indexOf(it) } ?: -1
    return PlaceAnchor(
        itemId = ids.getOrNull(firstIndex - headers),
        index = firstIndex,
        offset = offset,
        focusId = focusId.takeIf { focusIndex >= 0 },
        focusIndex = focusIndex,
    )
}

internal class PlaceScroll(
    val first: () -> Int,
    val offset: () -> Int,
    val scrollTo: suspend (Int, Int) -> Unit,
)

internal fun LazyGridState.place() =
    PlaceScroll({ firstVisibleItemIndex }, { firstVisibleItemScrollOffset }, { index, offset -> scrollToItem(index, offset) })

internal fun LazyListState.place() =
    PlaceScroll({ firstVisibleItemIndex }, { firstVisibleItemScrollOffset }, { index, offset -> scrollToItem(index, offset) })

internal val LocalRailFocus = staticCompositionLocalOf<() -> Unit> { {} }

internal class PlaceFocus(restoring: Boolean) {
    val requester = FocusRequester()
    var restoring by mutableStateOf(restoring)
    var target by mutableStateOf<String?>(null)
    var focused by mutableStateOf<String?>(null)

    fun modifier(id: String): Modifier =
        (if (id == target) Modifier.focusRequester(requester) else Modifier)
            .onFocusChanged { if (it.isFocused) focused = id }
}

@Composable
internal fun rememberPlace(
    key: Any?,
    anchor: PlaceAnchor?,
    scroll: PlaceScroll,
    ids: List<String>?,
    headers: Int = 0,
    canLoadMore: Boolean = false,
    loadMore: () -> Unit = {},
    margin: Int = 0,
    focusable: List<String>? = null,
    takeFocus: Boolean = false,
    onUnfocused: () -> Unit = {},
    save: (PlaceAnchor) -> Unit = {},
): PlaceFocus {
    val place = remember(key) { PlaceFocus(anchor != null) }
    LaunchedEffect(key, ids, canLoadMore, focusable) {
        if (!place.restoring) return@LaunchedEffect
        when (val plan = planAnchor(anchor, ids, canLoadMore, headers, margin, focusable)) {
            AnchorPlan.Wait -> Unit
            AnchorPlan.LoadMore -> loadMore()
            AnchorPlan.None -> {
                place.restoring = false
                if (takeFocus) onUnfocused()
            }
            is AnchorPlan.Restore -> {
                place.target = plan.focusId
                scroll.scrollTo(plan.index, plan.offset)
                if (takeFocus) {
                    withFrameNanos { }
                    var reached = plan.focusId != null && runCatching { place.requester.requestFocus() }.getOrDefault(false)
                    if (!reached && plan.focusId != null) {
                        scroll.scrollTo(plan.focusIndex, 0)
                        withFrameNanos { }
                        reached = runCatching { place.requester.requestFocus() }.getOrDefault(false)
                    }
                    if (!reached) onUnfocused()
                }
                place.restoring = false
            }
        }
    }
    LaunchedEffect(key, ids) {
        snapshotFlow { Triple(scroll.first(), scroll.offset(), place.focused) to place.restoring }.collect { (at, restoring) ->
            anchorToSave(ids != null && !restoring, ids.orEmpty(), headers, at.first, at.second, at.third)?.let(save)
        }
    }
    return place
}
