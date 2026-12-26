package io.kazura.android

import android.content.res.AssetManager
import android.net.Uri
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.io.IOException

/**
 * Serves `extension/` (synced into the APK's assets at build time) to the Watch
 * tab, under `https://kazura.io/__kazura_android__/`.
 *
 * The desktop app serves the same folder over a private `kazura-ext://`
 * scheme and rewrites every outgoing request's Origin to the extension's, so
 * the Flask CORS list and the asset bucket accept it. A WebView cannot rewrite
 * the Origin of a POST, so this takes the other route: the pages live on
 * kazura.io's own origin, under a path the real site never serves. Every
 * request they make to `/api` is then same-origin, and the public asset bucket
 * already allows the site (docs/adding-official-dictionaries.md) — no server or
 * bucket change. Storage is kept apart from the Read tab by a separate WebView
 * profile (see `MainActivity.createWatch`), not by the origin.
 *
 * The origin is also a secure context, which OPFS, the Cache API, module
 * workers and wasm streaming all require.
 *
 * Every extension page gets `_android/chrome.js` injected as the first thing
 * in its `<head>`, so `window.chrome` exists before any of the page's module
 * scripts run. `Android/test/host-smoke.mjs` serves the same URLs with the same
 * injection; change the two together.
 */
class ExtensionAssets(private val assets: AssetManager) {

    fun handles(url: Uri): Boolean =
        url.scheme == "https" && url.host == HOST && (url.path ?: "").startsWith(PREFIX)

    fun respond(url: Uri): WebResourceResponse {
        val relative = (url.path ?: "").removePrefix(PREFIX)
        /* Uri.getPath() has already decoded %2e%2e; refuse any climb out. */
        if (relative.isEmpty() || relative.split('/').any { it == ".." || it == "." }) return notFound()

        val assetPath = if (relative.startsWith(HOST_DIR)) {
            HOST_ASSETS + relative.removePrefix(HOST_DIR)
        } else {
            EXTENSION_ASSETS + relative
        }
        val mime = mimeFor(relative)
        val encoding = if (mime.startsWith("text/") || mime == "application/json") "utf-8" else null

        return try {
            val stream = assets.open(assetPath, AssetManager.ACCESS_STREAMING)
            val body = if (mime == "text/html" && relative !in NO_SHIM) {
                val html = stream.use { it.readBytes().toString(Charsets.UTF_8) }
                ByteArrayInputStream(inject(html).toByteArray(Charsets.UTF_8))
            } else {
                stream
            }
            WebResourceResponse(mime, encoding, 200, "OK", HEADERS, body)
        } catch (_: IOException) {
            notFound()
        }
    }

    private fun notFound() =
        WebResourceResponse("text/plain", "utf-8", 404, "Not Found", HEADERS, ByteArrayInputStream(ByteArray(0)))

    companion object {
        const val HOST = "kazura.io"
        const val ORIGIN = "https://$HOST"
        const val PREFIX = "/__kazura_android__/"
        const val ROOT = ORIGIN + PREFIX

        /* The app's own pages, served beside the extension the way the desktop
           serves `_desktop/background.html`. */
        private const val HOST_DIR = "_android/"
        private const val HOST_ASSETS = "kazura-host/"
        private const val EXTENSION_ASSETS = "extension/"

        /* host.html is the frame that holds the extension pages, not one of
           them. kiwi-sandbox.html is a sandbox page in Chrome — no chrome.* —
           and must stay without one here too. */
        private val NO_SHIM = setOf("${HOST_DIR}host.html", "kiwi-sandbox.html")
        private const val SHIM_TAG = "<script src=\"$PREFIX${HOST_DIR}chrome.js\"></script>"

        private val HEADERS = mapOf("Cache-Control" to "no-cache")

        private val MIME_TYPES = mapOf(
            "html" to "text/html",
            "js" to "text/javascript",
            "mjs" to "text/javascript",
            "css" to "text/css",
            "json" to "application/json",
            "wasm" to "application/wasm",
            "png" to "image/png",
            "jpg" to "image/jpeg",
            "jpeg" to "image/jpeg",
            "webp" to "image/webp",
            "gif" to "image/gif",
            "ico" to "image/x-icon",
            "svg" to "image/svg+xml",
            "woff2" to "font/woff2",
            "gz" to "application/gzip",
            "txt" to "text/plain",
        )

        /** Shared with [SiteAssets]. */
        fun mimeFor(path: String): String =
            MIME_TYPES[path.substringAfterLast('.', "").lowercase()] ?: "application/octet-stream"

        fun hostUrl(version: String): String =
            "$ROOT${HOST_DIR}host.html?version=${Uri.encode(version)}"

        fun isExtensionUrl(url: String): Boolean = url.startsWith(ROOT)

        /** After `<head>`, else after the charset `<meta>`, else first. */
        fun inject(html: String): String {
            val head = Regex("<head[^>]*>", RegexOption.IGNORE_CASE).find(html)
                ?: Regex("<meta[^>]*charset[^>]*>", RegexOption.IGNORE_CASE).find(html)
            return if (head != null) {
                html.substring(0, head.range.last + 1) + SHIM_TAG + html.substring(head.range.last + 1)
            } else {
                SHIM_TAG + html
            }
        }
    }
}
