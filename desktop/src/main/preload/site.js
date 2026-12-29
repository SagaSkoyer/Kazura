'use strict';

/* Preload for the WebContentsView that shows kazura.io.
 *
 * THIS PRELOAD EXPOSES NOTHING. The page it sits in front of is remote content,
 * and remote content must never be handed `ipcRenderer` or any bridge built on
 * it — an XSS on the site would otherwise be an XSS on the user's machine.
 *
 * What it does instead is relay, in both directions, using `window.postMessage`
 * — which is delivered to the isolated preload world and the page's own world
 * alike, exactly the way a Chrome content script talks to a page. The page can
 * send and receive messages; it cannot reach anything else.
 *
 * The protocol constants come in through `additionalArguments` rather than
 * being copied in here. `src/shared/messages.js` is the single definition on
 * this side, and a sandboxed preload cannot require a file from the app, so
 * the main process passes them on the command line. The page side's copy lives
 * in `client/src/lib/desktop-companion.ts` — those two are the pair that must
 * agree, and there is no third.
 *
 * ## Two delivery paths, and why the second one exists
 *
 * The companion is a separately released .exe pointed at a website that ships
 * on its own schedule, so it WILL meet builds of kazura.io older than
 * itself — including every build made before the bridge existed, which is what
 * is deployed the day this ships. On such a page nothing answers the handshake,
 * and the clean path delivers captured text into a document that is not
 * listening: the grab is silently lost, which is the worst outcome available.
 *
 * So there are two:
 *
 *   protocol  the page announced `quick-reader-ready`, so it has the listener.
 *             postMessage, and the page decides what to do with the text.
 *   compat    nothing answered, so the page predates the bridge. Fill the
 *             Quick Reader's own textarea and press its own Parse button.
 *
 * The compat path drives OUR OWN site's UI from our own app, and it is a
 * fallback rather than the design: it knows about a textarea and a button, so
 * it is the thing that breaks when the reader is redesigned. That is why it
 * prefers the `data-quick-reader-*` hooks the page now carries and only falls
 * back to matching on shape, why it never runs when the protocol answered, and
 * why it reports what it did to the console rather than failing quietly.
 */

const { ipcRenderer, webFrame } = require('electron');

const FLAG = '--kazura-protocol=';

/* How long to wait for `quick-reader-ready` before deciding the page does not
 * speak the protocol. It is posted from a mount effect, so on a page that has
 * it this is one render away; the window only has to outlast React's first
 * paint on a slow machine. */
const HANDSHAKE_GRACE_MS = 1200;

/* The compat path may arrive before the reader has mounted, so it retries
 * while the DOM settles rather than giving up on the first miss. */
const COMPAT_RETRY_MS = 150;
const COMPAT_DEADLINE_MS = 8000;

function readProtocol() {
  const argument = process.argv.find((value) => value.startsWith(FLAG));
  if (!argument) return null;
  try {
    return JSON.parse(argument.slice(FLAG.length));
  } catch {
    return null;
  }
}

const protocol = readProtocol();

