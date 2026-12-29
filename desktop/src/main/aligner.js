'use strict';

/* Bulk Align Subtitles — the window, and the Python run behind it.
 *
 * The sidebar's second Video row. A folder of videos and a folder of subtitles
 * go in; each video comes out with its own subtitle identified, retimed by up
 * to three engines and muxed back in. The work itself is
 * `desktop/python/align_subs.py`; this file is the window around it and the
 * only thing that talks to it.
 *
 * WHY THIS IS A WINDOW OF OURS AND NOT A PAGE ON THE SITE.
 *
 * Every other thing the companion adds to the UI, the site draws — the sidebar
 * rows, the Settings group — and `CLAUDE.md` is firm that the renderer holds
 * the window's own controls and the region picker and nothing else. This is
 * the case that genuinely does not fit: the aligner is three folder paths, a
 * long-running local process and a few gigabytes of file I/O, and the site is
 * REMOTE CONTENT. Drawing it there would mean widening the page bridge — which
 * today carries a capture mode and a settings patch, both re-checked against a
 * fixed list — into one that accepts arbitrary filesystem paths and starts
 * processes with them. That is not a reading surface being reimplemented; it
 * is a file tool that has no business behind a remote origin. So the sidebar
 * row is a message whose whole payload is its own type, exactly like Watch
 * Video, and the window it opens is local, with a preload that exposes a
 * named API and no `ipcRenderer`.
 *
 * The run is a child process rather than work in this process on purpose: a
 * batch is tens of minutes of ffmpeg and speech recognition, and the main
 * process is also drawing the Quick Reader's window and holding the global
 * hotkeys. Killing a child is also the only honest Cancel — there is no way to
 * interrupt a faster-whisper decode from outside it.
 */

const { spawn } = require('child_process');
const path = require('path');
const { BrowserWindow, dialog, ipcMain, shell } = require('electron');

const pythonEnv = require('./python-env');
const settings = require('./settings');

const PRELOAD = path.join(__dirname, 'preload', 'aligner.js');
const PAGE = path.join(__dirname, '..', 'renderer', 'aligner.html');
const ICON = path.join(__dirname, '..', 'assets', 'app.ico');
/* `--bg` in site-schemes.css — the site's Monochrome ground, which is what
 * aligner.html paints with (it is a page of app chrome, not a strip of
 * utility; see that file's header). Set so the window does not flash white
 * before it paints, and not the warm `#201C18` of tokens.css, which would
 * flash brown instead. */
const BACKGROUND = '#101010'; // --ui-bg-primary, extension/ui-tokens.css

let win = null;
let child = null;

/* ------------------------------------------------------------------ *
 * The window
 * ------------------------------------------------------------------ */

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/** The sidebar's "Bulk Align Subtitles" and the tray item: one window of it. */
function open() {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.focus();
    return win;
  }

  win = new BrowserWindow({
    width: 920,
    height: 760,
    minWidth: 680,
    minHeight: 560,
    useContentSize: true,
    autoHideMenuBar: true,
    backgroundColor: BACKGROUND,
    icon: ICON,
    title: 'Bulk Align Subtitles',
    show: false,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once('ready-to-show', () => win.show());
  /* A run outlives its window only if we let it, and a muxing ffmpeg with
     nowhere to report is a few hundred megabytes written into a folder the
     user has stopped watching. */
  win.on('closed', () => {
    cancel();
    win = null;
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.loadFile(PAGE);
  return win;
}

/* ------------------------------------------------------------------ *
 * The Python child
 * ------------------------------------------------------------------ */

/* Killing the child is not enough on Windows. Python has an ffmpeg (or an
 * alass, which has its own ffmpeg) of its own open, and those are
 * grandchildren: terminating only the parent leaves a decode running against
 * the user's video for another ten minutes with nothing listening to it.
 * `taskkill /T` is what takes the tree. */
function killTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true });
  } else {
    proc.kill('SIGTERM');
  }
}

function cancel() {
  if (!child) return false;
  const proc = child;
  child = null;
  killTree(proc);
  return true;
}

/**
 * Run align_subs.py in one of its two modes and deliver its events.
 *
 * The script's stdout is newline-delimited JSON and nothing else (see its
 * header), so this is a line splitter and a `JSON.parse`. A line that does not
 * parse is logged rather than thrown: the one thing that must not happen is a
 * batch dying twenty minutes in because a library wrote a banner.
 */
