package local.lantern.client.playback

import org.json.JSONArray
import org.json.JSONObject

/**
 * Kotlin port of the shared capability contract `lantern-vod-capabilities-1`
 * (src/lib/playback-capabilities.ts, docs/playback-capabilities.md).
 *
 * This Android client has no evidence source the server contract accepts:
 * the accepted sources are browser MediaCapabilities/MediaSource, Samsung
 * AVPlay observations and `not-checked`. Android MediaCodec answers are not
 * a contract source, so the app reports `not-checked` with reason `no-api`
 * and every rung `unknown`. That keeps the authorized ladder unchanged and
 * never claims checked decoder support.
 */
object Capabilities {
    const val CONTRACT = "lantern-vod-capabilities-1"
    private val ID = Regex("^\\d{1,4}$")
    private val CODEC = Regex("^avc1\\.[0-9A-Fa-f]{6}$")
    private val BINDING = Regex("^[a-f0-9]{32}$")

    data class Observation(val id: String, val decode: String, val smooth: Boolean?)
    data class Evidence(val source: String, val reason: String?, val levels: List<Observation>) {
        fun toJson(): JSONObject = JSONObject().apply {
            put("contract", CONTRACT)
            put("source", source)
            if (reason != null) put("reason", reason)
            put("levels", JSONArray(levels.map { JSONObject().put("id", it.id).put("decode", it.decode).put("smooth", it.smooth ?: JSONObject.NULL) }))
        }
    }

    data class Level(val id: String, val height: Int, val raw: JSONObject)
    data class Removal(val id: String, val height: Int, val reason: String)
    data class Decision(
        val source: String,
        val reason: String?,
        val state: String,
        val allowed: List<String>,
        val removed: List<Removal>,
        val bound: Int?,
        val unchecked: List<String>,
    ) {
        fun toJson(includeUnchecked: Boolean): JSONObject = JSONObject().apply {
            put("source", source)
            put("reason", reason ?: JSONObject.NULL)
            put("state", state)
            put("allowed", JSONArray(allowed))
            put("removed", JSONArray(removed.map { JSONObject().put("id", it.id).put("height", it.height).put("reason", it.reason) }))
            put("bound", bound ?: JSONObject.NULL)
            if (includeUnchecked) put("unchecked", JSONArray(unchecked))
        }
    }

    sealed class Outcome {
        data class Allowed(val decision: Decision) : Outcome()
        data class Refused(val removed: List<Removal>) : Outcome()
    }

    /** True for a well-formed Auto offer (`isAdaptiveOffer`). */
    fun isAdaptiveOffer(value: Any?): Boolean {
        val v = value as? JSONObject ?: return false
        if (v.opt("contract") != CONTRACT || v.opt("output") != "adaptive" || v.opt("state") != "offered" ||
            v.opt("container") != "mpegts"
        ) return false
        if (v.has("binding") && !(v.opt("binding") is String && BINDING.matches(v.optString("binding")))) return false
        val levels = v.opt("levels") as? JSONArray ?: return false
        if (levels.length() !in 1..8) return false
        for (i in 0 until levels.length()) {
            val l = levels.opt(i) as? JSONObject ?: return false
            val id = l.opt("id") as? String ?: return false
            if (!ID.matches(id)) return false
            for (k in listOf("height", "width", "videoHeight", "bitrate", "bandwidth")) {
                val n = (l.opt(k) as? Number)?.toDouble() ?: return false
                if (n <= 0 || n != Math.floor(n) || n > 9007199254740991.0) return false
            }
            val fr = (l.opt("frameRate") as? Number)?.toDouble() ?: return false
            if (!fr.isFinite() || fr <= 0 || fr > 60) return false
            val codec = l.opt("videoCodec") as? String ?: return false
            if (!CODEC.matches(codec)) return false
        }
        val audio = v.opt("audio")
        if (audio == JSONObject.NULL) return true
        val a = audio as? JSONObject ?: return false
        return a.opt("codec") == "mp4a.40.2" && (a.opt("sampleRate") as? Number)?.toInt() == 48000 &&
            (a.opt("channels") as? Number)?.toInt() == 2 && (a.opt("bitrate") as? Number)?.toInt() == 128000
    }

    fun levels(offer: JSONObject): List<Level> {
        val a = offer.getJSONArray("levels")
        return (0 until a.length()).map { a.getJSONObject(it).let { l -> Level(l.getString("id"), l.getInt("height"), l) } }
    }

    /** The only evidence this app can truthfully send: nothing was checked. */
    fun notChecked(offer: JSONObject) =
        Evidence("not-checked", "no-api", levels(offer).map { Observation(it.id, "unknown", null) })

