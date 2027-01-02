'use strict';

/* Bulk Align Subtitles — the view's renderer.
 *
 * Three views, one at a time: the set-up form, the run, and what came of it.
 * `window.aligner` (preload/aligner.js) is the whole vocabulary, and no path is
 * ever sent through it: the folders live in the main process, which tells this
 * page what they are so it can show them.
 *
 * A season takes tens of minutes, so a run reports as a stream of events. Which
 * audio track is used and which status a video gets are decided in
 * `shared/align-view.js`.
 */

const { LANGUAGES, audioPlan, verdict, count } = window.alignView;
const el = (id) => document.getElementById(id);

/* The site's sidebar is right beside this, so it wears the site's scheme: the
 * one it opened under is in the URL, and a change arrives as a message. */
function wearScheme(scheme) {
  if (scheme === 'contrast') document.documentElement.dataset.scheme = 'contrast';
  else delete document.documentElement.dataset.scheme;
}
wearScheme(new URLSearchParams(window.location.search).get('scheme'));
window.aligner.onScheme(wearScheme);

/* After the first, `ENGINE_ORDER` in align_subs.py, which also numbers the track
 * names. */
const METHODS = [
  { value: 'ALL', label: 'All methods', hint: 'The video opens with method 1, and you can switch' },
  { value: 'FFSUBSYNC', label: 'Method 1', hint: 'ffsubsync, audio-based sync' },
  { value: 'ALASS', label: 'Method 2', hint: 'alass, voice-activity alignment' },
  { value: 'AUTOSUBSYNC', label: 'Method 3', hint: 'autosubsync, speech-detection sync' },
];

/* Fixed rather than offered: the transcript is never shown or kept. It only
 * ranks candidate subtitle files, and a larger model would rank identically. */
const WHISPER_MODEL = 'small';

const state = {
  folders: { videoDir: null, subsDir: null },
  language: 'ja',
  method: 'ALL',
  padding: 0.5,
  /* What the probe answered, and the track picked by hand ('' goes by language). */
  probe: null,
  probing: 0,
  trackPick: '',
  plan: null,
  running: false,
  /* video name -> { match, done, now } */
  videos: new Map(),
  outputDir: null,
  fatal: '',
  completed: false,
};

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function node(tag, className, text) {
  const made = document.createElement(tag);
  if (className) made.className = className;
  if (text !== undefined) made.textContent = text;
  return made;
}

