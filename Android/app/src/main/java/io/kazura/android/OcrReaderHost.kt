package io.kazura.android

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Rect
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.view.PixelCopy
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.core.view.isVisible
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayOutputStream
import org.json.JSONObject

/**
 * The OCR Reader: a site in a browse pane, a box dragged round its text, and
 * the words in the Quick Reader underneath.
 *
 * The twin of `desktop/src/main/ocr-reader.js`, and the same four steps:
 *
 *   1. This class owns a **browse WebView** showing whatever site the reader
 *      typed, laid out by [MainActivity] in the TOP pane while the Read tab's
 *      own WebView — the site — is shrunk into the reader pane below it. Both
 *      are live at once, which is what lets the strip be scrolled with a word
 *      still open underneath.
 *   2. `shared/ocr-select.js` is injected into it. Every gesture is the
 *      site's — a tap, a drag and a scroll alike, so a vertical strip scrolls
 *      as it always did — until the reader pane's camera button arms one
 *      selection, and only then does a press draw a box and report it as
 *      fractions of its own viewport.
 *   3. That box is answered with a grab of the WebView — [PixelCopy] against
 *      the window, which is the only way to read a hardware-accelerated
 *      WebView's pixels (`View.draw(Canvas)` on one comes back blank or
 *      partial) — cropped to the box here. No MediaProjection, no cast
 *      consent: it is our own window.
 *   4. The crop is posted to the Read tab's WebView on `/ocr-reader`, which
 *      recognises it and drops the text into the Quick Reader or the
 *      Dictionary.
 *
 * Three things here are load-bearing, all for the same reason as on the
 * desktop:
 *
 *   - **The crop is cut from the fractions, never from a derived scale.** A
 *     WebView applies its own initial scale to a page that declares no
 *     viewport meta, so CSS pixels and device pixels are not one ratio; the
 *     only safe arithmetic has both ends measured — fractions of the page's
 *     own viewport, resolved against the grab's own size.
 *   - **The site view is resized, not duplicated.** A second WebView on
 *     kazura.io would stand up a second dictionary worker and fight the
 *     first for the OPFS pool's exclusive handles — the collision that put the
 *     Watch tab on its own profile — and a separate profile would mean no
 *     login and no dictionaries.
 *   - **The browse view gets its own message channel and nothing else.**
 *     `KazuraOcr` accepts four shapes and answers nothing. The app's
 *     real bridge ([AppBridge]) is never installed here: this is a page we do
 *     not control, on an origin we cannot know in advance.
 *
 * The crop goes to the chosen OCR engine and nowhere else — never through
 * kazura.io, the same promise the Comics page's pages keep.
 */
