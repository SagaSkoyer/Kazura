'use strict';

/* The Bulk Align Subtitles toolchain, installed once into userData.
 *
 * The aligner is the only part of the companion that is not JavaScript: the
 * retiming engines (alass, ffsubsync, autosubsync) and faster-whisper have no
 * usable equivalent in this process, and reimplementing them is not on the
 * table. So the app grows a Python it owns.
 *
 * It is NOT bundled, and that is a size decision rather than a packaging one.
 * The wheels below unpack to about 400 MB; alass adds 26 MB; the speech model
 * is another ~480 MB on first transcription. Shipping that in the installer
 * would multiply a 100 MB app by six. So it is downloaded once, quietly, in
 * the background after the user signs in (`warm` in aligner.js). A window
 * opened before that finishes joins the same install and shows its progress.
 *
 * Everything lands under one directory and nothing is written anywhere else:
 *
 *   <userData>/align-tools/
 *     venv/                    the interpreter and the wheels
 *     .requirements.snapshot   the requirements.txt this venv was built from
 *     .requirements-gpu.snapshot   the same for requirements-gpu.txt, only there
 *                              once "Use graphics card" has been used
 *     alass/                   the unpacked alass-windows64 release
 *     whisper-models/          faster-whisper's download_root
 *
 * Deleting that directory is a clean uninstall, and the next run rebuilds it.
 *
 * WHAT GOES IN REQUIREMENTS GOES IN desktop/python/requirements.txt, not here.
 * The snapshot is a byte comparison against that file, so adding a line there
 * is what triggers a re-install — this module never names a package.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { app, net } = require('electron');

/* kaegi/alass's only Windows asset. Pinned to the release rather than to
 * `latest`, because `latest` is a URL whose contents change: an install that
 * silently picks up a new binary is an install that cannot be reproduced when
 * someone reports that their subtitles moved. The zip carries alass-cli.exe
 * and an ffmpeg/ffprobe pair, which is the fallback when the machine has no
 * system ffmpeg. */
const ALASS_URL = 'https://github.com/kaegi/alass/releases/download/v2.0.0/alass-windows64.zip';
const ALASS_BYTES = 26444109;

/* Tried in order. ctranslate2 publishes wheels for 3.9 through 3.15, so the
 * constraint is not faster-whisper — it is everything else resolving on a
 * version that has only just shipped. The middle versions are where every
 * dependency has a prebuilt wheel, and a `py -3` that lands on a brand-new
 * interpreter is the case that ends in pip trying to compile numpy. */
const INTERPRETERS = [
  ['py', ['-3.12']],
  ['py', ['-3.11']],
  ['py', ['-3.13']],
  ['py', ['-3.10']],
  ['py', ['-3']],
  ['python3', []],
  ['python', []],
];

function toolsDir() {
  return path.join(app.getPath('userData'), 'align-tools');
}

function venvDir() {
  return path.join(toolsDir(), 'venv');
}

function venvPython() {
  return process.platform === 'win32'
    ? path.join(venvDir(), 'Scripts', 'python.exe')
    : path.join(venvDir(), 'bin', 'python');
}

function modelDir() {
  return path.join(toolsDir(), 'whisper-models');
}

/* `desktop/python/` CANNOT go in the asar, and that is not a packaging
 * preference. The script is read by an external interpreter, and an asar is one
 * file as far as every other process on the machine is concerned — python would
 * be handed `...pp.asar\pythonlign_subs.py` and report that the path does
 * not exist. So electron-builder copies the folder into resources/ as an extra
 * resource, exactly as it does the extension folder for the video player
 * (`extensionRoot` in extension-host.js), and this is the same two-case
 * resolve. */
function pythonDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'python')
    : path.join(__dirname, '..', '..', 'python');
}

function requirementsPath() {
  return path.join(pythonDir(), 'requirements.txt');
}

function scriptPath() {
  return path.join(pythonDir(), 'align_subs.py');
}

function snapshotPath() {
  return path.join(toolsDir(), '.requirements.snapshot');
}

/* The CUDA libraries, an optional second install into the same venv. */
function gpuRequirementsPath() {
  return path.join(pythonDir(), 'requirements-gpu.txt');
}

function gpuSnapshotPath() {
  return path.join(toolsDir(), '.requirements-gpu.snapshot');
}

function alassDir() {
  return path.join(toolsDir(), 'alass');
}

function alassExe() {
  return path.join(alassDir(), 'alass-windows64', 'bin', 'alass-cli.exe');
}

