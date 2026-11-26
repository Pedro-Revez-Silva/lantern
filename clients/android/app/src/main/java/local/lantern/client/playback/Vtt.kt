package local.lantern.client.playback

/**
 * Minimal WebVTT cue reader for Lantern's own caption routes (sidecars,
 * embedded text tracks, session-clipped range captions). Cue settings and
 * markup are ignored; text is shown as plain lines. Times are seconds on the
 * same clock as the playback position (episode-relative for ranges).
 */
object Vtt {
    data class Cue(val start: Double, val end: Double, val text: String)

    private val TIMING = Regex("^\\s*((?:\\d+:)?\\d{1,2}:\\d{2}[.,]\\d{1,3})\\s+-->\\s+((?:\\d+:)?\\d{1,2}:\\d{2}[.,]\\d{1,3})")
    private val TAG = Regex("<[^>]{0,200}>")

    fun parse(text: String, maxCues: Int = 20000): List<Cue> {
        val lines = text.replace("\r\n", "\n").replace('\r', '\n').split('\n')
        val cues = ArrayList<Cue>()
        var i = 0
        while (i < lines.size && cues.size < maxCues) {
            val match = TIMING.find(lines[i])
            if (match == null) {
                i++; continue
            }
            val start = time(match.groupValues[1])
            val end = time(match.groupValues[2])
            i++
            val body = StringBuilder()
            while (i < lines.size && lines[i].isNotBlank()) {
                if (body.isNotEmpty()) body.append('\n')
                body.append(unescape(TAG.replace(lines[i], "")))
                i++
            }
            if (start != null && end != null && end > start && body.isNotEmpty()) cues += Cue(start, end, body.toString())
        }
        cues.sortBy { it.start }
        return cues
    }

    fun active(cues: List<Cue>, position: Double): String =
        cues.filter { position >= it.start && position < it.end }.joinToString("\n") { it.text }

    private fun time(value: String): Double? {
        val parts = value.replace(',', '.').split(':')
        return try {
            when (parts.size) {
                2 -> parts[0].toInt() * 60 + parts[1].toDouble()
                3 -> parts[0].toInt() * 3600 + parts[1].toInt() * 60 + parts[2].toDouble()
                else -> null
            }
        } catch (_: NumberFormatException) {
            null
        }
    }

    private fun unescape(s: String) = s.replace("&lt;", "<").replace("&gt;", ">").replace("&nbsp;", " ").replace("&amp;", "&")
}

/** Language tag normalization used to match the saved subtitle preference (`trackLanguage`). */
object Languages {
    private val aliases = mapOf(
        "eng" to "en", "por" to "pt", "spa" to "es", "fra" to "fr", "fre" to "fr", "deu" to "de", "ger" to "de",
        "ita" to "it", "jpn" to "ja", "kor" to "ko", "zho" to "zh", "chi" to "zh", "rus" to "ru",
    )

    private val TAG = Regex("^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$")

    fun normalize(value: String?): String {
        if (value == null) return "und"
        val tag = value.trim().replace('_', '-').lowercase()
        if (!TAG.matches(tag) || tag == "off" || tag == "und") return "und"
        val parts = tag.split('-')
        return (listOf(aliases[parts[0]] ?: parts[0]) + parts.drop(1)).joinToString("-")
    }

    /** Exact tag equality after normalization: generic `pt` never matches `pt-PT` or `pt-BR`. */
    fun matches(track: String?, preference: String?): Boolean {
        val a = normalize(track)
        val b = normalize(preference)
        return a != "und" && b != "off" && b != "original" && a == b
    }
}
