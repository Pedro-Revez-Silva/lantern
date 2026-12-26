package local.lantern.client.model

import org.json.JSONObject

data class PresentationPerson(val name: String, val role: String, val image: String) {
    fun initials(): String {
        val words = name.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
        if (words.isEmpty()) return "?"
        val first = words.first().codePointAt(0)
        val last = if (words.size > 1) words.last().codePointAt(0) else words.first().codePointAt(words.first().length - 1)
        return String(Character.toChars(first)) + String(Character.toChars(last))
    }

    companion object {
        fun read(o: JSONObject) = PresentationPerson(o.optString("name"), o.optString("role"), o.optString("image"))
    }
}

data class TitlePresentationFacts(
    val tagline: String,
    val overview: String,
    val released: String,
    val runtime: Int?,
    val genres: List<String>,
    val studios: List<String>,
    val languages: List<String>,
    val certification: String?,
    val backdrop: String,
    val seasons: Int?,
    val episodes: Int?,
    val status: String,
    val lastAired: String,
) {
    companion object {
        fun read(o: JSONObject) = TitlePresentationFacts(
            tagline = o.optString("tagline"),
            overview = o.optString("overview"),
            released = o.optString("released"),
            runtime = o.exactIntOrNull("runtime"),
            genres = o.strictStringList("genres"),
            studios = o.strictStringList("studios"),
            languages = o.strictStringList("languages"),
            certification = o.strOrNull("certification"),
            backdrop = o.optString("backdrop"),
            seasons = o.exactIntOrNull("seasons"),
            episodes = o.exactIntOrNull("episodes"),
            status = o.optString("status"),
            lastAired = o.optString("lastAired"),
        )
    }
}

data class RelatedTitle(
    val titleId: String,
    val name: String,
    val kind: String,
    val year: Int,
    val overview: String,
    val poster: String,
    val backdrop: String,
    val library: String?,
    val requested: Boolean,
) {
    companion object {
        fun read(o: JSONObject): RelatedTitle? {
            val titleId = o.strOrNull("titleId")?.takeIf { it.isNotBlank() } ?: return null
            val kind = o.optString("kind").takeIf { it == "movie" || it == "series" } ?: "movie"
            return RelatedTitle(
                titleId,
                o.optString("name"),
                kind,
                o.exactIntOrNull("year") ?: 0,
                o.optString("overview"),
                o.optString("poster"),
                o.optString("backdrop"),
                o.strOrNull("library")?.takeIf { it.isNotEmpty() },
                o.boolOr("requested", false),
            )
        }
    }
}

data class TitlePresentation(
    val state: String,
    val message: String,
    val facts: TitlePresentationFacts?,
    val cast: List<PresentationPerson>,
    val crew: List<PresentationPerson>,
    val related: List<RelatedTitle>,
) {
    companion object {
        private val STATES = setOf("ready", "unidentified", "unavailable")

        fun read(o: JSONObject): TitlePresentation {
            val state = o.str("state")
            if (state !in STATES) unreadable()
            val facts = if (!o.has("facts") || o.opt("facts") == JSONObject.NULL) null else {
                o.objOrNull("facts")?.let(TitlePresentationFacts::read) ?: unreadable()
            }
            val related = o.optJSONArray("related")?.let { array -> array.mapObjects(RelatedTitle::read).filterNotNull() } ?: emptyList()
            return TitlePresentation(
                state,
                o.optString("message"),
                facts,
                o.optJSONArray("cast")?.mapObjects(PresentationPerson::read) ?: emptyList(),
                o.optJSONArray("crew")?.mapObjects(PresentationPerson::read) ?: emptyList(),
                related,
            )
        }
    }
}

data class SeasonEpisodePresentation(
    val episodeId: String,
    val name: String,
    val overview: String,
    val still: String,
    val runtime: Int?,
) {
    companion object {
        fun read(o: JSONObject) = SeasonEpisodePresentation(
            o.str("episodeId"),
            o.optString("name"),
            o.optString("overview"),
            o.optString("still"),
            o.exactIntOrNull("runtime"),
        )
    }
}

data class SeasonPresentation(val state: String, val episodes: List<SeasonEpisodePresentation>) {
    companion object {
        private val STATES = setOf("ready", "unmapped", "unidentified", "unavailable")

        fun read(o: JSONObject): SeasonPresentation {
            val state = o.str("state")
            if (state !in STATES) unreadable()
            return SeasonPresentation(state, o.arr("episodes").mapObjects(SeasonEpisodePresentation::read))
        }
    }
}
