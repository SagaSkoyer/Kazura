'use strict';

/* The floating window: the real Quick Reader, edge to edge, with the window's
 * own controls floating in its top-right corner.
 *
 * The reader is NOT reimplemented here. The window loads kazura.io's own
 * `/quick-reader` into a WebContentsView, so it is the same page, with the same
 * word pop-up, the same dictionary lookups, the same word-state store and the
 * same settings the browser gets. Its files are the copy of the site built into
 * this version of the app (site-bundle.js), at the site's own address; only its
 * data comes from the server.
 *
 * There is no bar. Everything the companion adds to the page — Watch Video and
 * the Parse Text / Word Lookup buttons in the sidebar, the "Desktop app" group
 * on the Settings page — the SITE draws, when it sees it is inside the
 * companion (the user-agent suffix below). Each press reaches this side as a
 * page message (ipc.js), and this side answers with the app's state
 * (`desktop-state`) and a capture's progress (`desktop-status`). The one view
 * of our own is the corner: the pin, minimise and close, and the notice a
 * capture reports into — the window's controls, which must work whatever the
 * site is showing, or failing to show. That view is also the window's drag
 * strip, which is why it spans the full width of the top rather than hugging
 * the corner (`layout`).
 *
 * The window has a second arrangement, and only one: with the OCR Reader open
 * it is TWO PANES — a browse view of whatever site the reader is reading on
 * top, and the site view shrunk into the reader pane below it (`layout`,
 * `openBrowse`). The site view is resized rather than hidden or duplicated,
 * because there is one copy of kazura.io in this app and there has to be.
 * The corner controls stay on top of both, so the drag strip, the pin and the
 * close work whatever the browsed page does.
 *
 * And one thing can lie over the site's main pane, beside its sidebar: the
 * Bulk Align Subtitles view (`showPane`), which is local for the reason given in
 * aligner.js.
 *
 * The site's own layout does the compact rendering for free. Its sidebar
 * collapses to a 64px icon rail below the `md` breakpoint
 * (`client/src/components/layout/header.tsx`), so at floating-window widths
 * the page already arrives as an icon rail plus content — with Settings, the
 * language picker and every other route still reachable. That is why there is
 * no "desktop mode" stylesheet on the site.
 */

const path = require('path');
const { BrowserWindow, WebContentsView, screen, shell } = require('electron');

const messages = require('../shared/messages');
const { splitPanes } = require('../shared/geometry');
const { isViewLoadable, webPageFor } = require('../shared/web-links');
const ocr = require('./ocr');
const settings = require('./settings');
const siteBundle = require('./site-bundle');

const CHROME_PRELOAD = path.join(__dirname, 'preload', 'shell.js');
const SITE_PRELOAD = path.join(__dirname, 'preload', 'site.js');
/* The browse view's preload: the region selector, its one channel out and the
 * host's one call in, and nothing exposed to the page. See
 * `preload/ocr-browse.js`. */
const BROWSE_PRELOAD = path.join(__dirname, 'preload', 'ocr-browse.js');
const CONTROLS_PAGE = path.join(__dirname, '..', 'renderer', 'controls.html');

/* `--background` in the site's Monochrome scheme, set on the window itself so a
 * resize does not flash white before the site paints. */
const BACKGROUND = '#101010'; // --ui-bg-primary, extension/ui-tokens.css

/* What the controls view reports once it has measured itself; this is only the
 * height it starts at. The width is the window's. */
const DEFAULT_CONTROLS_HEIGHT = 40;

/* A last-resort flush. Text is normally posted the moment the page finishes
 * loading; this only fires if that event never arrives, so that a grab is
 * never simply swallowed. */
const DELIVERY_TIMEOUT_MS = 12000;

/* The OCR Reader's divider, as a share of the window given to the READER
 * pane (the site view). A third is the layout the surface is designed around:
 * enough of a strip to read, enough of a pane to hold a parsed sentence and
 * its pop-up. The page moves it and the page remembers it; this is only where
 * a fresh window starts.
 *
 * MIN_READER_PX is the pane's own chrome row — the divider, the address bar,
 * the Read/Dictionary toggle and the two maximize buttons. The pane never goes
 * below it, because "maximize the browser" has to leave a way back. */
