package io.kazura.android

import android.app.Activity
import android.app.DownloadManager
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.webkit.CookieManager
import android.webkit.URLUtil
import android.webkit.WebView
import android.widget.Toast
import org.json.JSONObject
import java.io.OutputStream
import java.util.UUID
import java.util.concurrent.Executors

/**
 * Saves what a page downloads into the Downloads folder.
 *
 * An http(s) download goes to DownloadManager with the page's cookies. The
 * downloads that matter here are not those: a mined deck (`downloadBlob` in
 * extension/mining.js) and a Pre-Learn export are built in the page as a Blob
 * and handed to an `<a download>`, and DownloadManager cannot fetch a blob: URL
 * — it lives inside the renderer. So the app asks the page to read it back,
 * in chunks, over the [AppBridge] message channel.
 *
 * The channel only accepts a download the app itself started: each one gets a
 * nonce, and a chunk that does not carry a live nonce is dropped. A page can
 * therefore save nothing it could not already have downloaded in a browser.
 */
class Downloads(private val activity: Activity) {

    private class Pending(val fallbackName: String, val fallbackMime: String?) {
        var uri: Uri? = null
        var out: OutputStream? = null
        var name: String = fallbackName
        var failed = false
    }

    private val pending = HashMap<String, Pending>()

    /* One thread, so chunks are written in the order they arrived. */
    private val writer = Executors.newSingleThreadExecutor()

    fun onDownloadStart(webView: WebView, url: String, userAgent: String?, contentDisposition: String?, mime: String?) {
        val fallbackName = sanitize(URLUtil.guessFileName(url, contentDisposition, mime))
        if (url.startsWith("blob:") || url.startsWith("data:")) {
            val nonce = UUID.randomUUID().toString()
            pending[nonce] = Pending(fallbackName, mime)
            webView.evaluateJavascript(readBackScript(url, nonce), null)
            return
        }
        if (!url.startsWith("http://") && !url.startsWith("https://")) return
        try {
            val request = DownloadManager.Request(Uri.parse(url))
                .setMimeType(mime)
                .setTitle(fallbackName)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fallbackName)
            CookieManager.getInstance().getCookie(url)?.let { request.addRequestHeader("Cookie", it) }
            userAgent?.let { request.addRequestHeader("User-Agent", it) }
            (activity.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager).enqueue(request)
            toast(activity.getString(R.string.download_started, fallbackName))
        } catch (error: Exception) {
            toast(activity.getString(R.string.download_failed, error.message ?: fallbackName))
        }
    }

    /** A `download-*` message from [AppBridge]. Runs on the UI thread. */
    fun onMessage(message: JSONObject) {
        val nonce = message.optString("nonce")
        val download = pending[nonce] ?: return
        when (message.optString("type")) {
            "download-begin" -> {
                val name = sanitize(message.optString("name").ifBlank { download.fallbackName })
                val mime = message.optString("mime").ifBlank { download.fallbackMime ?: "application/octet-stream" }
                download.name = name
                writer.execute {
                    try {
                        val values = ContentValues().apply {
                            put(MediaStore.Downloads.DISPLAY_NAME, name)
                            put(MediaStore.Downloads.MIME_TYPE, mime)
                            put(MediaStore.Downloads.IS_PENDING, 1)
                        }
                        val resolver = activity.contentResolver
                        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                            ?: error("could not create the file")
                        download.uri = uri
                        download.out = resolver.openOutputStream(uri) ?: error("could not open the file")
                    } catch (error: Exception) {
                        fail(download, error.message)
                    }
                }
            }
            "download-chunk" -> {
                val data = message.optString("data")
                writer.execute {
                    if (download.failed) return@execute
                    try {
                        download.out?.write(Base64.decode(data, Base64.DEFAULT))
                    } catch (error: Exception) {
                        fail(download, error.message)
                    }
                }
            }
            "download-end" -> {
                pending.remove(nonce)
                writer.execute {
                    if (download.failed) return@execute
                    try {
                        download.out?.close()
                        download.uri?.let { uri ->
                            val values = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                            activity.contentResolver.update(uri, values, null, null)
                        }
                        toast(activity.getString(R.string.download_saved, download.name))
                    } catch (error: Exception) {
                        fail(download, error.message)
                    }
                }
            }
            "download-fail" -> {
                pending.remove(nonce)
                writer.execute { fail(download, message.optString("error")) }
            }
        }
    }

    private fun fail(download: Pending, reason: String?) {
        if (download.failed) return
        download.failed = true
        try {
            download.out?.close()
        } catch (_: Exception) {
        }
        download.uri?.let {
            try {
                activity.contentResolver.delete(it, null, null)
            } catch (_: Exception) {
            }
        }
        toast(activity.getString(R.string.download_failed, reason?.ifBlank { null } ?: download.name))
    }

    private fun toast(text: String) {
        activity.runOnUiThread { Toast.makeText(activity, text, Toast.LENGTH_LONG).show() }
    }

    private fun sanitize(name: String): String =
        name.replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), "_").trim().ifBlank { "kazura-download" }

    companion object {
        /* The page reads its own blob back. The name comes from the
           `download` attribute, which DOWNLOAD_NAME_RECORDER noted when the
           link was clicked; the WebView's own guess for a blob: URL is
           "downloadfile.bin". 768 KiB is a multiple of 3, so every chunk
           base64-encodes on its own with no padding in the middle. */
        private fun readBackScript(url: String, nonce: String): String = """
            (async () => {
              const url = ${JSONObject.quote(url)};
              const nonce = ${JSONObject.quote(nonce)};
              const send = (m) => window.KazuraAndroid.postMessage(JSON.stringify(Object.assign({ nonce }, m)));
              try {
                const names = window.__kazuraDownloadNames || {};
                const blob = await (await fetch(url)).blob();
                send({ type: 'download-begin', name: names[url] || '', mime: blob.type || '' });
                const CHUNK = 786432;
                for (let at = 0; at < blob.size; at += CHUNK) {
                  const bytes = new Uint8Array(await blob.slice(at, at + CHUNK).arrayBuffer());
                  let binary = '';
                  for (let i = 0; i < bytes.length; i += 32768) {
                    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
                  }
                  send({ type: 'download-chunk', data: btoa(binary) });
                }
                send({ type: 'download-end' });
              } catch (error) {
                send({ type: 'download-fail', error: String((error && error.message) || error) });
              }
            })();
        """.trimIndent()

        /** Injected at document start into every kazura.io frame. It only
         *  remembers which file name an `<a download>` asked for, keyed by its
         *  href, on the top frame (same origin in both WebViews). */
        const val DOWNLOAD_NAME_RECORDER = """
            (() => {
              if (window.__kazuraDownloadRecorder) return;
              window.__kazuraDownloadRecorder = true;
              const note = (a) => {
                try {
                  if (!a || !a.hasAttribute || !a.hasAttribute('download') || !a.href) return;
                  const top = window.top;
                  (top.__kazuraDownloadNames = top.__kazuraDownloadNames || {})[a.href] = a.getAttribute('download') || '';
                } catch (_) {}
              };
              const click = HTMLAnchorElement.prototype.click;
              HTMLAnchorElement.prototype.click = function () { note(this); return click.apply(this, arguments); };
              document.addEventListener('click', (event) => {
                const a = event.target && event.target.closest && event.target.closest('a[download]');
                if (a) note(a);
              }, true);
            })();
        """
    }
}
