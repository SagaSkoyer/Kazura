/* The browser underneath the extension's pages, in the Watch tab.
 *
 * The Android twin of desktop/src/main/extension-host.js. That file gives each
 * extension page a hidden or visible Electron window; Android has one WebView
 * per tab and no windows to spare, so this page is the WebView's top frame and
 * every extension page is an iframe of it, all on one origin:
 *
 *   background   _android/background.html — background.js as a module
 *                (Chrome runs it as a service worker; it uses no
 *                service-worker globals, so a frame runs it unchanged)
 *   offscreen    offscreen.html, a second hidden frame, opened when
 *                background.js calls chrome.offscreen.createDocument
 *   tab          player.html at the bottom of the stack; mined.html and any
 *                other page opened as a tab or window stacked above it
 *   popup        popup.html as a sheet over the stack, for
 *                chrome.action.openPopup (the player's "Sign in")
 *
 * plus runtime messaging between them, chrome.storage.local, and the tab and
 * window calls those pages make. chrome.js is each frame's half.
 *
 * Every rule extension-host.js keeps is kept here, because they are Chrome's:
 * a message goes to every OTHER context, the first sendResponse wins, a
 * listener returning true holds the channel, an all-decline is Chrome's own
 * "message port closed" wording, and a message to a frame still loading waits
 * for it. Change one host and look at the other.
 *
 * Only strings cross a frame boundary (see chrome.js for why).
 */
