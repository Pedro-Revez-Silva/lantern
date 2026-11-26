package local.lantern.client.store

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Authenticated encryption of one small record. Implementations never expose key material. */
interface SecretBox {
    /** Null when sealing is impossible (no secure key available). */
    fun seal(plain: ByteArray, aad: ByteArray): ByteArray?

    /** Null when the record cannot be authenticated (wrong/lost key, tampering, restore). */
    fun open(sealed: ByteArray, aad: ByteArray): ByteArray?

    /** Removes the key; later [open] calls fail closed. */
    fun destroy()
}

/**
 * AES-256-GCM key held by Android Keystore (non-exportable). A restored or
 * copied ciphertext without this device's key cannot be opened, so backup,
 * device migration and key loss all fail closed and require pairing again.
 */
class KeystoreBox(private val alias: String = "lantern.device.v1") : SecretBox {
    private fun keyStore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun key(create: Boolean): SecretKey? {
        val store = keyStore()
        (store.getEntry(alias, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        if (!create) return null
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build(),
        )
        return generator.generateKey()
    }

    override fun seal(plain: ByteArray, aad: ByteArray): ByteArray? {
        return try {
            val key = key(create = true) ?: return null
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key)
            cipher.updateAAD(aad)
            val body = cipher.doFinal(plain)
            val iv = cipher.iv
            if (iv.size != 12) null else iv + body
        } catch (_: Exception) {
            null
        }
    }

    override fun open(sealed: ByteArray, aad: ByteArray): ByteArray? {
        if (sealed.size < 12 + 16) return null
        return try {
            val key = key(create = false) ?: return null
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, sealed, 0, 12))
            cipher.updateAAD(aad)
            cipher.doFinal(sealed, 12, sealed.size - 12)
        } catch (_: Exception) {
            null
        }
    }

    override fun destroy() {
        try {
            keyStore().deleteEntry(alias)
        } catch (_: Exception) {
            // Nothing else to remove; a missing key already fails closed.
        }
    }
}

/**
 * The retained device credential: one sealed record in app-private,
 * no-backup storage, bound to the server origin and grant expiry. Household
 * passwords, profile PINs and pairing codes are never stored. Every operation
 * is serialized, so a slow save can never restore a credential after
 * [forget].
 */
class CredentialStore(
    private val file: File,
    private val box: SecretBox,
    private val now: () -> Long = System::currentTimeMillis,
) {
    data class Saved(val origin: String, val token: String, val expiresAt: Long)

    private val lock = Any()

    fun read(origin: String): Saved? = synchronized(lock) {
        if (!file.exists()) return null
        val sealed = try {
            file.readBytes()
        } catch (_: Exception) {
            null
        }
        val plain = sealed?.takeIf { it.size in 29..4096 }?.let { box.open(it, AAD) }
        if (plain == null) {
            // Restored from elsewhere, tampered, or the key is gone: never used.
            removeLocked(destroyKey = true)
            return null
        }
        val value = try {
            JSONObject(String(plain, Charsets.UTF_8))
        } catch (_: Exception) {
            null
        }
        val saved = value?.let {
            Saved(it.optString("origin"), it.optString("token"), it.optLong("expiresAt", 0))
        }
        if (value == null || value.optInt("version") != 1 || saved == null || saved.origin != origin ||
            !TOKEN.matches(saved.token) || saved.expiresAt <= now()
        ) {
            removeLocked(destroyKey = false)
            return null
        }
        return saved
    }

    /** False when secure storage is unavailable; the connection then lasts for this visit only. */
    fun remember(origin: String, token: String, expiresAt: Long): Boolean = synchronized(lock) {
        if (!TOKEN.matches(token) || expiresAt <= now()) return false
        removeLocked(destroyKey = false)
        val record = JSONObject().put("version", 1).put("origin", origin).put("token", token).put("expiresAt", expiresAt)
        val sealed = box.seal(record.toString().toByteArray(Charsets.UTF_8), AAD) ?: return false
        return try {
            file.parentFile?.mkdirs()
            val temporary = File(file.parentFile, file.name + ".tmp")
            temporary.writeBytes(sealed)
            if (!temporary.renameTo(file)) {
                temporary.delete()
                false
            } else true
        } catch (_: Exception) {
            removeLocked(destroyKey = false)
            false
        }
    }

    fun forget(): Boolean = synchronized(lock) { removeLocked(destroyKey = true) }

    private fun removeLocked(destroyKey: Boolean): Boolean {
        val removed = !file.exists() || file.delete()
        File(file.parentFile, file.name + ".tmp").delete()
        if (destroyKey) box.destroy()
        return removed
    }

    companion object {
        val TOKEN = Regex("^[a-f0-9]{64}$")
        private val AAD = "lantern.android.device.v1".toByteArray(Charsets.UTF_8)
    }
}
