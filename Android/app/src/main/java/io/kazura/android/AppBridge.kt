package io.kazura.android

import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject

/**
 * The one way a page talks to the app: `window.KazuraAndroid.postMessage`.
 *
 * Deliberately narrow, for the reason desktop/src/main/preload/site.js gives:
 * the Read tab is remote content, and anything handed to it is handed to every
 * script that ever runs on kazura.io. So there is no
 * `addJavascriptInterface`, no method surface, and only these messages:
 *
 *   download-*   chunks of a download the app started (see [Downloads]); on
 *                both WebViews, and gated by a nonce the app minted
 *   open-url     the Watch tab's host page asking to open a link outside the
 *                Watch tab (`toApp` in host.js); accepted from that WebView
 *                only — the Read tab can navigate by itself
 *   open-player  the site's sidebar "Watch Video" row asking for the local
 *                video player. Read tab only, and its whole payload is its own
 *                type — exactly like the desktop companion's PAGE_OPEN_PLAYER
 *                (desktop/src/shared/messages.js), whose page-side half this
 *                shares in `client/src/components/layout/header.tsx`. The app
 *                draws no tab bar, so this is the only way in
 *   comic-*      the Comics library's files (pick, read, stat, forget), answered
 *                with `comic-result` — see [ComicFiles]. Read tab only.
 *   lens-request the Comics page asking for a page image to be read: a Lens
 *                request the page built, posted by [LensRelay] to the one
 *                Lens endpoint and answered on the same channel with a
 *                `lens-result`. Read tab only. The page's side is
 *                `client/src/lib/android-app.ts`; the desktop's twin of this
 *                message is LENS_REQUEST in desktop/src/shared/messages.js
 *   ocr-request  the same ask, read on this device instead — the "Local" OCR
 *                Option. [OcrEngine] recognises it with ML Kit and answers
 *                `ocr-result`. Read tab only
 *   ocr-reader-* the OCR Reader: `ocr-reader-mode` opens or closes the browse
 *                pane, and `-split`, `-nav` and `-select` are its chrome row —
 *                where the divider sits, where the browse pane goes, and
 *                whether a region drag is armed. See [OcrReaderHost]. Read tab
 *                only
 *
 *   update-*     the site's update pop-up: `update-check` when it mounts and
 *                `update-install` for its button, answered with `update-state`
 *                by [Updates]. Neither carries anything. Read tab only
 *
 * `ocr-reader-mode` does one more thing: it is the message whose REPLY PROXY is
 * retained, in [sitePost]. A WebMessageListener can only answer on the proxy of
 * a message it received, so the app cannot speak to a page unprompted — and the
 * OCR Reader's crops and browse-pane state are exactly that, messages the app
 * sends when the reader drags a box or follows a link. The site opening the OCR
 * Reader is therefore what gives the app its voice, and leaving drops it.
 *
 * Only the top frame is listened to. On the Watch tab that is host.js, never
 * an extension page; the extension pages reach the app only through it.
 */
object AppBridge {
    const val NAME = "KazuraAndroid"

    private val LENS_ID = Regex("^[A-Za-z0-9-]{1,64}$")
    private val main = Handler(Looper.getMainLooper())

    /* The Read tab's retained reply proxy — see the note above. Null until the
       site opens the OCR Reader, and again once it leaves. */
    private var sitePost: JavaScriptReplyProxy? = null

    /** Push one message to the Read tab. Does nothing when it has not spoken. */
    fun pushToSite(payload: JSONObject) {
        val proxy = sitePost ?: return
        main.post {
            try {
                proxy.postMessage(payload.toString())
            } catch (_: Exception) {
                /* The page navigated away and took its proxy with it. */
                sitePost = null
            }
        }
    }

