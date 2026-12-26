package local.lantern.client.update

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.os.Build
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import java.io.File
import java.io.InputStream
import java.security.MessageDigest

internal const val UPDATE_IDENTITY_MESSAGE =
    "This package does not match the installed Lantern app. Install a release signed with the same key."

internal data class PackageIdentity(
    val packageName: String?,
    val versionName: String?,
    val versionCode: Long,
    val signers: Set<String>,
)

internal fun packageIdentityProblem(
    installedPackage: String,
    installedCode: Long,
    installedSigners: Set<String>,
    candidate: PackageIdentity?,
    release: AndroidRelease,
): String? = when {
    candidate == null -> UPDATE_IDENTITY_MESSAGE
    candidate.packageName != installedPackage -> UPDATE_IDENTITY_MESSAGE
    candidate.versionName != release.versionName -> UPDATE_IDENTITY_MESSAGE
    candidate.versionCode != release.versionCode -> UPDATE_IDENTITY_MESSAGE
    release.versionCode <= installedCode -> UPDATE_IDENTITY_MESSAGE
    installedSigners.isEmpty() || candidate.signers != installedSigners -> UPDATE_IDENTITY_MESSAGE
    else -> null
}

internal fun verifyUpdateFileContents(file: File, release: AndroidRelease) {
    if (!file.isFile || file.length() != release.sizeBytes) {
        throw UpdateException("The saved update size does not match the release.")
    }
    val hash = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { input ->
        val buffer = ByteArray(64 * 1024)
        while (true) {
            val count = input.read(buffer)
            if (count < 0) break
            hash.update(buffer, 0, count)
        }
    }
    val actual = hash.digest().joinToString("") { "%02x".format(it) }
    if (actual != release.sha256) {
        throw UpdateException("The saved update did not match its SHA-256. Download it again.")
    }
}

internal class AndroidUpdateInstaller(private val context: Context) {
    private val packages get() = context.packageManager
    private val installer get() = packages.packageInstaller

    fun installedCode() = versionCode(packages.getPackageInfo(context.packageName, 0))

    suspend fun verify(file: File, release: AndroidRelease) {
        withContext(Dispatchers.IO) {
            ensureActive()
            verifyIdentity(file, release)
            ensureActive()
            verifyUpdateFileContents(file, release)
            ensureActive()
        }
    }

    suspend fun stage(file: File, release: AndroidRelease): Int {
        var sessionId: Int? = null
        try {
            return withContext(Dispatchers.IO) {
                verifyIdentity(file, release)
                verifyUpdateFileContents(file, release)
                ensureActive()
                val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                    setAppPackageName(context.packageName)
                    setSize(release.sizeBytes)
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                        setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
                    }
                }
                val id = installer.createSession(params)
                sessionId = id
                installer.openSession(id).use { session ->
                    session.openWrite("base.apk", 0, release.sizeBytes).use { output ->
                        file.inputStream().use { input ->
                            if (!verifyUpdateBytes(release, input, output)) {
                                throw UpdateException("The saved update did not match its SHA-256. Download it again.")
                            }
                        }
                        session.fsync(output)
                    }
                }
                ensureActive()
                id
            }
        } catch (e: Exception) {
            sessionId?.let(::abandon)
            throw e
        }
    }

    fun commit(sessionId: Int, status: (Int, Intent?) -> Boolean) {
        UpdateInstallReceiver.watch(sessionId, status)
        try {
            val intent = Intent(context, UpdateInstallReceiver::class.java).setAction(UpdateInstallReceiver.ACTION_STATUS)
            val mutable = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
            val receiver = PendingIntent.getBroadcast(context, sessionId, intent, PendingIntent.FLAG_CANCEL_CURRENT or mutable)
            installer.openSession(sessionId).use { it.commit(receiver.intentSender) }
        } catch (e: Exception) {
            abandon(sessionId)
            throw e
        }
    }

    fun abandon(sessionId: Int) {
        UpdateInstallReceiver.forget(sessionId)
        runCatching { installer.abandonSession(sessionId) }
    }

    @Suppress("DEPRECATION")
    private fun versionCode(info: PackageInfo): Long =
        if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()

    @Suppress("DEPRECATION")
    private fun signers(info: PackageInfo): Set<Signature> =
        if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners.orEmpty().toSet()
        else info.signatures.orEmpty().toSet()

    private fun signerFingerprints(info: PackageInfo): Set<String> =
        signers(info).map { signature ->
            MessageDigest.getInstance("SHA-256").digest(signature.toByteArray()).joinToString("") { "%02x".format(it) }
        }.toSet()

    @Suppress("DEPRECATION")
    private fun verifyIdentity(file: File, release: AndroidRelease) {
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        val installed = packages.getPackageInfo(context.packageName, flags)
        val archive = packages.getPackageArchiveInfo(file.absolutePath, flags)
        val identity = archive?.let {
            PackageIdentity(it.packageName, it.versionName, versionCode(it), signerFingerprints(it))
        }
        val problem = packageIdentityProblem(
            installedPackage = context.packageName,
            installedCode = versionCode(installed),
            installedSigners = signerFingerprints(installed),
            candidate = identity,
            release = release,
        )
        if (problem != null) throw UpdateException(problem)
    }
}

class UpdateInstallReceiver : BroadcastReceiver() {
    @Suppress("DEPRECATION")
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_STATUS) return
        val id = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1)
        if (id < 0) return
        val code = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val confirmation = if (code != PackageInstaller.STATUS_PENDING_USER_ACTION) null
        else if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
        else intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
        val callback = watchers[id]
        if (code != PackageInstaller.STATUS_PENDING_USER_ACTION) forget(id)
        val handled = callback?.invoke(code, confirmation) == true
        if (!handled && code == PackageInstaller.STATUS_PENDING_USER_ACTION) AndroidUpdateInstaller(context).abandon(id)
    }

    companion object {
        internal const val ACTION_STATUS = "local.lantern.client.UPDATE_INSTALL_STATUS"
        private val watchers = mutableMapOf<Int, (Int, Intent?) -> Boolean>()

        internal fun watch(id: Int, handler: (Int, Intent?) -> Boolean) {
            watchers[id] = handler
        }

        internal fun forget(id: Int) {
            watchers.remove(id)
        }
    }
}
