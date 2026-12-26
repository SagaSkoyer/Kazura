package io.kazura.android

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.addCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.core.view.isVisible
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/**
 * Two surfaces, two WebViews, and nothing reimplemented.
 *
 *   Read   kazura.io itself — the reader, the Quick Reader, the library,
 *          settings, all of it. The same choice the desktop companion makes
 *          for its floating window (docs/desktop-companion.md): the site's
 *          reader, word pop-up, dictionaries and word-state store are the real
 *          ones, from the copy of the site built into this APK — see
 *          [SiteAssets]. Only its data comes from the server.
 *   Watch  the extension's own local video player, extension/player.html,
 *          served from the APK with a chrome.* adapter under it — see
 *          [ExtensionAssets] and assets/kazura-host/host.js. Created on
 *          first visit, because the offscreen document it stands up can hold
 *          a lemma table the Read tab has no use for.
 *
 * THE APP DRAWS NO TAB BAR. The way to the player is the SITE's sidebar — its
 * "Watch Video" row, the same one the desktop companion grows, which arrives
 * here as an `open-player` message ([AppBridge]). That is the rule both apps
 * keep: the site draws the UI and the app does the work, and a bar of our own
 * would have been a second navigation beside the one the site already has.
 * The back gesture leaves the player, and the Read tab is where it was.
 *
 * Full rationale and limits: Android/README.md.
 */
class MainActivity : AppCompatActivity() {

    private lateinit var content: FrameLayout
    private lateinit var pages: FrameLayout
    private lateinit var fullscreen: FrameLayout
    private lateinit var downloads: Downloads
    private lateinit var assetServer: ExtensionAssets
    private lateinit var siteServer: SiteAssets
    private lateinit var updates: Updates

    private lateinit var reader: WebView
    private var watch: WebView? = null

    /* Which of the two is showing. A field rather than a bar's selection,
       because there is no bar. */
    private var tab = TAB_READ

    private var customView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    /* The Comics library's file references. Created with the activity because
       its pickers are activity-result registrations, which must exist before
       the activity starts. */
    private val comicFiles = ComicFiles(this)

    /* The OCR Reader's browse view. Built on first use — the reader who never
       opens it never pays for a third WebView — and it keeps no UI of its own
       at all: the address bar, the divider and the Read/Dictionary toggle are
       all drawn by the site, in the reader pane below. `reader` is read inside
       the lambda, not at construction, so this may be created while that field
       is still being assigned. */
    private val ocrReader: OcrReaderHost by lazy {
        OcrReaderHost(this, pages, AppBridge::pushToSite, panes)
    }

    /* Where the site last asked the divider to be, as a share of the window
       given to the READER pane, and where it ended up once clamped. A third is
       the layout the surface is designed around: enough of a strip to read,
       enough of a pane to hold a parsed sentence and its pop-up. */
    private var ocrWant = DEFAULT_SPLIT
    private var ocrApplied = DEFAULT_SPLIT
    private var lastPanesHeight = 0
    /* Whether the site is stretched over the browse view too, for a word pop-up
       that needs more room than the reader pane has. Only while the page says
       one is open — see [applyPaneLayout]. */
    private var ocrOverlay = false
    /* Whether the Read tab's WebView has been made see-through, which the
       overlay needs: the strip has to show where the page leaves its spacer
       unpainted. Only while the OCR Reader is open; the page paints its own
       ground over everything else it draws. */
    private var readerTransparent = false

    private val panes = object : OcrReaderHost.Panes {
        override fun relayout() = applyPaneLayout()
        override fun overlay(on: Boolean) {
            if (ocrOverlay == on) return
            ocrOverlay = on
            applyPaneLayout()
        }
        override fun fraction() = ocrApplied
        /* The APPLIED share rather than `reader.height`, which is a measured
           height and so one layout pass stale: assigning `layoutParams` only
           requests a layout, and a divider drag asks again before that pass
           has run. `ocrApplied` is written at the end of [applyPaneLayout]
           from the clamped height it just assigned, so it is the same number
           one frame earlier — and the drag resolves the pointer against it.
           The desktop twin reads its own clamp the same way rather than a
           view's bounds. */
        override fun readerHeightPx() = Math.round(ocrApplied * pages.height)
        override fun totalHeightPx() = pages.height
        override fun want(fraction: Float) {
            ocrWant = fraction.coerceIn(0f, 1f)
            applyPaneLayout()
        }
    }

