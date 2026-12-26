'use strict';

/* The OCR Reader on the desktop: a site in a browse pane, a box dragged round
 * its text, and the words in the Quick Reader underneath.
 *
 * The twin of `Android/.../OcrReaderHost.kt`, and the same four steps:
 *
 *   1. `floating-window.js` opens a browse `WebContentsView` ABOVE the site
 *      view and shrinks the site view into the reader pane at the bottom. The
 *      two do not overlap: both panes are live at once, which is what lets the
 *      reader scroll the strip with a word still open below it.
 *   2. `shared/ocr-select.js` runs in that view's preload. Every gesture is
 *      the site's — click, drag and scroll alike — until the chrome row's
 *      camera button arms a selection, and only then does a press draw a box
 *      and report it as fractions of its own viewport.
 *   3. That box is answered with a grab of the view — `capturePage()`, which
 *      reads the view's own pixels and so needs no screen capture and no
 *      permission — cropped to the box here.
 *   4. The crop is posted to the site on `/ocr-reader`, which recognises it
 *      and drops the text into the Quick Reader or the Dictionary.
 *
 * Two things here are worth not re-deriving, both for the same reason as on
 * Android:
 *
 *   - **The crop is cut from the fractions, never from a derived scale.** A
 *     page's CSS pixel is not the view's device pixel — a site that declares
 *     no viewport meta gets an initial scale of the engine's choosing — so the
 *     only safe arithmetic has both ends measured: fractions of the page's own
 *     viewport, resolved against the grab's own size (`resolveFractionRect`).
 *   - **There is no cache and no prefetch, and that is a simplification, not
 *     an omission.** The surface this replaced tapped single words on a whole
 *     screenful, so it hashed the screen, kept the parse under that hash and
 *     read the screen speculatively when scrolling stopped. A region is asked
 *     for by hand and read once, and `readComicPage` already keeps its answer
 *     in IndexedDB under the image's own digest — so re-reading the same crop
 *     is free without any of that machinery.
 *
 * The crop goes to the OCR engine the reader chose and nowhere else — never
 * through kazura.io, the same promise `capture.js` keeps for screen grabs.
 */

const { ipcMain } = require('electron');

const floatingWindow = require('./floating-window');
const settings = require('./settings');
const { resolveFractionRect, splitFromPointer } = require('../shared/geometry');
const { HOST_MESSAGES } = require('../shared/messages');

/* Good enough for text at the size a page draws it, and a fraction of the
   bytes of a lossless crop crossing the bridge. The same figure
   `comic-ocr.ts` uses when it prepares a page. */
const JPEG_QUALITY = 85;

let mode = false;
/* Whether a region drag is armed in the browse view. One-shot: the reader gets
   their scroll back the moment a box has been drawn. */
let selecting = false;
/* Whether the reader is dragging the divider right now. The reader pane owns
   the gesture; this is only whether the browse pane has been told to report
   the part of it that crosses its own rectangle. */
let dividing = false;
/* The navigation listeners are attached to the contents, which outlive a
   single `setMode`, so they are attached once per view. */
let wired = null;
/* Same, for the window itself: a resize changes what a share of it means. */
let wiredWindow = null;

function setMode(on) {
  mode = Boolean(on);
  if (mode) {
    const view = floatingWindow.openBrowse(settings.get().browseUrl);
    if (view) wire(view.webContents);
    wireWindow(floatingWindow.get());
    postState();
  } else {
    selecting = false;
    dividing = false;
    wired = null;
    /* `closeBrowse` drops the overlay too: the site view has the window. */
    floatingWindow.closeBrowse();
  }
}

/* ------------------------------------------------------------------ *
 * The chrome row's controls
 * ------------------------------------------------------------------ */

/**
 * Move the divider.
 *
 * Two shapes. `fraction` is absolute — the reader pane's share of the window,
 * which the chevron sends. `fy` is one event of a DRAG: the pointer as a
 * fraction of the reader pane's own viewport, which `splitFromPointer` turns
 * into a share of the window using the pane's height in DIP. Both ends of
 * that are measured — the pane as the host has it, the pointer as the page
 * reports it — rather than derived from a display's density, the same rule the
 * crop's fractions keep.
 *
 * A `dragging` flag may ride along either shape, and it arms the browse pane's
 * half of the gesture: see `setDividing`.
 *
 * The applied fraction goes back in the state, because the clamp is ours.
 */