function runPython(mode, job, { onEvent }) {
  return new Promise((resolve) => {
    const { python, script } = job._env;
    const proc = spawn(python, ['-u', script, mode], {
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
        /* The script is run by absolute path out of a directory that also
           holds nothing else, but an empty PYTHONPATH is the cheap guarantee
           that nothing on the user's machine shadows an import. */
        PYTHONPATH: '',
      },
    });
    if (mode === 'run') child = proc;

    const payload = { ...job };
    delete payload._env;
    proc.stdin.write(JSON.stringify(payload));
    proc.stdin.end();

    let tail = '';
    proc.stdout.on('data', (chunk) => {
      tail += chunk.toString('utf8');
      const lines = tail.split('\n');
      tail = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          onEvent(JSON.parse(line));
        } catch {
          onEvent({ event: 'log', level: 'info', message: line.trim() });
        }
      }
    });
    /* stderr is the script's own diagnostics plus whatever ffmpeg and the
       engines say. It is not the protocol, so it goes to the log pane. */
    proc.stderr.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (line.trim()) onEvent({ event: 'log', level: 'debug', message: line.trim() });
      }
    });

    proc.on('error', (error) => {
      if (child === proc) child = null;
      onEvent({ event: 'fatal', message: error.message });
      resolve({ code: -1 });
    });
    proc.on('close', (code) => {
      const cancelled = child !== proc;
      if (child === proc) child = null;
      resolve({ code, cancelled });
    });
  });
}

/** Everything the script needs that only the main process can work out. */
async function prepare(report) {
  const env = await pythonEnv.ensure(report);
  return env;
}

/* Long enough for the page's own first downloads (the analyzer, the
 * dictionaries) to get going ahead of ~400 MB of wheels. */
const WARM_DELAY_MS = 20000;
let warmed = false;

/**
 * Start the one-time install in the background. The page asks on every load
 * with a signed-in user; it runs once per launch.
 *
 * A failure is only logged. Most users have not asked for the aligner yet, and
 * opening it tries again and says what went wrong. Windows only, because alass
 * is a Windows build and the install cannot finish anywhere else.
 */
function warm() {
  if (warmed || process.platform !== 'win32') return;
  warmed = true;
  setTimeout(() => {
    if (!pythonEnv.installNeeded()) return;
    pythonEnv.ensure().catch((error) => {
      console.warn('[aligner] background install did not finish: %s', error.message);
    });
  }, WARM_DELAY_MS);
}

/* ------------------------------------------------------------------ *
 * IPC — the renderer's whole vocabulary
 * ------------------------------------------------------------------ */

function register() {
  /* A folder, chosen by the user in the OS picker. The renderer never sends a
     path it made up: every path in a job came back from here. */
  ipcMain.handle('aligner:pick-folder', async (_event, { title, defaultPath } = {}) => {
    const result = await dialog.showOpenDialog(win || undefined, {
      title: title || 'Choose a folder',
      defaultPath: defaultPath || undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? null : result.filePaths[0];
  });

  /* Does the one-time install still have to happen? Asked as the window
     paints, so the Install panel is up before the user presses anything. */
  ipcMain.handle('aligner:status', () => ({
    installNeeded: pythonEnv.installNeeded(),
    subLang: settings.get().ocrLanguage || 'ja',
  }));

  ipcMain.handle('aligner:install', async () => {
    try {
      await prepare((progress) => send('aligner:install-progress', progress));
      return { ok: true };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  });

  /* The first video's audio tracks, for the track dropdown. Runs the install
     first if it has not happened — picking a track is the first thing the user
     does, so it is also the natural moment to pay for the toolchain. */
  ipcMain.handle('aligner:probe', async (_event, job) => {
    try {
      const env = await prepare((progress) => send('aligner:install-progress', progress));
      let answer = null;
      await runPython('probe', { ...job, tools: env.tools, _env: env }, {
        onEvent: (message) => {
          if (message.event === 'probe') answer = message;
          else send('aligner:event', message);
        },
      });
      return answer || { tracks: [], videos: 0 };
    } catch (error) {
      return { tracks: [], videos: 0, error: error.message };
    }
  });

  ipcMain.handle('aligner:start', async (_event, job) => {
    if (child) return { ok: false, message: 'A run is already in progress.' };
    try {
      const env = await prepare((progress) => send('aligner:install-progress', progress));
      send('aligner:event', { event: 'started' });
      const { code, cancelled } = await runPython(
        'run',
        { ...job, tools: env.tools, modelDir: env.modelDir, _env: env },
        { onEvent: (message) => send('aligner:event', message) },
      );
      send('aligner:event', { event: 'finished', code, cancelled: Boolean(cancelled) });
      return { ok: true };
    } catch (error) {
      send('aligner:event', { event: 'fatal', message: error.message });
      send('aligner:event', { event: 'finished', code: -1, cancelled: false });
      return { ok: false, message: error.message };
    }
  });

  ipcMain.handle('aligner:cancel', () => cancel());

  /* "Open output folder". `openPath` on a directory is Explorer; a file would
     launch whatever is registered for it, which is why only folders get here. */
  ipcMain.handle('aligner:reveal', async (_event, target) => {
    if (typeof target !== 'string' || !target) return false;
    await shell.openPath(target);
    return true;
  });
}

module.exports = { open, register, cancel, warm };
