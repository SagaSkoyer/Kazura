'use strict';

/* The extension's local video player, hosted as-is.
 *
 * `extension/player.html` is not copied, ported or forked here. The companion
 * serves the extension's own folder over a private scheme and gives every page
 * a `chrome.*` (preload/extension.js) backed by this file — so the player, the
 * toolbar popup it signs in through, the background script it sends every
 * request to and the offscreen document holding the dictionaries, the analyzer
 * and the lemma tables are the extension's files, byte for byte. A change to
 * any of them reaches the desktop app with no change here.
 *
 * What this file IS is the browser those pages expect:
 *
 *   background   background.js in a hidden window (it is a module service
 *                worker in Chrome; it uses no service-worker globals, so a
 *                page runs it unchanged)
 *   offscreen    offscreen.html in a second hidden window, opened when
 *                background.js calls chrome.offscreen.createDocument
 *   tabs         player.html, mined.html — ordinary windows
 *   popup        popup.html, for chrome.action.openPopup (the player's
 *                "Sign in" button)
 *
 * plus runtime messaging between them, chrome.storage.local, and the few tab
 * and window calls those pages make. Anything else in chrome.* answers "not
 * available" — the streaming-site machinery (tab capture, content scripts)
 * has nothing to do in an app that only plays local files.
 *
 * The background and offscreen windows exist only while a visible extension
 * page does. The offscreen document can hold a 2 GB lemma table, and the
 * companion's main job, the Quick Reader, has no use for it.
 */

const path = require('path');
const { app, BrowserWindow, ipcMain, net, protocol, session, shell } = require('electron');
const { pathToFileURL } = require('url');

const aligner = require('./aligner');
const storage = require('./extension-storage');

const SCHEME = 'kazura-ext';
const ORIGIN = `${SCHEME}://extension`;

/* The Chrome Web Store id. Every request leaving these pages carries
 * `Origin: chrome-extension://<this>`, so the Flask CORS list (app.py) and a
 * user's AnkiConnect webCorsOriginList — which mine-anki.js tells them to fill
 * in with exactly this — accept the desktop app as the extension it is. */
const EXTENSION_ID = 'ilfgiliccoipajbkejmmjifbcgkbdhhf';
const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;

const PARTITION = 'persist:kazura-extension';
const PRELOAD = path.join(__dirname, 'preload', 'extension.js');
const ICON = path.join(__dirname, '..', 'assets', 'app.ico');
/* `--bg` in player.css (hsl(30, 15%, 11%)), the same constant the floating
 * window uses, so a window does not flash white before its page paints. */
const BACKGROUND = '#201C18';

/* Chrome runs background.js as a service worker and has no page for it. This
 * is the page. */
const BACKGROUND_PAGE = '_desktop/background.html';
const BACKGROUND_HTML = '<!doctype html><meta charset="utf-8"><script type="module" src="/background.js"></script>';

/* In development the extension is the sibling folder; packaged, electron-builder
 * copies it into resources/ (`extraResources` in package.json). */
function extensionRoot() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'extension')
    : path.join(__dirname, '..', '..', '..', 'extension');
}

/* Has to run before `app.whenReady()`. `standard` + `secure` give the pages a
 * real origin and a secure context, which OPFS, the Cache API, module workers
 * and wasm streaming all require. */
function registerScheme() {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true },
    },
  ]);
}

/* ------------------------------------------------------------------ *
 * Contexts: every extension page that is open, keyed by webContents id
 * ------------------------------------------------------------------ */

const contexts = new Map();
let initialized = false;
let lastFocusedTab = null;

