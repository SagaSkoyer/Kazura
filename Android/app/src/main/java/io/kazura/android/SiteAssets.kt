package io.kazura.android

import android.content.res.AssetManager
import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.io.IOException

/**
 * The site's UI, carried in the APK and served to the Read tab at the site's own
 * address.
 *
 * The WebView still navigates to `https://kazura.io/…`, because the origin
 * is what the session cookie, localStorage and the OPFS pool holding the user's
 * dictionaries hang off, and because every relative `/api` call in `client/src`
 * then goes to the server unchanged. Only the bytes of the UI come from here:
 * `dist/app`, built by `npm run build:app` and synced into the assets by
 * `syncSite` in app/build.gradle.kts. Everything this declines — `/api`, the
 * asset bucket, any write — is left to the WebView's own network stack, cookies
 * and `Origin` included.
 *
 * THIS FILE HAS A TWIN: `desktop/src/shared/site-paths.js` (which carries the
 * test, `desktop/test/site-paths.test.js`). Change the rules together.
 */
class SiteAssets(private val assets: AssetManager) {

    /** Null leaves the request to the network. */
    fun respond(request: WebResourceRequest): WebResourceResponse? {
        val url = request.url
        if (request.method != "GET" && request.method != "HEAD") return null
        if (url.scheme != "https" || url.host != ExtensionAssets.HOST || url.port != -1) return null
        /* Uri.getPath() has already decoded %2e%2e; a climb names no file. */
        val path = url.path.orEmpty()
        if (path == "/api" || path.startsWith("/api/")) return null
        val climbs = path.split('/').any { it == ".." || it == "." }

        if (path.startsWith(FONTS_PREFIX)) {
            return (if (climbs) null else open(FONTS_ASSETS + path.removePrefix(FONTS_PREFIX))) ?: notFound()
        }
        val relative = path.trimStart('/').ifEmpty { INDEX }
        val file = if (climbs) null else open(SITE_ASSETS + relative)
        if (file != null) return file
        /* A route of the single-page app — but not a hashed asset, whose miss
           is a stale reference and must read as one. */
        return if (path.startsWith("/assets/")) notFound() else open(SITE_ASSETS + INDEX) ?: notFound()
    }

    private fun open(assetPath: String): WebResourceResponse? = try {
        val stream = assets.open(assetPath, AssetManager.ACCESS_STREAMING)
        val mime = ExtensionAssets.mimeFor(assetPath)
        val encoding = if (mime.startsWith("text/") || mime == "application/json") "utf-8" else null
        /* no-cache: an update replaces these files under the same URLs. */
        WebResourceResponse(mime, encoding, 200, "OK", mapOf("Cache-Control" to "no-cache"), stream)
    } catch (_: IOException) {
        null
    }

    private fun notFound() =
        WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))

    private companion object {
        const val INDEX = "index.html"
        const val SITE_ASSETS = "site/"
        const val FONTS_PREFIX = "/__kazura_app__/fonts/"
        const val FONTS_ASSETS = "extension/fonts/"
    }
}
