/* The page side of the Desktop Companion bridge.
 *
 * `desktop/` is an Electron app that grabs a region of the screen, runs OCR
 * over it and drops the text into the Quick Reader. It does NOT reimplement
 * the reader: it loads this site's own `/quick-reader` in a WebContentsView, so
 * the word pop-up, the dictionary lookups, the word-state store and the user's
 * settings are all the real ones, and they stay the real ones as this app
 * changes. The only thing the site has to provide is a way in for the text.
 *
 * That way in is `window.postMessage`, and the reason is worth keeping: the
 * companion's preload script must never hand the page `ipcRenderer` or any
 * bridge built on it — this is remote content, and an XSS here would otherwise
 * be an XSS on the user's machine. A message event is delivered to the
 * preload's isolated world and to this one alike, which is exactly enough and
 * nothing more. The same arrangement a Chrome content script uses to talk to a
 * page.
 *
 * THIS FILE HAS A TWIN: `desktop/src/shared/messages.js` declares the same
 * constants on the host side. They are one protocol; change them in the same
 * commit. The failure mode when they drift is silent — captured text simply
 * stops arriving, with no error on either side — which is why the constants
 * are spelled out in both places rather than inferred.
 */

const MESSAGE_SOURCE = 'kazura-desktop';
const FROM_HOST = 'host';
const FROM_PAGE = 'page';

const HOST_TEXT = 'text';
const HOST_LOOKUP = 'lookup';
const PAGE_READY = 'quick-reader-ready';
const PAGE_LOOKUP_READY = 'word-lookup-ready';
const PAGE_OPEN_PLAYER = 'open-player';
const PAGE_OPEN_ALIGNER = 'open-aligner';
const PAGE_CLOSE_ALIGNER = 'close-aligner';
const PAGE_ALIGNER_OVERLAY = 'aligner-overlay';
const PAGE_WARM_ALIGNER = 'warm-aligner';
const PAGE_CAPTURE = 'capture';
const PAGE_STATE_REQUEST = 'desktop-state-request';
const PAGE_SETTINGS_WRITE = 'desktop-settings-write';
const HOST_STATE = 'desktop-state';
const HOST_STATUS = 'desktop-status';
const PAGE_LENS_REQUEST = 'lens-request';
const HOST_LENS_RESULT = 'lens-result';
/* The Comics library's file references — see `@/lib/comic-files`. Every one
 * is answered with HOST_COMIC_RESULT carrying the request's id. */
export const PAGE_COMIC_PICK = 'comic-pick';
export const PAGE_COMIC_READ = 'comic-read';
export const PAGE_COMIC_STAT = 'comic-stat';
export const PAGE_COMIC_FORGET = 'comic-forget';
const HOST_COMIC_RESULT = 'comic-result';
/* The OCR Reader — see `@/lib/ocr-reader`, which is the host-neutral half. */
const PAGE_OCR_READER_MODE = 'ocr-reader-mode';
const PAGE_OCR_READER_SPLIT = 'ocr-reader-split';
const PAGE_OCR_READER_NAV = 'ocr-reader-nav';
const PAGE_OCR_READER_SELECT = 'ocr-reader-select';
const HOST_OCR_READER_REGION = 'ocr-reader-region';
const HOST_OCR_READER_STATE = 'ocr-reader-state';
/* Local (on-machine) OCR, the alternative to the Lens relay. */
const PAGE_OCR_REQUEST = 'ocr-request';
const HOST_OCR_RESULT = 'ocr-result';
/* A newer build of the app — see `@/lib/app-updates`. */
const PAGE_UPDATE_CHECK = 'update-check';
const PAGE_UPDATE_CHECK_NOW = 'update-check-now';
const PAGE_UPDATE_INSTALL = 'update-install';
const HOST_UPDATE_STATE = 'update-state';

