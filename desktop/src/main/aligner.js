'use strict';

/* Bulk Align Subtitles — the view, and the Python run behind it.
 *
 * A folder of videos and a folder of subtitles go in; each video comes out
 * with its own subtitle identified, retimed by up to three engines and muxed
 * back in. The work itself is `desktop/python/align_subs.py`; this file is the
 * view around it and the only thing that talks to it.
 *
 * WHY THIS IS A VIEW OF OURS AND NOT A PAGE ON THE SITE.
 *
 * It looks like one: the sidebar row is a route (`/align-subtitles`), and this
 * is drawn in that route's main pane, in the same window. But every other
 * thing the companion adds to the UI the site draws itself, and this is the
 * case that does not fit. The aligner is three folder paths, a long-running
 * local process and a few gigabytes of file I/O, and the site is REMOTE
 * CONTENT. Drawing it there would mean widening the page bridge into one that
 * accepts arbitrary filesystem paths and starts processes with them. So the
 * page only says where its empty pane starts, and what fills the pane is local,
 * with a preload that exposes a named API and no `ipcRenderer`.
 *
 * The run is a child process rather than work in this process on purpose: a
 * batch is tens of minutes of ffmpeg and speech recognition, and the main
 * process is also drawing the Quick Reader's window and holding the global
 * hotkeys. Killing a child is also the only honest Cancel — there is no way to
 * interrupt a faster-whisper decode from outside it.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebContentsView, dialog, ipcMain, shell } = require('electron');

const floatingWindow = require('./floating-window');
const pythonEnv = require('./python-env');
const settings = require('./settings');

const PRELOAD = path.join(__dirname, 'preload', 'aligner.js');
const PAGE = path.join(__dirname, '..', 'renderer', 'aligner.html');
/* `--ui-bg-primary` in each of the site's schemes, so the pane does not flash
 * white before it paints. */
const BACKGROUND = { mono: '#101010', contrast: '#FFFFFF' };

let view = null;
let child = null;

/* ------------------------------------------------------------------ *
 * The view
 * ------------------------------------------------------------------ */

function send(channel, payload) {
  if (view && !view.webContents.isDestroyed()) view.webContents.send(channel, payload);
}

/**
 * Show the aligner in the site's main pane, which starts at `left` (a fraction
 * of the site's viewport). Sent again when that moves, so this must be cheap
 * and must not reload anything.
 *
 * There is one view, kept for the life of the window: leaving the page hides it
 * (`floatingWindow.hidePane`) and a run carries on, so coming back finds the
 * folders, the progress and the results as they were.
 */
function open(left) {
  const host = floatingWindow.get();
  if (!host || host.isDestroyed()) return null;
  if (!view) {
    const { scheme } = floatingWindow.state();
    view = new WebContentsView({
      webPreferences: {
        preload: PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    view.setBackgroundColor(BACKGROUND[scheme]);
    view.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    /* It is one page. A file dropped on it would otherwise replace it, and
       there is no way back short of restarting the app. */
    view.webContents.on('will-navigate', (event) => event.preventDefault());
    /* A muxing ffmpeg with nowhere to report is a few hundred megabytes written
       into a folder the user has stopped watching, so the app closing is what
       ends a run. */
    host.once('closed', () => {
      cancel();
      view = null;
    });
    view.webContents.loadFile(PAGE, { query: { scheme } });
  }
  floatingWindow.showPane(view, left);
  return view;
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
 * Run align_subs.py in one of its modes and deliver its events.
 *
 * The script's stdout is newline-delimited JSON and nothing else (see its
 * header), so this is a line splitter and a `JSON.parse`. A line that does not
 * parse is logged rather than thrown: the one thing that must not happen is a
 * batch dying twenty minutes in because a library wrote a banner.
 *
 * `onSpawn` hands over the process, for a caller that keeps its own way to
 * stop it.
 */
function runPython(mode, job, { onEvent, onSpawn }) {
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
    if (onSpawn) onSpawn(proc);

    const payload = { ...job };
    delete payload._env;
    proc.stdin.write(JSON.stringify(payload));
    proc.stdin.end();

    /* Decoded by the stream, not per chunk: `single` answers with whole
       subtitle files, and a chunk ends in the middle of a character. */
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');

    let tail = '';
    proc.stdout.on('data', (chunk) => {
      tail += chunk;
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
      for (const line of chunk.split(/\r?\n/)) {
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

/* ------------------------------------------------------------------ *
 * One subtitle, one video — the video player's align button
 * ------------------------------------------------------------------ */

/* At most one run per player window, keyed by its webContents id. Separate from
 * `child`: a batch in the main window and a track in the player are two jobs,
 * and cancelling either must leave the other alone. */
const singles = new Map();

function cancelSingle(owner) {
  const run = singles.get(owner);
  if (!run) return false;
  singles.delete(owner);
  run.cancelled = true;
  killTree(run.proc);
  return true;
}

/**
 * Retime `srt` against the video at `video` with every method. The video is only
 * read: the work happens in a temp folder that is deleted at the end.
 *
 * `onProgress` gets the script's `methods`, `stage` and `track` events as they
 * happen. The answer repeats the tracks, because an event and the reply to a
 * call are not promised to reach the page in the order they were sent.
 *
 * @param {number} owner webContents id of the player asking
 * @returns {Promise<{cancelled: true} | {tracks: object[]}>}
 */
async function alignSingle(owner, { video, srt, audioTrack, subLang }, onProgress) {
  cancelSingle(owner);
  const run = { cancelled: false, proc: null };
  singles.set(owner, run);
  let workDir = null;
  try {
    const env = await prepare(({ message }) => {
      if (run.cancelled) return;
      onProgress({ event: 'stage', message: `Installing the aligner (one time): ${message}` });
    });
    if (run.cancelled) return { cancelled: true };

    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kazura-align-'));
    const tracks = [];
    let fatal = null;
    const { code } = await runPython(
      'single',
      { video, srt, audioTrack, subLang, workDir, tools: env.tools, _env: env },
      {
        onSpawn: (proc) => { run.proc = proc; },
        onEvent: (event) => {
          if (run.cancelled) return;
          if (event.event === 'track') tracks.push(event);
          if (['methods', 'stage', 'track'].includes(event.event)) onProgress(event);
          else if (event.event === 'fatal') fatal = event.message;
          else if (event.level === 'warn') console.warn('[aligner] %s', event.message);
        },
      },
    );
    if (run.cancelled) return { cancelled: true };
    if (code !== 0) throw new Error(fatal || 'The alignment did not finish.');
    return { tracks };
  } finally {
    if (singles.get(owner) === run) singles.delete(owner);
    /* Async, and a failure is swallowed: a killed tree can hold the audio file
       open for a moment on Windows. */
    if (workDir) {
      fs.promises
        .rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
        .catch(() => {});
    }
  }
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
    const result = await dialog.showOpenDialog(floatingWindow.get(), {
      title: title || 'Choose a folder',
      defaultPath: defaultPath || undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? null : result.filePaths[0];
  });

  /* Does the one-time install still have to happen? Asked as the view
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

module.exports = { open, register, cancel, warm, alignSingle, cancelSingle };
