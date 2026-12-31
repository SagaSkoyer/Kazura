'use strict';

/* The Greenshot-style region picker.
 *
 * One overlay window per display, each covering its display exactly and
 * drawing that display's frozen frame. The first window to answer wins and the
 * rest are torn down, so a selection is whichever screen the user dragged on.
 *
 * ONE WINDOW PER DISPLAY, not one window over the whole virtual desktop, and
 * that is deliberate: a single window spanning two monitors renders at one
 * scale factor, so on a mixed-DPI setup the frozen frame lands at the wrong
 * size on the second monitor and every selection there is off by that ratio.
 * The cost is that a selection cannot span two displays. For reading a line of
 * dialogue out of a game that is not a real limitation.
 */

const path = require('path');
const { BrowserWindow, globalShortcut, screen } = require('electron');

const { previewDataUrl } = require('./capture');

const PRELOAD = path.join(__dirname, 'preload', 'overlay.js');
const PAGE = path.join(__dirname, '..', 'renderer', 'overlay.html');

function createOverlayWindow(capture, index) {
  const { bounds } = capture.display;
  const window = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    show: false,
    frame: false,
    transparent: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    /* An opaque black ground rather than a transparent window: the frozen
       frame is painted edge to edge anyway, and a transparent always-on-top
       window flickers through whatever is behind it while the image decodes. */
    backgroundColor: '#000000',
    hasShadow: false,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      additionalArguments: [`--overlay-index=${index}`],
    },
  });

  /* 'screen-saver' is the level that gets above a borderless-fullscreen game.
     Plain alwaysOnTop is not enough. */
  window.setAlwaysOnTop(true, 'screen-saver');
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  return window;
}

/**
 * Open the picker and resolve with the chosen region.
 *
 * @param {Array} captures from captureDisplays()
 * @returns {Promise<{ capture: object, rect: object, viewport: object }|null>}
 *   null when cancelled. `viewport` is the overlay window's own measured CSS
 *   size, which capture.js needs to scale the rect — see cropToPng.
 */
function selectRegion(captures) {
  if (!captures.length) return Promise.resolve(null);

  /* The display the pointer is on is the one that takes focus. */
  const pointerDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const focusIndex = Math.max(0, captures.findIndex(({ display }) => display.id === pointerDisplay.id));

  return new Promise((resolve) => {
    const windows = [];
    let settled = false;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      globalShortcut.unregister('Escape');
      for (const window of windows) {
        if (!window.isDestroyed()) window.destroy();
      }
      resolve(value);
    };

    /* Escape must cancel whichever window has the keyboard, ours or not: these
       windows cover every screen, and losing focus does not close them. */
    globalShortcut.register('Escape', () => finish(null));

    captures.forEach((capture, index) => {
      const window = createOverlayWindow(capture, index);
      windows.push(window);

      window.webContents.once('did-finish-load', () => {
        window.webContents.send('overlay:init', {
          preview: previewDataUrl(capture),
          width: capture.display.size.width,
          height: capture.display.size.height,
        });
        /* The others are shown without activating, so they do not take the
           focus from the one that has it. */
        if (index === focusIndex) {
          window.show();
          window.focus();
        } else {
          window.showInactive();
        }
      });

      window.webContents.ipc.on('overlay:select', (_event, payload) =>
        finish({ capture, rect: payload.rect, viewport: payload.viewport }));
      window.webContents.ipc.on('overlay:cancel', () => finish(null));

      /* A window that dies without answering must not hang the promise. */
      window.on('closed', () => {
        if (windows.every((other) => other.isDestroyed())) finish(null);
      });

      window.loadFile(PAGE);
    });
  });
}

module.exports = { selectRegion };
