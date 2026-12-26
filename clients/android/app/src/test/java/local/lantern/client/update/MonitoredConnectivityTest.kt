package local.lantern.client.update

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

internal class FakeNetwork : DefaultNetwork {
    var failure: RuntimeException? = null
    var unregisterFailure: RuntimeException? = null
    var registrations = 0
    var unregistrations = 0
    val sinks = mutableListOf<(NetworkStatus?) -> Unit>()
    private var sink: ((NetworkStatus?) -> Unit)? = null

    override fun register(onStatus: (NetworkStatus?) -> Unit) {
        failure?.let { throw it }
        registrations += 1
        sink = onStatus
        sinks += onStatus
    }

    override fun unregister() {
        unregistrations += 1
        sink = null
        unregisterFailure?.let { throw it }
    }

    fun emit(status: NetworkStatus?) {
        sink?.invoke(status)
    }
}

class MonitoredConnectivityTest {
    private val good = NetworkStatus(validated = true, unmetered = true)

    @Test fun nothingIsTrustedBeforeTheCallbackIsRegisteredAndReports() {
        val network = FakeNetwork()
        val monitor = MonitoredConnectivity(network)
        assertFalse(monitor.monitoring)
        assertFalse(monitor.isUnmeteredValidated())
        var changes = 0
        monitor.start { changes += 1 }
        assertTrue(monitor.monitoring)
        assertFalse(monitor.isUnmeteredValidated())
        network.emit(good)
        assertTrue(monitor.isUnmeteredValidated())
        assertEquals(1, changes)
    }

    @Test fun bothCapabilitiesAreRequiredAndALostNetworkClearsThem() {
        val network = FakeNetwork()
        val monitor = MonitoredConnectivity(network)
        monitor.start {}
        for (status in listOf(NetworkStatus(true, false), NetworkStatus(false, true), NetworkStatus(false, false), null)) {
            network.emit(good)
            assertTrue(monitor.isUnmeteredValidated())
            network.emit(status)
            assertFalse("$status", monitor.isUnmeteredValidated())
        }
    }

    @Test fun aRegistrationThatThrowsFailsClosedAndCanBeRetried() {
        for (failure in listOf(SecurityException("denied"), IllegalStateException("limit"), RuntimeException("dead system"))) {
            val network = FakeNetwork()
            network.failure = failure
            val monitor = MonitoredConnectivity(network)
            var changes = 0
            monitor.start { changes += 1 }
            assertFalse(monitor.monitoring)
            assertFalse(monitor.isUnmeteredValidated())
            assertEquals(0, changes)

            network.failure = null
            monitor.start { changes += 1 }
            assertTrue(monitor.monitoring)
            assertEquals(1, network.registrations)
            network.emit(good)
            assertTrue(monitor.isUnmeteredValidated())
            assertEquals(1, changes)
        }
    }

    @Test fun startingTwiceRegistersOnceAndKeepsTheNewestListener() {
        val network = FakeNetwork()
        val monitor = MonitoredConnectivity(network)
        var first = 0
        var second = 0
        monitor.start { first += 1 }
        monitor.start { second += 1 }
        assertEquals(1, network.registrations)
        network.emit(good)
        assertEquals(0, first)
        assertEquals(1, second)
    }

    @Test fun stoppingForgetsTheNetworkAndIgnoresCallbacksFromTheEndedRegistration() {
        val network = FakeNetwork()
        val monitor = MonitoredConnectivity(network)
        var changes = 0
        monitor.start { changes += 1 }
        network.emit(good)
        monitor.stop()
        assertFalse(monitor.monitoring)
        assertFalse(monitor.isUnmeteredValidated())
        assertEquals(1, network.unregistrations)
        network.sinks.single()(good)
        assertFalse(monitor.isUnmeteredValidated())
        assertEquals(1, changes)

        monitor.start { changes += 1 }
        assertFalse(monitor.isUnmeteredValidated())
        network.sinks.first()(good)
        assertFalse(monitor.isUnmeteredValidated())
        network.emit(good)
        assertTrue(monitor.isUnmeteredValidated())
        assertEquals(2, changes)
    }

    @Test fun anUnregisterThatThrowsStillStopsMonitoring() {
        val network = FakeNetwork()
        network.unregisterFailure = IllegalArgumentException("not registered")
        val monitor = MonitoredConnectivity(network)
        monitor.start {}
        network.emit(good)
        monitor.stop()
        assertFalse(monitor.monitoring)
        assertFalse(monitor.isUnmeteredValidated())
    }
}