(function kazuraAndroidHost() {
  'use strict';

  const ROOT = new URL('../', location.href).href; // the extension's root
  const params = new URLSearchParams(location.search);
  const EXTENSION_ID = 'ilfgiliccoipajbkejmmjifbcgkbdhhf';
  const VERSION = params.get('version') || '';
  const BACKGROUND_PAGE = '_android/background.html';

  const stage = document.getElementById('stage');
  const hidden = document.getElementById('hidden');

  function encode(value) {
    return JSON.stringify({ v: value });
  }
  function decode(text) {
    return text == null ? undefined : JSON.parse(text).v;
  }

  function urlFor(page) {
    return new URL(String(page), ROOT).href;
  }
  function isExtensionUrl(url) {
    return typeof url === 'string' && url.startsWith(ROOT);
  }

  /* Ask the app to do something only the app can: open a URL outside this
   * WebView. `KazuraAndroid` is the WebMessageListener AppBridge.kt
   * registers; it listens to this frame only, never to the extension pages. */
  function toApp(message) {
    try {
      window.KazuraAndroid.postMessage(JSON.stringify(message));
      return true;
    } catch (_) {
      return false;
    }
  }

  /* ------------------------------------------------------------------ *
   * Contexts
   * ------------------------------------------------------------------ */

  const contexts = new Map(); // id -> context
  let nextId = 1;
  let lastFocusedTab = null;

  function contextOf(win) {
    for (const context of contexts.values()) if (context.frame.contentWindow === win) return context;
    return null;
  }

  function resetReady(context) {
    context.isReady = false;
    context.ready = new Promise((resolve) => {
      context.markReady = () => {
        context.isReady = true;
        resolve();
      };
    });
  }

  function openContext(type, url) {
    const id = nextId++;
    const frame = document.createElement('iframe');
    frame.className = `frame frame--${type}`;
    frame.setAttribute('allow', 'fullscreen; autoplay; clipboard-read; clipboard-write; microphone');
    frame.setAttribute('allowfullscreen', '');
    const context = { id, windowId: id, type, frame, url, title: '' };
    resetReady(context);
    contexts.set(id, context);

    /* A frame that failed to load has no listeners to wait for. The initial
       about:blank is not a load of the page: it can fire before the real
       document has run a line, and marking the frame ready then would deliver
       messages to a frame with no listeners yet. */
    frame.addEventListener('load', () => {
      try {
        if (frame.contentWindow.location.href === 'about:blank') return;
        context.title = frame.contentDocument?.title || '';
      } catch (_) { /* cross-origin: never ours */ }
      if (!context.isReady) context.markReady();
      if (context.type === 'popup') fitPopup(context);
      broadcastEvent('tabs.onUpdated', [id, {}, tabOf(context)]);
      if (context.type === 'tab' || context.type === 'popup') paintStack();
    });

    /* src before insertion, so the frame navigates straight to the page. */
    frame.src = url;
    if (type === 'background' || type === 'offscreen') {
      hidden.appendChild(frame);
    } else if (type === 'popup') {
      /* On <body>, not in the stage: the stage is position:fixed, which is a
         stacking context of its own, and a popup inside it could never rise
         above the scrim. */
      document.body.appendChild(frame);
      stack.push(context);
    } else {
      stage.appendChild(frame);
      if (type === 'tab') lastFocusedTab = context;
      stack.push(context);
    }
    paintStack();
    return context;
  }

  /* Chrome sizes a popup to its content, up to 800x600; the desktop does the
   * same with preferred-size-changed. This is that, against the sheet's own
   * cap in host.css. */
  function fitPopup(context) {
    try {
      const doc = context.frame.contentDocument;
      const fit = () => {
        context.frame.style.height = `${Math.ceil(doc.documentElement.scrollHeight) + 1}px`;
      };
      fit();
      new context.frame.contentWindow.ResizeObserver(fit).observe(doc.body);
    } catch (_) { /* keep the CSS height */ }
  }

  function closeContext(context) {
    if (!contexts.has(context.id)) return;
    contexts.delete(context.id);
    const at = stack.indexOf(context);
    if (at >= 0) stack.splice(at, 1);
    if (lastFocusedTab === context) lastFocusedTab = [...stack].reverse().find((c) => c.type === 'tab') || null;
    context.markReady();
    forgetCallsTo(context.id);
    context.frame.remove();
    broadcastEvent('tabs.onRemoved', [context.id, { windowId: context.windowId, isWindowClosing: true }]);
    broadcastEvent('windows.onRemoved', [context.windowId]);
    paintStack();
  }

  function ensureBackground() {
    for (const context of contexts.values()) if (context.type === 'background') return context;
    return openContext('background', urlFor(BACKGROUND_PAGE));
  }

  function openPage(type, page) {
    ensureBackground();
    if (type === 'popup') {
      for (const c of contexts.values()) if (c.type === 'popup') closeContext(c);
    }
    return openContext(type, isExtensionUrl(page) ? page : urlFor(page));
  }

  /* An http(s) URL leaves the Watch tab: kazura.io pages go to the Read
   * tab, anything else to the user's browser. The app decides which. */
  function openUrl(url) {
    if (isExtensionUrl(url) || !/^[a-z][a-z0-9+.-]*:/i.test(url)) return openPage('tab', url);
    if (!toApp({ type: 'open-url', url })) window.open(url, '_blank');
    return null;
  }

  function tabOf(context) {
    if (!context || !contexts.has(context.id)) return undefined;
    let url = context.url;
    try {
      url = context.frame.contentWindow.location.href;
    } catch (_) { /* keep the requested URL */ }
    return {
      id: context.id,
      windowId: context.windowId,
      index: 0,
      url,
      title: context.title,
      active: top() === context,
      highlighted: top() === context,
      status: context.isReady ? 'complete' : 'loading',
    };
  }

  function windowOf(context) {
    return {
      id: context.windowId,
      focused: top() === context,
      state: 'normal',
      type: context.type === 'popup' ? 'popup' : 'normal',
      tabs: [tabOf(context)],
    };
  }

  function senderOf(context) {
    return {
      id: EXTENSION_ID,
      origin: location.origin,
      url: tabOf(context)?.url,
      tab: context.type === 'tab' ? tabOf(context) : undefined,
    };
  }

  function broadcastEvent(name, args) {
    const text = encode(args);
    for (const context of contexts.values()) {
      try {
        context.frame.contentWindow?.__kazuraChrome?.event(name, text);
      } catch (error) {
        console.error(error);
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * The visible stack: the player at the bottom, any page opened as a tab
   * or window above it, and the popup as a sheet over everything.
   * ------------------------------------------------------------------ */

  const stack = [];
  const bar = document.getElementById('bar');
  const barTitle = document.getElementById('bar-title');
  const scrim = document.getElementById('scrim');

  function top() {
    return stack[stack.length - 1] || null;
  }

  function paintStack() {
    const tabs = stack.filter((c) => c.type === 'tab');
    const topTab = tabs[tabs.length - 1] || null;
    const popup = stack.find((c) => c.type === 'popup') || null;
    for (const context of stack) {
      const shown = context === topTab || context === popup;
      context.frame.classList.toggle('-shown', shown);
      /* `inert`, not display:none: a page under another keeps its layout, its
         video and its timers, as a background tab does in Chrome. */
      context.frame.inert = !shown || (popup && context !== popup);
    }
    const stacked = topTab && tabs.indexOf(topTab) > 0;
    bar.hidden = !stacked;
    stage.classList.toggle('-barred', Boolean(stacked));
    barTitle.textContent = stacked ? topTab.title || '' : '';
    scrim.hidden = !popup;
  }

  document.getElementById('bar-back').addEventListener('click', () => back());
  scrim.addEventListener('click', () => {
    const popup = stack.find((c) => c.type === 'popup');
    if (popup) closeContext(popup);
  });

  /** Android's back button. True when it closed something here. */
  function back() {
    const popup = stack.find((c) => c.type === 'popup');
    if (popup) {
      closeContext(popup);
      return true;
    }
    const tabs = stack.filter((c) => c.type === 'tab');
    if (tabs.length > 1) {
      closeContext(tabs[tabs.length - 1]);
      return true;
    }
    return false;
  }

  /** Leaving the Watch tab pauses whatever is playing in it. */
  function pauseMedia() {
    for (const context of contexts.values()) {
      try {
        for (const media of context.frame.contentDocument.querySelectorAll('video, audio')) media.pause();
      } catch (_) { /* nothing to pause */ }
    }
  }

  /* ------------------------------------------------------------------ *
   * runtime.sendMessage / tabs.sendMessage
   * ------------------------------------------------------------------ */

  const calls = new Map();
  let nextCallId = 1;

  async function sendMessage(from, message, tabId) {
    const targets = [...contexts.values()].filter(
      (c) => c !== from && (tabId == null || (c.type === 'tab' && c.id === tabId)),
    );
    if (!targets.length) throw new Error('Could not establish connection. Receiving end does not exist.');

    await Promise.all(targets.map((t) => t.ready));
    const live = targets.filter((t) => contexts.has(t.id));
    if (!live.length) throw new Error('Could not establish connection. Receiving end does not exist.');

    return new Promise((resolve, reject) => {
      const callId = nextCallId++;
      calls.set(callId, { waiting: new Set(live.map((t) => t.id)), resolve, reject });
      const messageText = encode(message);
      const senderText = encode(senderOf(from));
      for (const target of live) {
        let delivered;
        try {
          delivered = target.frame.contentWindow.__kazuraChrome.deliver(messageText, senderText);
        } catch (_) {
          /* No chrome.js in that frame (still loading a new document, or
             gone): it cannot answer, so it declines. */
          settleDecline(callId, target.id);
          continue;
        }
        Promise.resolve(delivered).then(
          (responseText) => {
            if (responseText == null) return settleDecline(callId, target.id);
            const call = calls.get(callId);
            if (!call) return;
            calls.delete(callId);
            call.resolve(decode(responseText));
          },
          () => settleDecline(callId, target.id),
        );
      }
    });
  }

  function settleDecline(callId, contextId) {
    const call = calls.get(callId);
    if (!call) return;
    call.waiting.delete(contextId);
    if (call.waiting.size) return;
    calls.delete(callId);
    call.reject(new Error('The message port closed before a response was received.'));
  }

  function forgetCallsTo(contextId) {
    for (const callId of [...calls.keys()]) settleDecline(callId, contextId);
  }

  /* ------------------------------------------------------------------ *
   * chrome.storage.local, in IndexedDB
   *
   * One record per key, so a word toggle does not rewrite the lemma-index
   * cache that sits under another key (the reason the desktop keeps one file
   * per key). Values are stored as their JSON text — exactly what Chrome keeps.
   * ------------------------------------------------------------------ */

  const STORE = 'local';
  const dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open('kazura-chrome-storage', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  function idb(mode, work) {
    return dbPromise.then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(STORE, mode);
          const result = work(tx.objectStore(STORE));
          tx.oncomplete = () => resolve(result.value);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('Storage write aborted.'));
        }),
    );
  }

  function readKeys(store, keys) {
    const out = { value: {} };
    for (const key of keys) {
      const request = store.get(key);
      request.onsuccess = () => {
        if (request.result !== undefined) out.value[key] = JSON.parse(request.result);
      };
    }
    return out;
  }

  async function storageGet(keys) {
    if (keys == null) {
      return idb('readonly', (store) => {
        const out = { value: {} };
        const request = store.openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          out.value[cursor.key] = JSON.parse(cursor.value);
          cursor.continue();
        };
        return out;
      });
    }
    if (typeof keys === 'string') keys = [keys];
    if (Array.isArray(keys)) return idb('readonly', (store) => readKeys(store, keys.map(String)));
    const found = await idb('readonly', (store) => readKeys(store, Object.keys(keys)));
    const out = {};
    for (const [key, fallback] of Object.entries(keys)) out[key] = key in found ? found[key] : fallback;
    return out;
  }

  async function storageSet(items) {
    const entries = Object.entries(items || {}).filter(([, value]) => value !== undefined);
    const previous = await storageGet(entries.map(([key]) => key));
    await idb('readwrite', (store) => {
      for (const [key, value] of entries) store.put(JSON.stringify(value), key);
      return { value: undefined };
    });
    const changes = {};
    for (const [key, value] of entries) {
      changes[key] = key in previous ? { oldValue: previous[key], newValue: value } : { newValue: value };
    }
    return changes;
  }

  async function storageRemove(keys) {
    const list = (typeof keys === 'string' ? [keys] : keys || []).map(String);
    const previous = await storageGet(list);
    await idb('readwrite', (store) => {
      for (const key of list) store.delete(key);
      return { value: undefined };
    });
    const changes = {};
    for (const key of Object.keys(previous)) changes[key] = { oldValue: previous[key] };
    return changes;
  }

  function announce(changes) {
    if (Object.keys(changes).length) broadcastEvent('storage.onChanged', [changes, 'local']);
  }

  /* ------------------------------------------------------------------ *
   * The chrome.* calls chrome.js forwards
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

  function raise(context) {
    const at = stack.indexOf(context);
    if (at < 0) return;
    stack.splice(at, 1);
    /* A raised tab goes under the popup, never over it. */
    const popupAt = stack.findIndex((c) => c.type === 'popup');
    if (popupAt >= 0 && context.type !== 'popup') stack.splice(popupAt, 0, context);
    else stack.push(context);
    if (context.type === 'tab') lastFocusedTab = context;
    paintStack();
  }

  const handlers = {
    'storage.get': (_ctx, keys) => storageGet(keys),
    'storage.set': async (_ctx, items) => announce(await storageSet(items)),
    'storage.remove': async (_ctx, keys) => announce(await storageRemove(keys)),
    'storage.clear': async () => announce(await storageRemove(Object.keys(await storageGet(null)))),

    'runtime.sendMessage': (ctx, message) => sendMessage(ctx, message, null),
    'runtime.getContexts': (_ctx, filter = {}) =>
      [...contexts.values()]
        .filter((c) => c.type !== 'background')
        .map((c) => ({
          contextType: { offscreen: 'OFFSCREEN_DOCUMENT', tab: 'TAB', popup: 'POPUP' }[c.type],
          documentUrl: tabOf(c).url,
          tabId: c.type === 'tab' ? c.id : -1,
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
      for (const c of [...contexts.values()]) if (c.type === 'offscreen') closeContext(c);
    },
    'offscreen.hasDocument': () => [...contexts.values()].some((c) => c.type === 'offscreen'),

    'action.openPopup': () => {
      for (const c of contexts.values()) if (c.type === 'popup') return void raise(c);
      openPage('popup', 'popup.html');
    },

    'tabs.create': (_ctx, { url } = {}) => {
      const context = openUrl(url || 'player.html');
      return context ? tabOf(context) : undefined;
    },
    'tabs.get': (_ctx, tabId) => tabOf(findTab(tabId)),
    'tabs.query': (_ctx, query = {}) => {
      let tabs = [...contexts.values()].filter((c) => c.type === 'tab');
      if (query.active || query.currentWindow || query.lastFocusedWindow) {
        const current = lastFocusedTab || tabs[tabs.length - 1];
        tabs = current ? [current] : [];
      }
      if (query.windowId != null) tabs = tabs.filter((c) => c.windowId === query.windowId);
      if (query.url) {
        const patterns = [].concat(query.url);
        tabs = tabs.filter((c) => patterns.some((p) => matchesPattern(tabOf(c).url, p)));
      }
      return tabs.map(tabOf);
    },
    'tabs.sendMessage': (ctx, tabId, message) => sendMessage(ctx, message, tabId),
    'tabs.remove': (_ctx, tabIds) => {
      for (const id of [].concat(tabIds)) closeContext(findTab(id));
    },

    'windows.create': (_ctx, { url } = {}) => {
      const context = openUrl([].concat(url || 'player.html')[0]);
      return context ? windowOf(context) : undefined;
    },
    'windows.get': (_ctx, windowId) => windowOf(findWindow(windowId)),
    'windows.getAll': () =>
      [...contexts.values()].filter((c) => c.type === 'tab' || c.type === 'popup').map(windowOf),
    'windows.update': (_ctx, windowId, info = {}) => {
      const context = findWindow(windowId);
      if (info.focused) raise(context);
      return windowOf(context);
    },
    'windows.remove': (_ctx, windowId) => closeContext(findWindow(windowId)),
  };

  /* ------------------------------------------------------------------ *
   * What chrome.js sees
   * ------------------------------------------------------------------ */

  window.__kazuraHost = {
    configFor(win) {
      const context = contextOf(win);
      return JSON.stringify({
        id: EXTENSION_ID,
        root: ROOT,
        version: VERSION,
        type: context ? context.type : 'tab',
      });
    },
    /* An envelope rather than a throw across realms: resolves with encoded
       JSON, rejects with a plain message string. */
    call(win, method, argsText) {
      const context = contextOf(win);
      if (!context) return Promise.reject('Not an extension page.');
      const handler = handlers[method];
      if (!handler) return Promise.reject(`chrome.${method} is not available in Kazura Android.`);
      let args;
      try {
        args = decode(argsText) || [];
      } catch (error) {
        return Promise.reject(String(error?.message || error));
      }
      return Promise.resolve()
        .then(() => handler(context, ...args))
        .then(
          (value) => encode(value),
          (error) => Promise.reject(String(error?.message || error)),
        );
    },
    /* A frame's document is starting over (first load or a reload): messages
       wait for it again. */
    attach(win) {
      const context = contextOf(win);
      if (context && context.isReady) resetReady(context);
    },
    ready(win) {
      const context = contextOf(win);
      if (context) context.markReady();
    },
    detach(win) {
      const context = contextOf(win);
      if (context) forgetCallsTo(context.id);
    },
    closeFrame(win) {
      const context = contextOf(win);
      /* The player is the Watch tab itself; there is nothing under it. */
      if (context && !(context.type === 'tab' && stack.filter((c) => c.type === 'tab')[0] === context)) {
        closeContext(context);
      }
    },
    back,
    pauseMedia,
  };

  /* Start: the background first (every page's requests go through it), then
   * the player. */
  ensureBackground();
  openContext('tab', urlFor('player.html'));
})();
