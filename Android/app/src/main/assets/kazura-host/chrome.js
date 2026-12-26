/* `chrome.*` for the extension pages the Android app hosts.
 *
 * The Android twin of desktop/src/main/preload/extension.js, and the same kind
 * of thing: an adapter, not a port. The pages are the extension's own files,
 * byte for byte; this only stands in for the browser underneath them. Every
 * page the app serves from `extension/` gets this script injected as the first
 * thing in its <head> (ExtensionAssets.kt), so `window.chrome` exists before
 * any of the page's own module scripts run.
 *
 * Where the desktop routes through Electron IPC, this routes through the host
 * page (`_android/host.js`), which is the top frame of the Watch tab's WebView
 * and holds every extension page as an iframe of its own origin. Calls into the
 * host are therefore plain function calls — and that is the one hazard: an
 * object built in the host's realm is not an `Object` or an `Array` in this
 * one (`instanceof` fails across frames). So nothing but strings crosses. Every
 * argument is JSON-encoded here, every answer is JSON-decoded here, and the
 * JSON round trip is also exactly what Chrome does to a message or a storage
 * value, so the pages see Chrome's semantics for free.
 *
 * The two rules preload/extension.js keeps, kept here too:
 *
 *  - Chrome's semantics, not convenient ones. Promise-or-callback on every
 *    call, the error on chrome.runtime.lastError for the callback's duration,
 *    a listener returning true keeps the reply channel open.
 *  - Unknown is "not available", never missing. Any member not implemented is
 *    a function that rejects, or an event that never fires, so background.js's
 *    streaming-site setup fails into its own catch blocks instead of killing
 *    the page before it registers its message listener.
 */
(function installKazuraChrome() {
  'use strict';

  const host = (() => {
    try {
      return window.top && window.top.__kazuraHost;
    } catch (_) {
      return null;
    }
  })();
  if (!host) {
    console.error('[kazura-android] no host page above this frame; chrome.* is unavailable');
    return;
  }

  const config = JSON.parse(host.configFor(window));

  /* undefined does not survive JSON.stringify, and `{v: undefined}` encodes
   * as `{}` — which decodes back to undefined. */
  function encode(value) {
    return JSON.stringify({ v: value });
  }
  function decode(text) {
    return text == null ? undefined : JSON.parse(text).v;
  }

  function call(method, ...args) {
    return new Promise((resolve, reject) => {
      host.call(window, method, encode(args)).then(
        (text) => resolve(decode(text)),
        (message) => reject(new Error(String(message))),
      );
    });
  }

  /* Declared up front as undefined: an unlisted member is filled in as a "not
   * available" function (see namespace()), and a function there would read as
   * an error on every callback. */
  const runtime = { lastError: undefined };

  function api(fn) {
    return function chromeApi(...args) {
      const callback = typeof args[args.length - 1] === 'function' ? args.pop() : null;
      const promise = Promise.resolve().then(() => fn(...args));
      if (!callback) return promise;
      promise.then(
        (value) => callback(value),
        (error) => {
          runtime.lastError = { message: (error && error.message) || String(error) };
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

  function namespace(name, members = {}) {
    return new Proxy(members, {
      get(target, prop) {
        if (prop in target || typeof prop !== 'string') return target[prop];
        target[prop] = /^on[A-Z]/.test(prop)
          ? event()
          : api(() => {
            throw new Error(`chrome.${name}.${prop} is not available in Kazura Android.`);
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
    getURL: (page) => new URL(String(page), config.root).href,
    getManifest: () => ({ manifest_version: 3, name: 'Kazura', version: config.version }),
    sendMessage: api((...args) => {
      /* (extensionId?, message, options?) — the id form is for messaging
         another extension, of which there are none here. */
      const message = typeof args[0] === 'string' && args.length > 1 ? args[1] : args[0];
      return call('runtime.sendMessage', message);
    }),
    getContexts: api((filter) => call('runtime.getContexts', filter)),
    onMessage,
    onMessageExternal: event(),
    onInstalled: event(),
    onStartup,
  });

  /* ---- what the host calls back into ---- */

  const events = {
    'storage.onChanged': event(),
    'tabs.onRemoved': event(),
    'tabs.onUpdated': event(),
    'windows.onRemoved': event(),
  };

  Object.defineProperty(window, '__kazuraChrome', {
    configurable: true,
    value: {
      /* Chrome delivers a message to every listener in the context; the first
         sendResponse wins. Resolves with the encoded response, or null when
         every listener declined. */
      deliver(messageText, senderText) {
        const message = decode(messageText);
        const sender = decode(senderText);
        return new Promise((resolve) => {
          let done = false;
          let keepOpen = false;
          const sendResponse = (response) => {
            if (done) return;
            done = true;
            resolve(encode(response));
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
            resolve(null);
          }
        });
      },
      event(name, argsText) {
        if (events[name]) events[name].dispatch(...decode(argsText));
      },
    },
  });

  /* ---- alarms: in-page timers, as on the desktop. The background frame
   * lives as long as the Watch tab does, which is all an alarm has to
   * outlast. ---- */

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

  const chrome = new Proxy(
    {
      runtime: namespace('runtime', runtime),
      storage: namespace('storage', {
        local: namespace('storage.local', {
          get: api((keys) => call('storage.get', keys == null ? null : keys)),
          set: api((items) => call('storage.set', items)),
          remove: api((keys) => call('storage.remove', keys)),
          clear: api(() => call('storage.clear')),
        }),
        onChanged: events['storage.onChanged'],
      }),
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
      /* There is no toolbar button; badge and title are accepted and dropped,
         and the popup opens as a sheet over the player. */
      action: namespace('action', {
        setBadgeText: api(() => {}),
        setBadgeBackgroundColor: api(() => {}),
        setTitle: api(() => {}),
        setIcon: api(() => {}),
        openPopup: api(() => call('action.openPopup')),
      }),
      tabs: namespace('tabs', {
        TAB_ID_NONE: -1,
        create: api((props) => call('tabs.create', props || {})),
        get: api((tabId) => call('tabs.get', tabId)),
        query: api((query) => call('tabs.query', query || {})),
        remove: api((tabIds) => call('tabs.remove', tabIds)),
        sendMessage: api((tabId, message) => call('tabs.sendMessage', tabId, message)),
        onRemoved: events['tabs.onRemoved'],
        onUpdated: events['tabs.onUpdated'],
      }),
      windows: namespace('windows', {
        WINDOW_ID_NONE: -1,
        WINDOW_ID_CURRENT: -2,
        create: api((props) => call('windows.create', props || {})),
        get: api((windowId) => call('windows.get', windowId)),
        getAll: api(() => call('windows.getAll')),
        update: api((windowId, info) => call('windows.update', windowId, info || {})),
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

  /* A popup or a page opened as a window closes itself with window.close(),
   * which in an iframe does nothing. Hand it to the host, which closes the
   * frame the way Chrome closes the window. */
  if (config.type === 'popup' || config.type === 'tab') {
    window.close = () => host.closeFrame(window);
  }

  /* Listeners are registered once the page's scripts have run; until then the
   * host holds messages for this frame, as Chrome waits for a service worker
   * to wake. The background frame also gets the browser-startup event. */
  host.attach(window);
  window.addEventListener('load', () => {
    host.ready(window);
    if (config.type === 'background') onStartup.dispatch();
  });
  window.addEventListener('pagehide', () => host.detach(window));
})();
