package local.lantern.client.ui

import android.graphics.Bitmap
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.ImageView
import android.widget.LinearLayout
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import local.lantern.client.model.Episode
import local.lantern.client.model.MediaVersionList
import local.lantern.client.model.Title
import local.lantern.client.model.clock
import local.lantern.client.net.Artwork
import local.lantern.client.playback.PlayerScreen
import java.net.URLEncoder

/** Library criteria survive Back to Library within the same profile visit only. */
data class LibraryCriteria(val profileId: String, val q: String = "", val kind: String = "all", val available: Boolean = false)

private var criteria: LibraryCriteria? = null
private var artwork: Pair<String, Artwork>? = null

fun enc(value: String): String = URLEncoder.encode(value, "UTF-8")

private fun MainActivity.artworkLoader(): Artwork? {
    val origin = app.origin ?: return null
    artwork?.let { (key, loader) -> if (key == origin.value) return loader }
    return Artwork(origin).also { artwork = origin.value to it }
}

fun titleCaption(t: Title): String = listOfNotNull(
    t.year.takeIf { it > 0 }?.toString(),
    if (t.isSeries) "Series" else "Film",
    t.ageRating?.let { "$it+" },
    when {
        !t.isSeries && !t.isPlayable -> "Unavailable"
        t.isSeries && !t.available -> "No episodes available"
        !t.isSeries && t.completed -> "Watched"
        !t.isSeries && t.position > 0 -> "Resume at ${clock(t.position)}"
        else -> null
    },
).joinToString(" · ")

fun MainActivity.card(page: MainActivity.Page, parent: ViewGroup, title: String, caption: String, poster: String?, onClick: () -> Unit): View {
    val card = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        isFocusable = true
        isClickable = true
        background = ui.buttonBackground()
        setPadding(ui.dp(10f), ui.dp(8f), ui.dp(14f), ui.dp(8f))
        contentDescription = "$title. $caption"
        setOnClickListener { onClick() }
    }
    val image = ImageView(this).apply {
        scaleType = ImageView.ScaleType.CENTER_CROP
        setBackgroundColor(ui.surface)
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }
    val width = ui.dp(if (ui.tv) 60f else 48f)
    val loader = artworkLoader()
    val url = poster?.let { loader?.resolve(it) }
    if (url == null) image.visibility = View.GONE
    card.addView(image, LinearLayout.LayoutParams(width, width * 3 / 2).apply { marginEnd = ui.dp(14f) })
    val texts = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    ui.text(texts, title).apply { importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO }
    ui.text(texts, caption, small = true, color = ui.muted).apply { importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO }
    card.addView(texts, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
    parent.addView(card, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
        setMargins(0, ui.dp(5f), 0, ui.dp(5f))
    })
    if (loader != null && url != null) {
        val cached = loader.cached(url)
        if (cached != null) image.setImageBitmap(cached) else page.launch {
            val bitmap: Bitmap? = withContext(Dispatchers.IO) { loader.load(url, width) }
            if (page.live && bitmap != null) image.setImageBitmap(bitmap)
        }
    }
    return card
}

fun MainActivity.library() {
    val p = app.profile ?: return profiles()
    val c = criteria?.takeIf { it.profileId == p.id } ?: LibraryCriteria(p.id)
    criteria = c
    val page = page("Library", back = { finish() }, menu = true)
    watchForUpdates(page) { library() }
    val search = ui.field(page.content, "Search titles and descriptions")
    search.setText(c.q)
    search.contentDescription = "Search the library"
    val filters = ui.row(page.content)
    val kinds = listOf("all" to "All", "movie" to "Films", "series" to "Series")
    for ((id, label) in kinds) ui.chip(filters, if (c.kind == id) "✓ $label" else label) {
        criteria = c.copy(q = search.text.toString(), kind = id); library()
    }
    ui.chip(filters, if (c.available) "✓ Available only" else "Available only") {
        criteria = c.copy(q = search.text.toString(), available = !c.available); library()
    }
    ui.button(page.content, "Search") { criteria = c.copy(q = search.text.toString()); library() }
    val results = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    page.content.addView(results)
    val params = buildList {
        if (c.q.isNotBlank()) add("q=" + enc(c.q.trim()))
        if (c.kind != "all") add("kind=" + c.kind)
        if (c.available) add("available=true")
    }
    val path = if (params.isEmpty()) "catalogue" else "catalogue?" + params.joinToString("&")
    load(page, "the library", retry = { library() }) {
        val titles = call(page, p.id) { api -> Title.readList(api.array(path, p.id)) }
        if (!page.live) return@load
        if (titles.isEmpty()) ui.text(results, if (params.isEmpty()) "This library has no titles yet." else "No titles match.")
        else ui.text(results, "${titles.size} ${if (titles.size == 1) "title" else "titles"}", small = true, color = ui.muted)
        showTitles(page, results, titles, 0)
        focusFirst(page)
    }
}

