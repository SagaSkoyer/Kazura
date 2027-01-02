'use strict';

/* Every IPC channel the app answers, in one place.
 *
 * Split out of main.js so the integration test registers the REAL handlers
 * rather than a copy of them — a bridge that works in the test and not in the
 * app, because the test wired up its own version, is worse than no test. The
 * two things that are genuinely main.js's (running a capture, re-binding the
 * hotkeys after a settings change) come in as callbacks.
 */

const { app, dialog, ipcMain } = require('electron');

const { HOST_MESSAGES, PAGE_MESSAGES } = require('../shared/messages');
const { isValidAccelerator } = require('../shared/settings-schema');
const aligner = require('./aligner');
const extensionHost = require('./extension-host');
const floatingWindow = require('./floating-window');
const ocr = require('./ocr');
const lensRelay = require('./ocr/lens-relay');
const comicFiles = require('./comic-files');
const settings = require('./settings');
const ocrReader = require('./ocr-reader');
const updates = require('./updates');

/* The settings the site's Settings page may change, and what each must be. A
 * hand-edited settings.json is normalized on load, but a bad value there falls
 * back to the DEFAULT — so anything that fails here is dropped instead, and the
 * stored value stands. `siteUrl`, `debugDumpResponses`, `alwaysOnTop` (the
 * bar's pin) and the window's bounds are not on the list: the page is remote
 * content and has no business with them. */
const isEngine = (value) => ocr.listEngines().some((engine) => engine.id === value);
const PAGE_WRITABLE = {
  captureHotkey: (value) => value === '' || isValidAccelerator(value),
  lookupHotkey: (value) => value === '' || isValidAccelerator(value),
  toggleWindowHotkey: (value) => value === '' || isValidAccelerator(value),
  hideWindowDuringCapture: (value) => typeof value === 'boolean',
  ocrEngine: (value) => typeof value === 'string' && isEngine(value),
  fallbackEngine: (value) => value === null || (typeof value === 'string' && isEngine(value)),
  ocrLanguage: (value) => typeof value === 'string' && value.length <= 16,
  autoParse: (value) => typeof value === 'boolean',
  copyToClipboard: (value) => typeof value === 'boolean',
  opacity: (value) => typeof value === 'number' && Number.isFinite(value),
  /* Where the OCR Reader's browse view opens. On the list although `siteUrl`
     is not, and the difference is what each one points AT: `siteUrl` is the
     trusted view, the one carrying the site bridge, while this is a
     third-party page in a view with no bridge on it that is treated as hostile
     either way. The page can therefore choose which site to read and nothing
     else. */
  browseUrl: (value) => {
    if (typeof value !== 'string' || value.length > 2048) return false;
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  },
};

function pagePatch(patch) {
  if (!patch || typeof patch !== 'object') return {};
  return Object.fromEntries(
    Object.entries(patch).filter(([key, value]) => Object.hasOwn(PAGE_WRITABLE, key) && PAGE_WRITABLE[key](value)),
  );
}

/* The Comics library's file requests. Each answers with COMIC_RESULT and the
   request's id; an error is one of comic-files.js's fixed codes, never an
   exception's text. */
async function answerComicRequest(message) {
  const { id } = message;
  const reply = (payload) => floatingWindow.sendToPage(HOST_MESSAGES.COMIC_RESULT, { id, ...payload });
  try {
    if (message.type === PAGE_MESSAGES.COMIC_PICK) {
      const files = await comicFiles.pick({
        mode: message.mode === 'folder' ? 'folder' : 'files',
        showOpenDialog: (options) => dialog.showOpenDialog(floatingWindow.get(), options),
      });
      reply({ ok: true, files });
    } else if (message.type === PAGE_MESSAGES.COMIC_READ) {
      reply({ ok: true, body: await comicFiles.read(message.token, message.start, message.end) });
    } else if (message.type === PAGE_MESSAGES.COMIC_STAT) {
      reply({ ok: true, ...(await comicFiles.stat(message.token)) });
    }
  } catch (error) {
    reply({ ok: false, error: error instanceof comicFiles.ComicFileError ? error.code : 'failed' });
  }
}