function extensionSession() {
  const ses = session.fromPartition(PARTITION);
  if (initialized) return ses;
  initialized = true;

  const root = extensionRoot();
  ses.protocol.handle(SCHEME, (request) => {
    const { pathname } = new URL(request.url);
    const relative = decodeURIComponent(pathname).replace(/^\/+/, '');
    if (relative === BACKGROUND_PAGE) {
      return new Response(BACKGROUND_HTML, { headers: { 'content-type': 'text/html' } });
    }
    const file = path.resolve(root, relative);
    if (file !== root && !file.startsWith(root + path.sep)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).href);
  });

  ses.webRequest.onBeforeSendHeaders({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
    const headers = { ...details.requestHeaders };
    for (const name of Object.keys(headers)) if (name.toLowerCase() === 'origin') delete headers[name];
    headers.Origin = EXTENSION_ORIGIN;
    callback({ requestHeaders: headers });
  });

  storage.init(path.join(app.getPath('userData'), 'extension-storage'));
  return ses;
}

function urlFor(page) {
  return new URL(page, `${ORIGIN}/`).href;
}

function isExtensionUrl(url) {
  return typeof url === 'string' && url.startsWith(`${ORIGIN}/`);
}

/* type: 'background' | 'offscreen' | 'tab' | 'popup' */
function openContext(type, url, options = {}) {
  extensionSession();
  const hidden = type === 'background' || type === 'offscreen';
  const win = new BrowserWindow({
    show: false,
    width: options.width || 1280,
    height: options.height || 800,
    x: options.left,
    y: options.top,
    useContentSize: true,
    autoHideMenuBar: true,
    backgroundColor: BACKGROUND,
    icon: ICON,
    webPreferences: {
      partition: PARTITION,
      preload: PRELOAD,
      /* The preload defines `window.chrome` for the page's own scripts, which
         contextBridge cannot do: chrome.runtime.lastError is a property that
         appears only for the length of a callback. These pages are the
         extension's local files, never remote content. */
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: true,
      /* In Chrome, host_permissions exempt the extension from CORS for
         kazura.io, the asset bucket, AnkiConnect and the TTS hosts. This
         is that exemption; the Origin rewrite above is what the far end sees. */
      webSecurity: false,
      backgroundThrottling: !hidden,
      /* `video.audioTracks`, off by default in Chromium: it is what lets the
         player change audio track in place instead of rebuilding the file. */
      enableBlinkFeatures: type === 'tab' ? 'AudioVideoTracks' : '',
      /* Chrome sizes a popup to its content, up to 800x600; this is the hook
         that lets the window do the same (see 'preferred-size-changed'). */
      enablePreferredSizeMode: type === 'popup',
      additionalArguments: [
        `--kazura-extension=${JSON.stringify({ id: EXTENSION_ID, origin: ORIGIN, type })}`,
      ],
    },
  });

  const wc = win.webContents;
  const id = wc.id;
  let markReady;
  const context = { id, type, win, wc, ready: new Promise((resolve) => { markReady = resolve; }) };
  context.markReady = markReady;
  contexts.set(id, context);
  /* A page that failed to load or crashed has no listeners to wait for; its
     preload still declines whatever reaches it, so senders get an answer. */
  wc.on('did-fail-load', () => markReady());
  wc.on('render-process-gone', () => {
    markReady();
    forgetCallsTo(id);
  });

  if (!hidden) win.once('ready-to-show', () => win.show());
  if (type === 'popup') {
    wc.on('preferred-size-changed', (_event, { width, height }) => {
      if (width > 0 && height > 0) win.setContentSize(Math.min(width, 800), Math.min(height, 600));
    });
  }
  win.on('focus', () => { if (type === 'tab') lastFocusedTab = context; });
  wc.on('page-title-updated', () => broadcastEvent('tabs.onUpdated', [id, {}, tabOf(context)]));

  /* window.open and links out of an extension page: our own pages open as
     tabs, everything else belongs in the user's browser. */
  wc.setWindowOpenHandler(({ url }) => {
    if (isExtensionUrl(url)) openPage('tab', url);
    else if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (event, url) => {
    if (isExtensionUrl(url)) return;
    event.preventDefault();
    if (/^https?:/.test(url)) shell.openExternal(url);
  });

  win.on('closed', () => {
    contexts.delete(id);
    markReady();
    if (lastFocusedTab === context) lastFocusedTab = null;
    aligner.cancelSingle(id);
    forgetCallsTo(id);
    broadcastEvent('tabs.onRemoved', [id, { windowId: context.windowId, isWindowClosing: true }]);
    broadcastEvent('windows.onRemoved', [context.windowId]);
    if (!hidden) shutDownWhenIdle();
  });
  context.windowId = win.id;

  wc.loadURL(url);
  return context;
}

function ensureBackground() {
  for (const context of contexts.values()) if (context.type === 'background') return context;
  return openContext('background', urlFor(BACKGROUND_PAGE));
}

/* The extension pages' equivalent of a service worker going idle. */
function shutDownWhenIdle() {
  const visible = [...contexts.values()].some((c) => c.type === 'tab' || c.type === 'popup');
  if (visible) return;
  for (const context of [...contexts.values()]) context.win.destroy();
}

function openPage(type, page, options) {
  ensureBackground();
  return openContext(type, isExtensionUrl(page) ? page : urlFor(page), options);
}

/** The bar's button and the tray item: the local player, one window of it. */
function openPlayer() {
  const url = urlFor('player.html');
  for (const context of contexts.values()) {
    if (context.type === 'tab' && context.wc.getURL().startsWith(url)) {
      if (context.win.isMinimized()) context.win.restore();
      context.win.focus();
      return context;
    }
  }
  return openPage('tab', 'player.html');
}

function tabOf(context) {
  if (!context || context.wc.isDestroyed()) return undefined;
  return {
    id: context.wc.id,
    windowId: context.windowId,
    index: 0,
    url: context.wc.getURL(),
    title: context.wc.getTitle(),
    active: true,
    highlighted: context.win.isFocused(),
    status: context.wc.isLoading() ? 'loading' : 'complete',
  };
}

function windowOf(context) {
  return {
    id: context.windowId,
    focused: context.win.isFocused(),
    state: context.win.isMinimized() ? 'minimized' : context.win.isFullScreen() ? 'fullscreen' : 'normal',
    type: context.type === 'popup' ? 'popup' : 'normal',
    tabs: [tabOf(context)],
  };
}

function senderOf(context) {
  return {
    id: EXTENSION_ID,
    origin: ORIGIN,
    url: context.wc.getURL(),
    tab: context.type === 'tab' ? tabOf(context) : undefined,
  };
}

function broadcastEvent(name, args) {
  for (const context of contexts.values()) {
    if (!context.wc.isDestroyed()) context.wc.send('ext:event', name, args);
  }
}

/* ------------------------------------------------------------------ *
 * runtime.sendMessage / tabs.sendMessage
 *
 * Chrome's rules: a message goes to every OTHER extension context (or to one
 * tab); the first listener to call sendResponse answers it; a listener that
 * returns true keeps the channel open; when every receiver has declined, the
 * sender gets "The message port closed before a response was received."
 * ------------------------------------------------------------------ */

const calls = new Map();
let nextCallId = 1;

async function sendMessage(from, message, tabId) {
  const targets = [...contexts.values()].filter(
    (c) => c !== from && !c.wc.isDestroyed() && (tabId == null || (c.type === 'tab' && c.wc.id === tabId)),
  );
  if (!targets.length) throw new Error('Could not establish connection. Receiving end does not exist.');

  /* A context's listeners are registered when its scripts have run. Chrome
     wakes a service worker and waits for it; this waits for the page. */
  await Promise.all(targets.map((t) => t.ready));
  const live = targets.filter((t) => contexts.has(t.id));
  if (!live.length) throw new Error('Could not establish connection. Receiving end does not exist.');

  return new Promise((resolve, reject) => {
    const callId = nextCallId++;
    calls.set(callId, { waiting: new Set(live.map((t) => t.id)), resolve, reject });
    const sender = senderOf(from);
    for (const target of live) target.wc.send('ext:deliver', { callId, message, sender });
  });
}

function settleDecline(callId, wcId) {
  const call = calls.get(callId);
  if (!call) return;
  call.waiting.delete(wcId);
  if (call.waiting.size) return;
  calls.delete(callId);
  call.reject(new Error('The message port closed before a response was received.'));
}

function forgetCallsTo(wcId) {
  for (const callId of [...calls.keys()]) settleDecline(callId, wcId);
}

ipcMain.on('ext:reply', (event, { callId, responded, response }) => {
  if (!responded) return settleDecline(callId, event.sender.id);
  const call = calls.get(callId);
  if (!call) return;
  calls.delete(callId);
  call.resolve(response);
});

ipcMain.on('ext:ready', (event) => {
  const context = contexts.get(event.sender.id);
  if (context) context.markReady();
});

/* ------------------------------------------------------------------ *
 * The chrome.* calls the preload forwards
 * ------------------------------------------------------------------ */

function findWindow(windowId) {
  for (const context of contexts.values()) if (context.windowId === windowId) return context;
  throw new Error(`No window with id: ${windowId}.`);
}

function findTab(tabId) {
  const context = contexts.get(tabId);
  if (!context || context.type !== 'tab') throw new Error(`No tab with id: ${tabId}.`);
  return context;
}

function matchesPattern(url, pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(url);
}

function openUrl(url, options) {
  if (isExtensionUrl(url) || !/^[a-z][a-z0-9+.-]*:/i.test(url)) {
    return openPage('tab', url, options);
  }
  shell.openExternal(url);
  return null;
}

const handlers = {
  'storage.get': (_ctx, keys) => storage.get(keys),
  'storage.set': (_ctx, items) => announce(storage.set(items)),
  'storage.remove': (_ctx, keys) => announce(storage.remove(keys)),
  'storage.clear': () => announce(storage.clear()),

  'runtime.sendMessage': (ctx, message) => sendMessage(ctx, message, null),
  'runtime.getContexts': (_ctx, filter = {}) =>
    [...contexts.values()]
      .filter((c) => c.type === 'offscreen' || c.type === 'tab' || c.type === 'popup')
      .map((c) => ({
        contextType: { offscreen: 'OFFSCREEN_DOCUMENT', tab: 'TAB', popup: 'POPUP' }[c.type],
        documentUrl: c.wc.getURL(),
        tabId: c.type === 'tab' ? c.wc.id : -1,
        windowId: c.windowId,
      }))
      .filter((c) => !filter.contextTypes || filter.contextTypes.includes(c.contextType))
      .filter((c) => !filter.documentUrls || filter.documentUrls.includes(c.documentUrl)),

  'offscreen.createDocument': async (_ctx, { url } = {}) => {
    if ([...contexts.values()].some((c) => c.type === 'offscreen')) {
      throw new Error('Only a single offscreen document may be created.');
    }
    await openContext('offscreen', urlFor(url)).ready;
  },
  'offscreen.closeDocument': () => {
    for (const c of [...contexts.values()]) if (c.type === 'offscreen') c.win.destroy();
  },
  'offscreen.hasDocument': () => [...contexts.values()].some((c) => c.type === 'offscreen'),

  'action.openPopup': () => {
    for (const c of contexts.values()) {
      if (c.type === 'popup') return void c.win.focus();
    }
    openPage('popup', 'popup.html', { width: 340, height: 300 });
  },

  'tabs.create': (_ctx, { url } = {}) => {
    const context = openUrl(url || 'player.html', {});
    return context ? tabOf(context) : undefined;
  },
  'tabs.get': (_ctx, tabId) => tabOf(findTab(tabId)),
  'tabs.query': (_ctx, query = {}) => {
    let tabs = [...contexts.values()].filter((c) => c.type === 'tab');
    if (query.active || query.currentWindow || query.lastFocusedWindow) {
      const current = tabs.find((c) => c.win.isFocused()) || lastFocusedTab || tabs[tabs.length - 1];
      tabs = current ? [current] : [];
    }
    if (query.windowId != null) tabs = tabs.filter((c) => c.windowId === query.windowId);
    if (query.url) {
      const patterns = [].concat(query.url);
      tabs = tabs.filter((c) => patterns.some((p) => matchesPattern(c.wc.getURL(), p)));
    }
    return tabs.map(tabOf);
  },
  'tabs.sendMessage': (ctx, tabId, message) => sendMessage(ctx, message, tabId),
  'tabs.captureVisibleTab': async (ctx, windowId, options = {}) => {
    const target = windowId == null ? (ctx.type === 'tab' ? ctx : lastFocusedTab) : findWindow(windowId);
    if (!target) throw new Error('No tab to capture.');
    const image = await target.wc.capturePage();
    if (options.format === 'png') return image.toDataURL();
    return `data:image/jpeg;base64,${image.toJPEG(options.quality ?? 92).toString('base64')}`;
  },
  'tabs.remove': (_ctx, tabIds) => {
    for (const id of [].concat(tabIds)) findTab(id).win.close();
  },

  'windows.create': (_ctx, { url, width, height, left, top } = {}) => {
    const context = openUrl([].concat(url || 'player.html')[0], { width, height, left, top });
    return context ? windowOf(context) : undefined;
  },
  'windows.get': (_ctx, windowId) => windowOf(findWindow(windowId)),
  'windows.getAll': () => [...contexts.values()].filter((c) => c.type === 'tab' || c.type === 'popup').map(windowOf),
  'windows.update': (_ctx, windowId, info = {}) => {
    const { win } = findWindow(windowId);
    if (info.state === 'minimized') win.minimize();
    if (info.focused) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
    if (info.drawAttention) win.flashFrame(true);
    return windowOf(findWindow(windowId));
  },
  'windows.remove': (_ctx, windowId) => findWindow(windowId).win.close(),

  /* Not chrome.*: `window.KazuraDesktop`, which only the player's tab gets. The
     path comes from the preload, off the File the user opened. */
  'desktop.alignSubtitles': (ctx, { video, srt, audioTrack, subLang } = {}) => {
    if (typeof video !== 'string' || !path.isAbsolute(video)) {
      throw new Error('This video is not a file on this computer.');
    }
    if (typeof srt !== 'string' || !srt) throw new Error('There are no subtitles to align.');
    return aligner.alignSingle(
      ctx.id,
      {
        video,
        srt,
        audioTrack: Number.isInteger(audioTrack) && audioTrack > 0 ? audioTrack : null,
        subLang: typeof subLang === 'string' ? subLang : '',
      },
      (event) => {
        if (!ctx.wc.isDestroyed()) ctx.wc.send('ext:align-progress', event);
      },
    );
  },
  'desktop.cancelAlign': (ctx) => aligner.cancelSingle(ctx.id),
};

function announce(changes) {
  if (Object.keys(changes).length) broadcastEvent('storage.onChanged', [changes, 'local']);
}

/* One channel, and an envelope rather than a throw: ipcRenderer.invoke wraps a
 * thrown error's message in "Error invoking remote method…", and the pages
 * read Chrome's own wording off chrome.runtime.lastError. */
ipcMain.handle('ext:call', async (event, method, ...args) => {
  const context = contexts.get(event.sender.id);
  const handler = handlers[method];
  if (!context) return { ok: false, error: 'Not an extension page.' };
  if (!handler) return { ok: false, error: `chrome.${method} is not available in Kazura Desktop.` };
  try {
    return { ok: true, value: await handler(context, ...args) };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
});

/* `contexts` is exported for the integration test. */
module.exports = { registerScheme, openPlayer, contexts };
