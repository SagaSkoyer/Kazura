'use strict';

/* Bulk Align Subtitles — the view's renderer.
 *
 * `window.aligner` (preload/aligner.js) is the whole vocabulary: choose a
 * folder, probe the first video, install the toolchain, start a run, cancel it,
 * open the output folder. This file holds no paths of its own — every path it
 * sends back came out of `pickFolder`, which is the OS picker, so the only
 * folders the worker ever touches are ones the user pointed at.
 *
 * The run reports as a stream of events rather than as a result, because a
 * season takes tens of minutes and "which episode is it on, and did the one
 * before it match" is the only useful thing to show while it does. The table
 * is built from `match` events and finished by `video-done` ones.
 */

const el = (id) => document.getElementById(id);

/* The site's sidebar is right beside this, so it wears the site's scheme: the
 * one it opened under is in the URL, and a change arrives as a message. */
function wearScheme(scheme) {
  if (scheme === 'contrast') document.documentElement.dataset.scheme = 'contrast';
  else delete document.documentElement.dataset.scheme;
}
wearScheme(new URLSearchParams(window.location.search).get('scheme'));
window.aligner.onScheme(wearScheme);

/* The retimer's own order (`ENGINE_ORDER` in align_subs.py), so the two
 * describe a run the same way. It is NOT the primary — that is whichever row's
 * "Default track" radio is on, and the markup opens with **ffsubsync**. The
 * order here only decides who inherits the default track when the primary is
 * switched off. */
const ENGINES = ['ALASS', 'FFSUBSYNC', 'AUTOSUBSYNC'];

/* The speech model. Fixed rather than offered: the transcript is never shown,
 * embedded or kept — it exists only to rank candidate subtitle files, and
 * `small` clears that bar at ~480 MB. A larger model would transcribe better
 * and rank identically.
 *
 * Every video is transcribed WHOLE (`listen` in align_subs.py), so this is the
 * long part of a run — a few minutes an episode on a CPU, less on a GPU. It
 * buys a score that owes nothing to the subtitle's timings, which are wrong by
 * assumption; the window reports progress per video so a season is watchable
 * rather than silent. */
const WHISPER_MODEL = 'small';

const state = {
  videoDir: null,
  subsDir: null,
  outputDir: null,
  running: false,
  rows: new Map(),
};

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function setPath(node, value, empty) {
  node.textContent = value || empty;
  node.classList.toggle('-empty', !value);
  node.title = value || '';
}

function say(message, isError = false) {
  const status = el('status');
  status.textContent = message || '';
  status.classList.toggle('-error', Boolean(isError));
}

function appendLog(line) {
  const log = el('log');
  /* A long batch produces thousands of lines and this is a diagnostic, not a
     record — the tail is what anyone reads. */
  const kept = (log.textContent + line + '\n').split('\n').slice(-600);
  log.textContent = kept.join('\n');
  log.scrollTop = log.scrollHeight;
}

function setBar(barId, fillId, percent) {
  const bar = el(barId);
  const fill = el(fillId);
  if (percent === null || percent === undefined) {
    bar.classList.add('-indeterminate');
    fill.style.width = '';
    bar.removeAttribute('aria-valuenow');
    return;
  }
  bar.classList.remove('-indeterminate');
  fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  bar.setAttribute('aria-valuenow', String(Math.round(percent)));
}

/** True once there is enough chosen for a run to mean anything. */
function canRun() {
  if (state.running) return false;
  if (!state.videoDir || !state.outputDir) return false;
  if (!el('subs-same').checked && !state.subsDir) return false;
  return true;
}

function refresh() {
  el('run').disabled = !canRun();
}

/* ------------------------------------------------------------------ *
 * The job
 * ------------------------------------------------------------------ */

function engineConfig() {
  /* 0 off, 1 on, 2 on and the default track — the retimer's own encoding, so
     settings.txt and this window describe a run the same way. */
  const config = {};
  for (const name of ENGINES) {
    const on = el(`on-${name}`).checked;
    const isDefault = el(`def-${name}`).checked;
    config[name] = on ? (isDefault ? 2 : 1) : 0;
  }
  /* The default-track radio can point at a method the user has since switched
     off. Promoting the first one still enabled matches what the worker would
     do anyway and keeps the window honest about which track will open. */
  if (!Object.values(config).includes(2)) {
    const first = ENGINES.find((name) => config[name] === 1);
    if (first) config[first] = 2;
  }
  return config;
}