export type DesktopText = {
  text: string;
  /* Whether to parse straight away or leave the text sitting in the box. The
   * host decides, from its own settings — the site does not have an opinion. */
  autoParse: boolean;
};

/* The companion marks itself in the user agent rather than with a query
 * parameter. This is a single-page app: a `?desktop=1` survives exactly until
 * the first in-app navigation, while the UA suffix is true of every request the
 * window will ever make. `?desktop=1` is still honoured, as a way to exercise
 * the compact path in an ordinary browser. */
export function isDesktopCompanion(): boolean {
  if (typeof window === 'undefined') return false;
  if (navigator.userAgent.includes('KazuraDesktop/')) return true;
  try {
    return new URLSearchParams(window.location.search).get('desktop') === '1';
  } catch {
    return false;
  }
}

/**
 * Listen for text pushed in by the companion.
 *
 * Announcing readiness is part of subscribing, and the order matters: the host
 * HOLDS captured text until this arrives rather than posting it into a document
 * that is not listening yet. A grab that lands during a cold page load, or
 * while the window is showing another route, is delivered when the reader comes
 * up — so the listener has to be attached before the announcement goes out.
 *
 * @returns an unsubscribe function
 */
export function subscribeToDesktopText(handler: (payload: DesktopText) => void): () => void {
  return subscribe(HOST_TEXT, PAGE_READY, handler);
}

/**
 * Listen for text pushed in by the companion's "Word Lookup" button — the
 * `/word-lookup` page's counterpart of `subscribeToDesktopText`, with the same
 * hold-until-ready contract and its own pair of message types, so a Quick
 * Reader that happens to be mounted never parses a lookup.
 *
 * @returns an unsubscribe function
 */
export function subscribeToDesktopLookup(handler: (payload: DesktopText) => void): () => void {
  return subscribe(HOST_LOOKUP, PAGE_LOOKUP_READY, handler);
}

function subscribe(
  hostType: string,
  readyType: string,
  handler: (payload: DesktopText) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};

  const onMessage = (event: MessageEvent) => {
    /* Same-window only. The host posts with this page's own origin as the
     * target, so anything arriving from a frame or an opener is not it. */
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.source !== MESSAGE_SOURCE || data.direction !== FROM_HOST) return;
    if (data.type !== hostType || typeof data.text !== 'string') return;
    handler({ text: data.text, autoParse: data.autoParse !== false });
  };

  window.addEventListener('message', onMessage);
  window.postMessage(
    { source: MESSAGE_SOURCE, direction: FROM_PAGE, type: readyType },
    window.location.origin,
  );

  return () => window.removeEventListener('message', onMessage);
}

/* ---- The desktop sidebar and the app's settings ----
 *
 * Inside the companion the sidebar grows Watch Video, Bulk Align Subtitles (under
 * Tools) and the two capture buttons, and the Settings page grows a
 * "Desktop app" group. The site draws
 * them; the app does the work. Every press is a message whose TYPE the host
 * acts on, and the few values that ride along (a capture mode, a settings
 * patch) are re-checked there against a fixed list — the host never takes the
 * page's word for anything it would not accept from a hand-edited
 * settings.json. `siteUrl` and the debug dump are not on that list at all.
 */

export type DesktopSettings = {
  captureHotkey: string;
  /* Where the OCR Reader's browse view opens, and what its address bar
   * writes. Writable from here although `siteUrl` is not: that one points the
   * TRUSTED view, the one carrying this bridge, while this only chooses which
   * third-party page opens in a view that has no bridge on it. */
  browseUrl: string;
  lookupHotkey: string;
  toggleWindowHotkey: string;
  hideWindowDuringCapture: boolean;
  ocrEngine: string;
  fallbackEngine: string | null;
  ocrLanguage: string;
  autoParse: boolean;
  copyToClipboard: boolean;
  opacity: number;
};

export type DesktopEngine = { id: string; label: string; description: string };