function setSplit(message) {
  if (!mode) return;
  /* Not a divider position: the site view stretched over the browse view too,
     while a word pop-up is open. See `floatingWindow.setOverlay`. */
  if (typeof message.overlay === 'boolean') floatingWindow.setOverlay(message.overlay);
  if (message.dragging !== undefined) setDividing(message.dragging === true);
  if (Number.isFinite(Number(message.fraction))) {
    floatingWindow.setSplit(Number(message.fraction));
    postState();
    return;
  }
  if (message.fy === undefined) return;
  applyDividerPointer('reader', message.fy, floatingWindow.readerHeight());
}

/* One event of a divider drag, from whichever pane the pointer is over. */
function applyDividerPointer(pane, fy, paneHeight) {
  const want = splitFromPointer(pane, fy, paneHeight, floatingWindow.windowHeight());
  if (want === null) return;
  floatingWindow.setSplit(want);
  postState();
}

/* Tell the browse view a divider drag is live, so it reports the part of the
 * gesture that happens over it.
 *
 * The divider is the reader pane's top edge: the pane's top chases the
 * pointer, so a drag upwards walks the pointer towards the pane's own border
 * and a flick crosses it. Whether the events keep arriving at the view that
 * was pressed is Chromium's business and not something to depend on across two
 * `WebContentsView`s, so the pane the pointer is actually over answers instead
 * — and each answer is absolute, so the two cannot disagree or drift.
 * Dormant whenever the reader pane keeps the pointer, which is the normal
 * case. */
function setDividing(on) {
  const contents = floatingWindow.browseContents();
  dividing = Boolean(on) && Boolean(contents);
  if (contents) contents.send('kazura:ocr-divider', dividing);
}

/* `webContents.navigationHistory` arrived in Electron 31 and the direct
   methods it replaced are deprecated; read through both so a build on either
   side of that line has a working back button rather than a thrown
   TypeError. */
function history(contents) {
  const nav = contents.navigationHistory;
  return {
    canGoBack: () => (nav ? nav.canGoBack() : contents.canGoBack()),
    canGoForward: () => (nav ? nav.canGoForward() : contents.canGoForward()),
    goBack: () => (nav ? nav.goBack() : contents.goBack()),
    goForward: () => (nav ? nav.goForward() : contents.goForward()),
  };
}

/** The chrome row's back button and address bar. */
function navigate(message) {
  const contents = floatingWindow.browseContents();
  if (!contents) return;
  const action = String(message.action || '');
  const nav = history(contents);
  if (action === 'back') {
    if (nav.canGoBack()) nav.goBack();
  } else if (action === 'forward') {
    if (nav.canGoForward()) nav.goForward();
  } else if (action === 'reload') {
    contents.reload();
  } else if (action === 'go') {
    const url = asBrowsableUrl(message.url);
    if (url) contents.loadURL(url).catch(() => {});
  }
  postState();
}

/* The address bar's text, turned into something loadable — or nothing.
 *
 * Checked here as well as in `ipc.js`, and for the same reason the setting is
 * checked there: this points a view with no bridge on it, which is treated as
 * hostile either way, but it must still be http(s) and not a `file:` or a
 * `javascript:`. A bare word or a phrase is a search rather than a host, the
 * way an address bar behaves everywhere else. */