    fun decideAuto(levels: List<Level>, evidence: Evidence): Outcome {
        val byId = evidence.levels.associateBy { it.id }
        val removed = mutableListOf<Removal>()
        val decodable = levels.filter { level ->
            if (byId[level.id]?.decode != "unsupported") true else {
                removed += Removal(level.id, level.height, "unsupported"); false
            }
        }
        if (decodable.isEmpty()) return Outcome.Refused(removed)
        val smooth = decodable.filter { byId[it.id]?.smooth != false }
        var allowed = decodable
        if (smooth.isNotEmpty() && smooth.size < decodable.size) {
            val ceiling = smooth.maxOf { it.height }
            allowed = decodable.filter { level ->
                if (level.height <= ceiling) true else {
                    removed += Removal(level.id, level.height, "not-smooth"); false
                }
            }
        }
        removed.sortBy { it.height }
        val observed = evidence.levels.any { it.decode != "unknown" }
        return Outcome.Allowed(
            Decision(
                evidence.source, evidence.reason,
                if (removed.isNotEmpty()) "bounded" else if (observed) "unchanged" else "unknown",
                allowed.map { it.id }, removed.toList(), if (removed.isNotEmpty()) allowed.maxOf { it.height } else null,
                levels.filter { byId[it.id]?.decode == "unknown" }.map { it.id },
            ),
        )
    }

    private val IDENTITY_KEYS = listOf(
        "id", "fileId", "mode", "url", "startTime", "duration", "selectedAudio", "burnInSubtitleTrack",
        "burnInSubtitleMode", "segmentId", "versionKey", "partsId", "sourceKind", "timeline", "parts",
    )

    /** `negotiatedProblem`: null when the negotiated answer matches the offer and our own decision. */
    fun negotiatedProblem(offered: JSONObject, evidence: Evidence, answer: JSONObject): String? {
        val offer = offered.opt("capabilities") as? JSONObject
        if (!isAdaptiveOffer(offer)) return "offer"
        offer!!
        for (key in IDENTITY_KEYS) if (!Json.same(offered.opt(key), answer.opt(key))) return key
        val got = answer.opt("capabilities") as? JSONObject ?: return "capabilities"
        if (got.opt("contract") != CONTRACT || got.opt("output") != "adaptive" || got.opt("state") != "negotiated" ||
            !Json.same(got.opt("levels"), offer.opt("levels")) || !Json.same(got.opt("audio"), offer.opt("audio")) ||
            !Json.same(got.opt("binding"), offer.opt("binding")) || !Json.same(got.opt("container"), offer.opt("container"))
        ) return "capabilities"
        val expected = decideAuto(levels(offer), evidence) as? Outcome.Allowed ?: return "decision"
        val decision = got.opt("decision") as? JSONObject ?: return "decision"
        if (!Json.same(decision, expected.decision.toJson(includeUnchecked = decision.has("unchecked")))) return "decision"
        val served = offered.optJSONArray("levels") ?: return "levels"
        val servedById = (0 until served.length()).associate { served.getJSONObject(it).let { l -> l.optString("id") to l } }
        val answered = answer.optJSONArray("levels") ?: return "levels"
        if (answered.length() != expected.decision.allowed.size) return "levels"
        for (i in 0 until answered.length()) {
            val l = answered.optJSONObject(i) ?: return "levels"
            if (l.optString("id") != expected.decision.allowed[i] || !Json.same(l, servedById[l.optString("id")])) return "levels"
        }
        return null
    }

    /** Viewer copy for the device check of one session (Android wording of `capabilityNotice`). */
    fun notice(capabilities: JSONObject?): String {
        if (capabilities == null) return "This Lantern server did not check device decoding for this playback."
        val output = capabilities.optString("output")
        if (output != "adaptive")
            return "${if (output == "remux") "Remux" else "Original"} is not checked against this device: Lantern cannot state the copied video’s exact codec string, so the device decides when it opens. This is still your choice."
        val decision = capabilities.optJSONObject("decision")
            ?: return "Device decoding was not checked for this playback."
        return when (decision.optString("state")) {
            "unknown" -> "Device decoding was not checked: this Android app has no decoder check that this Lantern server accepts. Auto keeps its usual qualities."
            "unchanged" -> "This device reported support for some Auto qualities; others were not checked. Auto keeps its usual qualities."
            else -> "Auto stays at or below ${decision.opt("bound")}p after the device check."
        }
    }
}

/** Structural JSON equality (`JSON.stringify(a) === JSON.stringify(b)` without key-order sensitivity). */
object Json {
    fun same(a: Any?, b: Any?): Boolean {
        val x = if (a == null || a == JSONObject.NULL) null else a
        val y = if (b == null || b == JSONObject.NULL) null else b
        if (x == null || y == null) return x == null && y == null
        if (x is Number && y is Number) return x.toDouble() == y.toDouble()
        if (x is JSONObject && y is JSONObject) {
            // JSON.stringify omits undefined values only; explicit nulls are compared.
            val keys = x.keys().asSequence().toSet() + y.keys().asSequence().toSet()
            return keys.all { k -> x.has(k) == y.has(k) && same(x.opt(k), y.opt(k)) }
        }
        if (x is JSONArray && y is JSONArray)
            return x.length() == y.length() && (0 until x.length()).all { same(x.opt(it), y.opt(it)) }
        return x == y
    }
}
