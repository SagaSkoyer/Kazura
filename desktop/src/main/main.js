'use strict';

/* Kazura Desktop Companion — main process.
 *
 * What it is for: reading a line of text off the screen of something that is
 * not a browser. A game, a visual novel, a video player — anywhere the
 * extension's subtitle surfaces cannot reach because there are no subtitles to
 * reach, only pixels.
 *
 * The whole app is one pipeline, and this file is the only place it is spelled
 * out end to end:
 *
 *   hotkey (or the bar's button)
 *     -> capture.js       freeze every display
 *     -> overlay.js       the Greenshot-style drag, on the frozen frame
 *     -> capture.js       crop the ORIGINAL image to the selection
 *     -> ocr/             Google Lens, or the fallback engine
 *     -> floating-window  push the text into the real Quick Reader
 *                         ("Parse Text"), or into the site's Word Lookup page
 *                         ("Word Lookup") — the one pipeline, two destinations
 *
 * The four stages either side of OCR are all local. Nothing is sent anywhere
 * until there is a crop, and the crop goes to the OCR engine directly — never
 * through kazura.io. See ocr/lens.js for why that matters.
 */

const path = require('path');
const fs = require('fs');
const {
  app,
  clipboard,
  globalShortcut,
  Menu,
  nativeImage,
  shell,
  Tray,
} = require('electron');

const { isUsableRect } = require('../shared/geometry');
const { isValidAccelerator } = require('../shared/settings-schema');
const aligner = require('./aligner');
const { initialIconPath, watchIconTheme } = require('./app-icon');
const { captureDisplays, cropToPng } = require('./capture');
const extensionHost = require('./extension-host');
const { selectRegion } = require('./overlay');
const floatingWindow = require('./floating-window');
const ipc = require('./ipc');
const ocr = require('./ocr');
const pythonEnv = require('./python-env');
const settings = require('./settings');
const updates = require('./updates');

let tray = null;
let capturing = false;

/* ------------------------------------------------------------------ *
 * The capture pipeline
 * ------------------------------------------------------------------ */

function status(kind, text) {
  floatingWindow.sendStatus({ kind, text });
}

/* One frame at 60Hz, twice over. The floating window is hidden immediately
 * before the grab, and `hide()` returns before the compositor has actually
 * dropped it — without this pause the window appears in its own screenshot. */
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 34));
}

function debugSink() {
  if (!settings.get().debugDumpResponses) return undefined;
  const dir = path.join(app.getPath('userData'), 'debug');
  return (name, body) => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.writeFileSync(path.join(dir, `${stamp}-${name}`), body);
    } catch (error) {
      console.error('[debug] could not write dump: %s', error.message);
    }
  };
}

/* What each bar button does with the recognised text. `target` is the
 * floating window's destination (see `floatingWindow.deliverText`). `copy`
 * puts the text on the clipboard whatever `copyToClipboard` says: a looked-up
 * word is usually wanted next somewhere else — a search box, a card, a note. */
const MODES = {
  read: { target: 'quick-reader', busy: 'Reading the selection…', copy: false },
  lookup: { target: 'word-lookup', busy: 'Looking up the selection…', copy: true },
};

async function runCapture(modeName = 'read') {
  const mode = MODES[modeName] || MODES.read;
  /* The hotkey is global and easy to lean on. A second press while a selection
     is open would grab the overlay itself. */
  if (capturing) return;
  capturing = true;

  const current = settings.get();
  const host = floatingWindow.get();
  const hideForCapture = current.hideWindowDuringCapture && host && host.isVisible();

  try {
    if (hideForCapture) {
      floatingWindow.hide();
      await settle();
    }

    const captures = await captureDisplays();
    if (!captures.length) {
      throw new Error('No display could be captured. Check screen-recording permission.');
    }

    const selection = await selectRegion(captures);

    /* The window comes back before OCR runs, not after: the user has finished
       choosing and should see where the answer is going to appear. */
    if (hideForCapture) floatingWindow.show();
    if (!selection) return;
    if (!isUsableRect(selection.rect)) return;

    status('busy', mode.busy);
    const png = cropToPng(selection.capture, selection.rect, selection.viewport);

    const onDebug = debugSink();
    if (onDebug) onDebug('grab.png', png);

    const result = await ocr.recognize(png, {
      engineId: current.ocrEngine,
      fallbackEngineId: current.fallbackEngine,
      ocrLanguage: current.ocrLanguage,
      tempDir: app.getPath('temp'),
      onDebug,
    });

    if (mode.copy || current.copyToClipboard) clipboard.writeText(result.text);

    floatingWindow.show();
    floatingWindow.deliverText(result.text, { autoParse: current.autoParse, target: mode.target });

    status(
      'ok',
      result.fellBackFrom
        ? `Read with ${result.engine} — ${result.fellBackFrom} failed: ${result.fallbackReason}`
        : `Read ${result.lines.length} line${result.lines.length === 1 ? '' : 's'}.`,
    );
  } catch (error) {
    if (hideForCapture) floatingWindow.show();
    console.error('[capture] %s', error.stack || error.message);
    status('error', error.message || 'The capture failed.');
    /* Text that was recognised and then failed to arrive is worse than no
       text, so anything with a message the user can act on says so and stops
       there — no silent retry, no empty Quick Reader. */
  } finally {
    capturing = false;
  }
}

