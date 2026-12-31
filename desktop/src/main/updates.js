'use strict';

/* "A new version is available."
 *
 * electron-updater does the work: it reads `latest.yml` from the URL under
 * `build.publish` in package.json, compares versions, downloads the installer,
 * checks its sha512 and runs it. This file is the state machine the pop-up
 * draws from (`client/src/components/app-update-prompt.tsx`), and what it says
 * is the whole of what the page is told.
 *
 * Only a higher MAJOR version is offered (`offersUpdate`). A release that raises
 * the minor number reaches people from the site's Downloads page alone. The
 * comparison is made here rather than when releasing, so somebody still on 1.x
 * is offered 2.3 even though 2.3 itself was a minor release.
 *
 * Nothing is downloaded until the user presses Update, and nothing restarts
 * until they press Restart. The page's two messages carry nothing but their
 * type: which file is fetched, and from where, is decided here.
 *
 * The portable .exe cannot replace itself — it runs from a temp folder it
 * unpacked into — so there "Update" opens the download in the browser.
 *
 * Android's half is `Updates.kt`, answering with the same states.
 */

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

const major = (version) => Number.parseInt(version, 10);

/** Whether `next` is worth interrupting somebody on `current` for. */
const offersUpdate = (current, next) => major(next) > major(current);

/**
 * Electron-free, so `test/updates.test.js` can drive it.
 *
 * @param updater electron-updater's autoUpdater, or anything shaped like it
 * @param current this build's own version
 * @param send    called with each new state
 * @param openDownload called with a version, when this build is portable
 */
function createUpdates({ updater, current, send, portable = false, openDownload = () => {} }) {
  let state = { status: 'none' };
  let checking = null;

  function set(next) {
    state = next;
    send(state);
  }

  updater.autoDownload = false;
  /* "Later" after a finished download means the next quit, not never. */
  updater.autoInstallOnAppQuit = true;

  updater.on('download-progress', ({ percent }) => {
    if (state.status !== 'downloading') return;
    /* Whole percents only: the raw event fires many times a second. */
    const progress = Math.floor(percent) / 100;
    if (progress !== state.progress) set({ ...state, progress });
  });
  updater.on('update-downloaded', () => set({ status: 'ready', version: state.version, action: 'restart' }));
  /* Every failure also rejects the call that caused it, which is where it is
     handled. An unheard 'error' event would throw. */
  updater.on('error', () => {});

  async function check() {
    /* A download in flight or waiting is a better answer than a new check. */
    if (checking || state.status === 'downloading' || state.status === 'ready') return;
    checking = updater.checkForUpdates();
    try {
      const result = await checking;
      const version = result && result.updateInfo && result.updateInfo.version;
      if (result && result.isUpdateAvailable && version && offersUpdate(current, version)) {
        set({ status: 'available', version, action: portable ? 'download' : 'install' });
      } else {
        set({ status: 'none' });
      }
    } catch (error) {
      /* Offline, or nothing published yet. Not worth telling a reader about. */
      console.warn('[updates] check failed: %s', error.message);
    } finally {
      checking = null;
    }
  }

  async function install() {
    if (state.status === 'ready') {
      /* Silent, and relaunch: the choices the installer asks about were made
         the first time and are kept. */
      updater.quitAndInstall(true, true);
      return;
    }
    if (state.status !== 'available' && state.status !== 'error') return;
    const { version } = state;
    if (portable) {
      openDownload(version);
      return;
    }
    set({ status: 'downloading', version, progress: 0 });
    try {
      await updater.downloadUpdate();
    } catch (error) {
      console.error('[updates] download failed: %s', error.message);
      set({ status: 'error', version, action: 'install', error: 'download-failed' });
    }
  }

  return { check, install, state: () => state };
}

let live = null;

/** Start checking, in a packaged build. A checkout has no version to compare. */
function start({ send }) {
  const { app, shell } = require('electron');
  if (!app.isPackaged || live) return;
  const { autoUpdater } = require('electron-updater');
  const { url } = require('../../package.json').updateFeed;
  live = createUpdates({
    updater: autoUpdater,
    current: app.getVersion(),
    send,
    portable: Boolean(process.env.PORTABLE_EXECUTABLE_FILE),
    openDownload: (version) => shell.openExternal(`${url}/Kazura-Desktop-${version}-Portable.exe`),
  });
  void live.check();
  setInterval(() => void live.check(), CHECK_EVERY_MS).unref();
}

/** The page asked. Answered at once with what is known. */
function report(send) {
  send(live ? live.state() : { status: 'none' });
}

function install() {
  if (live) void live.install();
}

module.exports = { createUpdates, start, report, install };