function buildJob() {
  return {
    videoDir: state.videoDir,
    subsDir: el('subs-same').checked ? null : state.subsDir,
    outputDir: state.outputDir,
    subLang: (el('sub-lang').value || 'ja').trim().toLowerCase(),
    audioTrack: el('audio-track').value ? Number(el('audio-track').value) : null,
    engines: engineConfig(),
    saveSubtitles: el('save-subs').checked,
    condensedAudio: el('condensed').checked,
    condensedPadding: Number(el('padding').value) || 0.5,
    whisperModel: WHISPER_MODEL,
  };
}

/* ------------------------------------------------------------------ *
 * The one-time install
 * ------------------------------------------------------------------ */

let installing = null;

/* Started as the view opens when anything is missing, rather than waiting
 * for a press: there is nothing in here that works without it, and a user who
 * has just chosen three folders should not then be told to wait ten minutes. */
async function ensureInstalled() {
  if (installing) return installing;
  const { installNeeded } = await window.aligner.status();
  if (!installNeeded) return { ok: true };

  const panel = el('install');
  panel.hidden = false;
  el('install-retry').hidden = true;
  el('install-title').textContent =
    'One-time required dependency install (this may take a while)…';
  el('install-note').textContent = 'Preparing…';
  setBar('install-bar', 'install-fill', null);
  say('Installing the aligner’s dependencies…');

  installing = window.aligner.install().then((result) => {
    installing = null;
    if (result.ok) {
      panel.hidden = true;
      say('');
      return result;
    }
    el('install-title').textContent = 'The dependency install did not finish.';
    el('install-note').textContent = result.message || '';
    setBar('install-bar', 'install-fill', 0);
    el('install-retry').hidden = false;
    say(result.message || 'The install failed.', true);
    return result;
  });
  return installing;
}

window.aligner.onInstallProgress(({ step, message, percent }) => {
  if (el('install').hidden) el('install').hidden = false;
  if (message) {
    el('install-note').textContent = message;
    appendLog(`[${step}] ${message}`);
  }
  /* pip has no total to count against, so only the steps that know their size
     draw a real bar. */
  setBar('install-bar', 'install-fill', step === 'alass' || step === 'ready' ? percent : null);
});

el('install-retry').addEventListener('click', () => {
  void ensureInstalled();
});

/* ------------------------------------------------------------------ *
 * Choosing folders
 * ------------------------------------------------------------------ */

async function choose(which) {
  const titles = {
    videoDir: 'Choose the folder with your videos',
    subsDir: 'Choose the folder with your subtitles',
    outputDir: 'Choose where the finished videos should go',
  };
  const folder = await window.aligner.pickFolder({
    title: titles[which],
    defaultPath: state.videoDir || undefined,
  });
  if (!folder) return;
  state[which] = folder;
  setPath(
    el(which === 'videoDir' ? 'path-video' : which === 'subsDir' ? 'path-subs' : 'path-out'),
    folder,
    'No folder chosen',
  );
  refresh();
  if (which === 'videoDir') await loadTracks();
}

el('pick-video').addEventListener('click', () => void choose('videoDir'));
el('pick-subs').addEventListener('click', () => void choose('subsDir'));
el('pick-out').addEventListener('click', () => void choose('outputDir'));

el('subs-same').addEventListener('change', (event) => {
  el('subs-row').hidden = event.target.checked;
  refresh();
});

el('condensed').addEventListener('change', (event) => {
  el('padding-row').hidden = !event.target.checked;
});

for (const name of ENGINES) {
  el(`on-${name}`).addEventListener('change', (event) => {
    /* A method that is off cannot be the default track. */
    if (!event.target.checked && el(`def-${name}`).checked) {
      const fallback = ENGINES.find((other) => other !== name && el(`on-${other}`).checked);
      if (fallback) el(`def-${fallback}`).checked = true;
    }
    el(`def-${name}`).disabled = !event.target.checked;
  });
  el(`def-${name}`).addEventListener('change', () => {
    /* Marking a method as the default track is also asking for it. */
    if (!el(`on-${name}`).checked) el(`on-${name}`).checked = true;
    el(`def-${name}`).disabled = false;
  });
}

