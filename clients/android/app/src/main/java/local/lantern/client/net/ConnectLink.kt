package local.lantern.client.net

import java.net.URI
import java.net.URLDecoder

internal fun suggestedServer(link: String): String? {
    val uri = runCatching { URI(link) }.getOrNull() ?: return null
    if (uri.scheme != "lantern" || uri.rawAuthority != "connect" || !uri.rawPath.isNullOrEmpty() || uri.rawFragment != null) return null
    val query = uri.rawQuery ?: return null
    if (!query.startsWith("server=") || query.contains('&')) return null
    val address = runCatching { URLDecoder.decode(query.substringAfter('='), "UTF-8") }.getOrNull() ?: return null
    return ServerOrigin.parse(address, allowLocalCleartext = false).origin?.value
}
