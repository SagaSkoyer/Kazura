'use strict';

/* The wire between the desktop host and the Kazura page it embeds.
 *
 * The floating window shows the real kazura.io Quick Reader in a
 * WebContentsView. The host has to push OCR'd text into that page, and the page
 * has to tell the host when it is mounted and listening. Neither side can call
 * the other directly: the page is REMOTE CONTENT and must never be handed
 * `ipcRenderer`, so the crossing happens the way a Chrome content script does
 * it — `window.postMessage`, which is delivered to the isolated preload world
 * and the page's own world alike, while exposing nothing.
 *
 * THIS FILE HAS A TWIN: `client/src/lib/desktop-companion.ts` declares the same
 * constants for the page side. They are one protocol; change them in the same
 * commit or the text silently stops arriving — there is no handshake failure
 * mode that shows up as an error, only a Quick Reader that never fills in.
 */

/* Every message in both directions carries this, so a page that happens to use
 * postMessage for its own purposes is never mistaken for the host. */
const MESSAGE_SOURCE = 'kazura-desktop';

/* Which way the message is going. Without it a listener on either side sees its
 * own broadcasts come back — `window.postMessage` delivers to every world in
 * the frame, the sender's included. */
const FROM_HOST = 'host';
const FROM_PAGE = 'page';

const HOST_MESSAGES = {
  /* Text recognised from a screen grab, for the Quick Reader input. */
  TEXT: 'text',
  /* Text recognised from a screen grab, for the Word Lookup page — the bar's
   * "Word Lookup" button. A separate type rather than a flag on TEXT, so a
   * Quick Reader that happens to be listening never parses a lookup. */
  LOOKUP: 'lookup',
  /* The app's settings and OCR engines, for the Settings page's "Desktop app"
   * group and the sidebar's hotkey labels. Sent on request and on every
   * change. */
  STATE: 'desktop-state',
  /* What a capture is doing — 'busy' while OCR is out — so the sidebar's
   * capture buttons can wait it out. */
  STATUS: 'desktop-status',
  /* The answer to a page's LENS_REQUEST, carrying the same `id`, then `ok`
   * and either `body` (Lens's response, base64) or `error` (a fixed code from
   * ocr/lens-relay.js). */
  LENS_RESULT: 'lens-result',
  /* The answer to any of the Comics file requests below, carrying the same
   * `id`, then `ok` and the request's own fields (`files`, `body`, `exists` /
   * `size`) or `error`, a fixed code from comic-files.js. */
  COMIC_RESULT: 'comic-result',
  /* A crop of the OCR Reader's browse view: the region the reader dragged a
   * box around, already cut out of the grab (src/main/ocr-reader.js). Carries
   * `image` (base64 JPEG) and `mime`, and nothing else — the page recognises
   * it and drops the text into the reader pane, so there is no hit-testing and
   * no geometry left to agree about. */
  OCR_READER_REGION: 'ocr-reader-region',
  /* Everything the OCR Reader's chrome row draws, in one message, sent on
   * every change: `url`, `canGoBack` and `loading` for the address bar and the
   * back button, `fraction` (the reader pane's share of the window, AS
   * APPLIED after the host's clamp, which is what makes the maximize buttons
   * restorable) and `selecting`, whether a region drag is armed. */
  OCR_READER_STATE: 'ocr-reader-state',
  /* The answer to a page's OCR_REQUEST: the same `id`, then `ok` and `blocks`
   * (the neutral shape `client/src/lib/comic-ocr.ts` reads) or `error`. */
  OCR_RESULT: 'ocr-result',
  /* Whether a newer build of the app exists, for the site's update pop-up:
   * `status` ('none' | 'available' | 'downloading' | 'ready' | 'error'), and
   * with it `version`, `progress` (0..1), `action` (what a press will do:
   * 'install' | 'restart' | 'download') and `error`, a fixed code. Sent on
   * request and on every change. See src/main/updates.js. */
  UPDATE_STATE: 'update-state',
};