if (!protocol) {
  /* Without the protocol there is no bridge, and text would vanish silently
     into a page that is never told about it. Say so once, loudly. */
  console.error('[kazura] desktop bridge not configured — no protocol on argv');
} else {
  const {
    source,
    fromHost,
    fromPage,
    textType,
    lookupType,
    lensType,
    ocrRequestType,
    comicTypes = [],
    ocrReaderTypes = [],
    alignerTypes = [],
  } = protocol;

  /* Set the moment the page announces itself. Until then the page is assumed
     to predate the bridge, because that assumption is the recoverable one. */
  let pageSpeaksProtocol = false;

  /* A failure here is invisible from the outside — the user pressed a hotkey
     and nothing happened. Report it so the bar can say so, rather than leaving
     it in a console nobody opens. */
  function reportFailure(reason) {
    console.error('[kazura] %s', reason);
    ipcRenderer.send('kazura:page-message', { type: 'delivery-failed', reason });
  }

  /* ---- The compat path ---- */

  function findInput() {
    return (
      document.querySelector('[data-quick-reader-input]') ||
      document.querySelector('main textarea') ||
      document.querySelector('textarea')
    );
  }

  function findParseButton() {
    const tagged = document.querySelector('[data-quick-reader-parse]');
    if (tagged) return tagged;
    /* Older builds carry no hook. The Parse control is the button whose label
       is exactly "Parse" — "Parsing…" while it runs and "Clear" beside it are
       deliberately not matched. */
    return [...document.querySelectorAll('button')].find(
      (button) => (button.textContent || '').trim() === 'Parse',
    );
  }

  /* React tracks the DOM value on the node and ignores a plain assignment, so
     the write goes through the prototype's own setter and is announced with a
     bubbling `input` event — the same thing typing produces. */
  function setReactValue(element, value) {
    const prototype = Object.getPrototypeOf(element);
    const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value');
    if (descriptor && descriptor.set) descriptor.set.call(element, value);
    else element.value = value;
    element.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function deliverByDom(text, autoParse, startedAt) {
    const input = findInput();
    if (!input) {
      if (Date.now() - startedAt > COMPAT_DEADLINE_MS) {
        reportFailure('The Quick Reader did not appear — sign in to Kazura and capture again.');
        return;
      }
      setTimeout(() => deliverByDom(text, autoParse, startedAt), COMPAT_RETRY_MS);
      return;
    }

    setReactValue(input, text);
    if (!autoParse) return;

    /* The Parse button is disabled until React has re-rendered on the value
       just written, so the press waits for that rather than for a fixed delay
       that would be a guess on both ends. */
    const press = (attempt) => {
      const button = findParseButton();
      if (button && !button.disabled) {
        button.click();
        return;
      }
      if (Date.now() - startedAt > COMPAT_DEADLINE_MS) {
        reportFailure('The text was placed in the Quick Reader but Parse could not be pressed.');
        return;
      }
      setTimeout(() => press(attempt + 1), COMPAT_RETRY_MS);
    };
    requestAnimationFrame(() => press(0));
  }

  /* ---- Host -> page ---- */

  ipcRenderer.on('kazura:host-message', (_event, message) => {
    /* Only captured text has a compat path. Everything else — the app's state
       for the Settings page, a capture's progress — is for a page new enough
       to have asked for it, and goes straight there. */
    if (message.type !== textType && message.type !== lookupType) {
      window.postMessage({ ...message, source, direction: fromHost }, window.location.origin);
      return;
    }
    const deliver = () => {
      if (pageSpeaksProtocol) {
        window.postMessage({ ...message, source, direction: fromHost }, window.location.origin);
        return;
      }
      /* The compat path only knows the Quick Reader. A site too old to speak
         the protocol is too old to have the Word Lookup page as well, so a
         lookup has nowhere to go — say so rather than parse it as a reading. */
      if (lookupType && message.type === lookupType) {
        reportFailure('This version of Kazura has no Word Lookup page yet — use Parse Text instead.');
        return;
      }
      console.warn('[kazura] page did not announce the bridge; filling the Quick Reader directly');
      deliverByDom(message.text, message.autoParse !== false, Date.now());
    };

    /* A page that speaks the protocol has almost certainly already said so by
       now — the handshake is sent from a mount effect. Waiting the grace
       period only matters on a page still mounting, and costs nothing else. */
    if (pageSpeaksProtocol) deliver();
    else setTimeout(deliver, HANDSHAKE_GRACE_MS);
  });

  /* ---- Page -> host ---- */

  /* What crosses: the type, and only the payloads that type is allowed to
     carry, rebuilt from scratch so nothing but plain values reaches the main
     process — which re-checks them again anyway. */
  const MAX_PATCH_KEYS = 16;
  /* A Lens request: an id the page matches the answer by, and the request
     body, base64. Bounded here and again in ocr/lens-relay.js; anything not
     shaped like that crosses as a bare type, which the relay refuses. */
  const LENS_ID = /^[A-Za-z0-9-]{1,64}$/;
  const LENS_BODY = /^[A-Za-z0-9+/]+={0,2}$/;
  const MAX_LENS_BODY_CHARS = 14 * 1024 * 1024;

  /* A Comics file request: an id, and only the fields one of the four can
     carry — a picker mode, an opaque token, a byte range. Never a path: the
     page has none to send (src/main/comic-files.js). */
  const COMIC_TOKEN = /^[0-9a-f]{32}$/;

  /* An OCR Reader control: whether the surface is open, where the divider is
     going, whether a drag of it is live, whether the site view should stretch
     over the browse view for an open word pop-up, and the chrome row's
     browser buttons. The URL is the one string the page may point a view with, and it
     is re-checked in ocr-reader.js exactly as the `browseUrl` setting is —
     http(s) only, a bare word being a search. The bound is that function's
     own.

     EVERY FIELD A TYPE CARRIES HAS TO BE NAMED HERE. This function rebuilds
     the message rather than forwarding it, so a field nobody listed arrives as
     `undefined` in the main process — which is how the whole surface came to
     be dead on the desktop while working on Android, whose bridge passes the
     object through: `on` was dropped, so opening the pane read as closing it.
     Anything added to `PAGE_MESSAGES` needs a line in one of these branches. */
  const NAV_ACTIONS = ['back', 'forward', 'reload', 'go'];
  const MAX_URL_CHARS = 2048;
  /* A language name for the local OCR engine, which is a word of ours from a
     fixed list the engine checks itself. */
  const MAX_LANGUAGE_CHARS = 40;

  function pageMessageFor(data) {
    const message = { type: data.type };
    if (comicTypes.includes(data.type)) {
      if (typeof data.id === 'string' && LENS_ID.test(data.id)) message.id = data.id;
      if (data.mode === 'files' || data.mode === 'folder') message.mode = data.mode;
      if (typeof data.token === 'string' && COMIC_TOKEN.test(data.token)) message.token = data.token;
      if (Number.isSafeInteger(data.start) && data.start >= 0) message.start = data.start;
      if (Number.isSafeInteger(data.end) && data.end >= 0) message.end = data.end;
      return message;
    }
    /* The Lens relay and the local OCR engine take the same pair — an id the
       page matches the answer by, and a base64 body — and the local one also
       names the script's language. */
    if ((lensType && data.type === lensType) || (ocrRequestType && data.type === ocrRequestType)) {
      if (typeof data.id === 'string' && LENS_ID.test(data.id)) message.id = data.id;
      if (
        typeof data.body === 'string' &&
        data.body.length <= MAX_LENS_BODY_CHARS &&
        LENS_BODY.test(data.body)
      ) {
        message.body = data.body;
      }
      if (typeof data.language === 'string' && data.language.length <= MAX_LANGUAGE_CHARS) {
        message.language = data.language;
      }
      return message;
    }
    if (ocrReaderTypes.includes(data.type)) {
      if (typeof data.on === 'boolean') message.on = data.on;
      if (typeof data.dragging === 'boolean') message.dragging = data.dragging;
      if (typeof data.overlay === 'boolean') message.overlay = data.overlay;
      if (Number.isFinite(data.fraction)) message.fraction = data.fraction;
      if (Number.isFinite(data.fy)) message.fy = data.fy;
      if (NAV_ACTIONS.includes(data.action)) message.action = data.action;
      if (typeof data.url === 'string' && data.url.length <= MAX_URL_CHARS) message.url = data.url;
      return message;
    }
    /* The aligner's pane: where it starts, the language to open on, and
       whether the page needs to be on top of it. Never a folder — see src/main/aligner.js. */
    if (alignerTypes.includes(data.type)) {
      if (Number.isFinite(data.left)) message.left = data.left;
      if (typeof data.on === 'boolean') message.on = data.on;
      if (typeof data.language === 'string' && data.language.length <= MAX_LANGUAGE_CHARS) {
        message.language = data.language;
      }
      return message;
    }
    if (data.mode === 'read' || data.mode === 'lookup') message.mode = data.mode;
    if (data.patch && typeof data.patch === 'object' && !Array.isArray(data.patch)) {
      const patch = {};
      for (const [key, value] of Object.entries(data.patch).slice(0, MAX_PATCH_KEYS)) {
        if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
          patch[key] = typeof value === 'string' ? value.slice(0, 200) : value;
        }
      }
      message.patch = patch;
    }
    return message;
  }

  /* Only messages marked as coming from the page are forwarded, so the host's
     own broadcasts — which are delivered back to this listener too — are not
     echoed into an infinite loop. */
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.source !== source || data.direction !== fromPage) return;
    pageSpeaksProtocol = true;
    ipcRenderer.send('kazura:page-message', pageMessageFor(data));
  });
}

