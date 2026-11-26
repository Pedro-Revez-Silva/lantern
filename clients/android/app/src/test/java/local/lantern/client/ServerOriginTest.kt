package local.lantern.client

import local.lantern.client.net.ServerOrigin
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test

class ServerOriginTest {
    private fun ok(input: String, cleartext: Boolean = false) = ServerOrigin.parse(input, cleartext).origin!!.value
    private fun problem(input: String, cleartext: Boolean = false) = ServerOrigin.parse(input, cleartext).problem

    @Test fun httpsOriginsNormalize() {
        assertEquals("https://lantern.example.net", ok("https://Lantern.Example.net/"))
        assertEquals("https://lantern.example.net:8443", ok(" https://lantern.example.net:8443 "))
        assertEquals("https://lantern.example.net", ok("https://lantern.example.net:443"))
    }

    @Test fun cleartextNeedsExplicitLocalChoice() {
        assertSame(ServerOrigin.Problem.CleartextNotChosen, problem("http://192.168.1.20:4317"))
        assertEquals("http://192.168.1.20:4317", ok("http://192.168.1.20:4317", cleartext = true))
        assertEquals("http://10.0.2.2:4317", ok("http://10.0.2.2:4317", cleartext = true))
        assertEquals("http://lantern.local", ok("http://lantern.local", cleartext = true))
        assertSame(ServerOrigin.Problem.CleartextPublic, problem("http://lantern.example.net", cleartext = true))
        assertSame(ServerOrigin.Problem.CleartextPublic, problem("http://8.8.8.8", cleartext = true))
        assertSame(ServerOrigin.Problem.CleartextPublic, problem("http://172.32.0.1", cleartext = true))
    }

    @Test fun refusesCredentialsPathsAndOtherSchemes() {
        assertSame(ServerOrigin.Problem.Credentials, problem("https://user:pass@lantern.example.net"))
        assertSame(ServerOrigin.Problem.Credentials, problem("https://user@lantern.example.net"))
        assertSame(ServerOrigin.Problem.Path, problem("https://lantern.example.net/api"))
        assertSame(ServerOrigin.Problem.Path, problem("https://lantern.example.net/?x=1"))
        assertSame(ServerOrigin.Problem.Path, problem("https://lantern.example.net/#f"))
        assertSame(ServerOrigin.Problem.Scheme, problem("ftp://lantern.example.net"))
        assertSame(ServerOrigin.Problem.Scheme, problem("file:///etc"))
        assertSame(ServerOrigin.Problem.Malformed, problem("lantern.example.net"))
        assertSame(ServerOrigin.Problem.Empty, problem("   "))
    }

    @Test fun restoreOnlyAcceptsExactStoredOrigins() {
        assertEquals("http://10.0.2.2:4317", ServerOrigin.restore("http://10.0.2.2:4317")!!.value)
        assertEquals("https://lantern.example.net", ServerOrigin.restore("https://lantern.example.net")!!.value)
        assertNull(ServerOrigin.restore("http://lantern.example.net"))
        assertNull(ServerOrigin.restore("https://lantern.example.net/path"))
    }
}