const PAGE_MESSAGES = {
  /* The Quick Reader has mounted and subscribed. The host holds captured text
   * until this arrives, because a grab that lands during a page load would
   * otherwise be posted into a document with no listener yet and be lost. */
  READY: 'quick-reader-ready',
  /* The same announcement from the Word Lookup page. */
  LOOKUP_READY: 'word-lookup-ready',
  /* The sidebar's "Watch Video" entry was pressed: open the local player. */
  OPEN_PLAYER: 'open-player',
  /* The site's /align-subtitles page is on screen: show the aligner in its
   * main pane. Carries `left`, where that pane starts as a fraction of the
   * page's viewport, and is sent again whenever that moves, and `language`,
   * the name of the language being studied. Nothing else: the folders it works on are chosen in the OS picker, inside a local view of the
   * app's own, and never cross this bridge. */
  OPEN_ALIGNER: 'open-aligner', // + left: 0..1, language: 'Japanese'
  /* That page has gone. The view is hidden, and a run in it carries on. */
  CLOSE_ALIGNER: 'close-aligner',
  /* Whether a menu, dialog or toast of the page's is open. The aligner is a
   * view over the page, so the page has to be put on top for it to be seen. */
  ALIGNER_OVERLAY: 'aligner-overlay', // + on: boolean
  /* A signed-in page has loaded: install the aligner's dependencies in the
   * background, ahead of the first press. Carries nothing. */
  WARM_ALIGNER: 'warm-aligner',
  /* The sidebar's Parse Text / Word Lookup, carrying `mode`: 'read' | 'lookup'. */
  CAPTURE: 'capture',
  /* The Settings page wants the app's settings (answered with STATE). */
  STATE_REQUEST: 'desktop-state-request',
  /* The Settings page changed some, carrying `patch`. The host re-checks every
   * field against a fixed list (`PAGE_WRITABLE` in ipc.js). */
  SETTINGS_WRITE: 'desktop-settings-write',
  /* The Comics page wants a page image read: carrying `id` and `body`, a
   * serialized Lens request (base64) the PAGE built. The host only posts it to
   * the one Lens endpoint and hands the bytes back — the parse is the site's
   * (client/src/lib/comic-lens.ts). Nothing goes through kazura.io. */
  LENS_REQUEST: 'lens-request',
  /* The Comics library's files, read where they are (src/main/comic-files.js).
   * The page never sends a path: PICK opens the OS dialog and answers with
   * opaque tokens, and the other three take a token. `id` on each. */
  COMIC_PICK: 'comic-pick', // + mode: 'files' | 'folder'
  COMIC_READ: 'comic-read', // + token, start, end
  COMIC_STAT: 'comic-stat', // + token
  COMIC_FORGET: 'comic-forget', // + token; not answered
  /* The OCR Reader on or off, carrying `on`. The host opens or closes the
   * browse view — a view of whatever site the reader is reading, with the
   * region selector injected into it — above the site view, which it shrinks
   * to the reader pane. ONE site view, resized: a second view of
   * kazura.io would stand up a second dictionary worker and fight the
   * first for the OPFS pool's exclusive handles, the collision that put the
   * Watch tab on its own profile. */
  OCR_READER_MODE: 'ocr-reader-mode', // + on: boolean
  /* Where the divider sits. Either `fraction` (the reader pane's share of the
   * window, 0..1 — what the chevron sends) or `fy`, one event of a drag: the
   * pointer as a fraction of the PAGE's own viewport, which the host resolves
   * against its own measured view height rather than deriving a device ratio.
   * The drag is absolute — every event says where the divider belongs now, so
   * nothing accumulates while the pane resizes under the pointer and a dropped
   * event costs nothing. Either shape may carry `dragging`, which tells the
   * host a drag is live so the browse pane can report the part of it that
   * crosses its own rectangle. Answered with OCR_READER_STATE carrying the
   * fraction actually applied.
   *
   * `overlay` (boolean) is the same rectangle's other question: stretch the
   * site view over the browse view too, transparent there, while a word pop-up
   * is open, so the pop-up can open upwards over the strip. The divider does
   * not move; the page pads the stretch with a see-through spacer. Sent alone,
   * on and off as the pop-up opens and closes. */
  OCR_READER_SPLIT: 'ocr-reader-split', // + fraction | fy | overlay, + dragging?
  /* The chrome row's browser controls, carrying `action`: 'back' | 'forward' |
   * 'reload' | 'go'. A 'go' also carries `url`, which is checked here exactly
   * as `browseUrl` is — it points a view with no bridge on it. */
  OCR_READER_NAV: 'ocr-reader-nav', // + action, url?
  /* Arm (or cancel) a region drag in the browse view, carrying `on`. This is
   * the ONLY way a crop is taken: unarmed, every gesture in that pane belongs
   * to the site. One-shot — the host disarms itself once a region has been
   * delivered, so the reader gets their scroll back without pressing
   * anything. */
  OCR_READER_SELECT: 'ocr-reader-select', // + on: boolean
  /* Recognise a grab on THIS MACHINE rather than at Lens, for the Local engine
   * in Settings: `id`, `body` (base64 JPEG) and `language`. Answered with
   * OCR_RESULT. This is the one place a host returns text rather than relaying
   * bytes, and it has to be: the engine is native (Windows.Media.Ocr here, ML
   * Kit on Android), so there is nothing for the page to parse. The host hands
   * back a neutral shape and the page builds the ComicPage from it — the Lens
   * protobuf parser stays the site's alone. */
  OCR_REQUEST: 'ocr-request', // + id, body, language
  /* The update pop-up has mounted and wants UPDATE_STATE. */
  UPDATE_CHECK: 'update-check',
  /* "Check for updates" on the Downloads page. Answered with an UPDATE_STATE
   * that carries `asked`, and `failed` when the check did not go through. */
  UPDATE_CHECK_NOW: 'update-check-now',
  /* The pop-up's button was pressed. None of these carries anything: what is
   * downloaded, and from where, is the app's alone to decide. */
  UPDATE_INSTALL: 'update-install',
};

/** Shape a host -> page message. */
function hostMessage(type, payload = {}) {
  return { source: MESSAGE_SOURCE, direction: FROM_HOST, type, ...payload };
}

/** Shape a page -> host message. */
function pageMessage(type, payload = {}) {
  return { source: MESSAGE_SOURCE, direction: FROM_PAGE, type, ...payload };
}

/** True when `data` is a well-formed message travelling in `direction`. */
function isMessage(data, direction) {
  return Boolean(
    data &&
      typeof data === 'object' &&
      data.source === MESSAGE_SOURCE &&
      data.direction === direction &&
      typeof data.type === 'string',
  );
}

module.exports = {
  MESSAGE_SOURCE,
  FROM_HOST,
  FROM_PAGE,
  HOST_MESSAGES,
  PAGE_MESSAGES,
  hostMessage,
  pageMessage,
  isMessage,
};