class OcrReaderHost(
    private val activity: Activity,
    private val container: FrameLayout,
    /* Push one message to the site. [AppBridge] holds the reply proxy the Read
       tab handed it when it opened this surface, because that is the only way
       the app can speak to a page unprompted: a WebMessageListener answers on
       the proxy of a message it received, so the page has to have spoken
       first. The site's `ocr-reader-mode` is that first word. */
    private val post: (JSONObject) -> Unit,
    /* The layout, which is [MainActivity]'s: this class owns the browse view's
       CONTENT and nothing about its rectangle. The divider's clamp lives there
       too, which is why `fraction()` is read rather than held — the page asks
       for 0 to maximize the browse pane and gets back whatever share the
       reader pane's own chrome row turned out to need. */
    private val panes: Panes,
) {
    /** What this surface needs of the activity's two-pane layout. */
    interface Panes {
        /** Re-lay out both panes now. */
        fun relayout()

        /** The reader pane's share of the window, as applied. */
        fun fraction(): Float

        /** The reader pane's height in device pixels, as APPLIED — the layout's
         *  own clamp rather than a view's measured height, which is a layout
         *  pass behind a drag that is still moving. */
        fun readerHeightPx(): Int

        /** The window's content height in device pixels. */
        fun totalHeightPx(): Int

        /** Ask for a share of the window for the reader pane, and re-lay out. */
        fun want(fraction: Float)

        /** Stretch the site over the browse view too (transparent there) while
         *  a word pop-up is open, or stop. The divider does not move. */
        fun overlay(on: Boolean)
    }

    companion object {
        private const val CHANNEL = "KazuraOcr"
        private const val PREFS = "kazura-ocr-reader"
        private const val LAST_URL = "lastUrl"
        private const val JPEG_QUALITY = 85
        private const val HOME = "https://www.google.com/search?q=webtoon"
        /* Which pane a divider-drag pointer was measured in. */
        private const val READER_PANE = "reader"
        private const val BROWSE_PANE = "browse"
    }

    private val main = Handler(Looper.getMainLooper())

    private var browse: WebView? = null
    /* Whether a region drag is armed. One-shot: the reader gets their scroll
       back the moment a box has been drawn. Nothing is taken from the browsed
       page until this is set. */
    private var selecting = false
    /* Whether the reader is dragging the divider right now. The reader pane
       owns the gesture; this is only whether the browse pane has been told to
       report the part of it that crosses its own rectangle. On this platform
       that is a backstop and normally dormant — a touch stream stays with the
       view that received its DOWN — but a mouse or a stylus on a desktop-mode
       device is not bound to that rule. */
    private var dividing = false
    /* Whether the site has this surface open. A flag of its own rather than the
       browse view's visibility, because that is the LAYOUT's to set — it is
       also hidden while the Watch tab is up, which is not the surface being
       closed. */
    private var opened = false

    val isOpen: Boolean get() = opened

    /** The browse WebView, for [MainActivity] to size. Null until first used. */
    val view: WebView? get() = browse

    /* ---- Opening and closing ---- */

    fun setMode(on: Boolean) {
        main.post { if (on) open() else close() }
    }

    private fun open() {
        if (browse == null) build()
        opened = true
        selecting = false
        dividing = false
        panes.relayout()
        postState()
    }

    private fun close() {
        opened = false
        selecting = false
        dividing = false
        panes.overlay(false)
        panes.relayout()
    }

    /** System back inside the OCR Reader: the browse pane's own history first. */
    fun onBackPressed(): Boolean {
        val view = browse ?: return false
        if (!opened) return false
        if (view.canGoBack()) {
            view.goBack()
            return true
        }
        return false
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun build() {
        val prefs = activity.getSharedPreferences(PREFS, Activity.MODE_PRIVATE)

        val view = WebView(activity).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.loadWithOverviewMode = true
            settings.useWideViewPort = true
            isVisible = false
            webViewClient = object : WebViewClient() {
                /* http(s) is the pane's own business. Anything else is an app
                   link — see [WebLinks], which is where the reasoning lives —
                   and is taken over so the WebView never answers it with
                   `net::ERR_UNKNOWN_URL_SCHEME`. The reader stays on the site,
                   either on the web page the link itself names or exactly
                   where they were. A subframe's app link is dropped outright:
                   an ad that wants the Play Store does not get to move the
                   pane the reader is reading in. */
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    if (WebLinks.isViewLoadable(request.url)) return false
                    if (request.isForMainFrame) {
                        val page = WebLinks.webPageFor(request.url.toString(), view.url)
                        /* Posted rather than loaded here: this runs inside the
                           WebView's own navigation handling. */
                        if (page != null) view.post { view.loadUrl(page) }
                    }
                    return true
                }

                /* The address bar is the site's, so it has to be told where the
                   view actually went — a link followed inside the page moves it
                   as surely as a typed address. The URL is remembered too, so
                   reopening the surface comes back to where the reader left
                   off. */
                override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                    if (!url.isNullOrBlank()) prefs.edit().putString(LAST_URL, url).apply()
                    postState()
                }

                override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                    /* A navigation re-runs the selector at document start, and
                       neither an armed selection nor a live divider drag
                       survives the page it began on. */
                    selecting = false
                    dividing = false
                    postState()
                }

                override fun onPageFinished(view: WebView, url: String?) {
                    postState()
                }
            }
        }
        browse = view
        installChannel(view)
        /* Below the Read tab's own view in the stack. They do not overlap —
           [MainActivity] gives each pane its own rectangle — so this is only
           so that a stray overlap shows the site rather than hiding it. */
        container.addView(
            view,
            0,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
        )
        load(prefs.getString(LAST_URL, null) ?: HOME)
    }

    /* ---- The chrome row's controls ---- */

    /** The reader pane's back button and address bar. */
    fun navigate(data: JSONObject) {
        main.post {
            val view = browse ?: return@post
            when (data.optString("action")) {
                "back" -> if (view.canGoBack()) view.goBack()
                "forward" -> if (view.canGoForward()) view.goForward()
                "reload" -> view.reload()
                "go" -> load(data.optString("url"))
            }
            postState()
        }
    }

    /** Arm (or cancel) a region drag in the browse view. The only way a crop is
     *  ever taken: unarmed, the pane is an ordinary browser. */
    fun setSelect(on: Boolean) {
        main.post {
            val view = browse ?: return@post
            selecting = on && opened
            /* The selector installs this function on the page's own world —
               [WebViewCompat.addDocumentStartJavaScript] has no isolated world
               to put it in, unlike the desktop's preload. At worst a page can
               arm a selection it has no way to read the result of. */
            view.evaluateJavascript(
                "window.__kazuraOcrArm && window.__kazuraOcrArm($selecting)",
                null,
            )
            postState()
        }
    }

    /**
     * Move the divider.
     *
     * Two shapes. `fraction` is absolute — the reader pane's share of the
     * window, which the chevron sends. `fy` is one event of a DRAG: the
     * pointer as a fraction of the reader pane's own viewport, resolved
     * against that pane's height in device pixels. Both ends of that are
     * measured — the pane as the layout has it, the pointer as the page
     * reports it — rather than guessed from the display's density, the same
     * rule the crop's fractions keep.
     *
     * The drag is absolute: every event says where the divider belongs NOW,
     * not how far the pointer moved, so nothing accumulates while the pane
     * resizes under the pointer and a dropped event costs nothing. `fy` may be
     * negative or over 1 — the pointer having left the pane, which on this
     * platform is ordinary, since the touch stream stays with the view that
     * received its DOWN — and the clamp in [Panes.want] is deliberately the
     * only clamp.
     *
     * A `dragging` flag may ride along either shape; see [setDividing]. An
     * `overlay` flag, sent on its own, stretches the site over the browse view
     * while a word pop-up is open; see [Panes.overlay].
     *
     * The applied fraction goes back in the state, because the clamp is the
     * layout's.
     */
    fun setSplit(data: JSONObject) {
        main.post {
            if (!opened) return@post
            /* Not a divider position: the site stretched over the browse view
               too, while a word pop-up is open. See [Panes.overlay]. */
            if (data.has("overlay")) panes.overlay(data.optBoolean("overlay", false))
            if (data.has("dragging")) setDividing(data.optBoolean("dragging", false))
            val absolute = data.optDouble("fraction", Double.NaN)
            if (!absolute.isNaN()) {
                panes.want(clamp01(absolute).toFloat())
                postState()
                return@post
            }
            val fy = data.optDouble("fy", Double.NaN)
            if (fy.isNaN()) return@post
            applyDividerPointer(READER_PANE, fy, panes.readerHeightPx())
        }
    }

    /** One event of a divider drag, from whichever pane the pointer is over. */
    private fun applyDividerPointer(pane: String, fy: Double, paneHeight: Int) {
        val total = panes.totalHeightPx()
        if (paneHeight <= 0 || total <= 0 || fy.isNaN()) return
        /* Where the divider is going, in the window's own pixels, measured from
           the window's top. The reader pane is the bottom one, so its own top
           edge is the offset its fractions are measured from. The twin of
           `splitFromPointer` in `desktop/src/shared/geometry.js`, which carries
           the test. */
        val top = if (pane == BROWSE_PANE) 0.0 else (total - paneHeight).toDouble()
        val want = (total - (top + fy * paneHeight)) / total
        panes.want(want.toFloat())
        postState()
    }

    /**
     * Tell the browse view a divider drag is live, so it reports the part of
     * the gesture that happens over it.
     *
     * The divider is the reader pane's top edge: the pane's top chases the
     * pointer, so a drag upwards walks the pointer towards the pane's own
     * border and a flick crosses it. A touch gesture stays with the WebView
     * that received its DOWN, so on this platform the reader pane normally
     * keeps the whole drag and this half never fires — it is here because a
     * mouse or stylus is not bound to that rule, and because the desktop twin
     * needs it. Each answer is absolute, so the two panes cannot disagree.
     */
    private fun setDividing(on: Boolean) {
        val view = browse
        dividing = on && opened && view != null
        view?.evaluateJavascript(
            "window.__kazuraOcrDivider && window.__kazuraOcrDivider($dividing)",
            null,
        )
    }

    /** Re-report the state; called by [MainActivity] when the divider moves. */
    fun postState() {
        if (!opened) return
        val view = browse
        post(
            JSONObject()
                .put("type", "ocr-reader-state")
                .put("url", view?.url ?: "")
                .put("canGoBack", view?.canGoBack() == true)
                .put("canGoForward", view?.canGoForward() == true)
                .put("loading", (view?.progress ?: 100) < 100)
                .put("fraction", panes.fraction().toDouble())
                .put("selecting", selecting),
        )
    }

    /* The address bar's text, turned into something loadable — or nothing. A
       bare word or a phrase is a search rather than a host, the way an address
       bar behaves everywhere else; anything that is not http(s) is refused,
       because a `file:` or a `javascript:` in a view of ours is not browsing. */
    private fun load(input: String) {
        val trimmed = input.trim()
        if (trimmed.isEmpty() || trimmed.length > 2048) return
        val candidate = when {
            trimmed.startsWith("http://", true) || trimmed.startsWith("https://", true) -> trimmed
            Regex("^[a-zA-Z][a-zA-Z0-9+.-]*:").containsMatchIn(trimmed) -> return
            trimmed.contains(' ') || !trimmed.contains('.') ->
                "https://www.google.com/search?q=" + Uri.encode(trimmed)
            else -> "https://$trimmed"
        }
        browse?.loadUrl(candidate)
    }

    /* ---- The browse view's one channel ---- */

    private fun installChannel(view: WebView) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return

        /* Every origin: the reader browses wherever their comic is, and we
           cannot know it in advance. Safe because of what the channel DOES —
           four message shapes in, nothing out, no capability granted to the
           page. Compare [AppBridge], which is scoped to our own origin
           precisely because it can do things. */
        val anyOrigin = setOf("*")

        WebViewCompat.addWebMessageListener(view, CHANNEL, anyOrigin) { _, message, _, isMainFrame, _ ->
            if (!isMainFrame) return@addWebMessageListener
            val data = try {
                JSONObject(message.data ?: return@addWebMessageListener)
            } catch (_: Exception) {
                return@addWebMessageListener
            }
            when (data.optString("type")) {
                "ocr-select-region" -> onRegion(data)
                "ocr-select-cancel" -> {
                    selecting = false
                    postState()
                }
                /* Only while the reader pane says a drag is live: a pane
                   reporting a pointer of its own accord would be moving a
                   divider nobody is holding. */
                "ocr-divider-move" ->
                    if (dividing) {
                        /* The browse pane is whatever the reader pane is not —
                           read off the layout's own clamp, as the reader
                           pane's height is, rather than off a view whose
                           measured height is a layout pass behind. */
                        applyDividerPointer(
                            BROWSE_PANE,
                            data.optDouble("fy", Double.NaN),
                            panes.totalHeightPx() - panes.readerHeightPx(),
                        )
                    }
                /* Released up here, so the reader pane will never see its own
                   pointerup. Whichever pane reports the release first ends
                   the drag. */
                "ocr-divider-end" -> setDividing(false)
            }
        }

        /* The shim and the script, in that order: the script returns at once if
           the channel is not there, so it must be installed first. */
        WebViewCompat.addDocumentStartJavaScript(
            view,
            "window.__kazuraOcrPost = function (json) { $CHANNEL.postMessage(json); };",
            anyOrigin,
        )
        WebViewCompat.addDocumentStartJavaScript(view, selectScript(), anyOrigin)
    }

    private fun selectScript(): String = try {
        activity.assets.open("kazura-ocr/ocr-select.js").use { it.readBytes().toString(Charsets.UTF_8) }
    } catch (_: Exception) {
        ""
    }

    /* ---- Grabbing the view ---- */

    private fun onRegion(data: JSONObject) {
        selecting = false
        postState()
        grab { bitmap ->
            val crop = cropToFractions(bitmap, data)
            bitmap.recycle()
            if (crop == null) return@grab
            val image = encodeJpeg(crop)
            crop.recycle()
            post(
                JSONObject()
                    .put("type", "ocr-reader-region")
                    .put("image", image)
                    .put("mime", "image/jpeg"),
            )
        }
    }

    /* The selection, in the grab's own pixels. Rounded outwards and never
       empty, the rule `desktop/src/shared/geometry.js` states in full: an
       engine is far more forgiving of a spare pixel than of the missing row
       that carried the tops of the glyphs. */
    private fun cropToFractions(bitmap: Bitmap, data: JSONObject): Bitmap? {
        val fx = clamp01(data.optDouble("fx", 0.0))
        val fy = clamp01(data.optDouble("fy", 0.0))
        val fw = clamp01(data.optDouble("fw", 0.0))
        val fh = clamp01(data.optDouble("fh", 0.0))
        val x = Math.floor(fx * bitmap.width).toInt().coerceIn(0, bitmap.width - 1)
        val y = Math.floor(fy * bitmap.height).toInt().coerceIn(0, bitmap.height - 1)
        val right = Math.ceil((fx + fw) * bitmap.width).toInt().coerceIn(x + 1, bitmap.width)
        val bottom = Math.ceil((fy + fh) * bitmap.height).toInt().coerceIn(y + 1, bitmap.height)
        return try {
            Bitmap.createBitmap(bitmap, x, y, right - x, bottom - y)
        } catch (_: Exception) {
            null
        }
    }

    private fun clamp01(value: Double): Double =
        if (value.isNaN()) 0.0 else value.coerceIn(0.0, 1.0)

    /* PixelCopy against the window, cropped to the browse view's own rect: the
       grab must be exactly the viewport the selection's fractions were
       measured in, so the reader pane below is left out. */
    private fun grab(done: (Bitmap) -> Unit) {
        val view = browse ?: return
        val window = activity.window ?: return
        val width = view.width
        val height = view.height
        if (width <= 0 || height <= 0) return

        val location = IntArray(2)
        view.getLocationInWindow(location)
        val source = Rect(location[0], location[1], location[0] + width, location[1] + height)
        val bitmap = try {
            Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        } catch (_: OutOfMemoryError) {
            return
        }

        PixelCopy.request(window, source, bitmap, { result ->
            if (result != PixelCopy.SUCCESS) {
                bitmap.recycle()
                return@request
            }
            done(bitmap)
        }, main)
    }

    private fun encodeJpeg(bitmap: Bitmap): String {
        val out = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, out)
        return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    }
}
