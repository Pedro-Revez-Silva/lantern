package local.lantern.client.update

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper

internal interface PrefetchConnectivity {
    val monitoring: Boolean
    fun isUnmeteredValidated(): Boolean
    fun start(onChange: () -> Unit)
    fun stop()
}

internal data class NetworkStatus(val validated: Boolean, val unmetered: Boolean)

internal interface DefaultNetwork {
    fun register(onStatus: (NetworkStatus?) -> Unit)
    fun unregister()
}

internal class MonitoredConnectivity(private val network: DefaultNetwork) : PrefetchConnectivity {
    private var listener: (() -> Unit)? = null
    private var status: NetworkStatus? = null
    private var session = 0

    override var monitoring = false
        private set

    override fun isUnmeteredValidated(): Boolean {
        val current = status
        return monitoring && current != null && current.validated && current.unmetered
    }

    override fun start(onChange: () -> Unit) {
        listener = onChange
        if (monitoring) return
        session += 1
        val mine = session
        status = null
        monitoring = try {
            network.register { next ->
                if (session == mine) {
                    status = next
                    if (monitoring) listener?.invoke()
                }
            }
            true
        } catch (_: RuntimeException) {
            false
        }
        if (!monitoring) {
            session += 1
            status = null
        }
    }

    override fun stop() {
        listener = null
        status = null
        session += 1
        if (!monitoring) return
        monitoring = false
        try {
            network.unregister()
        } catch (_: RuntimeException) {
            return
        }
    }
}

internal class AndroidDefaultNetwork(private val context: Context) : DefaultNetwork {
    private var callback: ConnectivityManager.NetworkCallback? = null

    private fun manager(): ConnectivityManager =
        context.getSystemService(ConnectivityManager::class.java) ?: throw IllegalStateException("No connectivity service.")

    override fun register(onStatus: (NetworkStatus?) -> Unit) {
        var tracked: Network? = null
        val listener = object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                tracked = network
                onStatus(
                    NetworkStatus(
                        validated = capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED),
                        unmetered = capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED),
                    ),
                )
            }

            override fun onAvailable(network: Network) {
                if (network != tracked) {
                    tracked = network
                    onStatus(null)
                }
            }

            override fun onLost(network: Network) {
                if (tracked == null || network == tracked) {
                    tracked = null
                    onStatus(null)
                }
            }

            override fun onUnavailable() {
                tracked = null
                onStatus(null)
            }
        }
        manager().registerDefaultNetworkCallback(listener, Handler(Looper.getMainLooper()))
        callback = listener
    }

    override fun unregister() {
        val listener = callback ?: return
        callback = null
        manager().unregisterNetworkCallback(listener)
    }
}
