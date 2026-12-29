'use strict';

/* `chrome.*` for the extension pages the companion hosts (see
 * main/extension-host.js for which pages and why).
 *
 * This is an adapter, not a port: the pages are the extension's own files and
 * this only stands in for the browser underneath them. Two rules keep it
 * honest:
 *
 *  - Chrome's semantics, not convenient ones. Messages and storage values are
 *    JSON round-tripped as Chrome does; every call takes a trailing callback
 *    as well as returning a promise, with the error on
 *    chrome.runtime.lastError for the callback's duration; a listener that
 *    returns true keeps the reply channel open.
 *  - Unknown is "not available", never missing. Any namespace or method not
 *    implemented below is a function that rejects (or an event that never
 *    fires), so code written for Chrome degrades through its own error paths
 *    rather than dying on `undefined is not a function` at load. background.js
 *    registers content scripts and tab-capture hooks at startup; those calls
 *    simply fail into the catch blocks they already have.
 *
 * Runs with contextIsolation off (it has to define `window.chrome` for the
 * page itself), sandboxed, so `require` reaches only `electron`.
 */

const { ipcRenderer, webUtils } = require('electron');

const config = JSON.parse(
  (process.argv.find((arg) => arg.startsWith('--kazura-extension=')) || '=').split('=').slice(1).join('=') || '{}',
);

