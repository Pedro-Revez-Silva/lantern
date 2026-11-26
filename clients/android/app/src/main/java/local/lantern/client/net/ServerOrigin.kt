package local.lantern.client.net

import java.net.IDN
import java.net.URI
import java.util.Locale

/**
 * The one Lantern server this app talks to: scheme, host and port only.
 *
 * HTTPS is the default and validates certificates normally. Plain HTTP is
 * accepted only when the viewer explicitly chose "unencrypted local network"
 * and the host is a loopback/private/link-local literal or a `.local` name.
 * Paths, queries, fragments and embedded credentials are refused instead of
 * being silently dropped, so nothing typed by the viewer is ever forwarded.
 */
data class ServerOrigin(val scheme: String, val host: String, val port: Int) {
    /** `scheme://host[:port]` with the default port omitted, as browsers serialize origins. */
    val value: String
        get() {
            val defaultPort = if (scheme == "https") 443 else 80
            val hostPart = if (host.contains(':')) "[$host]" else host
            return if (port == defaultPort) "$scheme://$hostPart" else "$scheme://$hostPart:$port"
        }
    val cleartext: Boolean get() = scheme == "http"

    /** True when [url] (absolute) has exactly this origin. */
    fun owns(url: okhttp3.HttpUrl): Boolean =
        url.scheme == scheme && url.host.equals(host, ignoreCase = true) && url.port == port

    override fun toString() = value

    sealed class Problem(val message: String) {
        object Empty : Problem("Enter your Lantern server address.")
        object Malformed : Problem("Use an address such as https://lantern.example.net.")
        object Scheme : Problem("Use an https:// address, or an http:// address on your local network.")
        object Credentials : Problem("Remove the user name or password from the address. Lantern pairs this device with a code instead.")
        object Path : Problem("Use the server address only, without a path, query or fragment.")
        object CleartextNotChosen : Problem("This is an unencrypted http:// address. Turn on “Allow unencrypted local network connection” only if this server is on your own local network.")
        object CleartextPublic : Problem("Unencrypted http:// is allowed only for local network addresses (for example 192.168.x.x, 10.x.x.x or a .local name). Use https:// for other servers.")
    }

    class Result private constructor(val origin: ServerOrigin?, val problem: Problem?) {
        companion object {
            fun ok(origin: ServerOrigin) = Result(origin, null)
            fun refused(problem: Problem) = Result(null, problem)
        }
    }

    companion object {
        fun parse(input: String, allowLocalCleartext: Boolean): Result {
            val text = input.trim()
            if (text.isEmpty()) return Result.refused(Problem.Empty)
            if (text.any { it.isWhitespace() || it.code < 0x20 }) return Result.refused(Problem.Malformed)
            val uri = try {
                URI(text)
            } catch (_: Exception) {
                return Result.refused(Problem.Malformed)
            }
            val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return Result.refused(Problem.Malformed)
            if (scheme != "https" && scheme != "http") return Result.refused(Problem.Scheme)
            if (uri.rawUserInfo != null || text.substringAfter("://").substringBefore('/').contains('@'))
                return Result.refused(Problem.Credentials)
            val path = uri.rawPath ?: ""
            if ((path.isNotEmpty() && path != "/") || uri.rawQuery != null || uri.rawFragment != null)
                return Result.refused(Problem.Path)
            val rawHost = uri.host ?: return Result.refused(Problem.Malformed)
            val host = try {
                IDN.toASCII(rawHost.removePrefix("[").removeSuffix("]"), IDN.USE_STD3_ASCII_RULES).lowercase(Locale.ROOT)
            } catch (_: Exception) {
                return Result.refused(Problem.Malformed)
            }
            if (host.isEmpty() || host.endsWith('.')) return Result.refused(Problem.Malformed)
            val port = if (uri.port == -1) (if (scheme == "https") 443 else 80) else uri.port
            if (port !in 1..65535) return Result.refused(Problem.Malformed)
            if (scheme == "http") {
                if (!allowLocalCleartext) return Result.refused(Problem.CleartextNotChosen)
                if (!isLocalHost(host)) return Result.refused(Problem.CleartextPublic)
            }
            return Result.ok(ServerOrigin(scheme, host, port))
        }

        /** Loopback, RFC 1918, link-local, CGNAT-free private IPv6 (fc00::/7, fe80::/10) or mDNS `.local`. */
        fun isLocalHost(host: String): Boolean {
            if (host == "localhost" || host.endsWith(".local")) return true
            val v4 = host.split('.')
            if (v4.size == 4 && v4.all { part -> part.isNotEmpty() && part.length <= 3 && part.all { it.isDigit() } }) {
                val b = v4.map { it.toInt() }
                if (b.any { it > 255 }) return false
                return b[0] == 127 || b[0] == 10 || (b[0] == 172 && b[1] in 16..31) ||
                    (b[0] == 192 && b[1] == 168) || (b[0] == 169 && b[1] == 254)
            }
            if (host.contains(':')) {
                val h = host.lowercase(Locale.ROOT)
                return h == "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe8") ||
                    h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb")
            }
            return false
        }

        /** Restores a stored origin; anything that no longer validates is refused. */
        fun restore(value: String): ServerOrigin? {
            val cleartext = value.startsWith("http://")
            return parse(value, allowLocalCleartext = cleartext).origin?.takeIf { it.value == value }
        }
    }
}