function exists(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * Running a child and narrating it
 * ------------------------------------------------------------------ */

/* Every child here is long and chatty, and the window is showing a progress
 * bar with one line of text under it. `onLine` gets each line of combined
 * output so that line can be the last thing the child said — pip naming the
 * wheel it is downloading is a far better answer to "is this stuck?" than a
 * spinner is. */
const children = new Set();
let stopping = false;

function run(command, args, { onLine, onSpawn, cwd, env } = {}) {
  /* The step after a killed one must not start while the app is exiting. */
  if (stopping) return Promise.resolve({ ok: false, code: -1 });
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      windowsHide: true,
      shell: false,
    });
    children.add(child);
    if (onSpawn) onSpawn(child);
    let tail = '';
    const feed = (chunk) => {
      tail += chunk.toString();
      const lines = tail.split(/\r?\n/);
      tail = lines.pop() || '';
      for (const line of lines) if (line.trim() && onLine) onLine(line.trim());
    };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    child.on('error', (error) => {
      children.delete(child);
      resolve({ ok: false, code: -1, error: error.message });
    });
    child.on('close', (code) => {
      children.delete(child);
      if (tail.trim() && onLine) onLine(tail.trim());
      resolve({ ok: code === 0, code });
    });
  });
}

/* Stop an install the app is quitting out of. A pip left running would still
 * be writing into the venv when the next launch starts another one. `/T`
 * because the venv's python.exe is a launcher: pip runs in its child. */
function stop() {
  stopping = true;
  for (const child of children) {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill('SIGTERM');
    }
  }
}

/* ------------------------------------------------------------------ *
 * Finding things
 * ------------------------------------------------------------------ */

/** The first interpreter on the list that actually runs. */
async function findInterpreter() {
  for (const [command, args] of INTERPRETERS) {
    const result = await run(command, [...args, '-c', 'import sys; print(sys.version_info[:2])']);
    if (result.ok) return { command, args };
  }
  return null;
}

/** ffmpeg and ffprobe: the system pair if there is one, else alass's own. */
async function findFfmpeg() {
  const system = {};
  for (const name of ['ffmpeg', 'ffprobe']) {
    const result = await run(name, ['-version']);
    if (result.ok) system[name] = name;
  }
  if (system.ffmpeg && system.ffprobe) return system;

  const bundled = path.join(alassDir(), 'alass-windows64', 'ffmpeg', 'bin');
  const pair = {
    ffmpeg: path.join(bundled, 'ffmpeg.exe'),
    ffprobe: path.join(bundled, 'ffprobe.exe'),
  };
  if (exists(pair.ffmpeg) && exists(pair.ffprobe)) return pair;
  return null;
}

/* ------------------------------------------------------------------ *
 * The install
 * ------------------------------------------------------------------ */

function sameText(a, b) {
  try {
    return fs.readFileSync(a, 'utf8') === fs.readFileSync(b, 'utf8');
  } catch {
    return false;
  }
}

/** True when the venv exists and was built from the current requirements.txt. */
function venvIsCurrent() {
  return exists(venvPython()) && sameText(snapshotPath(), requirementsPath());
}

function alassZip() {
  return path.join(alassDir(), 'alass-windows64.zip');
}

/** The zip is deleted last, so one still there is an unpack that never ended. */
function alassIsReady() {
  return exists(alassExe()) && !exists(alassZip());
}

/** What `ensure` would have to do, so the window can say so before it starts. */
function installNeeded() {
  return !venvIsCurrent() || !alassIsReady();
}

async function downloadAlass(report) {
  fs.mkdirSync(alassDir(), { recursive: true });
  const zip = alassZip();

  report({ step: 'alass', message: 'Downloading the alass retiming engine…', percent: 0 });
  const response = await net.fetch(ALASS_URL);
  if (!response.ok) throw new Error(`alass download failed with HTTP ${response.status}`);

  /* Streamed rather than buffered so the bar moves: 26 MB arrives over a
     noticeable number of seconds on a slow line, and `arrayBuffer()` would
     report nothing until all of it had. */
  const handle = fs.createWriteStream(zip);
  const reader = response.body.getReader();
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    got += value.length;
    handle.write(Buffer.from(value));
    report({
      step: 'alass',
      message: `Downloading the alass retiming engine… ${(got / 1048576).toFixed(1)} MB`,
      percent: Math.min(99, Math.round((100 * got) / ALASS_BYTES)),
    });
  }
  await new Promise((resolve, reject) => handle.end((error) => (error ? reject(error) : resolve())));

  report({ step: 'alass', message: 'Unpacking alass…', percent: 100 });
  /* No unzip in Node and no dependency worth adding for one archive on a
     Windows-only app. Expand-Archive is part of the OS. */
  const unpack = await run('powershell', [
    '-NoProfile', '-NonInteractive', '-Command',
    `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' ` +
      `-DestinationPath '${alassDir().replace(/'/g, "''")}' -Force`,
  ]);
  if (!unpack.ok || !exists(alassExe())) {
    throw new Error('alass downloaded but could not be unpacked.');
  }
  fs.rmSync(zip, { force: true, maxRetries: 5, retryDelay: 200 });
}