/* What chrome.runtime.sendMessage and chrome.storage do to a value. */
function json(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

async function call(method, ...args) {
  const result = await ipcRenderer.invoke('ext:call', method, ...args);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

/* lastError is declared up front, as undefined: an unlisted member is
 * filled in as a "not available" function (see namespace()), and a function
 * there would read as an error on every callback. */
const runtime = { lastError: undefined };

/* Promise-or-callback, as every chrome.* method is. */
function api(fn) {
  return function chromeApi(...args) {
    const callback = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    const promise = Promise.resolve().then(() => fn(...args));
    if (!callback) return promise;
    promise.then(
      (value) => callback(value),
      (error) => {
        runtime.lastError = { message: error?.message || String(error) };
        try {
          callback();
        } finally {
          runtime.lastError = undefined;
        }
      },
    );
    return undefined;
  };
}

function event() {
  const listeners = new Set();
  return {
    listeners,
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    hasListener: (fn) => listeners.has(fn),
    hasListeners: () => listeners.size > 0,
    dispatch: (...args) => {
      for (const fn of [...listeners]) {
        try {
          fn(...args);
        } catch (error) {
          console.error(error);
        }
      }
    },
  };
}

/* A namespace whose unlisted members are "not available" rather than absent. */
function namespace(name, members = {}) {
  return new Proxy(members, {
    get(target, prop) {
      if (prop in target || typeof prop !== 'string') return target[prop];
      target[prop] = /^on[A-Z]/.test(prop)
        ? event()
        : api(() => {
          throw new Error(`chrome.${name}.${prop} is not available in Kazura Desktop.`);
        });
      return target[prop];
    },
  });
}

/* ---- runtime ---- */

const onMessage = event();
const onStartup = event();

Object.assign(runtime, {
  id: config.id,
  getURL: (page) => new URL(String(page), `${config.origin}/`).href,
  sendMessage: api((...args) => {
    /* (extensionId?, message, options?) — the id form is for messaging another
       extension, which there is none of here. */
    const message = typeof args[0] === 'string' && args.length > 1 ? args[1] : args[0];
    return call('runtime.sendMessage', json(message));
  }),
  getContexts: api((filter) => call('runtime.getContexts', filter)),
  onMessage,
  onMessageExternal: event(),
  onInstalled: event(),
  onStartup,
});

/* Chrome delivers a message to every listener in the context; the first
 * sendResponse wins. */
ipcRenderer.on('ext:deliver', (_event, { callId, message, sender }) => {
  let done = false;
  let keepOpen = false;
  const sendResponse = (response) => {
    if (done) return;
    done = true;
    ipcRenderer.send('ext:reply', { callId, responded: true, response: json(response) });
  };
  for (const listener of [...onMessage.listeners]) {
    try {
      if (listener(message, sender, sendResponse) === true) keepOpen = true;
    } catch (error) {
      console.error(error);
    }
  }
  if (!done && !keepOpen) {
    done = true;
    ipcRenderer.send('ext:reply', { callId, responded: false });
  }
});

/* ---- storage ---- */

const onChanged = event();
const local = namespace('storage.local', {
  get: api((keys) => call('storage.get', json(keys) ?? null)),
  set: api((items) => call('storage.set', json(items))),
  remove: api((keys) => call('storage.remove', keys)),
  clear: api(() => call('storage.clear')),
});

/* ---- alarms: in-page timers. The background window lives as long as the
 * extension pages do, which is all an alarm here has to outlast. ---- */

const alarms = new Map();
const onAlarm = event();

function schedule(alarm) {
  clearTimeout(alarm.timer);
  alarm.timer = setTimeout(() => {
    const { timer, ...info } = alarm;
    onAlarm.dispatch(info);
    if (alarm.periodInMinutes) {
      alarm.scheduledTime = Date.now() + alarm.periodInMinutes * 60000;
      schedule(alarm);
    } else {
      alarms.delete(alarm.name);
    }
  }, Math.max(0, alarm.scheduledTime - Date.now()));
}

function publicAlarm(alarm) {
  if (!alarm) return undefined;
  const { timer, ...info } = alarm;
  return info;
}

/* ---- tab and window events, raised by the main process ---- */

const events = {
  'storage.onChanged': onChanged,
  'tabs.onRemoved': event(),
  'tabs.onUpdated': event(),
  'windows.onRemoved': event(),
};

ipcRenderer.on('ext:event', (_event, name, args) => {
  if (events[name]) events[name].dispatch(...args);
});

const chrome = new Proxy(
  {
    runtime: namespace('runtime', runtime),
    storage: namespace('storage', { local, onChanged }),
    alarms: namespace('alarms', {
      create: api((name, info) => {
        if (typeof name === 'object') [name, info] = ['', name];
        const delay = info.delayInMinutes ?? info.periodInMinutes ?? 0;
        const alarm = {
          name: name || '',
          scheduledTime: info.when ?? Date.now() + delay * 60000,
          periodInMinutes: info.periodInMinutes,
        };
        clearTimeout(alarms.get(alarm.name)?.timer);
        alarms.set(alarm.name, alarm);
        schedule(alarm);
      }),
      get: api((name = '') => publicAlarm(alarms.get(name))),
      getAll: api(() => [...alarms.values()].map(publicAlarm)),
      clear: api((name = '') => {
        clearTimeout(alarms.get(name)?.timer);
        return alarms.delete(name);
      }),
      clearAll: api(() => {
        for (const alarm of alarms.values()) clearTimeout(alarm.timer);
        alarms.clear();
        return true;
      }),
      onAlarm,
    }),
    offscreen: namespace('offscreen', {
      createDocument: api((params) => call('offscreen.createDocument', params)),
      closeDocument: api(() => call('offscreen.closeDocument')),
      hasDocument: api(() => call('offscreen.hasDocument')),
    }),
    /* The toolbar button does not exist here; its badge and title are
       accepted and dropped, and the popup opens in a small window. */
    action: namespace('action', {
      setBadgeText: api(() => {}),
      setBadgeBackgroundColor: api(() => {}),
      setTitle: api(() => {}),
      setIcon: api(() => {}),
      openPopup: api(() => call('action.openPopup')),
    }),
    tabs: namespace('tabs', {
      TAB_ID_NONE: -1,
      create: api((props) => call('tabs.create', props)),
      get: api((tabId) => call('tabs.get', tabId)),
      query: api((query) => call('tabs.query', query)),
      remove: api((tabIds) => call('tabs.remove', tabIds)),
      sendMessage: api((tabId, message) => call('tabs.sendMessage', tabId, json(message))),
      captureVisibleTab: api((windowId, options) => {
        if (typeof windowId === 'object' && windowId !== null) [windowId, options] = [null, windowId];
        return call('tabs.captureVisibleTab', windowId ?? null, options);
      }),
      onRemoved: events['tabs.onRemoved'],
      onUpdated: events['tabs.onUpdated'],
    }),
    windows: namespace('windows', {
      WINDOW_ID_NONE: -1,
      WINDOW_ID_CURRENT: -2,
      create: api((props) => call('windows.create', props)),
      get: api((windowId) => call('windows.get', windowId)),
      getAll: api(() => call('windows.getAll')),
      update: api((windowId, info) => call('windows.update', windowId, info)),
      remove: api((windowId) => call('windows.remove', windowId)),
      onRemoved: events['windows.onRemoved'],
    }),
  },
  {
    get(target, prop) {
      if (prop in target || typeof prop !== 'string') return target[prop];
      target[prop] = namespace(prop);
      return target[prop];
    },
  },
);

Object.defineProperty(window, 'chrome', { value: chrome, configurable: true, writable: true });

/* What this host can do that a browser cannot. Its own global rather than a
 * `chrome.*` name, and simply absent everywhere else, so a page tests for it
 * instead of calling something that will reject.
 *
 * The page hands over the File it is playing and never sees a path: only a File
 * the user picked or dropped has one, so there is nothing here to aim. */
if (config.type === 'tab') {
  let onAlignProgress = null;
  ipcRenderer.on('ext:align-progress', (_event, progress) => onAlignProgress?.(progress));

  window.KazuraDesktop = Object.freeze({
    alignSubtitles: (file, { srt, audioTrack, subLang }, onProgress) => {
      onAlignProgress = onProgress;
      return call('desktop.alignSubtitles', {
        video: webUtils.getPathForFile(file), srt, audioTrack, subLang,
      });
    },
    cancelAlign: () => call('desktop.cancelAlign'),
  });
}

/* Listeners are registered once the page's scripts have run; until then the
 * main process holds messages for this context. The background page also
 * gets the browser-startup event Chrome would give its service worker. */
window.addEventListener('load', () => {
  ipcRenderer.send('ext:ready');
  if (config.type === 'background') onStartup.dispatch();
});
