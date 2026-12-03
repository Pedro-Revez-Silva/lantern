package local.lantern.client.store

import local.lantern.client.net.ServerOrigin
import org.json.JSONArray
import org.json.JSONObject

@ConsistentCopyVisibility
internal data class ServerList private constructor(
    val origins: List<ServerOrigin>,
    val selected: ServerOrigin?,
    val legacy: ServerOrigin?,
) {
    fun select(origin: ServerOrigin): ServerList = copy(origins = (origins + origin).distinct(), selected = origin)

    fun remove(origin: ServerOrigin): ServerList {
        val remaining = origins - origin
        return copy(origins = remaining, selected = if (selected == origin) remaining.firstOrNull() else selected)
    }

    fun encode(): String = JSONObject()
        .put("origins", JSONArray(origins.map { it.value }))
        .put("selected", selected?.value)
        .put("legacy", legacy?.value)
        .toString()

    companion object {
        fun load(stored: String?, legacyOrigin: String?, home: ServerOrigin?): ServerList {
            val saved = stored?.let { runCatching { JSONObject(it) }.getOrNull() }
            val origins = saved?.optJSONArray("origins")
            if (saved != null && origins != null) {
                val known = (0 until origins.length()).mapNotNull { ServerOrigin.restore(origins.optString(it)) }.distinct()
                val selected = ServerOrigin.restore(saved.optString("selected"))?.takeIf { it in known }
                return ServerList(known, selected, ServerOrigin.restore(saved.optString("legacy")))
            }
            val legacy = legacyOrigin?.let(ServerOrigin::restore)
            return ServerList(listOfNotNull(home, legacy).distinct(), legacy, legacy)
        }
    }
}