el('sub-lang').addEventListener('change', () => void loadTracks());

/** The first video's audio tracks, so the dropdown is real rather than "auto". */
async function loadTracks() {
  if (!state.videoDir) return;
  const select = el('audio-track');
  const previous = select.value;
  select.innerHTML = '';
  const auto = document.createElement('option');
  auto.value = '';
  auto.textContent = 'Auto — the track tagged with the subtitle language';
  select.append(auto);

  await ensureInstalled();
  say('Reading the first video…');
  const answer = await window.aligner.probe({
    videoDir: state.videoDir,
    subLang: (el('sub-lang').value || 'ja').trim().toLowerCase(),
  });
  say('');

  if (answer.error) {
    appendLog(`[probe] ${answer.error}`);
    return;
  }
  if (!answer.videos) {
    say('That folder has no video files in it.', true);
    return;
  }
  for (const track of answer.tracks || []) {
    const option = document.createElement('option');
    option.value = String(track.ordinal);
    const bits = [
      `${track.ordinal}.`,
      track.language || 'und',
      track.codec,
      track.channels ? `${track.channels}ch` : null,
      track.title ? `“${track.title}”` : null,
      track.default ? '[default]' : null,
      track.matchesSubLang ? '— matches your subtitle language' : null,
    ].filter(Boolean);
    option.textContent = bits.join(' ');
    select.append(option);
  }
  /* The language-matching track is preselected rather than the container's
     own default, which on a dual-audio release is usually the English dub —
     aligning Japanese subtitles against it gives nonsense, and that is the
     mistake this dropdown exists to prevent. */
  select.value = previous || (answer.recommended ? String(answer.recommended) : '');
  if (answer.tracks && answer.tracks.length > 1 && !previous) {
    say(`${answer.videos} video${answer.videos === 1 ? '' : 's'} found. Check the audio track.`);
  } else if (answer.videos) {
    say(`${answer.videos} video${answer.videos === 1 ? '' : 's'} found.`);
  }
}

/* ------------------------------------------------------------------ *
 * The results table
 * ------------------------------------------------------------------ */

function rowFor(video) {
  if (state.rows.has(video)) return state.rows.get(video);
  const tr = document.createElement('tr');
  tr.innerHTML =
    '<td class="name"></td><td class="sub"></td>' +
    '<td class="num"></td><td><span class="results__state -pending">waiting</span></td>';
  tr.querySelector('.name').textContent = video;
  el('results').append(tr);
  el('results-panel').hidden = false;
  state.rows.set(video, tr);
  return tr;
}

/* The confidence band the match percentage is painted in, and the one place
 * the two thresholds are written. They sit on the measurements in
 * `docs/desktop-companion.md`: across two shows a correct pairing scored
 * 15.4-47.3% and a wrong one 1.0-3.6%, and `MIN_SCORE` is 8%. So 20% is well
 * inside the correct regime, 10-20% is a correct-looking score worth a glance
 * before trusting it, and under 10% is at or below what the worker itself
 * refuses. A missing percentage reads as the worst band rather than the best,
 * which is why the test is `>=` and not `<`. */
function matchBand(percent) {
  if (!(percent >= 10)) return '-poor';
  return percent >= 20 ? '-good' : '-fair';
}

function paintMatch(message) {
  const tr = rowFor(message.video);
  const sub = tr.querySelector('.sub');
  const num = tr.querySelector('.num');

  if (!message.sub) {
    sub.textContent = '— no match';
    num.textContent = message.percent ? `${message.percent}%` : '—';
    num.className = 'num -poor';
    tr.querySelector('.results__state').className = 'results__state -failed';
    tr.querySelector('.results__state').textContent = 'skipped';
  } else {
    sub.textContent = message.sub;
    num.textContent = `${message.percent}%`;
    num.className = `num ${matchBand(message.percent)}`;
    if (message.matched !== undefined) {
      num.title =
        `${message.matched} of ${message.considered} distinct character runs ` +
        `from this subtitle were heard in the video`;
    }
  }
  if (message.note) {
    const note = document.createElement('span');
    note.className = 'results__note';
    note.textContent = message.note;
    sub.append(note);
  }
}