export type DesktopState = { settings: DesktopSettings; engines: DesktopEngine[] };

/* What a capture is doing, from the host: 'busy' while the OCR round trip is
 * out, anything else once it is over. */
export type DesktopStatus = { kind: string };

function postToHost(type: string, payload: Record<string, unknown> = {}): void {
  if (typeof window === 'undefined') return;
  window.postMessage({ source: MESSAGE_SOURCE, direction: FROM_PAGE, type, ...payload }, window.location.origin);
}

function listenToHost<T>(type: string, pick: (data: any) => T | null, handler: (payload: T) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onMessage = (event: MessageEvent) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.source !== MESSAGE_SOURCE || data.direction !== FROM_HOST || data.type !== type) return;
    const payload = pick(data);
    if (payload) handler(payload);
  };
  window.addEventListener('message', onMessage);
  return () => window.removeEventListener('message', onMessage);
}

/** The sidebar's "Watch Video": open the companion's local video player. */
export function openDesktopPlayer(): void {
  postToHost(PAGE_OPEN_PLAYER);
}

/**
 * Show the companion's subtitle aligner in this page's main pane, which starts
 * at `left` (a fraction of the viewport), opening on the studied `language`.
 * Sent again whenever either changes.
 *
 * That is all that crosses. The aligner is three folder paths and
 * a long local process, and this page is remote content — so what fills the
 * pane is a local view of the app's with its own preload. See
 * `@/pages/align-subtitles` and the header of `desktop/src/main/aligner.js`.
 */
export function openDesktopAligner(left: number, language?: string): void {
  postToHost(PAGE_OPEN_ALIGNER, { left, language });
}

/** Hide it. A run in it carries on, and is there on the way back. */
export function closeDesktopAligner(): void {
  postToHost(PAGE_CLOSE_ALIGNER);
}

/** Put this page over the aligner while a menu of its own is open. */
export function setDesktopAlignerOverlay(on: boolean): void {
  postToHost(PAGE_ALIGNER_OVERLAY, { on });
}

/** Someone is signed in: the app may install the aligner's one-time
 *  dependencies in the background. Safe to repeat; it acts once per launch. */
export function warmDesktopAligner(): void {
  postToHost(PAGE_WARM_ALIGNER);
}

/** The sidebar's Parse Text ('read') and Word Lookup ('lookup'). The host
 *  opens its region picker; nothing is captured until the user drags. */
export function startDesktopCapture(mode: 'read' | 'lookup'): void {
  postToHost(PAGE_CAPTURE, { mode });
}

/**
 * The app's settings and its OCR engines, now and whenever they change — a
 * hotkey rebound here, the pin pressed in the corner, the file edited by hand.
 * Subscribing asks for the current state, so the listener is attached first.
 *
 * @returns an unsubscribe function
 */
export function subscribeDesktopState(handler: (state: DesktopState) => void): () => void {
  const stop = listenToHost<DesktopState>(
    HOST_STATE,
    (data) => (data.settings && typeof data.settings === 'object' && Array.isArray(data.engines)
      ? { settings: data.settings, engines: data.engines }
      : null),
    handler,
  );
  postToHost(PAGE_STATE_REQUEST);
  return stop;
}

/** Change some of the app's settings. The host normalizes and answers with a
 *  fresh state, which is what the controls should repaint from. */
export function writeDesktopSettings(patch: Partial<DesktopSettings>): void {
  postToHost(PAGE_SETTINGS_WRITE, { patch });
}

/** What the app says about its own updates, now and on every change.
 *  Unpicked: `@/lib/app-updates` shapes it, for both hosts.
 *
 * @returns an unsubscribe function */
export function subscribeDesktopUpdates(handler: (data: Record<string, unknown>) => void): () => void {
  const stop = listenToHost<Record<string, unknown>>(HOST_UPDATE_STATE, (data) => data, handler);
  postToHost(PAGE_UPDATE_CHECK);
  return stop;
}