/* ------------------------------------------------------------------ *
 * Hotkeys
 * ------------------------------------------------------------------ */

function registerHotkeys() {
  globalShortcut.unregisterAll();
  const { captureHotkey, lookupHotkey, toggleWindowHotkey } = settings.get();

  const bind = (accelerator, handler, label) => {
    if (!accelerator || !isValidAccelerator(accelerator)) return;
    try {
      /* register() returns false when another program already owns the
         combination — Discord, Steam and OBS all take global hotkeys — and
         that is a normal thing to happen, not an error state. Telling the user
         which one failed is the whole remedy. */
      if (!globalShortcut.register(accelerator, handler)) {
        status('warn', `${label} hotkey ${accelerator} is already taken by another program.`);
      }
    } catch (error) {
      status('warn', `${label} hotkey ${accelerator} could not be registered: ${error.message}`);
    }
  };

  bind(captureHotkey, () => runCapture('read'), 'Parse Text');
  bind(lookupHotkey, () => runCapture('lookup'), 'Word Lookup');
  bind(toggleWindowHotkey, () => floatingWindow.toggle(), 'Show/hide');
}

/* ------------------------------------------------------------------ *
 * Tray
 * ------------------------------------------------------------------ */

function buildTray() {
  const image = nativeImage.createFromPath(initialIconPath());
  tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image);
  tray.setToolTip('Kazura Desktop');
  refreshTrayMenu();
  tray.on('click', () => floatingWindow.toggle());
}

function refreshTrayMenu() {
  if (!tray) return;
  const { captureHotkey, lookupHotkey } = settings.get();
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Parse text', accelerator: captureHotkey || undefined, click: () => runCapture('read') },
      { label: 'Word lookup', accelerator: lookupHotkey || undefined, click: () => runCapture('lookup') },
      { label: 'Show / hide window', click: () => floatingWindow.toggle() },
      { label: 'Open video player', click: () => extensionHost.openPlayer() },
      { label: 'Bulk align subtitles…', click: () => floatingWindow.openAligner() },
      { type: 'separator' },
      { label: 'Settings…', click: () => floatingWindow.openSettings() },
      { label: 'Open Kazura in browser', click: () => shell.openExternal(settings.get().siteUrl) },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]),
  );
}

/* ------------------------------------------------------------------ *
 * Lifecycle
 * ------------------------------------------------------------------ */

/* One instance. A second launch — from the Start menu, from a shortcut — hands
 * its argv to the running copy and surfaces that window instead of opening a
 * second floating reader with a second set of global hotkeys, only one of
 * which would work. */
/* The local video player's scheme (extension-host.js). Chromium reads scheme
 * privileges at startup, so this cannot wait for whenReady. */
extensionHost.registerScheme();

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => floatingWindow.show());

  app.whenReady().then(() => {
    settings.load();
    ipc.register({
      onCapture: (mode) => runCapture(mode),
      /* A settings write can rebind a global hotkey, which has to be
         re-registered and re-labelled in the tray before the next press. */
      onSettingsChanged: () => {
        registerHotkeys();
        refreshTrayMenu();
      },
      onQuit: () => app.quit(),
    });
    /* The aligner's own channels. Registered next to ipc.register rather than
       inside it: these are the aligner view's, not the embedded page's, and
       the page cannot reach them — it can only ask for the view to be shown. */
    aligner.register();
    floatingWindow.create({ icon: initialIconPath() });
    buildTray();
    /* The taskbar and tray wear the white mark on a dark taskbar and the black
       one on a light taskbar, and follow it when the user switches theme. */
    watchIconTheme((image) => {
      const host = floatingWindow.get();
      if (host && !host.isDestroyed()) host.setIcon(image);
      if (tray) tray.setImage(image);
    });
    registerHotkeys();
    updates.start({ send: ipc.sendUpdateState });

    app.on('activate', () => {
      if (!floatingWindow.get()) floatingWindow.create();
      else floatingWindow.show();
    });
  });

  /* The window closing is the app closing. There is a tray icon, but a
     companion that keeps global hotkeys bound after its window is gone is a
     program the user cannot find to quit. */
  app.on('window-all-closed', () => app.quit());

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    pythonEnv.stop();
    /* Bounds are written on a debounce; without this, a quit inside 400ms of
       the last move loses the position. */
    settings.flushNow();
  });
}
