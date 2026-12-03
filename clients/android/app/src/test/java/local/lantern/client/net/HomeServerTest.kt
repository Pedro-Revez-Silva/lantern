package local.lantern.client.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class HomeServerTest {
    private val baked = "https://HOME.example.net:443/"

    @Test fun freshInstallConnectsToBakedOrigin() {
        assertEquals("https://home.example.net", firstLaunchHome(null, null, baked)?.value)
    }

    @Test fun existingAddressTakesPrecedenceOnUpdate() {
        val saved = ServerOrigin.parse("https://previous.example.net/", false).origin
        assertNull(firstLaunchHome(saved, null, baked))
    }

    @Test fun explicitDownloadPageLinkTakesPrecedenceOnFirstInstall() {
        assertNull(firstLaunchHome(null, "https://other.example.net", baked))
    }

    @Test fun genericBuildAndUnsafeAddressesDoNotStartPairing() {
        for (address in listOf("", "http://127.0.0.1", "https://home.example.net/library")) {
            assertNull(address, firstLaunchHome(null, null, address))
        }
    }
}