/* Only ever given the constants below. */
function icon(paths, size = 18) {
  const holder = node('span');
  holder.innerHTML =
    `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
  return holder.firstElementChild;
}
const TICK = '<path d="M20 6 9 17l-5-5"/>';
const CHEVRON = '<path d="m6 9 6 6 6-6"/>';
const STATUS = {
  good: { word: 'Aligned', paths: '<circle cx="12" cy="12" r="10"/><path d="m8.5 12.2 2.4 2.4 4.6-5"/>' },
  check: { word: 'Aligned, worth a look', paths: '<path d="M12 3 2 20.5h20Z"/><path d="M12 10v4.5M12 17.4v.1"/>' },
  bad: { word: 'Not aligned', paths: '<circle cx="12" cy="12" r="10"/><path d="M12 7v6M12 16.6v.1"/>' },
};

function setPath(target, path, text) {
  /* The bdi keeps a path's own punctuation in order inside the rtl box. */
  target.replaceChildren(node('bdi', '', path || text));
  target.title = path || '';
}

function say(message, isError = false) {
  el('status').textContent = message || '';
  el('status').classList.toggle('-error', Boolean(isError));
}

function show(view) {
  for (const id of ['setup', 'running', 'finished']) el(id).hidden = id !== view;
  el('lede').hidden = view !== 'setup';
  window.scrollTo(0, 0);
}

function appendLog(line) {
  const log = el('log');
  const time = new Date().toLocaleTimeString('en-GB');
  /* The tail is what anyone reads. */
  log.textContent = (log.textContent + `${time} ${line}\n`).split('\n').slice(-600).join('\n');
  log.scrollTop = log.scrollHeight;
  el('log-wrap').hidden = false;
}

function setBar(id, percent) {
  const bar = el(id);
  const known = Number.isFinite(percent);
  bar.classList.toggle('-indeterminate', !known);
  bar.firstElementChild.style.width = known ? `${Math.max(0, Math.min(100, percent))}%` : '';
  if (known) bar.setAttribute('aria-valuenow', String(Math.round(percent)));
  else bar.removeAttribute('aria-valuenow');
}

/* ------------------------------------------------------------------ *
 * Pickers: a button that shows the choice, and a menu under its row
 *
 * Not a <select>, whose options can hold neither a flag nor a second line.
 * ------------------------------------------------------------------ */

let openMenu = null;

function picker(id, onPick) {
  const button = el(id);
  const menu = el(`${id}-menu`);
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-labelledby', `${id}-label`);
  button.setAttribute('aria-haspopup', 'listbox');
  button.setAttribute('aria-expanded', 'false');

  function close(refocus) {
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    openMenu = null;
    if (refocus) button.focus();
  }
  function open() {
    if (openMenu) openMenu.close();
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    openMenu = { button, menu, close };
    (menu.querySelector('[aria-selected="true"]') || menu.firstElementChild)?.focus();
    menu.scrollIntoView({ block: 'nearest' });
  }
  button.addEventListener('click', () => (menu.hidden ? open() : close()));
  menu.addEventListener('keydown', (event) => {
    const options = [...menu.children];
    const at = options.indexOf(document.activeElement);
    const to = {
      ArrowDown: Math.min(at + 1, options.length - 1),
      ArrowUp: Math.max(at - 1, 0),
      Home: 0,
      End: options.length - 1,
    }[event.key];
    if (to !== undefined) options[to].focus();
    else if (event.key === 'Escape') close(true);
    else if (event.key === 'Tab') close();
    else return;
    if (event.key !== 'Tab') event.preventDefault();
  });

  const flag = (code) => {
    const holder = node('span', 'flag');
    holder.innerHTML = window.FLAGS[code] || '';
    return holder;
  };

  return function paint({ options, value, label }) {
    const chosen = options.find((option) => option.value === value);
    const text = label ?? chosen?.label ?? '';
    button.replaceChildren(
      ...(chosen?.flag ? [flag(chosen.flag)] : []),
      node('span', 'select__text', text),
      icon(CHEVRON, 16),
    );
    button.setAttribute('aria-label', `${el(`${id}-label`).textContent}: ${text}`);
    menu.replaceChildren(...options.map((option) => {
      const item = node('button', 'option');
      item.type = 'button';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(option.value === value));
      item.dataset.value = option.value;
      const words = node('span');
      words.append(node('span', '', option.label));
      if (option.hint) words.append(node('span', 'hint', option.hint));
      item.append(icon(TICK, 16), ...(option.flag ? [flag(option.flag)] : []), words);
      item.addEventListener('click', () => {
        close(true);
        onPick(option.value);
      });
      return item;
    }));
  };
}

document.addEventListener('mousedown', (event) => {
  if (!openMenu) return;
  if (!openMenu.menu.contains(event.target) && !openMenu.button.contains(event.target)) openMenu.close();
});

const paintLanguage = picker('language', (value) => setLanguage(value));
const paintTrack = picker('audio', (value) => {
  state.trackPick = value;
  paintAudio();
});
const paintMethod = picker('method', (value) => {
  state.method = value;
  paintOptions();
  window.aligner.setOptions({ method: value });
});
const paintPadding = picker('padding', (value) => {
  state.padding = Number(value);
  paintOptions();
  window.aligner.setOptions({ condensedPadding: state.padding });
});

/* ------------------------------------------------------------------ *
 * The form
 * ------------------------------------------------------------------ */

function setLanguage(code) {
  state.language = code;
  /* A track picked for one language says nothing about another. */
  state.trackPick = '';
  paintLanguage({
    options: LANGUAGES.map(({ code: value, name }) => ({ value, label: name, flag: value })),
    value: code,
  });
  paintAudio();
}

function paintFolders() {
  const { videoDir, subsDir } = state.folders;
  setPath(el('path-video'), videoDir, 'No folder chosen');
  setPath(el('path-subs'), subsDir, 'In the same folder as the videos');
  el('pick-video').textContent = videoDir ? 'Change' : 'Choose folder';
  el('pick-video').setAttribute('aria-label', videoDir ? 'Change the videos folder' : 'Choose the videos folder');
}

/** The Audio track row, the video count, and whether Align can be pressed. */
function paintAudio() {
  const { videoDir } = state.folders;
  const { probe } = state;
  const videos = probe && !probe.error ? probe.videos : null;
  const plan = videos ? audioPlan(probe.files, state.language, state.trackPick) : null;
  state.plan = plan;

  el('video-count').textContent =
    videos === null ? '' : ` · ${videos ? count(videos) : 'no video files here'}`;
  el('audio-row').hidden = !videoDir || videos === 0;
  el('audio').hidden = !plan;
  /* The attribute: an SVG element has no `hidden` property. */
  el('audio-warn').toggleAttribute('hidden', !(probe && videos !== 0 && (!plan || plan.warn)));
  if (plan) {
    el('audio-hint').textContent = plan.hint;
    paintTrack(plan);
  } else if (!probe) {
    el('audio-hint').textContent = el('install').hidden ? 'Reading the videos…' : 'Found once setup finishes';
  } else {
    el('audio-hint').textContent = probe.error
      ? 'Could not be read. Tracks are picked by language.'
      : 'None of these videos has any sound';
  }
  el('run').textContent = videos ? `Align ${count(videos)}` : 'Align';
  el('run').disabled =
    state.running || !videoDir || !probe || !(probe.error || (plan && !plan.needsChoice));
}

function paintOptions() {
  paintMethod({ options: METHODS, value: state.method });
  const seconds = [...new Set([0, 0.25, 0.5, 1, 2, state.padding])].sort((a, b) => a - b);
  paintPadding({
    options: seconds.map((n) => ({
      value: String(n),
      label: n === 0 ? 'None' : `${n} second${n === 1 ? '' : 's'}`,
    })),
    value: String(state.padding),
  });
  el('padding-row').hidden = !el('condensed').checked;
}

for (const [id, key] of [
  ['save-subs', 'saveSubtitles'],
  ['condensed', 'condensedAudio'],
  ['use-gpu', 'useGpu'],
  ['copy-videos', 'copyVideos'],
]) {
  el(id).addEventListener('change', (event) => {
    paintOptions();
    window.aligner.setOptions({ [key]: event.target.checked });
  });
}

async function choose(which) {
  const folders = await window.aligner.pickFolder(which);
  if (!folders) return;
  state.folders = folders;
  say('');
  paintFolders();
  if (which === 'videoDir') await readVideos();
}
el('pick-video').addEventListener('click', () => void choose('videoDir'));
el('pick-subs').addEventListener('click', () => void choose('subsDir'));

/** Every video's audio tracks, so the row says what will really be used. */
async function readVideos() {
  if (!state.folders.videoDir) return;
  const turn = (state.probing += 1);
  state.probe = null;
  state.trackPick = '';
  paintAudio();
  const installed = await ensureInstalled();
  if (installed.ok) paintAudio();
  const answer = installed.ok ? await window.aligner.probe() : null;
  if (turn !== state.probing || !answer) return; // another folder was chosen since
  if (answer.error) appendLog(`[probe] ${answer.error}`);
  state.probe = answer;
  paintAudio();
}

function buildJob() {
  const all = state.method === 'ALL';
  const opensWith = all ? 'FFSUBSYNC' : state.method;
  return {
    subLang: state.language,
    audioTracks: state.plan ? state.plan.tracks : {},
    /* 0 off, 1 on, 2 on and the default track: the retimer's own encoding. */
    engines: Object.fromEntries(
      METHODS.filter(({ value }) => value !== 'ALL')
        .map(({ value }) => [value, value === opensWith ? 2 : Number(all)]),
    ),
    saveSubtitles: el('save-subs').checked,
    condensedAudio: el('condensed').checked,
    condensedPadding: state.padding,
    useGpu: el('use-gpu').checked,
    copyVideos: el('copy-videos').checked,
    whisperModel: WHISPER_MODEL,
  };
}

/* ------------------------------------------------------------------ *
 * The one-time install
 * ------------------------------------------------------------------ */

let installing = null;

/* Started as the view opens: nothing in here works without it. */
function ensureInstalled() {
  if (!installing) installing = install().finally(() => { installing = null; });
  return installing;
}

async function install() {
  const { installNeeded } = await window.aligner.status();
  if (!installNeeded) return { ok: true };
  el('install').hidden = false;
  el('install-retry').hidden = true;
  el('install-bar').hidden = false;
  el('install-title').textContent = 'Setting up, one time only';
  el('install-note').textContent = 'Downloading about 400 MB. You can choose your folders now.';
  setBar('install-bar', null);
  paintAudio();

  const result = await window.aligner.install();
  if (result.ok) {
    el('install').hidden = true;
    return result;
  }
  el('install-title').textContent = 'Setup did not finish';
  el('install-note').textContent = result.message || 'Open the log for the reason.';
  el('install-bar').hidden = true;
  el('install-retry').hidden = false;
  return result;
}

window.aligner.onInstallProgress(({ step, message, percent }) => {
  if (message) appendLog(`[${step}] ${message}`);
  /* pip has no total to count against, so only the steps that know their size
     draw a real bar. */
  setBar('install-bar', step === 'alass' || step === 'ready' ? percent : null);
});

el('install-retry').addEventListener('click', () => {
  if (state.folders.videoDir) void readVideos();
  else void ensureInstalled();
});

/* ------------------------------------------------------------------ *
 * The run, and what came of it
 * ------------------------------------------------------------------ */

function videoState(name) {
  if (!state.videos.has(name)) state.videos.set(name, {});
  return state.videos.get(name);
}

/** The status icon. The scores are its tooltip, on hover and on focus. */
function mark({ kind, scores }) {
  const { word, paths } = STATUS[kind];
  const made = node(scores.length ? 'button' : 'span', `mark -${kind}`);
  if (scores.length) made.type = 'button';
  else made.setAttribute('role', 'img');
  made.setAttribute('aria-label', [word, ...scores].join('. '));
  made.append(icon(paths));
  if (scores.length) made.append(node('span', 'tip', scores.join('\n')));
  return made;
}

function videoRow(name, detail, end) {
  const row = node('div', 'row row--video');
  row.dataset.video = name;
  const label = node('div', 'row__label');
  label.append(node('span', 'row__name', name));
  if (detail) label.append(node('span', 'hint', detail));
  row.append(label);
  if (end) row.append(end);
  return row;
}

const NOW = { waiting: 'Waiting', listening: 'Listening', heard: 'Heard', fixing: 'Fixing timing' };

function paintRunning() {
  el('run-group').hidden = !state.videos.size;
  el('run-list').replaceChildren(...[...state.videos].map(([name, video]) => {
    const status = verdict(video);
    if (status) return videoRow(name, status.detail, mark(status));
    const now = video.now || 'waiting';
    const active = now === 'listening' || now === 'fixing';
    return videoRow(name, '', node('span', `row__state ${active ? '-now' : now === 'heard' ? '-heard' : ''}`, NOW[now]));
  }));
}

/** One video is being worked on; the ones before it in this step are not. */
function working({ phase, video, n, total }) {
  const listening = phase === 'match';
  for (const other of state.videos.values()) {
    if (other.now === 'listening') other.now = 'heard';
    if (!listening) other.now = 'waiting';
  }
  videoState(video).now = listening ? 'listening' : 'fixing';
  el('run-title').textContent = listening
    ? `Listening to video ${n} of ${total}`
    : `Fixing the timing of video ${n} of ${total}`;
  runNote(phase);
  setBar('run-bar', (100 * (n - 1)) / Math.max(1, total));
}

function runNote(phase) {
  el('run-note').textContent =
    phase === 'match' ? 'Step 1 of 2. Fixing the timing comes next.' : 'Step 2 of 2.';
}

function finish({ code, cancelled }) {
  state.running = false;
  const rows = [...state.videos].map(([name, video]) => ({ name, status: verdict(video) }));
  const failure =
    state.fatal || (code !== 0 && !cancelled && !state.completed
      ? 'The run did not finish. Open the log for the reason.' : '');

  /* Nothing to report on: back to the form, with the reason beside the button. */
  if (!rows.some((row) => row.status)) {
    show('setup');
    say(cancelled ? 'Cancelled.' : failure || 'Nothing was aligned.', !cancelled);
    paintAudio();
    return;
  }

  const of = (kind) => rows.filter((row) => row.status?.kind === kind);
  const saved = of('good').length + of('check').length;
  el('done-title').textContent =
    (cancelled ? 'Cancelled. ' : '') +
    (saved ? `${saved} of ${count(rows.length)} aligned` : 'No videos aligned');
  el('done-note').textContent =
    failure || (saved ? `Saved to ${state.outputDir}` : 'See below for the reason.');
  el('open-out').hidden = !saved;

  const fill = (id, list) => {
    el(`${id}-group`).hidden = !list.length;
    el(`${id}-list`).replaceChildren(...list.map(({ name, status }) =>
      videoRow(name, status ? status.detail : '', status && mark(status))));
  };
  fill('check', [...of('bad'), ...of('check')]);
  fill('good', of('good'));
  fill('left', rows.filter((row) => !row.status));
  show('finished');
}

/* How far the default track moved. A diagnostic, so it goes to the log and
 * never into the row. */
function logShift(message) {
  const stats = message.stats && message.stats[message.defaultTrack];
  if (!stats || !stats.matched) return;
  appendLog(
    `[shift] ${message.video} ${message.defaultTrack}: ` +
      `${stats.medianShift >= 0 ? '+' : ''}${stats.medianShift}s ` +
      `(${stats.minShift} to ${stats.maxShift}), ${stats.confidence}% agreement`,
  );
}

const EVENTS = {
  started({ outputDir }) {
    state.outputDir = outputDir;
  },
  found({ videos, subs }) {
    appendLog(`[found] ${videos.length} video(s), ${subs.length} subtitle file(s)`);
    for (const video of videos) videoState(video);
  },
  stage({ stage, message }) {
    appendLog(`[${stage}] ${message}`);
    if (stage === 'model') {
      el('run-note').textContent = 'Loading speech recognition. The first run downloads about 480 MB.';
    } else if (stage === 'gpu') {
      el('run-title').textContent = 'Setting up your graphics card';
      el('run-note').textContent = 'Downloading about 1.3 GB, one time only.';
    } else if (stage === 'transcribe') {
      runNote('match');
    }
  },
  working,
  progress({ done, total }) {
    setBar('run-bar', (100 * done) / Math.max(1, total));
  },
  'match-scores'({ video, candidates = [] }) {
    appendLog(`[match] ${video}: ` +
      candidates.slice(0, 4).map((c) => `${c.sub} ${c.percent.toFixed(1)}%`).join(' | '));
  },
  match(message) {
    Object.assign(videoState(message.video), { match: message, now: 'waiting' });
  },
  'video-done'(message) {
    videoState(message.video).done = message;
    if (message.status === 'failed') appendLog(`[failed] ${message.video}: ${message.reason}`);
    logShift(message);
  },
  log({ message }) {
    appendLog(message);
  },
  fatal({ message }) {
    state.fatal = message;
    appendLog(`[error] ${message}`);
  },
  done() {
    state.completed = true;
  },
  finished: finish,
};

window.aligner.onEvent((message) => {
  if (!Object.hasOwn(EVENTS, message.event)) return;
  EVENTS[message.event](message);
  if (['found', 'working', 'match', 'video-done'].includes(message.event)) paintRunning();
});

el('run').addEventListener('click', async () => {
  if (el('run').disabled) return;
  Object.assign(state, { running: true, fatal: '', completed: false, outputDir: null });
  state.videos.clear();
  el('log').textContent = '';
  say('');
  el('run-title').textContent = 'Starting…';
  el('run-note').textContent = '';
  el('cancel').disabled = false;
  setBar('run-bar', null);
  paintRunning();
  show('running');
  /* How it ended arrives as a `finished` event, except for a refusal to start. */
  const result = await window.aligner.start(buildJob());
  if (!result.ok && state.running) {
    state.fatal = result.message;
    finish({ code: -1, cancelled: false });
  }
});

el('cancel').addEventListener('click', () => {
  el('run-title').textContent = 'Stopping…';
  el('cancel').disabled = true;
  void window.aligner.cancel();
});

el('open-out').addEventListener('click', () => void window.aligner.reveal());
el('again').addEventListener('click', () => {
  show('setup');
  paintAudio();
});

/* ------------------------------------------------------------------ *
 * Opening
 * ------------------------------------------------------------------ */

window.aligner.onLanguage((code) => setLanguage(code));

(async () => {
  const { language, folders, options } = await window.aligner.status();
  state.folders = folders;
  state.method = options.method;
  state.padding = options.condensedPadding;
  el('save-subs').checked = options.saveSubtitles;
  el('condensed').checked = options.condensedAudio;
  el('use-gpu').checked = options.useGpu;
  el('copy-videos').checked = options.copyVideos;
  paintFolders();
  paintOptions();
  setLanguage(language);
  if (folders.videoDir) await readVideos();
  else await ensureInstalled();
})();
