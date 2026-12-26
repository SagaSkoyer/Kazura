'use strict';

/* What to do with a navigation the browse pane cannot load.
 *
 * The OCR Reader's browse pane is an ordinary browser pointed at whatever site
 * the reader is reading, and a great many of those sites try to hand the
 * reader to a native app: Naver's `navertoon://`, Kakao's `kakaolink://`, Line
 * Manga's `line://`, and the `intent://…#Intent;…;end` interstitials Reddit,
 * X, Instagram and Bilibili put in front of a page. Chromium resolves those
 * against installed apps; an embedded view has no such logic and simply fails
 * the navigation — `net::ERR_UNKNOWN_URL_SCHEME` on Android, a failed load
 * here — which is what put an error page in the pane on exactly those sites.
 *
 * **The answer is to stay on the site, never to leave the app.** The reader is
 * mid-strip with a word open in the pane below; bouncing them into Instagram,
 * or onto a Play Store listing, loses that and is not what they asked the pane
 * for. So a scheme the view cannot load is cancelled, and the only thing that
 * may happen instead is loading the SAME SITE'S web page in the same pane.
 *
 * Two places a web page can be recovered from an app link, in this order:
 *
 *   1. **The intent's own data URI.** `intent://www.reddit.com/r/x#Intent;
 *      scheme=https;package=com.reddit.frontpage;end` carries the page it
 *      would have opened — substitute `scheme` for the `intent` scheme and
 *      that is the canonical web URL for the same content. This is the common
 *      case and it is not a redirect anywhere: it is the page the reader was
 *      already looking at, or the one they tapped.
 *   2. **`browser_fallback_url`, but only on the host we are already on.**
 *      That extra is what the page itself nominates for a browser with no app
 *      installed, so it is usually the same page again — but it is also where
 *      `https://play.google.com/store/apps/details?id=…` lives, and an app
 *      store is precisely the "different URL" this must not bounce to.
 *      Same-host is a computed test rather than a list of stores to block.
 *
 * Anything else — `market:`, `whatsapp:`, a bare custom scheme, `mailto:`,
 * `tel:` — recovers nothing and the navigation is simply dropped. The reader
 * stays where they were, which beats both an error page and an app switch.
 *
 * A recovered URL equal to the page we are on is dropped too: a site that
 * fires its app link on load would otherwise re-fire it on the reload, for as
 * long as the reader's patience lasted.
 *
 * Kept pure and away from Electron so `test/web-links.test.js` covers it, and
 * **twinned with `WebLinks.kt` in the Android app** — same precedence, same
 * same-host rule, same silent drop. The Kotlin half parses with
 * `Intent.parseUri`, which is the platform's own reader for this format;
 * change the two together.
 */

/* Schemes an embedded web view loads itself. This is what the platform
   implements rather than a policy of ours, which is why the test below is an
   inversion of it: everything else is an app link, including a scheme that
   does not exist yet. */
const VIEW_SCHEMES = new Set([
  'http:', 'https:', 'about:', 'data:', 'blob:', 'file:', 'content:', 'javascript:',
]);

const INTENT_MARK = '#Intent;';

function schemeOf(url) {
  const match = /^[a-z][a-z0-9+.-]*:/i.exec(typeof url === 'string' ? url.trim() : '');
  return match ? match[0].toLowerCase() : null;
}

/** Can the view load this itself? */
function isViewLoadable(url) {
  const scheme = schemeOf(url);
  return Boolean(scheme) && VIEW_SCHEMES.has(scheme);
}

/** Is this an ordinary web page — a real one, with a host to fetch it from? */
function isWebUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host !== '';
  } catch {
    return false;
  }
}

function hostOf(url) {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

/* `intent:<data>#Intent;k=v;…;end`, read the way `Intent.parseUri` reads it.
   Values are percent-encoded, so splitting the body on `;` cannot cut a value
   in half — and the `end` terminator is required, because the platform's own
   parser throws without it and the twins have to agree about what is an app
   link at all. */
function parseIntentUrl(url) {
  /* `lastIndexOf`, as `Intent.parseUri` does it: the marker is found from the
     end, so a data URI carrying a `#` of its own keeps it. */
  const mark = url.lastIndexOf(INTENT_MARK);
  if (mark < 0) return null;
  const head = url.slice(0, mark);
  const extras = new Map();
  let terminated = false;
  for (const part of url.slice(mark + INTENT_MARK.length).split(';')) {
    if (part === 'end') {
      terminated = true;
      break;
    }
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    let value = part.slice(eq + 1);
    try {
      value = decodeURIComponent(value);
    } catch {
      /* Keep it raw; it is about to be scheme-checked either way. */
    }
    extras.set(part.slice(0, eq), value);
  }
  if (!terminated) return null;
  const scheme = extras.get('scheme');
  const data = scheme && /^[a-z][a-z0-9+.-]*$/i.test(scheme)
    ? `${scheme}:${head.slice(schemeOf(head)?.length ?? 0)}`
    : null;
  return { data, fallback: extras.get('S.browser_fallback_url') || null };
}

/**
 * The web page hiding inside `url`, or null to stay put.
 *
 * `currentUrl` is where the pane is now: it scopes the fallback URL and stops
 * a page re-firing its own app link forever.
 */
function webPageFor(url, currentUrl) {
  if (typeof url !== 'string' || isViewLoadable(url)) return null;
  if (schemeOf(url) !== 'intent:') return null;
  const parsed = parseIntentUrl(url);
  if (!parsed) return null;

  let page = null;
  if (isWebUrl(parsed.data)) {
    page = parsed.data;
  } else if (isWebUrl(parsed.fallback)) {
    const here = hostOf(currentUrl);
    if (here && hostOf(parsed.fallback) === here) page = parsed.fallback;
  }
  if (!page) return null;
  return page === currentUrl ? null : page;
}

module.exports = { isViewLoadable, isWebUrl, webPageFor };
