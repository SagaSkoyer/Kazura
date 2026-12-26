'use strict';

/* The browse view's preload — the browsed site's, not ours.
 *
 * It does exactly three things: it gives the shared region selector a way to
 * reach the main process, it gives the main process its two ways to steer it
 * (arming a selection, and saying a divider drag is live), and it runs it. It
 * exposes NOTHING to the page: no `contextBridge`, no `ipcRenderer`, not even
 * the post function, because everything here lives in the preload's own
 * isolated world. The page cannot see it, call it, or ask it for anything —
 * including `__kazuraOcrArm` and `__kazuraOcrDivider`, which the
 * selector installs on this world's `window` and which therefore reach no
 * further than this file.
 *
 * The selector works from an isolated world because isolated worlds share the
 * DOM and the event path with the page — which is the whole basis of a Chrome
 * content script, and why a capture-phase listener here can `preventDefault()`
 * and `stopPropagation()` a drag before the page's own handlers see it, while
 * leaving a plain click alone.
 *
 * It is not sandboxed, so that it can `require` the shared script rather than
 * carry a copy of it. That is the same file the Android app injects
 * (`OcrReaderHost.kt`), and the reason it is shared: a gesture taken on one
 * platform and not the other is drift nothing would catch.
 */

const { ipcRenderer } = require('electron');

/* The selector's one channel out. It takes a JSON string and returns nothing. */
window.__kazuraOcrPost = function (json) {
  try {
    ipcRenderer.send('kazura:ocr-browse-event', json);
  } catch {
    /* The window went away mid-gesture. */
  }
};

require('../../shared/ocr-select.js');

/* ...and the two calls in. Registered after the selector, which is what
   installs the functions; a message that arrives before the document has one
   is simply dropped, and the host re-sends on the next press. */
ipcRenderer.on('kazura:ocr-arm', (_event, on) => {
  if (typeof window.__kazuraOcrArm === 'function') window.__kazuraOcrArm(on === true);
});

/* The reader is dragging the divider in the pane below, and the pointer may
   cross this one on the way up. See the selector's own note: this half is
   dormant whenever the pointer's events keep reaching the pane that was
   pressed, and it carries no state. */
ipcRenderer.on('kazura:ocr-divider', (_event, on) => {
  if (typeof window.__kazuraOcrDivider === 'function') window.__kazuraOcrDivider(on === true);
});
