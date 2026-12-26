package io.kazura.android

import android.content.Intent
import android.net.Uri
import java.net.URISyntaxException

/**
 * What to do with a navigation the OCR Reader's browse pane cannot load.
 *
 * A WebView implements http(s) and a handful of local schemes and **nothing
 * else** — unlike Chrome, it has no logic for launching an app, not even for
 * `mailto:`. It answers everything else with `net::ERR_UNKNOWN_URL_SCHEME`,
 * which is why an error page appeared in the pane on exactly the sites a
 * reader is likely to be on: Naver's `navertoon://`, Kakao's `kakaolink://`,
 * Line Manga's `line://`, and the `intent://…#Intent;…;end` "open in app"
 * interstitials Reddit, X, Instagram and Bilibili put in front of a page.
 *
 * **The answer is to stay on the site, never to leave the app.** The reader is
 * mid-strip with a word open in the pane below; handing them to Instagram, or
 * to a Play Store listing, loses that and is not what they asked the pane for.
 * So a scheme the WebView cannot load is swallowed, and the only thing that
 * may happen instead is loading the SAME SITE'S web page in the same pane.
 *
 * Two places a web page can be recovered from an app link, in this order:
 *
 *   1. **The intent's own data URI.** `intent://www.reddit.com/r/x#Intent;
 *      scheme=https;package=com.reddit.frontpage;end` carries the page it
 *      would have opened; that is the canonical web URL for the same content,
 *      so loading it is not a redirect anywhere.
 *   2. **`browser_fallback_url`, but only on the host we are already on.** It
 *      is what the page nominates for a browser with no app installed, so it
 *      is usually the same page again — but it is also where
 *      `https://play.google.com/store/apps/details?id=…` lives, and an app
 *      store is precisely the "somewhere else" this must not bounce to.
 *      Same-host is a computed test rather than a list of stores to block.
 *
 * Anything else — `market:`, `whatsapp:`, a bare custom scheme, `mailto:`,
 * `tel:` — recovers nothing and the navigation is dropped. The reader stays
 * where they were, which beats both an error page and an app switch.
 *
 * **The twin of `desktop/src/shared/web-links.js`** — same precedence, same
 * same-host rule, same silent drop, and the same strictness about what counts
 * as an app link at all (a terminating `end`, which [Intent.parseUri] requires
 * and the JS half therefore requires too, and a data URI with a real host).
 * That file is pure and covered by `desktop/test/web-links.test.js`; this half
 * is a thin wrapper over the platform's own parser so there is little here to
 * drift. Change the two together.
 *
 * The parsed [Intent] is only ever READ, never started. That is the whole of
 * the usual `intent://` hazard in a WebView: an app link carries a component,
 * an action and extras of the page's choosing, and handing that to
 * `startActivity` lets a third-party page reach into whatever the app can
 * reach. Nothing here launches anything, so only the data URI and one string
 * extra are ever looked at.
 *
 * Note that this is the BROWSE pane's rule and not the app's. The Read tab
 * deliberately hands a real external link to the OS ([MainActivity]'s
 * `openExternally`): a privacy policy or a Forvo credit belongs in the user's
 * browser. A third-party page in the browse pane is not that.
 */
object WebLinks {

    /* Schemes a WebView loads itself. This is what the platform implements
       rather than a policy of ours, which is why the test is an inversion of
       it: everything else is an app link, including a scheme invented after
       this was written. */
    private val VIEW_SCHEMES =
        setOf("http", "https", "about", "data", "blob", "file", "content", "javascript")

    /** Can the WebView load this itself? */
    fun isViewLoadable(uri: Uri?): Boolean {
        val scheme = uri?.scheme?.lowercase() ?: return false
        return scheme in VIEW_SCHEMES
    }

    /** Is this an ordinary web page — a real one, with a host to fetch it from? */
    private fun isWebUrl(uri: Uri?): Boolean {
        if (uri == null) return false
        val scheme = uri.scheme?.lowercase() ?: return false
        return (scheme == "http" || scheme == "https") && !uri.host.isNullOrEmpty()
    }

    /**
     * The web page hiding inside [url], or null to stay put.
     *
     * [currentUrl] is where the pane is now: it scopes the fallback URL, and it
     * stops a page that fires its app link on load from re-firing it on the
     * reload for as long as the reader's patience lasts.
     */
    fun webPageFor(url: String?, currentUrl: String?): String? {
        if (url.isNullOrBlank()) return null
        val uri = Uri.parse(url)
        if (isViewLoadable(uri)) return null
        if (uri.scheme?.lowercase() != "intent") return null

        val intent = try {
            Intent.parseUri(url, Intent.URI_INTENT_SCHEME)
        } catch (_: URISyntaxException) {
            return null
        } catch (_: IllegalArgumentException) {
            /* The string came from a third-party page. [Intent.parseUri]
               documents only the one exception, and a parse that threw
               anything else here would take the app down from inside a
               navigation callback. */
            return null
        }

        val page = intent.data?.takeIf { isWebUrl(it) }?.toString()
            ?: sameHostFallback(intent, currentUrl)
            ?: return null

        return if (page == currentUrl) null else page
    }

    /**
     * `browser_fallback_url`, accepted only on the host the pane is already on
     * — the rule that keeps an app-store listing out of the pane without
     * keeping a list of app stores.
     */
    private fun sameHostFallback(intent: Intent, currentUrl: String?): String? {
        val here = currentUrl?.let { Uri.parse(it).host?.lowercase() }
        if (here.isNullOrEmpty()) return null
        val fallback = intent.getStringExtra("browser_fallback_url")
            ?.let { Uri.parse(it) }
            ?.takeIf { isWebUrl(it) }
            ?: return null
        return if (fallback.host?.lowercase() == here) fallback.toString() else null
    }
}