private fun MainActivity.showTitles(page: MainActivity.Page, parent: LinearLayout, titles: List<Title>, from: Int) {
    val end = minOf(titles.size, from + 60)
    for (t in titles.subList(from, end)) card(page, parent, t.name, titleCaption(t), t.poster) { go { details(t.id) } }
    if (end < titles.size) {
        lateinit var more: View
        more = ui.button(parent, "Show more titles (${titles.size - end} left)") {
            parent.removeView(more)
            showTitles(page, parent, titles, end)
        }
    }
}

fun MainActivity.details(titleId: String) {
    val p = app.profile ?: return profiles()
    val page = page("Title", back = { go { library() } }, menu = true)
    load(page, "title details", retry = { go { details(titleId) } }) {
        val t = call(page, p.id) { api -> Title.read(api.obj("titles/" + enc(titleId), profile = p.id)) }
        if (!page.live) return@load
        ui.heading(page.content, t.name)
        ui.text(page.content, listOfNotNull(
            t.year.takeIf { it > 0 }?.toString(), if (t.isSeries) "Series" else "Film", t.ageRating?.let { "Age $it+" },
            t.genres.takeIf { it.isNotEmpty() }?.joinToString(", "), t.resolution,
        ).joinToString(" · "), small = true, color = ui.muted)
        if (t.overview.isNotBlank()) ui.text(page.content, t.overview)
        if (t.isSeries) seriesBody(page, t) else filmBody(page, t)
    }
}

private suspend fun MainActivity.versionsFor(page: MainActivity.Page, profileId: String, t: Title, episode: Episode?): MediaVersionList =
    call(page, profileId) { api ->
        MediaVersionList.read(
            api.obj("media-versions/" + enc(t.id) + (episode?.let { "?episode=" + enc(it.id) } ?: ""), profile = profileId),
        )
    }

private suspend fun MainActivity.filmBody(page: MainActivity.Page, t: Title) {
    if (!t.isPlayable) {
        ui.text(page.content, "No playable file is available for this film right now. It may be missing, unreadable or not acquired yet.")
        focusFirst(page)
        return
    }
    val p = profile
    val list = versionsFor(page, p.id, t, null)
    if (!page.live) return
    playButtons(page, t, null, list)
}

private fun MainActivity.playButtons(page: MainActivity.Page, t: Title, episode: Episode?, list: MediaVersionList) {
    val chosen = list.preferred()
    if (chosen == null || list.versions.isEmpty()) {
        ui.text(page.content, if (episode == null) "No playable version is available for this film right now." else "This episode has no playable file right now.")
        focusFirst(page)
        return
    }
    if (list.selectionUnavailable) ui.text(page.content, "The version you last watched is no longer available. Lantern will play the default version.", small = true, color = ui.muted)
    val resume = chosen.resumePoint()
    if (resume > 0) {
        ui.button(page.content, "Resume at ${clock(resume)}") { go { PlayerScreen.vod(this, t, episode, chosen, resume, list) } }
        ui.button(page.content, "Play from the beginning") { go { PlayerScreen.vod(this, t, episode, chosen, 0.0, list) } }
    } else ui.button(page.content, "Play") { go { PlayerScreen.vod(this, t, episode, chosen, 0.0, list) } }
    ui.text(page.content, chosen.summary(), small = true, color = ui.muted)
    if (chosen.isRange) ui.text(page.content, "This episode plays from a reviewed range of a combined file, in Auto only.", small = true, color = ui.muted)
    if (chosen.isParts) ui.text(page.content, local.lantern.client.playback.SessionCheck.PARTS_MODE_REASON, small = true, color = ui.muted)
    if (list.versions.size > 1) ui.button(page.content, "Choose version (${list.versions.size})") { go { versions(t, episode) } }
    focusFirst(page)
}