export function checkDesktopUpdate(): void {
  postToHost(PAGE_UPDATE_CHECK_NOW);
}

export function installDesktopUpdate(): void {
  postToHost(PAGE_UPDATE_INSTALL);
}

/** @returns an unsubscribe function */
export function subscribeDesktopStatus(handler: (status: DesktopStatus) => void): () => void {
  return listenToHost<DesktopStatus>(
    HOST_STATUS,
    (data) => (typeof data.kind === 'string' ? { kind: data.kind } : null),
    handler,
  );
}

/* ---- The Comics page's Lens requests ----
 *
 * The page builds a Lens request (`comic-lens.ts`) and the host posts it to
 * Google from the user's machine, answering with the raw response — the
 * host's half is `desktop/src/main/ocr/lens-relay.js`, transport only. The
 * Android app answers the same request on its own channel
 * (`@/lib/android-app`). */

let lensRequestCounter = 0;

/** Post one serialized Lens request (base64); resolve with the response (base64). */
export function desktopLensRequest(body: string, timeoutMs = 90000): Promise<string> {
  const id = `lens-${Date.now().toString(36)}-${(lensRequestCounter++).toString(36)}`;
  return new Promise((resolve, reject) => {
    const stop = listenToHost<{ ok: boolean; body?: string; error?: string }>(
      HOST_LENS_RESULT,
      (data) => (data.id === id ? { ok: data.ok === true, body: data.body, error: data.error } : null),
      (result) => {
        clearTimeout(timer);
        stop();
        if (result.ok && typeof result.body === 'string') resolve(result.body);
        else reject(new Error(result.error || 'failed'));
      },
    );
    /* An older companion has no relay and never answers. */
    const timer = setTimeout(() => {
      stop();
      reject(new Error('no-relay'));
    }, timeoutMs);
    postToHost(PAGE_LENS_REQUEST, { id, body });
  });
}

/** One Comics file request (pick, read, stat, forget). Resolves with the
 *  host's answer; rejects with its error code. A forget is not answered. */