function asBrowsableUrl(input) {
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text || text.length > 2048) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(text)
    ? text
    : !text.includes('.') || text.includes(' ')
      ? `https://www.google.com/search?q=${encodeURIComponent(text)}`
      : `https://${text}`;
  try {
    const url = new URL(candidate);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Arm (or cancel) a region drag in the browse view. Nothing in that pane is
 *  taken from the site until this has been pressed. */
function setSelect(on) {
  const contents = floatingWindow.browseContents();
  selecting = Boolean(on) && Boolean(contents);
  /* The selector lives in the preload's own isolated world, so this reaches it
     through the preload rather than through `executeJavaScript`, which would
     run in the page's world where it is deliberately invisible. */
  if (contents) contents.send('kazura:ocr-arm', selecting);
  postState();
}

/* ------------------------------------------------------------------ *
 * The crop
 * ------------------------------------------------------------------ */

async function onRegion(data) {
  selecting = false;
  const contents = floatingWindow.browseContents();
  if (!contents) return;
  postState();

  let image;
  try {
    image = await contents.capturePage();
  } catch {
    return;
  }
  const size = image.getSize();
  if (!size.width || !size.height) return;
  const rect = resolveFractionRect(data, size);
  let crop;
  try {
    crop = image.crop(rect);
  } catch {
    return;
  }
  floatingWindow.sendToPage(HOST_MESSAGES.OCR_READER_REGION, {
    image: crop.toJPEG(JPEG_QUALITY).toString('base64'),
    mime: 'image/jpeg',
  });
}

/* ------------------------------------------------------------------ *
 * State, out to the chrome row
 * ------------------------------------------------------------------ */

function postState() {
  if (!mode) return;
  const contents = floatingWindow.browseContents();
  floatingWindow.sendToPage(HOST_MESSAGES.OCR_READER_STATE, {
    url: contents ? contents.getURL() : '',
    canGoBack: Boolean(contents && history(contents).canGoBack()),
    canGoForward: Boolean(contents && history(contents).canGoForward()),
    loading: Boolean(contents && contents.isLoading()),
    fraction: floatingWindow.splitFraction(),
    selecting,
  });
}

/* The address bar is the site's, so it has to be told where the view actually
   went — a link followed inside the page moves it as surely as a typed
   address. The URL is also remembered, so reopening the surface comes back to
   where the reader left off; only a real navigation writes it, not every
   fragment change, because a setting write is a file write. */
function wire(contents) {
  if (wired === contents) return;
  wired = contents;
  const onNavigate = (_event, url) => {
    if (typeof url === 'string' && /^https?:/i.test(url)) settings.update({ browseUrl: url });
    postState();
  };
  contents.on('did-navigate', onNavigate);
  contents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
    if (isMainFrame) postState();
  });
  contents.on('did-start-loading', postState);
  contents.on('did-stop-loading', postState);
  /* A navigation re-runs the selector at document start, and an armed
     selection does not survive the page it was armed on. */
  contents.on('did-start-navigation', (_event, _url, _inPage, isMainFrame) => {
    if (isMainFrame) selecting = false;
  });
}

/* The chrome row draws itself from the APPLIED fraction, so a resize has to be
   reported: the clamp can move the divider without anyone dragging it. */
function wireWindow(win) {
  if (!win || win.isDestroyed() || wiredWindow === win) return;
  wiredWindow = win;
  win.on('resize', postState);
  win.on('closed', () => {
    wiredWindow = null;
    wired = null;
    mode = false;
    selecting = false;
    dividing = false;
  });
}

/** Listen for the browse view's selections. Called once, at startup. */
function install() {
  ipcMain.on('kazura:ocr-browse-event', (event, json) => {
    /* Only the browse view may speak on this channel — not the site view, and
       not a window someone else opened. */
    const contents = floatingWindow.browseContents();
    if (!contents || event.sender !== contents) return;
    let data;
    try {
      data = JSON.parse(String(json));
    } catch {
      return;
    }
    if (!data || typeof data !== 'object') return;
    if (data.type === 'ocr-select-region') void onRegion(data);
    else if (data.type === 'ocr-select-cancel') {
      selecting = false;
      postState();
    } else if (data.type === 'ocr-divider-move') {
      /* Only while the reader pane says a drag is live: a pane that reported a
         pointer of its own accord would be moving the divider nobody is
         holding. */
      if (dividing) applyDividerPointer('browse', data.fy, floatingWindow.browseHeight());
    } else if (data.type === 'ocr-divider-end') {
      /* Released up here, so the reader pane will never see its own pointerup.
         Whichever pane reports the release first ends the drag. */
      setDividing(false);
    }
  });
}

module.exports = { install, setMode, setSplit, navigate, setSelect };
