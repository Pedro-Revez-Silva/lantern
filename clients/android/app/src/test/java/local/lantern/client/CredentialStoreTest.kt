package local.lantern.client

import local.lantern.client.store.CredentialStore
import local.lantern.client.store.SecretBox
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Software AES-GCM standing in for Android Keystore (JVM tests only). */
class FakeBox : SecretBox {
    var key: SecretKey? = null
    var destroyed = 0
    var refuse = false
    override fun seal(plain: ByteArray, aad: ByteArray): ByteArray? {
        if (refuse) return null
        val k = key ?: KeyGenerator.getInstance("AES").apply { init(256) }.generateKey().also { key = it }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, k)
        c.updateAAD(aad)
        return c.iv + c.doFinal(plain)
    }
    override fun open(sealed: ByteArray, aad: ByteArray): ByteArray? {
        val k = key ?: return null
        return try {
            val c = Cipher.getInstance("AES/GCM/NoPadding")
            c.init(Cipher.DECRYPT_MODE, k, GCMParameterSpec(128, sealed, 0, 12))
            c.updateAAD(aad)
            c.doFinal(sealed, 12, sealed.size - 12)
        } catch (_: Exception) { null }
    }
    override fun destroy() { key = null; destroyed++ }
}

class CredentialStoreTest {
    @get:Rule val folder = TemporaryFolder()
    private val token = "0123456789abcdef".repeat(4)
    private val origin = "https://lantern.example.net"
    private var now = 1_000_000L

    private fun store(box: FakeBox) = CredentialStore(folder.root.resolve("cred.bin"), box) { now }

    @Test fun rememberedCredentialRoundTripsSealedOnly() {
        val box = FakeBox()
        val s = store(box)
        assertTrue(s.remember(origin, token, now + 1000))
        val bytes = folder.root.resolve("cred.bin").readBytes()
        assertFalse(String(bytes, Charsets.ISO_8859_1).contains(token))
        assertEquals(token, s.read(origin)!!.token)
    }

    @Test fun anotherOriginOrExpiryNeverAuthenticates() {
        val box = FakeBox()
        val s = store(box)
        s.remember(origin, token, now + 1000)
        assertNull(s.read("https://other.example.net"))
        assertFalse(folder.root.resolve("cred.bin").exists())
        s.remember(origin, token, now + 1000)
        now += 2000
        assertNull(s.read(origin))
        assertFalse(folder.root.resolve("cred.bin").exists())
    }

    @Test fun lostKeyOrRestoredRecordFailsClosed() {
        val box = FakeBox()
        val s = store(box)
        s.remember(origin, token, now + 1000)
        box.key = null // e.g. backup restored onto another device, or key invalidated
        assertNull(s.read(origin))
        assertFalse(folder.root.resolve("cred.bin").exists())
        assertTrue(box.destroyed > 0)
    }

    @Test fun tamperedRecordFailsClosed() {
        val box = FakeBox()
        val s = store(box)
        s.remember(origin, token, now + 1000)
        val file = folder.root.resolve("cred.bin")
        val bytes = file.readBytes()
        bytes[bytes.size - 1] = (bytes[bytes.size - 1].toInt() xor 1).toByte()
        file.writeBytes(bytes)
        assertNull(s.read(origin))
        assertFalse(file.exists())
    }

    @Test fun refusesMalformedTokensAndUnavailableStorage() {
        val box = FakeBox()
        val s = store(box)
        assertFalse(s.remember(origin, "not-a-token", now + 1000))
        assertFalse(s.remember(origin, token, now - 1))
        box.refuse = true
        assertFalse(s.remember(origin, token, now + 1000))
        assertNull(s.read(origin))
    }

    @Test fun forgetRemovesRecordAndKey() {
        val box = FakeBox()
        val s = store(box)
        s.remember(origin, token, now + 1000)
        assertTrue(s.forget())
        assertNull(s.read(origin))
        assertTrue(box.destroyed > 0)
    }
}