export function desktopComicRequest(
  type: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<Record<string, any>> {
  const id = `comic-${Date.now().toString(36)}-${(lensRequestCounter++).toString(36)}`;
  if (type === PAGE_COMIC_FORGET) {
    postToHost(type, { id, ...payload });
    return Promise.resolve({});
  }
  return new Promise((resolve, reject) => {
    const stop = listenToHost<Record<string, any>>(
      HOST_COMIC_RESULT,
      (data) => (data.id === id ? data : null),
      (result) => {
        clearTimeout(timer);
        stop();
        if (result.ok) resolve(result);
        else reject(new Error(result.error || 'failed'));
      },
    );
    const timer = setTimeout(() => {
      stop();
      reject(new Error('no-relay'));
    }, timeoutMs);
    postToHost(type, { id, ...payload });
  });
}

/* ---- The OCR Reader ----
 *
 * The host opens a browse view above the site view — whatever site the reader
 * is reading, with the region selector injected into it — and shrinks the site
 * view to the reader pane at the bottom. A box dragged in the browse view comes
 * back here as a CROP, which the page recognises and drops into the Quick
 * Reader or the Dictionary. `@/lib/ocr-reader` is the host-neutral wrapper and
 * `@/pages/ocr-reader` the surface.
 *
 * Nothing about which site is being read crosses this bridge as anything but
 * the `browseUrl` setting, and no crop ever leaves the machine except to the
 * OCR engine the user chose.
 */

/** A crop of the browse view, for the reader pane to recognise. */
export type OcrReaderRegion = { image: string; mime: string };

/** Everything the chrome row draws, as the host last applied it. */
export type OcrReaderState = {
  url: string;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  /** The reader pane's share of the window, after the host's clamp. */
  fraction: number;
  /** Whether a region drag is armed in the browse view. */
  selecting: boolean;
};

/**
 * Where to put the divider.
 *
 * `fraction` is absolute — the reader pane's share of the window, which the
 * chevron sends. `fy` is one event of a DRAG: the pointer as a fraction of
 * this page's own viewport, which only the host can resolve against its own
 * measured view height. The drag is absolute too, each event saying where the
 * divider belongs now rather than how far it moved, so nothing accumulates
 * while the pane resizes under the pointer. `dragging` rides along to say the
 * gesture is live, which is what lets the host ask the pane above to report
 * the part of it that crosses its own rectangle.
 *
 * `overlay` is not a divider position but the same rectangle's other question:
 * whether this view should stretch over the browse pane too, transparent
 * there, so the word pop-up can open upwards past the divider. The page asks
 * for it while a pop-up is open and drops it the moment none is — see
 * `@/pages/ocr-reader`.
 */
export type OcrSplitPayload =
  | { fraction: number; dragging?: boolean }
  | { fy: number; dragging?: boolean }
  | { dragging: boolean }
  | { overlay: boolean };

function pickRegion(data: any): OcrReaderRegion | null {
  if (typeof data.image !== 'string' || !data.image) return null;
  return { image: data.image, mime: typeof data.mime === 'string' ? data.mime : 'image/jpeg' };
}

function pickState(data: any): OcrReaderState | null {
  return {
    url: typeof data.url === 'string' ? data.url : '',
    canGoBack: data.canGoBack === true,
    canGoForward: data.canGoForward === true,
    loading: data.loading === true,
    fraction: Number.isFinite(Number(data.fraction)) ? Number(data.fraction) : 0,
    selecting: data.selecting === true,
  };
}

/** @returns an unsubscribe function */
export function subscribeDesktopOcrRegion(handler: (region: OcrReaderRegion) => void): () => void {
  return listenToHost<OcrReaderRegion>(HOST_OCR_READER_REGION, pickRegion, handler);
}

/** @returns an unsubscribe function */
export function subscribeDesktopOcrState(handler: (state: OcrReaderState) => void): () => void {
  return listenToHost<OcrReaderState>(HOST_OCR_READER_STATE, pickState, handler);
}

/** Open or close the host's browse view, above the reader pane. */
export function setDesktopOcrReaderMode(on: boolean): void {
  postToHost(PAGE_OCR_READER_MODE, { on });
}

/** Move the divider: an absolute fraction, or one step of a drag. */
export function setDesktopOcrSplit(payload: OcrSplitPayload): void {
  postToHost(PAGE_OCR_READER_SPLIT, payload as unknown as Record<string, unknown>);
}

/** The chrome row's browser controls. */
export function desktopOcrNavigate(action: string, url?: string): void {
  postToHost(PAGE_OCR_READER_NAV, url === undefined ? { action } : { action, url });
}

/** Arm (or cancel) a region drag in the browse view. */
export function setDesktopOcrSelect(on: boolean): void {
  postToHost(PAGE_OCR_READER_SELECT, { on });
}

/** Recognise `body` (base64 JPEG) with the host's own engine. */
export function desktopOcrRequest(
  body: string,
  language: string,
  timeoutMs = 30000,
): Promise<Record<string, any>> {
  const id = `ocr-${Date.now().toString(36)}-${(lensRequestCounter++).toString(36)}`;
  return new Promise((resolve, reject) => {
    const stop = listenToHost<Record<string, any>>(
      HOST_OCR_RESULT,
      (data) => (data.id === id ? data : null),
      (result) => {
        clearTimeout(timer);
        stop();
        if (result.ok) resolve(result);
        else reject(new Error(result.error || 'failed'));
      },
    );
    /* A build with no local engine never answers. */
    const timer = setTimeout(() => {
      stop();
      reject(new Error('no-relay'));
    }, timeoutMs);
    postToHost(PAGE_OCR_REQUEST, { id, body, language });
  });
}