const DEFAULT_SPLIT = 1 / 3;
const MIN_READER_PX = 56;

let window = null;
let siteView = null;
/* The OCR Reader's browse view: whatever site the reader is reading, with no
 * bridge on it. Null unless the surface is open. */
let browseView = null;
/* The split the page last asked for. Only consulted while `browseView` is up;
 * with no browse view the site view has the whole window. */
let splitWant = DEFAULT_SPLIT;
/* Whether the site view is stretched over the browse view too, for a word
 * pop-up that needs more room than the reader pane has. Only while the page
 * says one is open — see `setOverlay`. */
let overlay = false;
/* Set once the site view has been made see-through, which the overlay needs and
 * nothing else minds: the site paints its own ground everywhere else. */
let siteTransparent = false;
/* A local view of the app's own laid over the site's main pane, beside its
 * sidebar: Bulk Align Subtitles (aligner.js). Kept once made, and only hidden when
 * the reader goes elsewhere, because a run in it outlives the visit. */
let paneView = null;
let paneShown = false;
/* Where the pane starts, as a fraction of the site's viewport. */
let paneLeft = 0;
/* Whether the site is stacked over the pane, for a menu of its own. */
let paneOverlay = false;
let controlsView = null;
let controlsHeight = DEFAULT_CONTROLS_HEIGHT;
let lastLayoutWidth = 0;
let pending = null;
let deliveryTimer = null;
/* The controls load asynchronously, and the first status worth showing is
 * produced before they finish: hotkeys are registered at startup, and "Discord
 * already owns Alt+Shift+Q" is exactly the message a user needs then. Sent
 * early it would arrive at a document with no listener, so it waits. */
let controlsReady = false;
let queuedStatus = null;

/* The site's colour scheme, which the corner controls wear: they sit on its
 * page. Reported by the site preload. */
let scheme = 'mono';

/* Where each kind of capture is read. The value is the site route, and the
 * host message type the page listens for — see `src/shared/messages.js`. */
const TARGETS = {
  'quick-reader': { route: '/quick-reader', type: messages.HOST_MESSAGES.TEXT },
  'word-lookup': { route: '/word-lookup', type: messages.HOST_MESSAGES.LOOKUP },
};

function targetUrl(target) {
  return `${settings.get().siteUrl}${(TARGETS[target] || TARGETS['quick-reader']).route}`;
}

function quickReaderUrl() {
  return targetUrl('quick-reader');
}

function settingsUrl() {
  return `${settings.get().siteUrl}/settings`;
}

