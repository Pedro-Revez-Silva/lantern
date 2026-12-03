package local.lantern.client.store

import local.lantern.client.net.ServerOrigin
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ServerListTest {
    private val home = requireNotNull(ServerOrigin.restore("https://home.example.net"))
    private val other = requireNotNull(ServerOrigin.restore("http://127.0.0.1:41490"))
    private val third = requireNotNull(ServerOrigin.restore("https://third.example.net"))

    @Test fun migrationKeepsTheLegacyAddressSelectedAndBoundToItsExistingCredential() {
        val migrated = ServerList.load(null, other.value, home)
        assertEquals(listOf(home, other), migrated.origins)
        assertEquals(other, migrated.selected)
        assertEquals(other, migrated.legacy)
        assertEquals(migrated, ServerList.load(migrated.encode(), other.value, home))
    }

    @Test fun homeAndLegacyAddressAreDeduplicated() {
        assertEquals(listOf(home), ServerList.load(null, home.value, home).origins)
    }

    @Test fun freshHomeAllowsAnInitialExplicitAddress() {
        val fresh = ServerList.load(null, null, home)
        assertEquals(listOf(home), fresh.origins)
        assertNull(fresh.selected)
    }

    @Test fun switchingDoesNotLoseOtherServersAndPersistsTheLastUsed() {
        val selected = ServerList.load(null, other.value, home).select(third).select(home)
        assertEquals(listOf(home, other, third), selected.origins)
        assertEquals(home, selected.selected)
        assertEquals(other, selected.legacy)
        assertEquals(selected, ServerList.load(selected.encode(), other.value, home))
    }

    @Test fun removingTheCurrentServerSelectsARemainingServer() {
        val list = ServerList.load(null, other.value, home).select(third).remove(third)
        assertEquals(listOf(home, other), list.origins)
        assertEquals(home, list.selected)
        assertEquals(home, list.remove(other).selected)
    }

    @Test fun removedAddressesStayRemovedOnRestart() {
        val empty = ServerList.load(null, other.value, home).remove(other).remove(home)
        val restored = ServerList.load(empty.encode(), other.value, home)
        assertEquals(emptyList<ServerOrigin>(), restored.origins)
        assertNull(restored.selected)
    }
}
