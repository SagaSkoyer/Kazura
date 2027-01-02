'use strict';

/* Integration test for the Bulk Align Subtitles view, run inside Electron.
 *
 *     npm run test:aligner        (needs a display; xvfb-run on CI)
 *
 * In test-electron/ rather than test/ for the same reason as smoke.js: `npm
 * test` is bare `node --test`, whose discovery sweeps anything under a
 * directory named `test`, and this file requires Electron.
 *
 * It deliberately needs NO toolchain. A fake venv marker and a fake alass
 * binary are enough to make `installNeeded()` answer false, which is what stops
 * the page kicking off a real ~400 MB install the moment it loads. Nothing here
 * runs python, so the fakes are never executed.
 *
 * The site is a stub that posts the page half of the protocol, as
 * `client/src/pages/align-subtitles.tsx` does: the view is shown, placed,
 * raised over and hidden by real messages through the real preload.
 *
 * What it is for: the view is static markup driven by `hidden` toggles, and that is exactly the shape of thing that breaks without
 * failing. The bug this was written after shipped and was invisible in review —
 * `.panel` is `display: flex` and `.field` is `display: grid`, and an author
 * `display` outranks the UA's `[hidden] { display: none }`, so the one-time
 * install panel, the subtitle-folder picker and the condensed-audio padding
 * were ALL on screen at once and every `hidden` toggle in aligner.js did
 * nothing visible. Every assertion below that reads `display` is there because
 * of it: checking the `hidden` PROPERTY would have passed throughout.
 *
 * The parts that need a real venv, a model and a video — probing a file's audio
 * tracks, a whole run — are not here. They cannot run on a CI box, and the
 * Python side has its own tests (`python/test_align_subs.py`).
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { app, BrowserWindow } = require('electron');

/* No GPU on a CI runner, and the software fallback fills the log with
   initialization errors that look like failures and are not. */
app.disableHardwareAcceleration();

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'kazura-aligner-'));
app.setPath('userData', userData);

/* Electron quits when the last window closes unless something listens. */
app.on('window-all-closed', () => {});

/** Enough on disk for `installNeeded()` to answer false. Never executed. */
function fakeToolchain() {
  const tools = path.join(userData, 'align-tools');
  const scripts = path.join(tools, 'venv', process.platform === 'win32' ? 'Scripts' : 'bin');
  const alassBin = path.join(tools, 'alass', 'alass-windows64', 'bin');
  fs.mkdirSync(scripts, { recursive: true });
  fs.mkdirSync(alassBin, { recursive: true });
  fs.writeFileSync(path.join(scripts, process.platform === 'win32' ? 'python.exe' : 'python'), '');
  fs.writeFileSync(path.join(alassBin, 'alass-cli.exe'), '');
  /* __dirname, not `app.getAppPath()`: Electron given a .js entry makes THAT
     file's folder the app path, so getAppPath() here is test-electron/. */
  fs.copyFileSync(
    path.join(__dirname, '..', 'python', 'requirements.txt'),
    path.join(tools, '.requirements.snapshot'),
  );
}

/** The site: every path is an empty page that can post to the app. */
function startSite() {
  return new Promise((resolve) => {
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><title>stub</title><body>');
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + 8000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ok  ${name}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`  FAIL  ${name}\n        ${error.message.split('\n')[0]}`);
  }
}

