'use strict';

/* Preload for the window's title bar — the one view of our own beside the
 * site.
 *
 * Local content, so it gets a real API, but still a named one: it can ask for
 * the handful of things the window does and nothing else.
 */

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, handler) {
  const listener = (_event, payload) => handler(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('kazura', {
  /* Actions */
  minimize: () => ipcRenderer.send('shell:minimize'),
  toggleMaximize: () => ipcRenderer.send('shell:toggle-maximize'),
  close: () => ipcRenderer.send('shell:close'),
  setAlwaysOnTop: (value) => ipcRenderer.send('shell:set-always-on-top', Boolean(value)),
  reloadSite: () => ipcRenderer.send('shell:reload-site'),
  /* The strip spans the window's width; its height is the icons' own, and
     only the renderer can measure that. */
  reportHeight: (height) => ipcRenderer.send('shell:height', Math.ceil(height)),
  /* Dragging the strip. The main process follows the cursor between the two. */
  dragStart: () => ipcRenderer.send('shell:drag-start'),
  dragEnd: () => ipcRenderer.send('shell:drag-end'),

  /* State */
  getState: () => ipcRenderer.invoke('shell:get-state'),
  onState: (handler) => subscribe('shell:state', handler),
  onStatus: (handler) => subscribe('shell:status', handler),
});
