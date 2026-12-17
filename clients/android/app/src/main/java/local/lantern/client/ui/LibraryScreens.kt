package local.lantern.client.ui

import local.lantern.client.model.Episode
import local.lantern.client.model.Title
import java.net.URLEncoder

fun enc(value: String): String = URLEncoder.encode(value, "UTF-8")

fun nextEpisode(t: Title, current: Episode): Episode? {
    val ordered = t.episodes.sortedWith(compareBy({ it.season == 0 }, { it.season }, { it.number }))
    val i = ordered.indexOfFirst { it.id == current.id }
    return if (i < 0) null else ordered.getOrNull(i + 1)
}
