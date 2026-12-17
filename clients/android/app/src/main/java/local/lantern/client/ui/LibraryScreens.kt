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
import local.lantern.client.model.Title
import local.lantern.client.net.Artwork
import java.net.URLEncoder

private var artwork: Pair<String, Artwork>? = null

fun enc(value: String): String = URLEncoder.encode(value, "UTF-8")

fun nextEpisode(t: Title, current: Episode): Episode? {
    val ordered = t.episodes.sortedWith(compareBy({ it.season == 0 }, { it.season }, { it.number }))
    val i = ordered.indexOfFirst { it.id == current.id }
    return if (i < 0) null else ordered.getOrNull(i + 1)
}

private fun MainActivity.artworkLoader(): Artwork? {
    val origin = app.origin ?: return null
    artwork?.let { (key, loader) -> if (key == origin.value) return loader }
    return Artwork(origin).also { artwork = origin.value to it }
}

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