function isSiteUrl(url) {
  try {
    return new URL(url).origin === new URL(settings.get().siteUrl).origin;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * Layout
 * ------------------------------------------------------------------ */

/* Bounds are in DIP, the same units getContentBounds reports, so no scale
 * factor enters into it. */
function layout() {
  if (!window || window.isDestroyed() || !siteView) return;
  const { width, height } = window.getContentBounds();
  /* With no browse view the site has the window, as it always has. With one,
     the window is two panes: the site is the READER at the bottom and the
     browse view is the strip above it. They do not overlap and neither is
     hidden, so the strip scrolls with the reader pane live below it.

     The one exception is a word pop-up (`overlay`): while one is open the site
     view is stretched up over the browse view too, transparent there, so the
     pop-up can open over the strip. The page pads that stretch with a
     see-through spacer, so nothing it draws moves. It stops short of the
     corner strip, because the pop-up's own close button would otherwise land
     under the window's ×. The browse view keeps its rectangle underneath:
     nothing about its page or its scroll changes. */
  const panes = browseView
    ? splitPanes(height, splitWant, MIN_READER_PX)
    : { reader: height, browse: 0, fraction: 1 };
  if (overlay && browseView && panes.browse > 0) {
    const top = Math.min(controlsHeight, panes.browse);
    siteView.setBounds({ x: 0, y: top, width, height: height - top });
  } else {
    siteView.setBounds({ x: 0, y: height - panes.reader, width, height: panes.reader });
  }
  if (browseView) {
    /* A pane with no height is not given a zero-sized rectangle: the reader
       asked for the whole window, so the view steps out of the way entirely. */
    setViewVisible(browseView, panes.browse > 0);
    browseView.setBounds({ x: 0, y: 0, width, height: Math.max(0, panes.browse) });
  }
  if (paneView) {
    setViewVisible(paneView, paneShown);
    const left = Math.round(paneLeft * width);
    paneView.setBounds({ x: left, y: 0, width: width - left, height });
  }
  /* Full width, because the strip IS the window's drag handle and a handle
     that stopped partway along the top would be a grip with no glyph on it.
     Its HEIGHT is what is kept to the minimum instead: a view blocks clicks
     and the wheel across its whole rectangle, transparent or not, so every
     row of it is a row of the site that cannot be reached. The renderer
     measures the icons and reports it. */
  controlsView.setBounds({ x: 0, y: 0, width, height: Math.min(controlsHeight, height) });
  /* The notice sits left of the icons and grows the row leftwards along the
     strip, so the controls need the window's width to keep it from running off
     the edge. */
  if (width !== lastLayoutWidth) {
    lastLayoutWidth = width;
    if (controlsReady && !controlsView.webContents.isDestroyed()) {
      controlsView.webContents.send('shell:state', state());
    }
  }
}

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

function setScheme(value) {
  const next = value === 'contrast' ? 'contrast' : 'mono';
  if (next === scheme) return;
  scheme = next;
  if (paneView && !paneView.webContents.isDestroyed()) paneView.webContents.send('pane:scheme', scheme);
  sendState();
}

function setControlsHeight(height) {
  if (!isNumber(height)) return;
  controlsHeight = Math.max(24, Math.min(400, Math.ceil(height)));
  layout();
}

/* ------------------------------------------------------------------ *
 * Talking to our own views
 * ------------------------------------------------------------------ */

/** A message to the page — the app's state, a capture's progress. */
function sendToPage(type, payload) {
  if (!siteView || siteView.webContents.isDestroyed()) return;
  siteView.webContents.send('kazura:host-message', messages.hostMessage(type, payload));
}

function sendStatus(status) {
  if (!window || window.isDestroyed()) return;
  /* The page only needs to know whether a capture is in flight. */
  sendToPage(messages.HOST_MESSAGES.STATUS, { kind: status && status.kind });
  if (!controlsReady) {
    queuedStatus = status;
    return;
  }
  controlsView.webContents.send('shell:status', status);
}

/** Everything that shows the app's state, repainted: the corner, and the
 *  page's sidebar labels and "Desktop app" settings. */
function sendState() {
  if (!window || window.isDestroyed()) return;
  if (controlsView && !controlsView.webContents.isDestroyed()) {
    controlsView.webContents.send('shell:state', state());
  }
  sendPageState();
}

function sendPageState() {
  const current = settings.get();
  sendToPage(messages.HOST_MESSAGES.STATE, {
    settings: Object.fromEntries(PAGE_VISIBLE.map((key) => [key, current[key]])),
    engines: ocr.listEngines().map(({ id, label, description }) => ({ id, label, description })),
  });
}

/* The settings the page's "Desktop app" group shows. ipc.js holds the list
 * the page may WRITE, which is the same less nothing; `siteUrl` and the debug
 * dump are deliberately on neither. */
const PAGE_VISIBLE = [
  'captureHotkey',
  'lookupHotkey',
  'toggleWindowHotkey',
  'hideWindowDuringCapture',
  'ocrEngine',
  'fallbackEngine',
  'ocrLanguage',
  'autoParse',
  'copyToClipboard',
  'opacity',
];

function state() {
  const current = settings.get();
  return {
    alwaysOnTop: current.alwaysOnTop,
    scheme,
    windowWidth: window && !window.isDestroyed() ? window.getContentBounds().width : 0,
  };
}

/** The tray's "Settings…": the site's Settings page, which carries the app's. */
function openSettings() {
  if (!window || window.isDestroyed() || !siteView) return;
  show();
  if (!siteView.webContents.getURL().startsWith(settingsUrl())) siteView.webContents.loadURL(settingsUrl());
}

/** The tray's "Bulk align subtitles…": the site's page for it, which asks for the
 *  view (`open-aligner`) once it is on screen. */
function openAligner() {
  if (!window || window.isDestroyed() || !siteView) return;
  const url = `${settings.get().siteUrl}/align-subtitles`;
  show();
  if (!siteView.webContents.getURL().startsWith(url)) siteView.webContents.loadURL(url);
}

/* ------------------------------------------------------------------ *
 * The pane: a local view in the site's main area
 * ------------------------------------------------------------------ */

/**
 * Show `view` over the site, from `left` (a fraction of the site's viewport)
 * to the right edge. The site keeps the whole window underneath, so its
 * sidebar stays live beside the pane.
 */
function showPane(view, left) {
  if (!window || window.isDestroyed()) return;
  if (paneView !== view) {
    paneView = view;
    /* Over the site and under the corner controls, which are always last. */
    window.contentView.addChildView(view, window.contentView.children.indexOf(controlsView));
  }
  /* Never more than half: a pane narrower than that is a page whose layout
     was not finished when it measured. */
  if (isNumber(left)) paneLeft = Math.max(0, Math.min(0.5, left));
  paneShown = true;
  layout();
}

function hidePane() {
  if (!paneShown) return;
  setPaneOverlay(false);
  paneShown = false;
  layout();
}

/**
 * Put the site over the pane, or back under it.
 *
 * The site's menus, dialogs and toasts open across the pane, and a view covers
 * whatever is beneath it. While one is open the pane goes to the bottom of the
 * stack and shows through the site, which paints no ground on that page. A
 * press on the pane then lands on the site, which is what dismisses the menu.
 */
function setPaneOverlay(on) {
  const next = Boolean(on) && paneShown;
  if (next === paneOverlay || !paneView) return;
  paneOverlay = next;
  if (next) makeSiteTransparent();
  const host = window.contentView;
  /* Removed and added rather than re-added: moving a child to an index it is
     already past is not dependable across Electron versions. */
  host.removeChildView(paneView);
  host.addChildView(paneView, next ? 0 : host.children.indexOf(controlsView));
}

function makeSiteTransparent() {
  if (siteTransparent || !siteView) return;
  siteView.setBackgroundColor('#00000000');
  siteTransparent = true;
}

/* ------------------------------------------------------------------ *
 * Moving the window by the controls' strip
 * ------------------------------------------------------------------ */

/* By hand rather than with `-webkit-app-region: drag`: the strip is a child
 * view laid over another view, which is exactly where draggable regions have
 * been unreliable, and a drag region would also swallow the icons' own pointer
 * events. The renderer captures the pointer for the length of the drag; this
 * side follows the cursor. */
let drag = null;

function startDrag() {
  if (!window || window.isDestroyed() || drag) return;
  const cursor = screen.getCursorScreenPoint();
  const [x, y] = window.getPosition();
  const timer = setInterval(() => {
    if (!window || window.isDestroyed()) return endDrag();
    const now = screen.getCursorScreenPoint();
    window.setPosition(x + now.x - cursor.x, y + now.y - cursor.y);
  }, 16);
  /* A pointerup that never arrives must not leave the window glued to the
     cursor. */
  const stop = setTimeout(endDrag, 60000);
  drag = { timer, stop };
}

function endDrag() {
  if (!drag) return;
  clearInterval(drag.timer);
  clearTimeout(drag.stop);
  drag = null;
  rememberBounds();
}

/* Remembered bounds are only usable if the display they name is still there —
 * unplugging the monitor a window was left on otherwise reopens it off screen
 * with no way to drag it back. */
function usableBounds(bounds) {
  if (!bounds) return null;
  const nearest = screen.getDisplayMatching(bounds);
  const area = nearest.workArea;
  const visible =
    bounds.x < area.x + area.width &&
    bounds.x + bounds.width > area.x &&
    bounds.y < area.y + area.height &&
    bounds.y + bounds.height > area.y;
  return visible ? bounds : null;
}

function defaultBounds() {
  const area = screen.getPrimaryDisplay().workArea;
  const width = Math.min(560, Math.round(area.width * 0.4));
  const height = Math.min(720, Math.round(area.height * 0.8));
  /* Top-right, out of the way of most games' subtitle area. */
  return {
    x: area.x + area.width - width - 24,
    y: area.y + 24,
    width,
    height,
  };
}

function rememberBounds() {
  if (!window || window.isDestroyed() || window.isMinimized()) return;
  settings.update({ windowBounds: window.getBounds() });
}

function chromeView(page) {
  const view = new WebContentsView({
    webPreferences: {
      preload: CHROME_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  /* Transparent, so the site shows through everything the controls do not
     paint. */
  view.setBackgroundColor('#00000000');
  view.webContents.loadFile(page);
  return view;
}

function create({ icon } = {}) {
  const current = settings.get();
  const bounds = usableBounds(current.windowBounds) || defaultBounds();

  window = new BrowserWindow({
    ...bounds,
    show: false,
    frame: false,
    resizable: true,
    minWidth: 360,
    minHeight: 280,
    backgroundColor: BACKGROUND,
    alwaysOnTop: current.alwaysOnTop,
    skipTaskbar: false,
    title: 'Kazura Desktop',
    /* The taskbar's ink — main.js swaps it when the taskbar's theme changes. */
    ...(icon ? { icon } : {}),
  });

  if (current.alwaysOnTop) {
    /* 'screen-saver' rather than plain always-on-top, so the window stays
       visible over a borderless-fullscreen game — which is the whole point of
       it. An exclusive-fullscreen game will still cover it; nothing short of
       an injected overlay can change that, and it is documented rather than
       worked around. */
    window.setAlwaysOnTop(true, 'screen-saver');
  }
  window.setOpacity(current.opacity);

  siteView = new WebContentsView({
    webPreferences: {
      preload: SITE_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      /* Remote content, so: sandboxed, and the protocol constants arrive on
         argv because a sandboxed preload cannot require a file. */
      sandbox: true,
      /* A named persistent partition keeps the session cookie across
         restarts — the user signs in once, not once per launch — and keeps it
         out of the default session the local pages use. */
      partition: 'persist:kazura',
      additionalArguments: [
        `--kazura-protocol=${JSON.stringify({
          source: messages.MESSAGE_SOURCE,
          fromHost: messages.FROM_HOST,
          fromPage: messages.FROM_PAGE,
          textType: messages.HOST_MESSAGES.TEXT,
          lookupType: messages.HOST_MESSAGES.LOOKUP,
          lensType: messages.PAGE_MESSAGES.LENS_REQUEST,
          ocrRequestType: messages.PAGE_MESSAGES.OCR_REQUEST,
          comicTypes: [
            messages.PAGE_MESSAGES.COMIC_PICK,
            messages.PAGE_MESSAGES.COMIC_READ,
            messages.PAGE_MESSAGES.COMIC_STAT,
            messages.PAGE_MESSAGES.COMIC_FORGET,
          ],
          /* The OCR Reader's four controls. The preload rebuilds every message
             it forwards, so a type whose fields are not named there arrives
             with none of them — see `pageMessageFor`. */
          ocrReaderTypes: [
            messages.PAGE_MESSAGES.OCR_READER_MODE,
            messages.PAGE_MESSAGES.OCR_READER_SPLIT,
            messages.PAGE_MESSAGES.OCR_READER_NAV,
            messages.PAGE_MESSAGES.OCR_READER_SELECT,
          ],
          alignerTypes: [
            messages.PAGE_MESSAGES.OPEN_ALIGNER,
            messages.PAGE_MESSAGES.CLOSE_ALIGNER,
            messages.PAGE_MESSAGES.ALIGNER_OVERLAY,
          ],
        })}`,
      ],
    },
  });

  /* Tells the site it is running inside the companion. A UA suffix rather than
     a query parameter because the site is a single-page app: a `?desktop=1`
     survives exactly until the first in-app navigation, while this is true of
     every request the window will ever make. */
  const ua = siteView.webContents.getUserAgent();
  siteView.webContents.setUserAgent(`${ua} KazuraDesktop/${require('../../package.json').version}`);

  /* The page's own files come off the disk; only /api and the asset bucket
     reach the network. Before the first load, or that one would not. */
  siteBundle.install(siteView.webContents.session);

  /* Order is stacking order: the site first (the smoke test finds it at
     index 0), the controls over it. */
  controlsView = chromeView(CONTROLS_PAGE);
  for (const view of [siteView, controlsView]) window.contentView.addChildView(view);
  siteView.webContents.loadURL(quickReaderUrl());
  layout();

  controlsView.webContents.on('did-finish-load', () => {
    controlsReady = true;
    sendState();
    if (!queuedStatus) return;
    controlsView.webContents.send('shell:status', queuedStatus);
    queuedStatus = null;
  });

  window.on('resize', layout);
  window.on('resize', rememberBounds);
  window.on('move', rememberBounds);
  window.on('ready-to-show', () => window.show());
  /* A frameless window with nothing of its own loaded never fires
     ready-to-show, so the site's first paint is what shows it. */
  siteView.webContents.once('did-finish-load', () => {
    if (window && !window.isDestroyed() && !window.isVisible()) window.show();
  });
  window.on('closed', () => {
    endDrag();
    window = null;
    siteView = null;
    controlsView = null;
    controlsReady = false;
    siteTransparent = false;
    if (paneView && !paneView.webContents.isDestroyed()) paneView.webContents.close();
    paneView = null;
    paneShown = false;
    paneOverlay = false;
  });

  /* An external link — a privacy policy, a Forvo credit — belongs in the
     user's browser, not in a 560px window with no address bar and no way
     back. */
  siteView.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  siteView.webContents.on('will-navigate', (event, url) => {
    if (isSiteUrl(url)) return;
    event.preventDefault();
    shell.openExternal(url);
  });

  /* Nothing the Quick Reader does needs a permission — it plays audio, which
     does not ask — so the safe default is to refuse and to be told when that
     assumption stops holding. */
  siteView.webContents.session.setPermissionRequestHandler((_contents, permission, callback) => {
    console.warn('[site] denied permission request: %s', permission);
    callback(false);
  });

  /* The moment there is a document, anything held goes to it. */
  siteView.webContents.on('did-finish-load', flushPending);
  /* A new document — a capture delivered to the Quick Reader, a reload — never
     runs the old page's goodbye, so the pane is hidden here. If the new one is
     the aligner's page it asks for it again. In-page navigation is not this
     event. */
  siteView.webContents.on('did-navigate', hidePane);

  siteView.webContents.on('did-fail-load', (_event, code, description, url) => {
    /* -3 is ERR_ABORTED, which is what a navigation superseded by another one
       reports. It is not a failure worth telling anyone about. */
    if (code === -3) return;
    sendStatus({ kind: 'error', text: `Could not load ${url}: ${description}` });
  });

  settings.onChange((next, previous) => {
    if (!window || window.isDestroyed()) return;
    if (next.alwaysOnTop !== previous.alwaysOnTop) {
      window.setAlwaysOnTop(next.alwaysOnTop, next.alwaysOnTop ? 'screen-saver' : 'normal');
    }
    if (next.opacity !== previous.opacity) window.setOpacity(next.opacity);
    if (next.siteUrl !== previous.siteUrl) siteView.webContents.loadURL(quickReaderUrl());
    sendState();
  });

  return window;
}

function get() {
  return window;
}

function show() {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function hide() {
  if (window && !window.isDestroyed()) window.hide();
}

function toggle() {
  if (!window || window.isDestroyed()) return;
  if (window.isVisible() && !window.isMinimized()) window.hide();
  else show();
}

function reloadSite() {
  if (siteView) siteView.webContents.loadURL(quickReaderUrl());
}

/* ------------------------------------------------------------------ *
 * Delivering recognised text
 * ------------------------------------------------------------------ */

function postToPage(text, autoParse, target) {
  const { type } = TARGETS[target] || TARGETS['quick-reader'];
  siteView.webContents.send(
    'kazura:host-message',
    messages.hostMessage(type, { text, autoParse }),
  );
}

function clearPending() {
  if (deliveryTimer) clearTimeout(deliveryTimer);
  deliveryTimer = null;
  pending = null;
}

function flushPending() {
  if (!pending || !siteView || siteView.webContents.isDestroyed()) return;
  const { text, autoParse, target } = pending;
  clearPending();
  postToPage(text, autoParse, target);
}

/**
 * Push recognised text into the Quick Reader, or into the Word Lookup page
 * when `target` is 'word-lookup'.
 *
 * The text is handed to the preload, which decides how to deliver it — by the
 * message protocol when the page speaks it, or by filling the reader's own
 * input when the page predates the bridge. See `preload/site.js`.
 *
 * What this side guarantees is only that a DOCUMENT EXISTS to hand it to. A
 * grab can land while the window is showing the library, or mid page load, so
 * the text is held until the load completes rather than posted into a document
 * that is still being replaced.
 *
 * It deliberately does NOT wait for `quick-reader-ready` any more. That
 * handshake is the fast path and still flushes immediately when it arrives,
 * but waiting *on* it meant a page without the bridge — every build of the
 * site older than this feature — silently swallowed every capture.
 */
function deliverText(text, { autoParse, target = 'quick-reader' }) {
  if (!window || window.isDestroyed() || !siteView) return;
  const url = targetUrl(target);
  const onTarget = siteView.webContents.getURL().startsWith(url);

  if (onTarget && !siteView.webContents.isLoading()) {
    postToPage(text, autoParse, target);
    return;
  }

  clearPending();
  pending = { text, autoParse, target };
  if (!onTarget) siteView.webContents.loadURL(url);

  /* `did-finish-load` normally gets there first; this is the backstop for the
     case where it does not fire at all. */
  deliveryTimer = setTimeout(flushPending, DELIVERY_TIMEOUT_MS);
}

/** The page said it is mounted and listening — flush early if anything waits. */
function onPageReady() {
  flushPending();
}

/* ------------------------------------------------------------------ *
 * The OCR Reader's browse view
 * ------------------------------------------------------------------ */

/**
 * Open the browse view above the site view, and load `url`.
 *
 * The site view is NOT replaced, hidden or duplicated — it is resized into the
 * reader pane. There is one copy of kazura.io in this app and there has to
 * be: a second would stand up a second dictionary worker and fight the first
 * for the OPFS pool's exclusive handles, the collision that put the Android
 * app's Watch tab on its own profile.
 */
function openBrowse(url) {
  if (!window || window.isDestroyed()) return null;
  if (!browseView) {
    browseView = new WebContentsView({
      webPreferences: {
        preload: BROWSE_PRELOAD,
        /* Not sandboxed, so the preload can require the shared selector
           script instead of carrying a copy of it. It exposes nothing to the
           page. */
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    /* Index 0: below the corner controls, so the window's drag strip, pin and
       close stay reachable whatever the browsed page does. */
    window.contentView.addChildView(browseView, 0);
    /* A link the page opens in a new window is not a second browser — send it
       to the real one, as the site view does. An app link is not a link to
       anywhere, though: that stays here, under the rule below. */
    browseView.webContents.setWindowOpenHandler(({ url: target }) => {
      if (isViewLoadable(target)) {
        shell.openExternal(target).catch(() => {});
      } else {
        keepOnSite(target);
      }
      return { action: 'deny' };
    });
    /* A scheme this view cannot load is cancelled rather than failed on, and
       the reader is left on the site — see `shared/web-links.js` for why that
       and not an app switch or a fallback URL. The Android app's browse pane
       does the same in `OcrReaderHost`'s `shouldOverrideUrlLoading`; this is
       the half of that twin pair Electron gives us, and `will-redirect` is
       here because a server can answer a plain link with one of these too. */
    for (const event of ['will-navigate', 'will-redirect']) {
      browseView.webContents.on(event, (e, target) => {
        if (isViewLoadable(target)) return;
        e.preventDefault();
        keepOnSite(target);
      });
    }
    layout();
  }
  if (url) browseView.webContents.loadURL(url).catch(() => {});
  return browseView;
}

/* The web page an app link names, loaded in the pane the reader is already
   reading in — or nothing at all, which leaves them where they were. */
function keepOnSite(target) {
  const contents = browseContents();
  if (!contents) return;
  const page = webPageFor(target, contents.getURL());
  if (page) contents.loadURL(page).catch(() => {});
}

/**
 * Stretch the site view over the browse view as well, or stop.
 *
 * Asked for by the page while a word pop-up is open and dropped as soon as none
 * is. The site view has to be see-through for it, so the strip shows where the
 * page leaves its spacer unpainted; that is set the first time and left, since
 * the site paints its own ground over everything else it draws.
 */
function setOverlay(on) {
  const next = Boolean(on) && Boolean(browseView);
  if (next === overlay) return;
  overlay = next;
  if (overlay) makeSiteTransparent();
  layout();
}

/** Close the browse view and give the site view the whole window back. */
function closeBrowse() {
  splitWant = DEFAULT_SPLIT;
  overlay = false;
  if (!browseView) return;
  try {
    if (window && !window.isDestroyed()) window.contentView.removeChildView(browseView);
    browseView.webContents.close();
  } catch {
    /* Already gone. */
  }
  browseView = null;
  layout();
}

/**
 * Move the divider.
 *
 * `want` is the reader pane's share of the window. The applied fraction is
 * returned rather than assumed, because the clamp is the host's: the page
 * sends 0 for "maximize the browser" and gets back whatever share its own
 * chrome row turned out to need, which is what makes the button restorable.
 */
function setSplit(want) {
  splitWant = want;
  layout();
  return splitFraction();
}

/** The reader pane's share of the window, as applied. */
function splitFraction() {
  if (!window || window.isDestroyed()) return DEFAULT_SPLIT;
  if (!browseView) return 1;
  return splitPanes(window.getContentBounds().height, splitWant, MIN_READER_PX).fraction;
}

/** The window's content height in DIP, which a divider drag is a share of. */
function windowHeight() {
  if (!window || window.isDestroyed()) return 0;
  return window.getContentBounds().height;
}

/** The reader pane's height in DIP — the scale a drag's pointer is a share of. */
function readerHeight() {
  if (!window || window.isDestroyed()) return 0;
  const { height } = window.getContentBounds();
  if (!browseView) return height;
  return splitPanes(height, splitWant, MIN_READER_PX).reader;
}

/** The browse pane's height in DIP, the same scale for the pane above. */
function browseHeight() {
  if (!window || window.isDestroyed() || !browseView) return 0;
  return splitPanes(window.getContentBounds().height, splitWant, MIN_READER_PX).browse;
}

function setViewVisible(view, visible) {
  try {
    view.setVisible(visible);
  } catch {
    /* Electron < 30 has no View#setVisible; a maximized reader pane then
       leaves a zero-height browse view behind instead of removing it, which
       costs nothing visible. */
  }
}

/** The browse view's contents, for the grab. Null when the surface is closed. */
function browseContents() {
  return browseView && !browseView.webContents.isDestroyed() ? browseView.webContents : null;
}

module.exports = {
  create,
  openBrowse,
  closeBrowse,
  setOverlay,
  showPane,
  hidePane,
  setPaneOverlay,
  setSplit,
  splitFraction,
  readerHeight,
  browseHeight,
  windowHeight,
  browseContents,
  get,
  show,
  hide,
  toggle,
  layout,
  setScheme,
  setControlsHeight,
  startDrag,
  endDrag,
  openSettings,
  openAligner,
  sendPageState,
  sendToPage,
  reloadSite,
  sendStatus,
  sendState,
  state,
  deliverText,
  onPageReady,
  rememberBounds,
};