/* ---- The site's colour scheme ----
 *
 * The window's title bar sits against the site's page, so it wears its
 * colours. The page cannot be asked (it exposes nothing), so this reads the
 * class the site's own colour-scheme provider sets on <html> and reports
 * which of the two it is — one fixed word, never anything the page said.
 */
(() => {
  let last = '';
  function report() {
    const scheme = document.documentElement.classList.contains('color-scheme-contrast') ? 'contrast' : 'mono';
    if (scheme === last) return;
    last = scheme;
    ipcRenderer.send('kazura:scheme', scheme);
  }
  window.addEventListener('DOMContentLoaded', () => {
    new MutationObserver(report).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    report();
  });
})();

/* ---- The sidebar's width ----
 *
 * The title bar is two colours: the sidebar's over the sidebar, the page's over
 * the rest, so each column runs to the top of the window. This reports where
 * they meet, 0 when no sidebar is showing (signed out, or a fullscreen comic
 * over it). Only a number crosses.
 *
 * The mutation observer just notices the element coming and going; the width
 * comes from a ResizeObserver, which costs the page no extra layout.
 */
(() => {
  let last = -1;
  let sidebar = null;
  let width = 0;
  let covered = false;
  let queued = false;

  function report() {
    const next = sidebar && !covered ? Math.round(width * webFrame.getZoomFactor()) : 0;
    if (next === last) return;
    last = next;
    ipcRenderer.send('kazura:sidebar-width', next);
  }
  const sizes = new ResizeObserver((entries) => {
    width = entries[entries.length - 1].borderBoxSize[0].inlineSize;
    report();
  });
  function find() {
    queued = false;
    covered = document.querySelector('.comic-immersive') !== null;
    const found = document.querySelector('.site-sidebar');
    if (found !== sidebar) {
      sizes.disconnect();
      sidebar = found;
      /* The observer answers with the width straight away. */
      if (found) return void sizes.observe(found);
    }
    report();
  }
  window.addEventListener('DOMContentLoaded', () => {
    new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(find);
    }).observe(document.body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['class'],
    });
    find();
  });
})();
