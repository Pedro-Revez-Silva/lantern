package local.lantern.client.ui

import local.lantern.client.ui.theme.LanternDimens
import local.lantern.client.ui.theme.LanternTypography

internal const val TV_HERO_SHARE = 0.62f

internal data class HeroMetrics(
    val padding: Float,
    val compactPadding: Float,
    val gap: Float,
    val availability: Float,
    val titleLine: Float,
    val meta: Float,
    val bodyLine: Float,
    val actions: Float,
    val progress: Float,
)

internal data class HeroPlan(
    val padding: Float,
    val availability: Boolean,
    val titleLines: Int,
    val meta: Boolean,
    val overviewLines: Int,
    val progress: Boolean,
    val height: Float = 0f,
)

internal data class HeroActionLayout(
    val includeDetail: Boolean,
    val wrapped: Boolean,
    val primaryMaxWidth: Int,
)

internal data class ActionRect(val x: Int, val y: Int, val width: Int, val height: Int)

internal data class HeroActionPlacement(
    val width: Int,
    val height: Int,
    val primary: ActionRect,
    val details: ActionRect?,
    val bookmark: ActionRect,
)

internal fun placeHeroActions(
    maxWidth: Int,
    gap: Int,
    wrapped: Boolean,
    primaryWidth: Int,
    primaryHeight: Int,
    detailsWidth: Int,
    detailsHeight: Int,
    hasDetails: Boolean,
    bookmarkWidth: Int,
    bookmarkHeight: Int,
): HeroActionPlacement {
    if (!wrapped) {
        val rowHeight = maxOf(primaryHeight, if (hasDetails) detailsHeight else 0, bookmarkHeight)
        var x = 0
        val primary = ActionRect(x, (rowHeight - primaryHeight) / 2, primaryWidth, primaryHeight)
        x += primaryWidth + gap
        val details = if (hasDetails) {
            val rect = ActionRect(x, (rowHeight - detailsHeight) / 2, detailsWidth, detailsHeight)
            x += detailsWidth + gap
            rect
        } else null
        val bookmark = ActionRect(x, (rowHeight - bookmarkHeight) / 2, bookmarkWidth, bookmarkHeight)
        return HeroActionPlacement(maxWidth, rowHeight, primary, details, bookmark)
    }
    val row2Height = maxOf(if (hasDetails) detailsHeight else 0, bookmarkHeight)
    val row2Y = primaryHeight + gap
    val primary = ActionRect(0, 0, primaryWidth, primaryHeight)
    var x = 0
    val details = if (hasDetails) {
        val rect = ActionRect(x, row2Y + (row2Height - detailsHeight) / 2, detailsWidth, detailsHeight)
        x += detailsWidth + gap
        rect
    } else null
    val bookmark = ActionRect(x, row2Y + (row2Height - bookmarkHeight) / 2, bookmarkWidth, bookmarkHeight)
    return HeroActionPlacement(maxWidth, row2Y + row2Height, primary, details, bookmark)
}

internal fun planHeroActions(
    availableWidth: Int,
    primaryWithDetail: Int,
    primaryWithoutDetail: Int,
    detailsWidth: Int,
    bookmarkWidth: Int,
    gap: Int,
): HeroActionLayout {
    val trailing = (if (detailsWidth > 0) detailsWidth + gap else 0) + bookmarkWidth
    val primaryBudget = availableWidth - trailing - gap
    if (primaryWithDetail > 0 && primaryWithDetail <= primaryBudget) {
        return HeroActionLayout(includeDetail = true, wrapped = false, primaryMaxWidth = primaryBudget)
    }
    if (primaryWithoutDetail <= primaryBudget) {
        return HeroActionLayout(includeDetail = false, wrapped = false, primaryMaxWidth = maxOf(0, primaryBudget))
    }
    return HeroActionLayout(
        includeDetail = primaryWithDetail in 1..availableWidth,
        wrapped = true,
        primaryMaxWidth = maxOf(0, availableWidth),
    )
}

internal fun heroMetrics(
    type: LanternTypography,
    dimens: LanternDimens,
    tv: Boolean,
    fontScale: Float,
    wrappedActions: Boolean = false,
): HeroMetrics {
    val label = type.label.lineHeight.value * fontScale + 20f
    val rowHeight = maxOf(dimens.buttonHeight.value, dimens.circularButton.value, label)
    val actionsHeight = if (wrappedActions) rowHeight * 2f + 10f else rowHeight
    return HeroMetrics(
        padding = if (tv) 12f else 20f,
        compactPadding = 8f,
        gap = if (tv) 6f else 8f,
        availability = type.meta.lineHeight.value * fontScale,
        titleLine = type.display.lineHeight.value * fontScale,
        meta = type.meta.lineHeight.value * fontScale,
        bodyLine = type.body.lineHeight.value * fontScale,
        actions = actionsHeight,
        progress = dimens.progressHeight.value,
    )
}

internal fun heroHeight(plan: HeroPlan, m: HeroMetrics): Float {
    val blocks = listOfNotNull(
        m.availability.takeIf { plan.availability },
        (m.titleLine * plan.titleLines).takeIf { plan.titleLines > 0 },
        m.meta.takeIf { plan.meta },
        (m.bodyLine * plan.overviewLines).takeIf { plan.overviewLines > 0 },
        m.actions,
        m.progress.takeIf { plan.progress },
    )
    return plan.padding * 2 + blocks.sum() + m.gap * (blocks.size - 1)
}

internal fun heroPlan(
    available: Float,
    m: HeroMetrics,
    titleLines: Int,
    hasMeta: Boolean,
    overviewLines: Int,
    hasProgress: Boolean,
): HeroPlan {
    val full = HeroPlan(m.padding, true, titleLines, hasMeta, overviewLines, hasProgress)
    if (heroHeight(full, m) <= available) return full.copy(height = heroHeight(full, m))
    val bare = HeroPlan(minOf(m.padding, m.compactPadding), false, 0, false, 0, false)
    var plan = bare.copy(titleLines = 1)
    if (heroHeight(plan, m) > available) return bare.copy(height = heroHeight(bare, m))
    val steps = listOfNotNull<(HeroPlan) -> HeroPlan>(
        { it.copy(availability = true) },
        if (hasMeta) ({ it.copy(meta = true) }) else null,
        if (hasProgress) ({ it.copy(progress = true) }) else null,
        if (overviewLines > 0) ({ it.copy(overviewLines = 1) }) else null,
        if (titleLines > 1) ({ if (it.titleLines == 1) it.copy(titleLines = titleLines) else it }) else null,
        if (overviewLines > 1) ({ if (it.overviewLines == 1) it.copy(overviewLines = overviewLines) else it }) else null,
    )
    for (step in steps) {
        val next = step(plan)
        if (heroHeight(next, m) <= available) plan = next
    }
    return plan.copy(height = heroHeight(plan, m))
}
