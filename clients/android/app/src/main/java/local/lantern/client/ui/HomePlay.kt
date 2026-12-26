package local.lantern.client.ui

import kotlinx.coroutines.CancellationException
import local.lantern.client.model.Episode
import local.lantern.client.model.MediaVersion
import local.lantern.client.model.MediaVersionList
import local.lantern.client.model.PlaceIdentity
import local.lantern.client.model.Title

internal data class PlayVisit(val page: Int, val place: PlaceIdentity, val visibility: Int = 0)

internal sealed interface PlayPlan {
    data class Details(val titleId: String) : PlayPlan
    data class Lookup(val path: String, val episode: Episode?) : PlayPlan
}

internal sealed interface PlayStep {
    data class Details(val titleId: String) : PlayStep
    data class Play(val title: Title, val episode: Episode?, val version: MediaVersion, val list: MediaVersionList) : PlayStep
}

internal fun quickPlayPlan(title: Title): PlayPlan {
    val episode = if (title.isSeries) {
        title.playEpisodeId?.let { id -> title.episodes.firstOrNull { it.id == id } }
    } else null
    val playable = if (title.isSeries) episode != null && episode.isPlayable else title.isPlayable
    if (title.playbackAction == "choose" || !title.available || !playable) return PlayPlan.Details(title.id)
    val path = "media-versions/${enc(title.id)}" + (episode?.let { "?episode=${enc(it.id)}" } ?: "")
    return PlayPlan.Lookup(path, episode)
}

internal fun quickPlayStep(title: Title, episode: Episode?, list: MediaVersionList): PlayStep {
    if (list.selectionUnavailable || list.versions.isEmpty()) return PlayStep.Details(title.id)
    val chosen = list.preferred() ?: return PlayStep.Details(title.id)
    return PlayStep.Play(title, episode, chosen, list)
}

internal class HomePlay(
    private val visit: () -> PlayVisit?,
    private val launch: (suspend () -> Unit) -> Unit,
    private val versions: suspend (PlayVisit, String) -> MediaVersionList,
    private val open: (PlayStep, () -> Boolean) -> Unit,
    private val fail: (Throwable) -> Unit,
) {
    private var playIntentSeq = 0

    fun invalidate() {
        playIntentSeq += 1
    }

    fun play(title: Title) {
        val at = visit() ?: return
        playIntentSeq += 1
        val intent = playIntentSeq
        val stillValid = { owns(intent, at) }
        when (val plan = quickPlayPlan(title)) {
            is PlayPlan.Details -> open(PlayStep.Details(plan.titleId), stillValid)
            is PlayPlan.Lookup -> launch {
                if (!stillValid()) return@launch
                val step = try {
                    quickPlayStep(title, plan.episode, versions(at, plan.path))
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    if (stillValid()) fail(e)
                    return@launch
                }
                if (stillValid()) open(step, stillValid)
            }
        }
    }

    private fun owns(intent: Int, at: PlayVisit): Boolean = intent == playIntentSeq && visit() == at
}