app.whenReady().then(async () => {
  fakeToolchain();
  const settings = require('../src/main/settings');
  settings.load();
  const site = await startSite();
  settings.update({ siteUrl: `http://127.0.0.1:${site.address().port}` });
  const pythonEnv = require('../src/main/python-env');
  const aligner = require('../src/main/aligner');
  const floatingWindow = require('../src/main/floating-window');

  await check('the fake toolchain is enough to skip the install', () => {
    assert.equal(pythonEnv.installNeeded(), false);
  });

  await check('an install that was cut short does not count as finished', () => {
    const tools = path.join(userData, 'align-tools');
    const zip = path.join(tools, 'alass', 'alass-windows64.zip');
    fs.writeFileSync(zip, '');
    assert.equal(pythonEnv.installNeeded(), true, 'a leftover alass zip was ignored');
    fs.rmSync(zip);
    const snapshot = path.join(tools, '.requirements.snapshot');
    fs.renameSync(snapshot, `${snapshot}.off`);
    assert.equal(pythonEnv.installNeeded(), true, 'a venv with no snapshot was trusted');
    fs.renameSync(`${snapshot}.off`, snapshot);
    assert.equal(pythonEnv.installNeeded(), false);
  });

  await check('two callers share one install', async () => {
    const first = pythonEnv.ensure();
    const second = pythonEnv.ensure();
    assert.equal(first, second);
    await first.catch(() => {}); // no ffmpeg on a bare CI box
  });

  require('../src/main/ipc').register({});
  aligner.register();
  const host = floatingWindow.create();
  host.setContentSize(1000, 700);
  const siteView = host.contentView.children[0];
  const controls = host.contentView.children[1];
  await waitFor(() => !siteView.webContents.isLoading(), 'the site');
  const post = (type, payload = {}) => siteView.webContents.executeJavaScript(
    `window.postMessage(${JSON.stringify({ source: 'kazura-desktop', direction: 'page', type, ...payload })}, location.origin)`,
  );
  const order = () => host.contentView.children;

  /* A blocked subresource is a console message and nothing else — the page
     still loads and still works, it just silently wears the wrong font. See
     the chrome assertions below. */
  const console_ = [];
  app.on('web-contents-created', (_event, contents) => {
    contents.on('console-message', (_e, _level, message) => console_.push(message));
  });
  const windows = BrowserWindow.getAllWindows().length;
  await post('open-aligner', { left: 0.24 });
  await waitFor(() => order().length === 3, 'the aligner view');
  const win = order()[1];
  await waitFor(
    () => win.webContents.getURL().includes('aligner.html') && !win.webContents.isLoading(),
    'the aligner page',
  );

  await check('it opens in the main pane of the same window, below the title bar', () => {
    assert.equal(BrowserWindow.getAllWindows().length, windows, 'a new window was opened');
    assert.deepEqual(order(), [siteView, win, controls]);
    const { width, height } = host.getContentBounds();
    const left = Math.round(0.24 * width);
    const bar = siteView.getBounds().y;
    assert.ok(bar > 0);
    assert.deepEqual(win.getBounds(), { x: left, y: bar, width: width - left, height: height - bar });
    assert.equal(siteView.getBounds().width, width, 'the site lost its sidebar');
  });

  await check('a pane that moves is placed again without reloading', async () => {
    const id = win.webContents.id;
    await post('open-aligner', { left: 0.064 });
    await waitFor(() => win.getBounds().x === 64, 'the new edge');
    assert.equal(order()[1].webContents.id, id);
  });

  await check('a menu of the site goes over the pane, and back under it', async () => {
    await post('aligner-overlay', { on: true });
    await waitFor(() => order()[0] === win, 'the site on top');
    assert.deepEqual(order(), [win, siteView, controls]);
    await post('aligner-overlay', { on: false });
    await waitFor(() => order()[1] === win, 'the pane on top');
    assert.deepEqual(order(), [siteView, win, controls]);
  });

  /* A View has no getter for its own visibility; its page knows. */
  const onScreen = () => run("document.visibilityState === 'visible'");
  const run = (code) => win.webContents.executeJavaScript(code, true);
  /* Computed style, not the `hidden` property — see the header. */
  const shown = (id) =>
    run(`getComputedStyle(document.getElementById(${JSON.stringify(id)})).display !== 'none'`);
  const fire = (id, prop, value) => run(`(() => {
    const node = document.getElementById(${JSON.stringify(id)});
    node.${prop} = ${JSON.stringify(value)};
    node.dispatchEvent(new Event('change'));
  })()`);

  const click = (id) => run(`document.getElementById(${JSON.stringify(id)}).click()`);
  const text = (id) => run(`document.getElementById(${JSON.stringify(id)}).textContent.trim()`);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
  const emit = async (...events) => {
    for (const event of events) win.webContents.send('aligner:event', event);
    await settle();
  };

  /* The OS picker and the two calls that would run python. */
  const { dialog, ipcMain } = require('electron');
  const season = fs.mkdtempSync(path.join(os.tmpdir(), 'kazura-season-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'kazura-other-'));
  const third = fs.mkdtempSync(path.join(os.tmpdir(), 'kazura-third-'));
  let picked = season;
  dialog.showOpenDialog = async () => ({ canceled: !picked, filePaths: picked ? [picked] : [] });
  const tracks = (...langs) => langs.map((lang, i) => (
    { ordinal: i + 1, lang, title: '', codec: 'aac', channels: 2, default: i === 0 }));
  let probe = { videos: 2, files: [
    { video: 'ep01.mkv', tracks: tracks('en', 'ja') },
    { video: 'ep02.mkv', tracks: tracks('en', 'ja') },
  ] };
  ipcMain.removeHandler('aligner:probe');
  ipcMain.handle('aligner:probe', () => probe);
  let job = null;
  ipcMain.removeHandler('aligner:start');
  ipcMain.handle('aligner:start', (_event, sent) => { job = sent; return { ok: true }; });

  await check('every id the renderer addresses is in the markup', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/renderer/aligner.js'), 'utf8');
    const ids = [...source.matchAll(/\bel\('([\w-]+)'\)/g)].map((match) => match[1]);
    assert.ok(ids.length > 30);
    const missing = await run(`${JSON.stringify([...new Set(ids)])}.filter((id) => !document.getElementById(id))`);
    assert.deepEqual(missing, []);
  });

  await check('the preload exposes exactly the aligner API', async () => {
    assert.deepEqual(await run('Object.keys(window.aligner).sort()'), [
      'cancel', 'install', 'onEvent', 'onInstallProgress', 'onLanguage', 'onScheme', 'pickFolder',
      'probe', 'reveal', 'setOptions', 'start', 'status',
    ]);
  });

  await check('the page is a real renderer with no node globals', async () => {
    const leaked = await run(
      "typeof require !== 'undefined' || typeof process !== 'undefined' " +
      "|| typeof module !== 'undefined'",
    );
    assert.equal(leaked, false);
  });

  await check('`hidden` actually hides', async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const seen = {};
    for (const id of ['install', 'setup', 'running', 'finished', 'audio-row', 'language-menu', 'log-wrap']) {
      seen[id] = await shown(id);
    }
    assert.deepEqual(seen, {
      install: false, setup: true, running: false, finished: false,
      'audio-row': false, 'language-menu': false, 'log-wrap': false,
    });
  });

  await check('it opens on the studied language, and follows it', async () => {
    assert.equal(await text('language'), 'Japanese');
    await post('open-aligner', { left: 0.064, language: 'Korean' });
    await waitFor(async () => (await text('language')) === 'Korean', 'the new language');
    await post('open-aligner', { left: 0.064, language: 'Japanese' });
    await waitFor(async () => (await text('language')) === 'Japanese', 'the language back');
  });

  await check('a video folder is all it takes to be ready', async () => {
    assert.equal(await run('document.getElementById("run").disabled'), true);
    await click('pick-video');
    await waitFor(() => shown('audio'), 'the audio track');
    assert.equal(await text('path-video'), season);
    assert.equal(await text('path-subs'), 'In the same folder as the videos');
    assert.equal(await text('audio'), '2 · Japanese');
    assert.equal(await text('audio-hint'), 'Track 2 of 2 in all 2 videos');
    assert.equal(await shown('audio-warn'), false);
    assert.equal(await text('run'), 'Align 2 videos');
    assert.equal(await run('document.getElementById("run").disabled'), false);
  });

  await check('a picker opens under its row, takes the keyboard, and closes', async () => {
    await click('audio');
    assert.equal(await shown('audio-menu'), true);
    assert.equal(await run('document.activeElement.dataset.value'), 'track:2');
    const press = (key) => run(`document.activeElement.dispatchEvent(
      new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true }))`);
    await press('ArrowUp');
    assert.equal(await run('document.activeElement.dataset.value'), 'track:1');
    await run('document.activeElement.click()');
    assert.equal(await shown('audio-menu'), false);
    assert.equal(await text('audio'), '1 · English');
    await click('audio');
    await press('Escape');
    assert.equal(await shown('audio-menu'), false);
    assert.equal(await run('document.activeElement.id'), 'audio');
  });

  await check('no track in the language warns, and Align waits for a choice', async () => {
    probe = { videos: 1, files: [{ video: 'a.mkv', tracks: tracks('en', null) }] };
    await click('pick-video');
    await waitFor(() => shown('audio-warn'), 'the warning');
    assert.match(await text('audio-hint'), /No track is labelled Japanese/);
    assert.equal(await run('document.getElementById("run").disabled'), true);
    await run('document.querySelector("#audio-menu [data-value=\'track:2\']").click()');
    assert.equal(await shown('audio-warn'), false);
    assert.equal(await run('document.getElementById("run").disabled'), false);
  });

  await check('another season starts from the defaults again', async () => {
    picked = other;
    await click('pick-subs');
    await waitFor(async () => (await text('path-subs')) === other, 'the subtitles folder');
    picked = third;
    probe = { videos: 2, files: [
      { video: 'ep01.mkv', tracks: tracks('en', 'ja') },
      { video: 'ep02.mkv', tracks: tracks('ja', 'en') },
    ] };
    await click('pick-video');
    await waitFor(async () => (await text('path-video')) === third, 'the video folder');
    assert.equal(await text('path-subs'), 'In the same folder as the videos');
    await waitFor(async () => (await text('audio')) === 'Japanese', 'the mixed tracks');
  });

  await check('the options are remembered', async () => {
    assert.equal(await shown('padding-row'), false);
    await fire('condensed', 'checked', true);
    await fire('use-gpu', 'checked', true);
    assert.equal(await run('document.getElementById("copy-videos").checked'), false);
    await fire('copy-videos', 'checked', true);
    assert.equal(await text('method'), 'All methods');
    await run('document.querySelector("#method-menu [data-value=ALASS]").click()');
    await settle();
    assert.equal(await run('!document.getElementById("padding-row").hidden'), true);
    const saved = settings.get().aligner;
    assert.equal(saved.condensedAudio, true);
    assert.equal(saved.useGpu, true);
    assert.equal(saved.method, 'ALASS');
    assert.equal(saved.copyVideos, true);
    assert.equal(saved.videoDir, third);
  });

  const row = (list, video) => run(`(() => {
    const row = [...document.querySelectorAll('#${list} .row')].find((r) => r.dataset.video === '${video}');
    if (!row) return null;
    const mark = row.querySelector('.mark');
    return {
      detail: row.querySelector('.hint')?.textContent ?? '',
      state: row.querySelector('.row__state')?.textContent ?? null,
      mark: mark && mark.className,
      label: mark && mark.getAttribute('aria-label'),
      ink: mark && getComputedStyle(mark).color,
      tip: mark && mark.querySelector('.tip')?.textContent,
      tipSeen: mark && mark.querySelector('.tip') && getComputedStyle(mark.querySelector('.tip')).visibility,
    };
  })()`);

  await check('Align sends the tracks that were shown, and no path', async () => {
    await click('run');
    await settle();
    assert.deepEqual(job.audioTracks, { 'ep01.mkv': 2, 'ep02.mkv': 1 });
    assert.deepEqual(job.engines, { FFSUBSYNC: 0, ALASS: 2, AUTOSUBSYNC: 0 });
    assert.equal(job.copyVideos, true);
    assert.equal(job.subLang, 'ja');
    assert.equal(Object.keys(job).some((key) => /dir/i.test(key)), false);
    assert.equal(await shown('setup'), false);
    assert.equal(await shown('running'), true);
  });

  const VIDEOS = ['ep01.mkv', 'ep02.mkv', 'ep03.mkv', 'ep04.mkv'];
  await check('a run says which video it is on', async () => {
    await emit(
      { event: 'started', outputDir: '/out' },
      { event: 'found', videos: VIDEOS, subs: ['a.srt'] },
      { event: 'working', phase: 'match', video: 'ep01.mkv', n: 1, total: 4 },
      { event: 'working', phase: 'match', video: 'ep02.mkv', n: 2, total: 4 },
    );
    assert.equal(await text('run-title'), 'Listening to video 2 of 4');
    assert.equal((await row('run-list', 'ep01.mkv')).state, 'Heard');
    assert.equal((await row('run-list', 'ep02.mkv')).state, 'Listening');
    assert.equal((await row('run-list', 'ep03.mkv')).state, 'Waiting');
    assert.equal(await run('document.querySelector("#run-bar .bar__fill").style.width'), '25%');
  });

  await check('each video ends on an icon, the ones to check first', async () => {
    const match = (video, percent, runnerUp, confident) => (
      { event: 'match', video, sub: `${video}.srt`, percent, runnerUp, confident });
    const done = (video, extra) => ({ event: 'video-done', video, sub: `${video}.srt`, status: 'ok', ...extra });
    await emit(
      match('ep01.mkv', 31.4, 1.8, true),
      match('ep02.mkv', 17.2, 2.6, false),
      { event: 'match', video: 'ep03.mkv', sub: null, percent: 3.1, runnerUp: 2.7 },
      match('ep04.mkv', 40, 1, true),
      { event: 'working', phase: 'retime', video: 'ep01.mkv', n: 1, total: 3 },
    );
    assert.equal((await row('run-list', 'ep01.mkv')).state, 'Fixing timing');
    assert.match((await row('run-list', 'ep03.mkv')).mark, /-bad/);
    await emit(
      done('ep01.mkv', {
        defaultTrack: 'Aligned (method 2)',
        stats: { 'Aligned (method 2)': { matched: 500, medianShift: -2.5, minShift: -3, maxShift: -2, confidence: 98.4 } },
      }),
      done('ep02.mkv'),
      { event: 'video-done', video: 'ep04.mkv', status: 'failed', reason: 'it broke' },
      { event: 'done', ok: 2, total: 4 },
      { event: 'finished', code: 0, cancelled: false },
    );
    assert.equal(await shown('running'), false);
    assert.equal(await shown('finished'), true);
    assert.equal(await text('done-title'), '2 of 4 videos aligned');
    assert.equal(await text('done-note'), 'Saved to /out');
    const order = await run('[...document.querySelectorAll("#check-list .row")].map((r) => r.dataset.video)');
    assert.deepEqual(order, ['ep03.mkv', 'ep04.mkv', 'ep02.mkv']);
    const good = await row('good-list', 'ep01.mkv');
    assert.equal(good.label, 'Aligned. 31.4% match. Next best file: 1.8%');
    assert.equal(good.tip, '31.4% match\nNext best file: 1.8%');
    assert.equal(good.tipSeen, 'hidden', 'the percentage is on screen without a hover');
    assert.equal(good.detail, 'ep01.mkv.srt', 'more than the subtitle is in the row');
    assert.equal(good.ink, 'rgb(137, 189, 127)');
    const check = await row('check-list', 'ep02.mkv');
    assert.equal(check.ink, 'rgb(228, 164, 68)');
    assert.match(check.detail, /weaker match/);
    assert.equal((await row('check-list', 'ep03.mkv')).ink, 'rgb(237, 137, 130)');
    assert.equal((await row('check-list', 'ep04.mkv')).detail, 'Failed: it broke');
    assert.match(await text('log'), /\[shift] ep01\.mkv Aligned \(method 2\): -2\.5s/);
  });

  await check('the scores show on focus, for the keyboard', async () => {
    win.webContents.focus();
    await run('document.querySelector("#good-list .mark").focus({ focusVisible: true })');
    assert.equal((await row('good-list', 'ep01.mkv')).tipSeen, 'visible');
  });

  await check('a run that never got going returns to the form with the reason', async () => {
    await click('again');
    assert.equal(await shown('setup'), true);
    await run('document.querySelector("#method-menu [data-value=ALL]").click()');
    await click('run');
    await settle();
    assert.deepEqual(job.engines, { FFSUBSYNC: 2, ALASS: 1, AUTOSUBSYNC: 1 });
    await emit(
      { event: 'fatal', message: 'No subtitle files in there.' },
      { event: 'finished', code: 1, cancelled: false },
    );
    assert.equal(await shown('setup'), true);
    assert.equal(await text('status'), 'No subtitle files in there.');
    assert.equal(await run('document.getElementById("run").disabled'), false);
  });

  await check('a cancelled run keeps what it finished and names the rest', async () => {
    await click('run');
    await emit(
      { event: 'started', outputDir: '/out' },
      { event: 'found', videos: ['a.mkv', 'b.mkv'], subs: ['a.srt'] },
      { event: 'match', video: 'a.mkv', sub: 'a.srt', percent: 40, runnerUp: 1, confident: true },
      { event: 'video-done', video: 'a.mkv', sub: 'a.srt', status: 'ok' },
      { event: 'finished', code: null, cancelled: true },
    );
    assert.equal(await text('done-title'), 'Cancelled. 1 of 2 videos aligned');
    assert.equal((await row('left-list', 'b.mkv')).mark, null);
  });

  await check('cancel is a no-op when nothing is running', async () => {
    assert.equal(await run('window.aligner.cancel()'), false);
  });

  /* The window is a page of app chrome and has to read as the site. Both
     checks below are for failures that leave a perfectly working window:
     a face the CSP blocked just falls back to Georgia, and a scheme file that
     did not load just leaves the warm Dark palette in place. Neither throws,
     neither shows up in review, and both are only visible next to the site. */

  await check('the site UI faces really load — nothing is blocked by the CSP', async () => {
    const faces = await run(`(async () => {
      await document.fonts.ready;
      return {
        inter: document.fonts.check('400 14px Inter'),
        literata: document.fonts.check('600 28px Literata'),
        h1: getComputedStyle(document.querySelector('h1')).fontFamily,
        body: getComputedStyle(document.body).fontFamily,
      };
    })()`);
    assert.equal(faces.inter, true, 'Inter did not load — check `font-src` in the CSP');
    assert.equal(faces.literata, true, 'Literata did not load — check `font-src` in the CSP');
    assert.match(faces.h1, /^Literata/);
    assert.match(faces.body, /^Inter/);
    const blocked = console_.filter((line) => /Content Security Policy/i.test(line));
    assert.deepEqual(blocked, [], `CSP blocked something:\n${blocked.join('\n')}`);
  });

  await check('it wears the scheme the site is showing', async () => {
    const ground = () => run('getComputedStyle(document.body).backgroundColor');
    assert.equal(await ground(), 'rgb(16, 16, 16)', 'site-schemes.css did not load over tokens.css');
    const wear = (on) => siteView.webContents.executeJavaScript(
      `document.documentElement.classList.toggle('color-scheme-contrast', ${on}); true`,
    );
    await wear(true);
    await waitFor(async () => (await ground()) === 'rgb(255, 255, 255)', 'the contrast ground');
    await wear(false);
    await waitFor(async () => (await ground()) === 'rgb(16, 16, 16)', 'the mono ground');
  });

  await check('leaving hides it and coming back finds it as it was', async () => {
    await post('close-aligner');
    await waitFor(async () => !(await onScreen()), 'the pane to hide');
    assert.ok(await run('document.querySelectorAll("#good-list .row").length') > 0);
    await post('open-aligner', { left: 0.064 });
    await waitFor(onScreen, 'the pane to come back');
    assert.equal(order()[1], win);
    assert.ok(await run('document.querySelectorAll("#good-list .row").length') > 0, 'the results were lost');
  });

  await check('a new document in the site hides it', async () => {
    floatingWindow.reloadSite();
    await waitFor(async () => !(await onScreen()), 'the pane to hide');
  });

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  site.close();
  for (const open of BrowserWindow.getAllWindows()) open.destroy();
  /* Best effort. Chromium still holds handles on its own GPU cache inside this
     directory at exit, so on Windows the unlink raises EPERM — which, thrown
     from here, would replace a clean pass with a stack trace and a non-zero
     exit. It is a mkdtemp directory; the OS reclaims it. */
  try {
    fs.rmSync(userData, { recursive: true, force: true });
  } catch { /* see above */ }
  app.exit(failed ? 1 : 0);
}).catch((error) => {
  console.error(error);
  app.exit(1);
});
