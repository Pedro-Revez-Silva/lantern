package local.lantern.client.ui

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

object GuideClock {
    private val TIME: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm")

    fun epochMillis(iso: String?): Long? {
        if (iso.isNullOrBlank()) return null
        return try {
            Instant.parse(iso).toEpochMilli()
        } catch (_: Exception) {
            null
        }
    }

    fun progress(serverTime: String?, start: String?, end: String?, elapsedMillis: Long): Float? {
        val server = epochMillis(serverTime) ?: return null
        val from = epochMillis(start) ?: return null
        val to = epochMillis(end) ?: return null
        if (to <= from) return null
        val now = server + elapsedMillis.coerceAtLeast(0L)
        return ((now - from).toDouble() / (to - from).toDouble()).coerceIn(0.0, 1.0).toFloat()
    }

    fun remainingSeconds(serverTime: String?, end: String?, elapsedMillis: Long): Double? {
        val server = epochMillis(serverTime) ?: return null
        val to = epochMillis(end) ?: return null
        val left = (to - (server + elapsedMillis.coerceAtLeast(0L))) / 1000.0
        return left.takeIf { it > 0.0 }
    }

    fun timeLabel(iso: String?): String? {
        val millis = epochMillis(iso) ?: return null
        return try {
            Instant.ofEpochMilli(millis).atZone(ZoneId.systemDefault()).format(TIME)
        } catch (_: Exception) {
            null
        }
    }

    fun rangeLabel(start: String?, end: String?): String? {
        val a = timeLabel(start) ?: return null
        val b = timeLabel(end)
        return if (b == null) a else "$a–$b"
    }
}
