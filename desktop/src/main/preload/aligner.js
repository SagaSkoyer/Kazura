'use strict';

/* Preload for the Bulk Align Subtitles view.
 *
 * Local content, so it gets a real API — but a named one, the same rule the
 * title bar follows (`preload/shell.js`). The page can ask for the
 * handful of things the view does and nothing else: it cannot read a
 * directory, spawn anything, or name a path. `pickFolder` takes which folder is
 * wanted and opens the OS picker; the paths live in the main process, and a job
 * carries none.
 */

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, handler) {
  const listener = (_event, payload) => handler(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('aligner', {
  /* The site's colour scheme, when the user changes it. */
  onScheme: (handler) => subscribe('pane:scheme', handler),
  /* The language being studied, when that changes. */
  onLanguage: (handler) => subscribe('aligner:language', handler),

  /* Setup */
  status: () => ipcRenderer.invoke('aligner:status'),
  install: () => ipcRenderer.invoke('aligner:install'),
  onInstallProgress: (handler) => subscribe('aligner:install-progress', handler),

  /* Choosing */
  pickFolder: (which) => ipcRenderer.invoke('aligner:pick-folder', which),
  probe: () => ipcRenderer.invoke('aligner:probe'),
  setOptions: (patch) => ipcRenderer.send('aligner:set-options', patch),

  /* Running. Every event the Python worker emits arrives on one channel; the
     renderer switches on `event`. */
  start: (job) => ipcRenderer.invoke('aligner:start', job),
  cancel: () => ipcRenderer.invoke('aligner:cancel'),
  onEvent: (handler) => subscribe('aligner:event', handler),

  /* After */
  reveal: () => ipcRenderer.invoke('aligner:reveal'),
});