fun MainActivity.versions(t: Title, episode: Episode?) {
    val p = app.profile ?: return profiles()
    val page = page(if (episode != null) "${t.name} · ${episode.name}" else t.name, back = { go { if (episode != null) episode(t.id, episode.id) else details(t.id) } }, menu = true)
    ui.text(page.content, "Different editions can have different running times and timing. Each version keeps its own position.")
    load(page, "versions", retry = { go { versions(t, episode) } }) {
        val list = versionsFor(page, p.id, t, episode)
        if (!page.live) return@load
        for (v in list.versions) {
            val start = v.resumePoint()
            ui.button(page.content, "${v.summary()} · ${if (start > 0) "Resume at ${clock(start)}" else "Start"}" + if (v.selected) " · Last watched" else "") {
                go { PlayerScreen.vod(this, t, episode, v, start, list) }
            }
            v.note?.let { ui.text(page.content, it, small = true, color = ui.muted) }
        }
        focusFirst(page)
    }
}

private fun episodeCaption(e: Episode) = listOfNotNull(
    "S${e.season} E${e.number}", e.name,
    when {
        !e.isPlayable -> "Unavailable"
        e.completed -> "Watched"
        e.position > 0 -> "Resume at ${clock(e.position)}"
        e.duration > 0 -> clock(e.duration)
        else -> null
    },
).joinToString(" · ")

private fun MainActivity.seriesBody(page: MainActivity.Page, t: Title) {
    val next = t.playEpisodeId?.let { id -> t.episodes.firstOrNull { it.id == id } }
    if (next != null && next.isPlayable) ui.button(page.content, (if (next.position > 0 && !next.completed) "Continue · " else "Next · ") + episodeCaption(next)) {
        go { episode(t.id, next.id) }
    }
    if (t.seasons.isEmpty() && t.episodes.isEmpty()) ui.text(page.content, "No seasons are known for this series yet.")
    val seasons = (t.seasons.map { it.number } + t.episodes.map { it.season }).distinct().sortedWith(compareBy({ it == 0 }, { it }))
    for (number in seasons) {
        val season = t.seasons.firstOrNull { it.number == number }
        ui.text(page.content, season?.name?.takeIf { it.isNotBlank() } ?: if (number == 0) "Specials" else "Season $number").apply { setTextColor(ui.accent) }
        val episodes = t.episodes.filter { it.season == number }.sortedBy { it.number }
        if (season != null && !season.loaded && episodes.isEmpty())
            ui.text(page.content, "The episode list for this season is not loaded on the server yet.", small = true, color = ui.muted)
        for (e in episodes) ui.button(page.content, episodeCaption(e)) { go { episode(t.id, e.id) } }
    }
    focusFirst(page)
}

fun MainActivity.episode(titleId: String, episodeId: String) {
    val p = app.profile ?: return profiles()
    val page = page("Episode", back = { go { details(titleId) } }, menu = true)
    load(page, "the episode", retry = { go { episode(titleId, episodeId) } }) {
        val t = call(page, p.id) { api -> Title.read(api.obj("titles/" + enc(titleId), profile = p.id)) }
        if (!page.live) return@load
        val e = t.episodes.firstOrNull { it.id == episodeId } ?: throw IllegalStateException("This episode is no longer listed for this series.")
        ui.heading(page.content, "${t.name} · S${e.season} E${e.number}")
        ui.text(page.content, e.name)
        if (!e.isPlayable) {
            ui.text(page.content, "This episode has no playable file right now. Lantern does not skip to another episode automatically.")
            focusFirst(page)
            return@load
        }
        val list = versionsFor(page, p.id, t, e)
        if (!page.live) return@load
        playButtons(page, t, e, list)
    }
}

/** The following known episode in season/number order (Specials last), or null. */
fun nextEpisode(t: Title, current: Episode): Episode? {
    val ordered = t.episodes.sortedWith(compareBy({ it.season == 0 }, { it.season }, { it.number }))
    val i = ordered.indexOfFirst { it.id == current.id }
    return if (i < 0) null else ordered.getOrNull(i + 1)
}
