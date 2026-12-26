'use strict';

/* Preload for the region-picker overlay.
 *
 * The overlay is local content, but it is still given the narrowest bridge
 * that does the job: receive one frozen frame, answer with one rect or a
 * cancel. No `ipcRenderer` reaches the page.
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kazuraOverlay', {
  /** Called once with the frozen frame and the display's size in CSS pixels. */
  onInit(handler) {
    ipcRenderer.on('overlay:init', (_event, payload) => handler(payload));
  },
  /** A finished drag: `{ rect, viewport }`, both in this window's CSS pixels. */
  select(selection) {
    ipcRenderer.send('overlay:select', selection);
  },
  cancel() {
    ipcRenderer.send('overlay:cancel');
  },
});
