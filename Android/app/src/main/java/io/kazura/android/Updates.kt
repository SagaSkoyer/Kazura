package io.kazura.android

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * "A new version is available", for an app that is not on a store.
 *
 * The twin of `desktop/src/main/updates.js`: it answers the site's pop-up
 * (`client/src/components/app-update-prompt.tsx`) with the same states. The page
 * sends two messages that carry nothing but their type; which file is fetched,
 * and from where, is decided here, so nothing running on the page can choose
 * what gets installed.
 *
 * Only a higher MAJOR version is offered, as on the desktop: a release that
 * raises the minor number reaches people from the site's Downloads page alone.
 *
 * `latest.json` is written by .github/workflows/android-app.yml when a release
 * is published:
 *
 *   { "versionCode": 57, "versionName": "0.1.57",
 *     "file": "Kazura-Android-0.1.57.apk", "sha256": "…", "size": 63000000 }
 *
 * Android has the last word: it shows its own confirmation, and refuses an APK
 * signed with a different key than the installed one. That refusal says only
 * "App not installed", so [sameSigner] looks first and says why.
 *
 * Everything but the network and the hashing happens on the main thread.
 */
class Updates(private val activity: Activity) {

    private var state = JSONObject().put("status", "none")
    private var listener: ((JSONObject) -> Unit)? = null
    private var offer: Offer? = null
    private var apk: File? = null
    private var checkedAt = 0L

    private class Offer(val versionName: String, val file: String, val sha256: String, val size: Long)

    private class Refused(val code: String) : Exception(code)

    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()

    /** The pop-up mounted: answer it now, and on every change from here on. */
    fun attach(send: (JSONObject) -> Unit) {
        listener = send
        send(state)
        check()
    }

    /** Also called when the app comes back to the front. */
    fun check() {
        val status = state.optString("status")
        if (status == "downloading" || status == "ready") return
        val now = System.currentTimeMillis()
        if (now - checkedAt < CHECK_EVERY_MS) return
        checkedAt = now
        worker.execute {
            val found = try {
                fetchOffer()
            } catch (_: Exception) {
                /* Offline, or nothing published yet. Not worth telling a reader
                   about; the next return to the app asks again. */
                main.post { checkedAt = 0 }
                return@execute
            }
            main.post {
                offer = found
                if (found != null) set("available", found) else set(JSONObject().put("status", "none"))
            }
        }
    }

    /** The pop-up's button. */
    fun install() {
        val wanted = offer ?: return
        val ready = apk
        when (state.optString("status")) {
            "ready" -> if (ready != null) launchInstaller(ready)
            "available", "error" -> download(wanted)
        }
    }

    private fun download(wanted: Offer) {
        set("downloading", wanted) { put("progress", 0.0) }
        worker.execute {
            try {
                val file = fetchApk(wanted)
                if (!sameSigner(file)) throw Refused("signature")
                main.post {
                    apk = file
                    set("ready", wanted)
                    launchInstaller(file)
                }
            } catch (error: Exception) {
                main.post { set("error", wanted) { put("error", (error as? Refused)?.code ?: "download-failed") } }
            }
        }
    }

    private fun set(status: String, about: Offer, more: JSONObject.() -> Unit = {}) =
        set(JSONObject().put("status", status).put("version", about.versionName).put("action", "install").apply(more))

    private fun set(next: JSONObject) {
        state = next
        listener?.invoke(next)
    }

    private fun fetchOffer(): Offer? {
        val body = open("$BASE/latest.json").let { connection ->
            try {
                connection.inputStream.use { it.readBytes() }.toString(Charsets.UTF_8)
            } finally {
                connection.disconnect()
            }
        }
        val json = JSONObject(body)
        val current = installed()
        if (json.getLong("versionCode") <= current.longVersionCode) return null
        if (major(json.getString("versionName")) <= major(current.versionName.orEmpty())) return null
        val file = json.getString("file")
        if (!APK_NAME.matches(file)) throw IOException("bad file name")
        return Offer(json.getString("versionName"), file, json.getString("sha256").lowercase(), json.getLong("size"))
    }

    private fun major(version: String): Int = version.substringBefore('.').toIntOrNull() ?: 0

    private fun fetchApk(wanted: Offer): File {
        val dir = File(activity.cacheDir, "updates")
        /* The previous version's APK has done its job. */
        dir.listFiles()?.forEach { it.delete() }
        dir.mkdirs()
        val file = File(dir, wanted.file)
        val digest = MessageDigest.getInstance("SHA-256")
        val connection = open("$BASE/${wanted.file}")
        try {
            connection.inputStream.use { input ->
                file.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    var total = 0L
                    var shown = 0
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        output.write(buffer, 0, read)
                        digest.update(buffer, 0, read)
                        total += read
                        if (total > wanted.size) throw IOException("longer than announced")
                        val percent = (total * 100 / wanted.size).toInt()
                        if (percent != shown) {
                            shown = percent
                            main.post { set("downloading", wanted) { put("progress", percent / 100.0) } }
                        }
                    }
                }
            }
        } finally {
            connection.disconnect()
        }
        val actual = digest.digest().joinToString("") { "%02x".format(it) }
        if (actual != wanted.sha256) {
            file.delete()
            throw IOException("checksum mismatch")
        }
        return file
    }

    private fun open(url: String): HttpURLConnection {
        val connection = URL(url).openConnection() as HttpURLConnection
        connection.connectTimeout = TIMEOUT_MS
        connection.readTimeout = TIMEOUT_MS
        connection.useCaches = false
        if (connection.responseCode != 200) {
            connection.disconnect()
            throw IOException("http ${connection.responseCode}")
        }
        return connection
    }

    private fun installed(): PackageInfo =
        activity.packageManager.getPackageInfo(activity.packageName, PackageManager.GET_SIGNING_CERTIFICATES)

    private fun sameSigner(file: File): Boolean {
        val archive = activity.packageManager
            .getPackageArchiveInfo(file.path, PackageManager.GET_SIGNING_CERTIFICATES) ?: throw IOException("not an APK")
        val theirs = archive.signingInfo?.apkContentsSigners?.toSet()
        /* A platform that will not say is not a mismatch; the installer decides. */
        return theirs.isNullOrEmpty() || theirs == installed().signingInfo?.apkContentsSigners?.toSet()
    }

    /* The system installer, which also walks the user through "allow this
       source" the first time. */
    private fun launchInstaller(file: File) {
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.updates", file)
        try {
            activity.startActivity(
                Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
            )
        } catch (_: ActivityNotFoundException) {
            offer?.let { set("error", it) { put("error", "download-failed") } }
        }
    }

    private companion object {
        const val BASE = "https://sentencio-public-asset.s3.us-east-2.amazonaws.com/app-releases/android"
        const val CHECK_EVERY_MS = 6 * 60 * 60 * 1000L
        const val TIMEOUT_MS = 30_000
        val APK_NAME = Regex("^Kazura-Android-[0-9.]+\\.apk$")
    }
}