async function buildVenv(report) {
  const interpreter = await findInterpreter();
  if (!interpreter) {
    throw new Error(
      'Python was not found. Install Python 3.12 from python.org, then try again.',
    );
  }

  /* A venv left over from a failed or interrupted install is not repaired —
     it is thrown away. pip into a half-built environment is the one failure
     here that produces something that looks installed and is not. The
     snapshot is what tells the two apart: it is written last, and removed
     before pip touches a finished venv. pip's own cache makes the second
     attempt cheap. */
  if (!exists(venvPython()) || !exists(snapshotPath())) {
    report({ step: 'venv', message: 'Creating the Python environment…', percent: 0 });
    fs.rmSync(gpuSnapshotPath(), { force: true });
    fs.rmSync(venvDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    fs.mkdirSync(toolsDir(), { recursive: true });
    const made = await run(interpreter.command, [...interpreter.args, '-m', 'venv', venvDir()], {
      onLine: (line) => report({ step: 'venv', message: line }),
    });
    if (!made.ok || !exists(venvPython())) {
      throw new Error('The Python environment could not be created.');
    }
  }

  fs.rmSync(snapshotPath(), { force: true });
  report({ step: 'pip', message: 'Installing dependencies — this takes a few minutes…', percent: 0 });
  await run(venvPython(), ['-m', 'pip', 'install', '--upgrade', 'pip', '--disable-pip-version-check'], {
    onLine: (line) => report({ step: 'pip', message: line }),
  });

  /* ~45 wheels. pip reports each one, and that running commentary is the
     progress bar's text — there is no total to count against, so the bar is
     indeterminate and the line is what moves. */
  const installed = await run(
    venvPython(),
    ['-m', 'pip', 'install', '-r', requirementsPath(), '--disable-pip-version-check'],
    { onLine: (line) => report({ step: 'pip', message: line }) },
  );
  if (!installed.ok) {
    throw new Error('The Python dependencies could not be installed. See the log for pip\'s reason.');
  }
  fs.copyFileSync(requirementsPath(), snapshotPath());
}

/* One install at a time, whoever asked. The background one and the window's
 * would otherwise run two pips into one venv. A caller that joins late is told
 * the last thing reported, so its bar does not sit on "Preparing…". */
let installing = null;
let lastProgress = null;
const reporters = new Set();

/**
 * Make sure everything the aligner needs is present, and answer with where it
 * all is. Cheap and synchronous-feeling when nothing is missing: the checks
 * are a few file stats and a byte comparison.
 *
 * @param {(progress: {step: string, message: string, percent?: number}) => void} report
 * @returns {Promise<{python: string, script: string, modelDir: string, tools: object}>}
 */
function ensure(report = () => {}) {
  reporters.add(report);
  if (installing) {
    if (lastProgress) report(lastProgress);
    return installing;
  }
  installing = install((progress) => {
    lastProgress = progress;
    for (const reporter of reporters) reporter(progress);
  }).finally(() => {
    installing = null;
    lastProgress = null;
    reporters.clear();
  });
  return installing;
}

async function install(report) {
  const needed = installNeeded();
  fs.mkdirSync(toolsDir(), { recursive: true });
  fs.mkdirSync(modelDir(), { recursive: true });

  if (!venvIsCurrent()) await buildVenv(report);
  if (!alassIsReady()) await downloadAlass(report);

  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) {
    throw new Error('ffmpeg could not be found, and the copy that ships with alass is missing.');
  }

  /* Only after an install: any progress at all un-hides the window's panel. */
  if (needed) report({ step: 'ready', message: 'Ready.', percent: 100 });
  return {
    python: venvPython(),
    script: scriptPath(),
    modelDir: modelDir(),
    tools: { ...ffmpeg, alass: alassExe() },
  };
}

/**
 * Get the CUDA libraries in place for a run that wants the graphics card. Call
 * it after `ensure`, which owns the venv they go into.
 *
 * Never throws: without them the run listens on the processor, which is slower
 * and just as good. The driver ships `nvidia-smi`, so a machine where it does
 * not answer is not made to download 1.3 GB it cannot use.
 *
 * @param {(message: string) => void} report
 * @param {(child: object) => void} onSpawn hands over pip, for a Cancel
 * @returns {Promise<{ok: boolean, message?: string}>}
 */
async function ensureGpu(report, onSpawn) {
  if (!(await run('nvidia-smi', ['-L'])).ok) {
    return { ok: false, message: 'No NVIDIA graphics card was found.' };
  }
  if (sameText(gpuSnapshotPath(), gpuRequirementsPath())) return { ok: true };
  report('Downloading the graphics card libraries…');
  /* No cache: it would keep a second 1.3 GB on the disk for good. */
  const installed = await run(
    venvPython(),
    ['-m', 'pip', 'install', '-r', gpuRequirementsPath(), '--no-cache-dir', '--disable-pip-version-check'],
    { onLine: report, onSpawn },
  );
  if (!installed.ok) {
    return { ok: false, message: 'The graphics card libraries could not be installed.' };
  }
  fs.copyFileSync(gpuRequirementsPath(), gpuSnapshotPath());
  return { ok: true };
}

module.exports = { ensure, ensureGpu, installNeeded, stop, toolsDir, venvPython, modelDir, scriptPath };