const sendUpdateState = (state) => floatingWindow.sendToPage(HOST_MESSAGES.UPDATE_STATE, state);

function register({ onCapture = () => {}, onSettingsChanged = () => {}, onQuit = () => {} } = {}) {
  comicFiles.init(require('path').join(app.getPath('userData'), 'comics'));

  /* ---- The window's title bar ---- */
  ipcMain.on('shell:minimize', () => {
    const host = floatingWindow.get();
    if (host && !host.isDestroyed()) host.minimize();
  });
  ipcMain.on('shell:toggle-maximize', () => floatingWindow.toggleMaximize());
  ipcMain.on('shell:close', () => onQuit());
  ipcMain.on('shell:set-always-on-top', (_event, value) => settings.update({ alwaysOnTop: value }));
  ipcMain.on('shell:reload-site', () => floatingWindow.reloadSite());
  ipcMain.on('shell:height', (_event, height) => floatingWindow.setControlsHeight(height));
  ipcMain.on('shell:drag-start', () => floatingWindow.startDrag());
  ipcMain.on('shell:drag-end', () => floatingWindow.endDrag());
  ipcMain.handle('shell:get-state', () => floatingWindow.state());
  /* The site's colour scheme, read off <html> by the site preload. */
  ipcMain.on('kazura:scheme', (_event, scheme) => floatingWindow.setScheme(scheme));
  /* How wide its sidebar is, for the bar's two colours. */
  ipcMain.on('kazura:sidebar-width', (_event, width) => floatingWindow.setSidebarWidth(width));

  /* ---- The embedded page ----
   *
   * The page is remote content. What it can send is a TYPE, plus the two
   * payloads the site preload lets through (a capture mode, a settings patch),
   * and both are re-checked here. It can ask for what its own buttons do —
   * open the player, start a capture (which only opens the region picker; the
   * user still drags), change the settings above — and nothing else: no file
   * system, no siteUrl, nothing it could not do by pressing the app's own
   * controls. */
  /* The browse view's region selections, straight from its preload.
     Registered here with everything else so the integration test exercises
     the real channel. */
  ocrReader.install();

  ipcMain.on('kazura:page-message', (_event, message) => {
    if (!message) return;
    if (message.type === PAGE_MESSAGES.READY || message.type === PAGE_MESSAGES.LOOKUP_READY) {
      floatingWindow.onPageReady();
    }
    /* The sidebar's "Watch Video". */
    if (message.type === PAGE_MESSAGES.OPEN_PLAYER) extensionHost.openPlayer();
    /* The /align-subtitles page. Showing, placing and hiding the aligner's
       view is all the page can ask for: its folders are chosen in the OS
       picker, in that view, and nothing about them comes from here. */
    if (message.type === PAGE_MESSAGES.OPEN_ALIGNER) aligner.open(message.left, message.language);
    if (message.type === PAGE_MESSAGES.CLOSE_ALIGNER) floatingWindow.hidePane();
    if (message.type === PAGE_MESSAGES.ALIGNER_OVERLAY) floatingWindow.setPaneOverlay(message.on === true);
    /* Someone is signed in: get its one-time install going in the background. */
    if (message.type === PAGE_MESSAGES.WARM_ALIGNER) aligner.warm();
    /* The sidebar's Parse Text / Word Lookup. Anything but 'lookup' is a read,
       so the page cannot invent a third mode. */
    if (message.type === PAGE_MESSAGES.CAPTURE) onCapture(message.mode === 'lookup' ? 'lookup' : 'read');
    /* The Settings page's "Desktop app" group. */
    if (message.type === PAGE_MESSAGES.STATE_REQUEST) floatingWindow.sendPageState();
    if (message.type === PAGE_MESSAGES.SETTINGS_WRITE) {
      const patch = pagePatch(message.patch);
      if (Object.keys(patch).length) onSettingsChanged(settings.update(patch));
      /* Answered either way, so a refused value snaps back on the page. */
      floatingWindow.sendPageState();
    }
    /* The Comics page's Lens request. Posted to the one Lens endpoint and
       answered with the bytes, or with a fixed error code — never with an
       exception's text. See ocr/lens-relay.js. */
    if (message.type === PAGE_MESSAGES.LENS_REQUEST && typeof message.id === 'string') {
      const { id } = message;
      lensRelay.relay(message.body).then(
        (body) => floatingWindow.sendToPage(HOST_MESSAGES.LENS_RESULT, { id, ok: true, body }),
        (error) => floatingWindow.sendToPage(HOST_MESSAGES.LENS_RESULT, {
          id,
          ok: false,
          error: error instanceof lensRelay.RelayError ? error.code : 'failed',
        }),
      );
    }
    /* The OCR Reader. `OCR_READER_MODE` opens or closes the browse view at
       the stored `browseUrl`; the other three are its chrome row — where the
       divider sits, where the browse view goes, and whether a region drag is
       armed. The address a NAV carries is re-checked in `ocr-reader.js`
       exactly as `browseUrl` is above. */
    if (message.type === PAGE_MESSAGES.OCR_READER_MODE) ocrReader.setMode(message.on === true);
    if (message.type === PAGE_MESSAGES.OCR_READER_SPLIT) ocrReader.setSplit(message);
    if (message.type === PAGE_MESSAGES.OCR_READER_NAV) ocrReader.navigate(message);
    if (message.type === PAGE_MESSAGES.OCR_READER_SELECT) ocrReader.setSelect(message.on === true);
    /* The "Local" OCR Option: recognise a grab on this machine instead of at
       Lens. The answer is the neutral shape `comic-ocr.ts` assembles a page
       from — this is the one place the host returns text rather than relaying
       bytes, because the engine is native and there is nothing for the page to
       parse. See the note in shared/messages.js. */
    if (message.type === PAGE_MESSAGES.OCR_REQUEST && typeof message.id === 'string') {
      const { id } = message;
      ocr.recognizeCells(message.body, { language: message.language }).then(
        (blocks) => floatingWindow.sendToPage(HOST_MESSAGES.OCR_RESULT, { id, ok: true, blocks }),
        (error) => floatingWindow.sendToPage(HOST_MESSAGES.OCR_RESULT, {
          id,
          ok: false,
          error: typeof error?.code === 'string' ? error.code : 'ocr-failed',
        }),
      );
    }
    /* The update pop-up: what there is, and its one button. Between them, the
       Downloads page's "Check for updates". */
    if (message.type === PAGE_MESSAGES.UPDATE_CHECK) updates.report(sendUpdateState);
    if (message.type === PAGE_MESSAGES.UPDATE_CHECK_NOW) updates.checkNow(sendUpdateState);
    if (message.type === PAGE_MESSAGES.UPDATE_INSTALL) updates.install();
    /* The Comics library: the OS picker, and reads of what was picked. */
    if (message.type === PAGE_MESSAGES.COMIC_FORGET) comicFiles.forget(message.token);
    else if (
      [PAGE_MESSAGES.COMIC_PICK, PAGE_MESSAGES.COMIC_READ, PAGE_MESSAGES.COMIC_STAT].includes(message.type) &&
      typeof message.id === 'string'
    ) {
      void answerComicRequest(message);
    }
    /* The preload could not get the text into the reader. Only its TYPE is
       trusted; the reason is a fixed string the preload chose, never page
       content. */
    if (message.type === 'delivery-failed') {
      floatingWindow.sendStatus({
        kind: 'error',
        text: typeof message.reason === 'string' && message.reason.length < 200
          ? message.reason
          : 'The captured text could not be delivered to the page.',
      });
    }
  });
}

module.exports = { register, sendUpdateState };