function paintDone(message) {
  const tr = rowFor(message.video);
  const span = tr.querySelector('.results__state');
  if (message.status === 'failed') {
    span.className = 'results__state -failed';
    span.textContent = message.reason || 'failed';
    return;
  }
  span.className = 'results__state -ok';
  span.textContent = message.status === 'partial' ? 'done — some methods failed' : 'done';

  /* The shift of the default track goes to the LOG, not into the row. A whole
     file moved by one offset reads as a tight min/max and a high agreement,
     and anything the engine pulled apart reads low — genuinely useful, and
     genuinely a diagnostic: in the table it was a second line of numbers under
     every status, and what the status column is for is answering "did this
     one finish" at a glance down a season. Do not move it back into the
     cell. */
  const stats = message.stats && message.stats[message.defaultTrack];
  if (stats && stats.matched) {
    appendLog(
      `[shift] ${message.video} ${message.defaultTrack}: ` +
        `${stats.medianShift >= 0 ? '+' : ''}${stats.medianShift}s ` +
        `(${stats.minShift} to ${stats.maxShift}), ${stats.confidence}% agreement`,
    );
  }
}

/* ------------------------------------------------------------------ *
 * The run
 * ------------------------------------------------------------------ */

window.aligner.onEvent((message) => {
  switch (message.event) {
    case 'started':
      setBar('run-bar', 'run-fill', null);
      break;

    case 'found':
      appendLog(
        `[found] ${message.videos.length} video(s), ${message.subs.length} subtitle file(s)`,
      );
      for (const video of message.videos) rowFor(video);
      break;

    case 'stage':
      say(message.message);
      appendLog(`[${message.stage}] ${message.message}`);
      break;

    case 'progress':
      setBar('run-bar', 'run-fill', (100 * message.done) / Math.max(1, message.total));
      break;

    case 'match-scores':
      appendLog(
        `[match] ${message.video}: ` +
          (message.candidates || [])
            .slice(0, 4)
            .map((c) => `${c.sub} ${c.percent.toFixed(1)}%`)
            .join(' | '),
      );
      break;

    case 'match':
      paintMatch(message);
      break;

    case 'video-done':
      paintDone(message);
      break;

    case 'log':
      appendLog(message.message);
      break;

    case 'fatal':
      say(message.message, true);
      appendLog(`[error] ${message.message}`);
      break;

    case 'done':
      say(
        `Finished — ${message.ok} of ${message.total} video${message.total === 1 ? '' : 's'} ` +
          `written to the output folder.` +
          (message.unmatched ? ` ${message.unmatched} had no matching subtitle.` : ''),
      );
      break;

    case 'finished':
      state.running = false;
      el('cancel').hidden = true;
      el('run').hidden = false;
      el('open-out').hidden = !state.outputDir;
      setBar('run-bar', 'run-fill', 100);
      if (message.cancelled) say('Cancelled.');
      else if (message.code !== 0 && !el('status').textContent) {
        say('The run did not finish. Open the log for the reason.', true);
      }
      refresh();
      break;

    default:
      break;
  }
});

el('run').addEventListener('click', async () => {
  if (!canRun()) return;
  state.running = true;
  state.rows.clear();
  el('results').innerHTML = '';
  el('log').textContent = '';
  el('run').hidden = true;
  el('cancel').hidden = false;
  el('open-out').hidden = true;
  el('results-panel').hidden = false;
  refresh();
  setBar('run-bar', 'run-fill', null);
  say('Starting…');

  const result = await window.aligner.start(buildJob());
  if (!result.ok) say(result.message || 'The run could not be started.', true);
});

el('cancel').addEventListener('click', async () => {
  say('Stopping…');
  await window.aligner.cancel();
});

el('open-out').addEventListener('click', () => {
  if (state.outputDir) void window.aligner.reveal(state.outputDir);
});

/* The toolchain check runs as the view paints, so a first-time user sees the
   install start rather than finding out about it after choosing three
   folders. */
void ensureInstalled();
refresh();
