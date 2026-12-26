package local.lantern.client.model

sealed interface SeriesReview {
    data class Ready(val episodeIds: List<String>) : SeriesReview
    data class Blocked(val message: String) : SeriesReview
}

object WatchedRules {
    const val MAX_REVIEWED = 1000
    const val MESSAGE_REVIEWED_ONCE = "Choose the reviewed episodes of the whole series once each."
    const val MESSAGE_REVIEWED_SERIES = "Reviewed episodes apply only to a whole series."
    const val MESSAGE_SEASONS_LOADING = "Load all season episode details before marking the entire series watched. Individual episodes can still be updated."

    private fun codePoints(value: String): Int = value.codePointCount(0, value.length)

    fun reviewedProblem(episodeId: String?, reviewedEpisodeIds: List<String>?): String? {
        if (reviewedEpisodeIds == null) return null
        if (episodeId != null) return MESSAGE_REVIEWED_ONCE
        if (reviewedEpisodeIds.isEmpty() || reviewedEpisodeIds.size > MAX_REVIEWED) return MESSAGE_REVIEWED_ONCE
        val seen = HashSet<String>()
        for (id in reviewedEpisodeIds) {
            if (id.isEmpty() || codePoints(id) > 200) return MESSAGE_REVIEWED_ONCE
            if (!seen.add(id)) return MESSAGE_REVIEWED_ONCE
        }
        return null
    }

    fun review(title: Title, episodeId: String?, reviewedEpisodeIds: List<String>?): String? =
        reviewedProblem(episodeId, reviewedEpisodeIds)
            ?: if (reviewedEpisodeIds != null && !title.isSeries) MESSAGE_REVIEWED_SERIES else null

    fun seriesReview(title: Title): SeriesReview {
        if (!title.isSeries) return SeriesReview.Blocked(MESSAGE_REVIEWED_SERIES)
        val missing = title.seasons.any { season ->
            !season.loaded || title.episodes.count { it.season == season.number } < season.episodeCount
        }
        if (missing) return SeriesReview.Blocked(MESSAGE_SEASONS_LOADING)
        val ids = title.episodes.map { it.id }
        reviewedProblem(null, ids)?.let { return SeriesReview.Blocked(it) }
        return SeriesReview.Ready(ids)
    }
}
