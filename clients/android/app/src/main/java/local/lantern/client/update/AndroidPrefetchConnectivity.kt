package local.lantern.client.update

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper

internal interface PrefetchConnectivity {
    fun isUnmeteredValidated(): Boolean
    fun start(onChange: () -> Unit)
    fun stop()
}

internal class AndroidPrefetchConnectivity(private val context: Context) : PrefetchConnectivity {
    private var callback: ConnectivityManager.NetworkCallback? = null

    private fun manager(): ConnectivityManager? = context.getSystemService(ConnectivityManager::class.java)

    override fun isUnmeteredValidated(): Boolean {
        val cm = manager() ?: return false
        val network = cm.activeNetwork ?: return false
        val caps = cm.getNetworkCapabilities(network) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) &&
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
    }

    override fun start(onChange: () -> Unit) {
        if (callback != null) return
        val cm = manager() ?: return
        val listener = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = onChange()
            override fun onLost(network: Network) = onChange()
            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) = onChange()
            override fun onUnavailable() = onChange()
        }
        try {
            cm.registerDefaultNetworkCallback(listener, Handler(Looper.getMainLooper()))
            callback = listener
        } catch (_: SecurityException) {
            callback = null
        } catch (_: RuntimeException) {
            callback = null
        }
    }

    override fun stop() {
        val listener = callback ?: return
        callback = null
        runCatching { manager()?.unregisterNetworkCallback(listener) }
    }
}