    private val versionName: String by lazy {
        packageManager.getPackageInfo(packageName, 0).versionName ?: "0"
    }

    private val fileChooser = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val data = result.data
        val uris: Array<Uri>? = when {
            result.resultCode != RESULT_OK || data == null -> null
            data.clipData != null -> {
                val clip = data.clipData!!
                Array(clip.itemCount) { clip.getItemAt(it).uri }
            }
            data.data != null -> arrayOf(data.data!!)
            else -> null
        }
        fileCallback?.onReceiveValue(uris)
        fileCallback = null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WebView.setWebContentsDebuggingEnabled(applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0)

        downloads = Downloads(this)
        assetServer = ExtensionAssets(assets)
        siteServer = SiteAssets(assets)
        updates = Updates(this)

        pages = FrameLayout(this)
        /* `pages` is wrapped rather than padded itself: the window insets go on
           this container, so `pages.height` stays the height the OCR Reader's
           two panes divide between them (see [applyPaneLayout]). */
        content = FrameLayout(this).apply {
            setBackgroundColor(ContextCompat.getColor(this@MainActivity, R.color.mono_background))
            addView(pages, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        fullscreen = FrameLayout(this).apply {
            setBackgroundColor(0xFF000000.toInt())
            isVisible = false
        }
        val root = FrameLayout(this).apply {
            addView(content, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            addView(fullscreen, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        setContentView(root)

        /* Edge to edge (enforced from targetSdk 35): the content keeps clear of
           the status bar, the cutout and the navigation bar, and of the
           keyboard while it is up so the Quick Reader's input is not squeezed.
           The bottom inset is padded HERE now that there is no bottom bar
           underneath to pad itself — without it the sidebar's own footer rows
           would sit under the gesture bar. */
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
            insets
        }
        WindowInsetsControllerCompat(window, window.decorView).isAppearanceLightStatusBars = false

        reader = createReader()
        reader.loadUrl(siteUrlFrom(intent) ?: SITE)

        /* A rotation, a split-screen resize or the keyboard coming up changes
           what a share of the window means. Guarded on the height itself
           because this fires on every layout of `pages`, its children's
           included — and `applyPaneLayout` lays out children. */
        pages.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
            if (pages.height != lastPanesHeight) {
                lastPanesHeight = pages.height
                applyPaneLayout()
            }
        }

        show(TAB_READ)

        onBackPressedDispatcher.addCallback(this) { handleBack() }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        siteUrlFrom(intent)?.let { openUrl(it) }
    }

    override fun onResume() {
        super.onResume()
        /* An app on a phone is left open for weeks, so launch is not enough of
           a moment to look for an update. Throttled in there. */
        updates.check()
    }

    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
    }

    override fun onDestroy() {
        reader.destroy()
        watch?.destroy()
        super.onDestroy()
    }

    /* ------------------------------------------------------------------ *
     * Tabs
     * ------------------------------------------------------------------ */

    private fun show(which: Int) {
        tab = which
        if (which == TAB_WATCH) {
            val player = watch ?: createWatch().also { watch = it }
            player.isVisible = true
            reader.isVisible = false
        } else {
            watch?.let {
                /* Leaving the player pauses it, as switching tabs in a browser
                   would not but a phone's one visible screen should. */
                it.evaluateJavascript("window.__kazuraHost && window.__kazuraHost.pauseMedia()", null)
                it.isVisible = false
            }
            reader.isVisible = true
        }
        /* The browse pane belongs to the Read tab: the OCR Reader stays open
           across a visit to the player, but its strip does not sit behind it. */
        applyPaneLayout()
    }

    /**
     * One pane, or two.
     *
     * Everything but the OCR Reader is the Read tab filling `pages`. With the
     * OCR Reader open, `pages` is split: the browse view takes the top and the
     * Read tab's own WebView — the site — is the READER pane at the bottom,
     * which is where that surface draws its divider, address bar and toggle.
     * They do not overlap and neither is hidden; both panes are live at once,
     * which is what lets the strip be scrolled with a word still open below.
     *
     * The reader pane never goes below its own chrome row ([MIN_READER_DP]),
     * because the chevron that collapsed it is on that row and has to stay
     * reachable. It may take the whole window — dragging the divider to the
     * bottom — and the browse view then steps out of the way rather than being
     * given a zero-height rectangle.
     */
    private fun applyPaneLayout() {
        val browse = ocrReader.view
        val total = pages.height
        val split = ocrReader.isOpen && tab == TAB_READ && total > 0

        if (!split) {
            setPane(reader, ViewGroup.LayoutParams.MATCH_PARENT, 0)
            setReaderTransparent(false)
            browse?.isVisible = false
            ocrApplied = 1f
            return
        }

        val floor = minOf((MIN_READER_DP * resources.displayMetrics.density).toInt(), total)
        val readerHeight = Math.round(ocrWant.coerceIn(0f, 1f) * total).coerceIn(floor, total)
        setReaderTransparent(true)
        if (ocrOverlay && browse != null && total - readerHeight > 0) {
            /* A word pop-up is open: the site is stretched up over the browse
               view too, transparent there, so the pop-up can open over the
               strip. The page pads the stretch with a see-through spacer, so
               nothing it draws moves, and the browse view keeps its own
               rectangle underneath. Above it in the stack, which a renderer
               restart can undo — the new Read tab view goes in at index 0. */
            if (pages.indexOfChild(reader) < pages.indexOfChild(browse)) reader.bringToFront()
            setPane(reader, total, 0)
        } else {
            setPane(reader, readerHeight, total - readerHeight)
        }
        if (browse != null) {
            setPane(browse, (total - readerHeight).coerceAtLeast(0), 0)
            browse.isVisible = total - readerHeight > 0
        }
        ocrApplied = readerHeight.toFloat() / total
        /* The chrome row draws itself from the APPLIED fraction, so anything
           that moves the divider has to say so — a rotation and a return from
           the Watch tab as much as a drag. */
        ocrReader.postState()
    }

    /* Only when it changes: a background change repaints the whole WebView. */
    private fun setReaderTransparent(on: Boolean) {
        if (readerTransparent == on) return
        readerTransparent = on
        reader.setBackgroundColor(
            if (on) Color.TRANSPARENT else ContextCompat.getColor(this, R.color.mono_background),
        )
    }

    /* Only when it actually moves: assigning `layoutParams` requests a layout,
       and the listener that re-applies this runs on every layout of `pages`. */
    private fun setPane(view: View, height: Int, top: Int) {
        val params = view.layoutParams as? FrameLayout.LayoutParams ?: return
        if (params.height == height && params.topMargin == top) return
        params.height = height
        params.topMargin = top
        view.layoutParams = params
    }

    private fun handleBack() {
        when {
            customView != null -> hideCustomView()
            /* The OCR Reader: the browse pane's own history first, then out of
               the surface. Leaving `/ocr-reader` is what closes the browse
               view — the route's own unmount tells the app — so this navigates
               the site rather than reaching for setMode. */
            ocrReader.isOpen && ocrReader.onBackPressed() -> {}
            ocrReader.isOpen ->
                if (reader.canGoBack()) reader.goBack() else reader.loadUrl(SITE)
            tab == TAB_WATCH && watch != null ->
                watch!!.evaluateJavascript("window.__kazuraHost ? window.__kazuraHost.back() : false") { closed ->
                    if (closed != "true") show(TAB_READ)
                }
            reader.canGoBack() -> reader.goBack()
            /* Background rather than finish: a finished activity takes the
               player, its parsed track and the user's place with it. */
            else -> moveTaskToBack(true)
        }
    }

    /** kazura.io pages open in the Read tab; anything else outside the app. */
    private fun openUrl(url: String) {
        val uri = Uri.parse(url)
        if (isSite(uri) && !ExtensionAssets.isExtensionUrl(url)) {
            show(TAB_READ)
            reader.loadUrl(url)
        } else {
            openExternally(uri)
        }
    }

    private fun openExternally(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, R.string.no_app_for_link, Toast.LENGTH_SHORT).show()
        }
    }

    /* ------------------------------------------------------------------ *
     * The two WebViews
     * ------------------------------------------------------------------ */

    @SuppressLint("SetJavaScriptEnabled")
    private fun configure(webView: WebView) {
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            /* window.open and target=_blank navigate this WebView, where
               shouldOverrideUrlLoading routes them; there are no windows. */
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = true
            /* Marked the way the desktop marks itself (`KazuraDesktop/` —
               see isDesktopCompanion() in client/src/lib/desktop-companion.ts),
               so the site can tell, should it ever need to. It does not yet. */
            userAgentString = "$userAgentString KazuraAndroid/$versionName"
        }
        webView.setBackgroundColor(ContextCompat.getColor(this, R.color.mono_background))
        webView.webChromeClient = chromeClient
        webView.setDownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
            downloads.onDownloadStart(webView, url, userAgent, contentDisposition, mimetype)
        }
    }

    private fun createReader(): WebView {
        val webView = WebView(this)
        configure(webView)
        AppBridge.install(
            webView,
            downloads,
            openUrl = null,
            lens = true,
            comics = comicFiles,
            ocrReader = ocrReader,
            openPlayer = { show(TAB_WATCH) },
            updates = updates,
        )
        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                siteServer.respond(request)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val uri = request.url
                if (isSite(uri) && !ExtensionAssets.isExtensionUrl(uri.toString())) return false
                if (!request.isForMainFrame) return false
                openExternally(uri)
                return true
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                val url = view.url
                pages.removeView(view)
                view.destroy()
                reader = createReader()
                /* The new view starts on the opaque ground `configure` gives it. */
                readerTransparent = false
                reader.isVisible = tab == TAB_READ
                applyPaneLayout()
                reader.loadUrl(url ?: SITE)
                Toast.makeText(this@MainActivity, R.string.renderer_gone, Toast.LENGTH_LONG).show()
                return true
            }
        }
        pages.addView(webView, 0, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        return webView
    }

    private fun createWatch(): WebView {
        val webView = WebView(this)
        /* Its own profile: its own cookies, IndexedDB, Cache API and — the one
           that matters — OPFS. The extension and the site both keep their
           dictionaries in an OPFS SQLite pool named `kazura-dictionaries`,
           which holds exclusive handles; two WebViews on one origin and one
           profile would fight over them. Must happen before the WebView is
           used for anything. On a WebView too old for profiles the two share
           storage, and the README says what that costs. */
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
            ProfileStore.getInstance().getOrCreateProfile(EXTENSION_PROFILE)
            WebViewCompat.setProfile(webView, EXTENSION_PROFILE)
        }
        configure(webView)
        /* The offscreen document plays TTS and pronunciation audio that was
           not started by a tap in its own frame. */
        webView.settings.mediaPlaybackRequiresUserGesture = false
        AppBridge.install(webView, downloads, openUrl = ::openUrl)
        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                if (assetServer.handles(request.url)) assetServer.respond(request.url) else null

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url.toString()
                if (ExtensionAssets.isExtensionUrl(url) || !request.isForMainFrame) return false
                openUrl(url)
                return true
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                /* Nothing but the host page belongs in this WebView's top
                   frame; a navigation that slipped past the check above is
                   put back. */
                if (url != null && !ExtensionAssets.isExtensionUrl(url) && url != "about:blank") {
                    view.stopLoading()
                    view.loadUrl(ExtensionAssets.hostUrl(versionName))
                }
            }

            /* The offscreen document can build a lemma table measured in
               gigabytes of heap on a desktop (CLAUDE.md, "The table is built
               once per browser session"). A phone may not survive that; when
               the renderer is killed, start the Watch tab over rather than let
               the app die with it. */
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                pages.removeView(view)
                view.destroy()
                watch = null
                if (tab == TAB_WATCH) show(TAB_WATCH)
                Toast.makeText(this@MainActivity, R.string.renderer_gone, Toast.LENGTH_LONG).show()
                return true
            }
        }
        pages.addView(webView, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        webView.loadUrl(ExtensionAssets.hostUrl(versionName))
        return webView
    }

    /* ------------------------------------------------------------------ *
     * What a browser would provide: fullscreen video, a file picker
     * ------------------------------------------------------------------ */

    private val chromeClient = object : WebChromeClient() {
        override fun onShowCustomView(view: View, callback: CustomViewCallback) {
            if (customView != null) {
                callback.onCustomViewHidden()
                return
            }
            customView = view
            customViewCallback = callback
            fullscreen.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            fullscreen.isVisible = true
            WindowInsetsControllerCompat(window, window.decorView).apply {
                hide(WindowInsetsCompat.Type.systemBars())
                systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            }
        }

        override fun onHideCustomView() {
            hideCustomView()
        }

        override fun onShowFileChooser(
            webView: WebView,
            filePathCallback: ValueCallback<Array<Uri>>,
            fileChooserParams: FileChooserParams,
        ): Boolean {
            fileCallback?.onReceiveValue(null)
            fileCallback = filePathCallback
            /* OPEN_DOCUMENT rather than GET_CONTENT: a film is read where it
               lies instead of being copied into a provider's cache first. The
               player's "Choose folder" (webkitdirectory) has no Android
               equivalent and arrives here as a multi-file pick. */
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
            val accepted = fileChooserParams.acceptTypes.filter { it.isNotBlank() }
            if (accepted.isNotEmpty() && accepted.all { it.contains('/') }) {
                intent.putExtra(Intent.EXTRA_MIME_TYPES, accepted.toTypedArray())
            }
            if (fileChooserParams.mode != FileChooserParams.MODE_OPEN) {
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            }
            return try {
                fileChooser.launch(intent)
                true
            } catch (_: ActivityNotFoundException) {
                fileCallback = null
                false
            }
        }

        /* Nothing either surface does needs the camera, microphone or the
           like on Android; the streaming-site audio capture that asks for a
           microphone in Chrome is not part of the Watch tab. */
        override fun onPermissionRequest(request: PermissionRequest) {
            request.deny()
        }
    }

    private fun hideCustomView() {
        val view = customView ?: return
        fullscreen.removeView(view)
        fullscreen.isVisible = false
        customView = null
        customViewCallback?.onCustomViewHidden()
        customViewCallback = null
        WindowInsetsControllerCompat(window, window.decorView).show(WindowInsetsCompat.Type.systemBars())
    }

    private fun siteUrlFrom(intent: Intent?): String? {
        val uri = intent?.data ?: return null
        return if (isSite(uri)) uri.toString() else null
    }

    companion object {
        private const val TAB_READ = 1
        private const val TAB_WATCH = 2
        /* The OCR Reader's default divider, and the reader pane's floor: its
           own chrome row — the divider, the address bar, the Read/Dictionary
           toggle and the collapse chevron. On a touch screen the site's divider
           catches a press across 32px (it is drawn 16px, as for a mouse), so the row is ~69px
           here against the desktop's 56 (`MIN_READER_PX` in
           `desktop/src/main/floating-window.js`). */
        private const val DEFAULT_SPLIT = 1f / 3f
        private const val MIN_READER_DP = 72
        private const val SITE = "https://kazura.io/"
        private const val EXTENSION_PROFILE = "kazura-extension"

        private fun isSite(uri: Uri): Boolean =
            uri.scheme == "https" && (uri.host == "kazura.io" || uri.host == "www.kazura.io")
    }
}