    fun install(
        webView: WebView,
        downloads: Downloads,
        openUrl: ((String) -> Unit)?,
        lens: Boolean = false,
        comics: ComicFiles? = null,
        ocrReader: OcrReaderHost? = null,
        openPlayer: (() -> Unit)? = null,
        updates: Updates? = null,
    ) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        WebViewCompat.addWebMessageListener(
            webView,
            NAME,
            setOf(ExtensionAssets.ORIGIN),
        ) { _, message, _, isMainFrame, reply ->
            if (!isMainFrame) return@addWebMessageListener
            val data = try {
                JSONObject(message.data ?: return@addWebMessageListener)
            } catch (_: Exception) {
                return@addWebMessageListener
            }
            val type = data.optString("type")
            when {
                type.startsWith("download-") -> downloads.onMessage(data)
                type == "open-url" && openUrl != null -> data.optString("url").takeIf { it.isNotBlank() }?.let(openUrl)
                type == "open-player" && openPlayer != null -> openPlayer()
                /* Like `ocr-reader-mode`, this message's reply proxy is kept:
                   a download reports progress long after it was asked for. */
                type == "update-check" && updates != null -> updates.attach { state ->
                    try {
                        reply.postMessage(JSONObject(state.toString()).put("type", "update-state").toString())
                    } catch (_: Exception) {
                        /* The page is gone; the next one asks for itself. */
                    }
                }
                type == "update-install" && updates != null -> updates.install()
                type == "lens-request" && lens -> relayLens(data, reply)
                type == "ocr-request" && lens -> relayOcr(data, reply)
                type.startsWith("comic-") && comics != null -> answerComic(comics, type, data, reply)
                type == "ocr-reader-mode" && ocrReader != null -> {
                    val on = data.optBoolean("on")
                    sitePost = if (on) reply else null
                    ocrReader.setMode(on)
                }
                type == "ocr-reader-split" && ocrReader != null -> ocrReader.setSplit(data)
                type == "ocr-reader-nav" && ocrReader != null -> ocrReader.navigate(data)
                type == "ocr-reader-select" && ocrReader != null -> ocrReader.setSelect(data.optBoolean("on"))
            }
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(webView, Downloads.DOWNLOAD_NAME_RECORDER, setOf(ExtensionAssets.ORIGIN))
        }
    }

    private fun relayLens(data: JSONObject, reply: JavaScriptReplyProxy) {
        val id = data.optString("id")
        if (!LENS_ID.matches(id)) return
        LensRelay.relay(data.optString("body")) { result ->
            val answer = JSONObject().put("type", "lens-result").put("id", id)
            result.fold(
                { body -> answer.put("ok", true).put("body", body) },
                { error -> answer.put("ok", false).put("error", (error as? LensRelay.RelayError)?.code ?: "failed") },
            )
            /* The reply proxy belongs to the UI thread the message came in on. */
            main.post { reply.postMessage(answer.toString()) }
        }
    }

    private fun relayOcr(data: JSONObject, reply: JavaScriptReplyProxy) {
        val id = data.optString("id")
        if (!LENS_ID.matches(id)) return
        OcrEngine.recognize(data.optString("body"), data.optString("language")) { result ->
            val answer = JSONObject().put("type", "ocr-result").put("id", id)
            result.fold(
                { page -> answer.put("ok", true).put("blocks", page.optJSONArray("blocks")) },
                { error -> answer.put("ok", false).put("error", (error as? OcrEngine.OcrError)?.code ?: "ocr-failed") },
            )
            main.post { reply.postMessage(answer.toString()) }
        }
    }

    private fun answerComic(comics: ComicFiles, type: String, data: JSONObject, reply: JavaScriptReplyProxy) {
        if (type == "comic-forget") {
            try {
                comics.forget(data.optString("token"))
            } catch (_: Exception) {
            }
            return
        }
        val id = data.optString("id")
        if (!LENS_ID.matches(id)) return
        val respond: (JSONObject) -> Unit = { result ->
            reply.postMessage(result.put("type", "comic-result").put("id", id).toString())
        }
        try {
            when (type) {
                "comic-pick" -> comics.pick(if (data.optString("mode") == "folder") "folder" else "files", respond)
                "comic-read" -> comics.read(data.optString("token"), data.optLong("start", -1), data.optLong("end", -1), respond)
                "comic-stat" -> comics.stat(data.optString("token"), respond)
            }
        } catch (error: ComicFiles.ComicFileError) {
            respond(JSONObject().put("ok", false).put("error", error.code))
        }
    }
}
