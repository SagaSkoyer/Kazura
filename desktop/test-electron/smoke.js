'use strict';

/* End-to-end smoke test, run inside Electron.
 *
 * This lives in test-electron/ rather than test/ because `npm test` is bare
 * `node --test`, whose file discovery sweeps everything under a directory
 * named `test` — and this file requires Electron, so discovery would find it,
 * run it under plain node and fail. (Bare discovery is itself deliberate:
 * Node 20 searches a directory argument but cannot glob, Node 22 globs but
 * rejects a directory, and no-arguments is the one form both agree on.)
 *
 * The unit tests under test/*.test.js cover the pure modules — the Lens
 * parser, the line joining, the rect maths, the settings schema. They cannot
 * cover the three joins that actually carry a capture, because each one needs
 * a running Electron with a display:
 *
 *   1. desktopCapturer really returns an image for each display, and cropping
 *      it produces a PNG of the size the rect asked for.
 *   2. The overlay's drag really resolves to a rect in the coordinates
 *      capture.js expects.
 *   3. Recognised text really reaches a page through the preload bridge, via
 *      the ready handshake — including when the page is still loading.
 *
 * Those three are the whole product, and all three fail silently when they
 * break: a wrong scale factor reads the wrong pixels, a broken bridge just
 * never fills the reader in. So they are tested against a local stub of the
 * Kazura page rather than trusted.
 *
 *     npm run test:electron        (needs a display; xvfb-run on CI)
 */

const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const { app, BrowserWindow } = require('electron');

/* There is no GPU on a CI runner, and the software fallback fills the log with
 * initialization errors that look like failures and are not. */
app.disableHardwareAcceleration();

/* The other half of running headless is `--no-sandbox`, and it has to be on the
 * real command line — it is in the `test:electron` script. Chromium checks it
 * in its main delegate, before any JavaScript runs, so appendSwitch() here is
 * too late: the process is already gone. It is on the test script and not on
 * the app because it is a harness concern (Ubuntu 23.10+ restricts the
 * unprivileged user namespaces the sandbox needs, and a container often runs as
 * root); the shipped companion keeps its sandbox. */

/* A private userData directory, so a developer's real settings are neither
   read nor written by the test. */
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'kazura-smoke-'));
app.setPath('userData', userData);

/* Electron quits by itself once the last window closes UNLESS something is
   listening for this — and the overlay test closes every window it opened.
   Without this the harness exits mid-run, reporting success for the tests that
   had already printed. The real app registers its own handler in main.js and
   never hits this, because the floating window is hidden during a capture
   rather than closed. */
app.on('window-all-closed', () => {});

const { captureDisplays, cropToPng } = require('../src/main/capture');
const { selectRegion } = require('../src/main/overlay');
const floatingWindow = require('../src/main/floating-window');
const extensionHost = require('../src/main/extension-host');

/* Scheme privileges are read at startup, as in main.js. */
extensionHost.registerScheme();
const ipc = require('../src/main/ipc');
const settings = require('../src/main/settings');

const results = [];

/* Every wait in here is bounded, and that is not belt-and-braces — it is the
 * difference between a red X in ninety seconds and a job that sits on a runner
 * until GitHub's six-hour limit. This suite drives a real windowing system
 * through Xvfb; when something does not come back (a renderer that failed to
 * bind its preload, an overlay that never loads) there is nothing to observe
 * it but a clock.
 *
 * The timeouts are per check as well as global, so a failure says WHICH check
 * stopped responding instead of just that the suite did. */
const CHECK_TIMEOUT_MS = 45000;
const SUITE_TIMEOUT_MS = 180000;

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${label}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const watchdog = setTimeout(() => {
  console.error('\nwatchdog: the suite did not finish within %ds — exiting', SUITE_TIMEOUT_MS / 1000);
  const done = new Set(results.map((result) => result.name));
  console.error('completed: %s', [...done].join(', ') || '(none)');
  app.exit(1);
}, SUITE_TIMEOUT_MS);

async function check(name, run) {
  try {
    await withTimeout(Promise.resolve().then(run), CHECK_TIMEOUT_MS, name);
    results.push({ name, ok: true });
    console.log(`ok   ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.error(`FAIL ${name}\n     ${error.stack || error.message}`);
  }
}

/* The stub stands in for client/src/pages/quick-reader.tsx: it implements the
   page half of the protocol exactly as `client/src/lib/desktop-companion.ts`
   does, and records what arrives. If the two ever disagree this test keeps
   passing while the real page breaks — which is why both files carry the
   "these are one protocol" comment. */
const STUB_PAGE = `<!doctype html><meta charset="utf-8"><title>stub</title><body>
<script>
  window.__received = [];
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== 'kazura-desktop' || data.direction !== 'host') return;
    /* Captured text only: the host also sends every page its state and a
       capture's progress (for the desktop sidebar and Settings page), and
       those are not what these tests are about. */
    if (data.type !== 'text' && data.type !== 'lookup') return;
    window.__received.push(data);
  });
  /* The stub server answers every path with this page, so it announces
     whichever of the two pages it is standing in for. */
  window.postMessage(
    {
      source: 'kazura-desktop',
      direction: 'page',
      type: window.location.pathname === '/word-lookup' ? 'word-lookup-ready' : 'quick-reader-ready',
    },
    window.location.origin,
  );
</script></body>`;

/* A build of the site from BEFORE the bridge existed — which is what is
   deployed the day the companion ships. It answers no handshake, so the only
   way in is the preload's compatibility path: fill the reader's own input and
   press its own Parse button. Deliberately carries no data-quick-reader-*
   hooks, so this exercises the shape matching that old builds actually need. */
const LEGACY_PAGE = `<!doctype html><meta charset="utf-8"><title>legacy</title><body>
<main>
  <textarea rows="4"></textarea>
  <button type="button">Clear</button>
  <button type="button">Parse</button>
</main>
<script>
  window.__parsed = 0;
  document.querySelectorAll('button').forEach((button) => {
    if (button.textContent.trim() === 'Parse') {
      button.addEventListener('click', () => { window.__parsed += 1; });
    }
  });
</script></body>`;

function startSite(page, delayMs) {
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      setTimeout(() => {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end(page);
      }, delayMs);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function startStubSite() {
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      /* Delayed deliberately: a grab can land while the page is still
         loading, and holding the text until the handshake is the behaviour
         under test. */
      setTimeout(() => {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end(STUB_PAGE);
      }, 150);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function waitFor(predicate, { timeout = 8000, label = 'condition' } = {}) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = async () => {
      try {
        if (await predicate()) return resolve();
      } catch {
        /* keep polling — a page mid-navigation throws on executeJavaScript */
      }
      if (Date.now() - started > timeout) return reject(new Error(`timed out waiting for ${label}`));
      setTimeout(poll, 50);
    };
    poll();
  });
}

/* Open the picker, drive it, and guarantee its windows are gone afterwards.
 *
 * The teardown is the important half. An overlay window is full-screen and
 * always-on-top, so one left behind by a failed check sits over every check
 * after it and turns a single failure into a cascade of them. Destroying the
 * windows also resolves selectRegion's own promise (it finishes with null once
 * they are all closed), so nothing is left pending either. */
async function drivenSelection(captures, drive) {
  const before = new Set(BrowserWindow.getAllWindows().map((window) => window.id));
  const pending = selectRegion(captures);

  const newWindows = () =>
    BrowserWindow.getAllWindows().filter((window) => !before.has(window.id));

  try {
    let overlay;
    await waitFor(
      () => {
        /* Readiness is "showing the overlay page and finished", NOT merely
           "not loading".
           `selectRegion` issues `loadFile` as its last statement, so between
           the BrowserWindow being constructed and that call there is a gap
           where the window exists, its frame is an empty about:blank, and
           isLoading() is already false. Driving THAT frame fires
           executeJavaScript at a document which loadFile then navigates away,
           and the promise it returned never settles — which is the hang that
           was written up as a known flake. Requiring the URL closes the gap. */
        overlay = newWindows().find(
          (window) =>
            window.webContents.getURL().includes('overlay.html') && !window.webContents.isLoading(),
        );
        return Boolean(overlay);
      },
      { label: 'the overlay window' },
    );
    /* Deliberately not awaited on its own. If the overlay answers and tears
       itself down while executeJavaScript is still in flight, that promise
       targets a destroyed frame and never settles — so the selection is what
       is waited on, and the driver's own result only matters when it fails
       first. */
    const driven = drive(overlay).catch((error) => ({ driveError: error }));
    const outcome = await Promise.race([
      withTimeout(pending, 15000, 'the overlay to answer'),
      driven.then((result) =>
        result && result.driveError
          ? Promise.reject(result.driveError)
          : new Promise(() => {}),
      ),
    ]);
    return outcome;
  } finally {
    for (const window of newWindows()) {
      if (!window.isDestroyed()) window.destroy();
    }
  }
}

/* Drive a drag the way a pointer would: the overlay binds pointerdown,
 * pointermove and pointerup on window itself. */
function dragScript(from, to) {
  return `
    const fire = (type, x, y) => window.dispatchEvent(
      new PointerEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true }),
    );
    fire('pointerdown', ${from[0]}, ${from[1]});
    fire('pointermove', ${to[0]}, ${to[1]});
    fire('pointerup', ${to[0]}, ${to[1]});
    true;
  `;
}

/* A Bulk Align Subtitles toolchain made of stubs, so the player's align button can be
 * pressed without ~400 MB of wheels. align_subs.py itself is the real one. Each
 * engine gives the first cue a start of its own, which is how the check tells
 * whose answer it is looking at. Methods 2 and 3 wait for a file to appear, so
 * the time while they are still running can be looked at; answers the function
 * that lets them go, or holds them again. */
function fakeAlignToolchain() {
  const tools = path.join(userData, 'align-tools');
  const bin = path.join(tools, 'venv', 'bin');
  const alass = path.join(tools, 'alass', 'alass-windows64', 'bin');
  const onPath = path.join(userData, 'stub-bin');
  for (const dir of [bin, alass, onPath]) fs.mkdirSync(dir, { recursive: true });
  const script = (file, body) => fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });

  const gate = path.join(userData, 'engines-may-finish');
  const wait = `while [ ! -f '${gate}' ]; do sleep 0.05; done; `;

  const { execFileSync } = require('node:child_process');
  const python = execFileSync('python3', ['-c', 'import sys; print(sys.executable)']).toString().trim();
  fs.symlinkSync(python, path.join(bin, 'python'));
  script(path.join(bin, 'ffsubsync'), 'sed "s/00:00:01,100/00:00:01,200/" "$3" > "$5"');
  script(path.join(alass, 'alass-cli.exe'), `${wait}sed "s/00:00:01,100/00:00:01,300/" "$2" > "$3"`);
  /* Read by its report rather than its file, and it exits 1 on a fit it doubts,
     which is kept all the same. */
  script(path.join(bin, 'autosubsync'), `${wait}cp "$2" "$3"; ` +
    'echo "optimal shift: 0.3 seconds, skew: 1/1"; echo "quality of fit: 0.5, threshold 0.75"; exit 1');
  script(path.join(onPath, 'ffmpeg'), 'for last; do :; done; [ "$last" = -version ] || echo wav > "$last"');
  script(path.join(onPath, 'ffprobe'), `echo '{"streams":[{"codec_type":"audio","index":1}]}'`);
  process.env.PATH = `${onPath}${path.delimiter}${process.env.PATH}`;
  fs.copyFileSync(
    path.join(__dirname, '..', 'python', 'requirements.txt'),
    path.join(tools, '.requirements.snapshot'),
  );
  return (go) => (go ? fs.writeFileSync(gate, '') : fs.rmSync(gate, { force: true }));
}

app.whenReady().then(async () => {
  settings.load();
  /* The real handlers, not a stand-in — the ready handshake that the bridge
     test depends on is one of them. */
  ipc.register({});

  let captures = [];

  await check('every display is captured, at its physical size', async () => {
    captures = await captureDisplays();
    assert.ok(captures.length >= 1, 'no display was captured');
    for (const capture of captures) {
      assert.ok(!capture.image.isEmpty(), 'the captured image is empty');
      assert.ok(capture.factor > 0, 'the measured scale factor is not positive');
      /* The factor must be the ratio between the image and the display's CSS
         size, whatever Electron actually returned for thumbnailSize. */
      assert.equal(capture.size.width, capture.image.getSize().width);
      assert.ok(
        Math.abs(capture.size.width / capture.display.size.width - capture.factor) < 1e-6,
        'the factor does not match the image',
      );
    }
  });

  await check('a crop comes out as a PNG of the requested size', async () => {
    const capture = captures[0];
    const rect = { x: 10, y: 20, width: 120, height: 60 };
    const png = cropToPng(capture, rect);
    assert.ok(Buffer.isBuffer(png) && png.length > 0);
    /* PNG magic. */
    assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    /* IHDR carries width and height as big-endian uint32 at bytes 16 and 20. */
    assert.equal(png.readUInt32BE(16), Math.round(rect.width * capture.factor));
    assert.equal(png.readUInt32BE(20), Math.round(rect.height * capture.factor));
  });

  await check('a crop against the screen edge is clamped, not thrown', async () => {
    const capture = captures[0];
    const edge = {
      x: capture.display.size.width - 30,
      y: capture.display.size.height - 20,
      width: 60,
      height: 40,
    };
    const png = cropToPng(capture, edge);
    assert.ok(png.length > 0);
    assert.ok(png.readUInt32BE(16) <= capture.size.width);
  });

  await check('a crop follows the reported viewport, not the display size', async () => {
    const capture = captures[0];
    const rect = { x: 0, y: 0, width: 100, height: 50 };

    /* Half-size viewport: every CSS pixel is worth two image pixels, so the
       same rect must crop to twice the size. If this ever tracks display.size
       again it will come back unchanged. */
    const half = {
      width: Math.round(capture.display.size.width / 2),
      height: Math.round(capture.display.size.height / 2),
    };
    const atHalf = cropToPng(capture, rect, half);
    const atFull = cropToPng(capture, rect, capture.display.size);

    assert.equal(atHalf.readUInt32BE(16), atFull.readUInt32BE(16) * 2);
    assert.equal(atHalf.readUInt32BE(20), atFull.readUInt32BE(20) * 2);
  });

  await check('a drag on the overlay resolves to a rect in display coordinates', async () => {
    const selection = await drivenSelection(captures, (overlay) =>
      overlay.webContents.executeJavaScript(dragScript([120, 80], [400, 260])),
    );
    assert.ok(selection, 'the overlay cancelled instead of selecting');
    assert.deepEqual(selection.rect, { x: 120, y: 80, width: 280, height: 180 });
    /* The overlay must report the viewport it measured, because that is the
       denominator capture.js scales by — assuming display.size instead is what
       put the undimmed region and the cropped region in different places.

       It is deliberately NOT asserted equal to display.size. It is not: this
       runs at scale factor 1 under Xvfb and the window still comes back one
       pixel short on each axis (1599x899 against a 1600x900 display), which is
       the discrepancy the fix exists for and would be larger on a
       fractionally-scaled display. Asserted close, so a viewport that is
       wildly wrong still fails. */
    const { size } = selection.capture.display;
    assert.ok(selection.viewport.width > 0 && selection.viewport.height > 0);
    assert.ok(Math.abs(selection.viewport.width - size.width) <= 8, 'viewport width is implausible');
    assert.ok(Math.abs(selection.viewport.height - size.height) <= 8, 'viewport height is implausible');
    /* And the rect the overlay produced has to crop cleanly. */
    assert.ok(cropToPng(selection.capture, selection.rect, selection.viewport).length > 0);
  });

  await check('a click with no drag cancels rather than grabbing a sliver', async () => {
    const selection = await drivenSelection(captures, (overlay) =>
      overlay.webContents.executeJavaScript(dragScript([200, 200], [202, 201])),
    );
    assert.equal(selection, null);
  });

  await check('the picker stays open with one window per display', async () => {
    /* Two windows from one display: what matters is that there are two, since
       the second taking focus from the first used to cancel the capture. */
    const { BrowserWindow: Windows, globalShortcut } = require('electron');
    const before = new Set(Windows.getAllWindows().map((window) => window.id));
    const overlays = () => Windows.getAllWindows().filter((window) => !before.has(window.id));
    let answered = false;
    const pending = selectRegion([captures[0], captures[0]]).then((value) => {
      answered = true;
      return value;
    });
    try {
      await waitFor(
        () => overlays().length === 2 && overlays().every((window) => window.isVisible()),
        { label: 'both overlay windows' },
      );
      /* Focus moving between them, whatever the window manager did above. */
      for (const window of overlays()) {
        window.focus();
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(answered, false, 'a focus change cancelled the capture');
      }
      overlays()[1].webContents.executeJavaScript(dragScript([120, 80], [400, 260])).catch(() => {});
      const selection = await withTimeout(pending, 15000, 'the second overlay to answer');
      assert.deepEqual(selection?.rect, { x: 120, y: 80, width: 280, height: 180 });
      assert.equal(overlays().length, 0, 'an overlay window was left open');
      assert.equal(globalShortcut.isRegistered('Escape'), false, 'Escape was left registered');
    } finally {
      for (const window of overlays()) window.destroy();
    }
  });

  const { server, port } = await startStubSite();
  settings.update({ siteUrl: `http://127.0.0.1:${port}` });

  await check('text reaches the page through the preload bridge', async () => {
    floatingWindow.create();
    const host = floatingWindow.get();
    await waitFor(() => host && !host.isDestroyed(), { label: 'the floating window' });

    /* Delivered immediately, while the stub is still being served — so this
       exercises the hold-until-ready path rather than the fast one. */
    floatingWindow.deliverText('これはテストです', { autoParse: true });

    const view = host.contentView.children[0];
    await waitFor(
      async () => {
        const count = await view.webContents.executeJavaScript('window.__received ? window.__received.length : 0');
        return count > 0;
      },
      { label: 'the page to receive the text' },
    );

    const received = await view.webContents.executeJavaScript('window.__received[0]');
    assert.equal(received.type, 'text');
    assert.equal(received.text, 'これはテストです');
    assert.equal(received.autoParse, true);
    assert.equal(received.direction, 'host');
  });

  await check('a word lookup is delivered to the Word Lookup page, not the Quick Reader', async () => {
    const view = floatingWindow.get().contentView.children[0];
    floatingWindow.deliverText('食べました', { autoParse: true, target: 'word-lookup' });

    await waitFor(
      async () => {
        const state = await view.webContents.executeJavaScript(
          '({ path: location.pathname, count: window.__received ? window.__received.length : 0 })',
        );
        return state.path === '/word-lookup' && state.count > 0;
      },
      { label: 'the Word Lookup page to receive the text' },
    );

    const received = await view.webContents.executeJavaScript('window.__received[0]');
    assert.equal(received.type, 'lookup');
    assert.equal(received.text, '食べました');
  });

  await check('a page that predates the bridge is filled and parsed directly', async () => {
    const legacy = await startSite(LEGACY_PAGE, 0);
    try {
      settings.update({ siteUrl: `http://127.0.0.1:${legacy.port}` });
      const view = floatingWindow.get().contentView.children[0];
      await waitFor(
        async () => (await view.webContents.executeJavaScript('!!document.querySelector("textarea")')) === true,
        { label: 'the legacy page' },
      );

      floatingWindow.deliverText('走れメロス', { autoParse: true });

      /* The preload waits out its handshake grace period before concluding the
         page does not speak the protocol, so this is deliberately patient. */
      await waitFor(
        async () => (await view.webContents.executeJavaScript('window.__parsed > 0')) === true,
        { label: 'the legacy page to be filled and parsed', timeout: 15000 },
      );

      const value = await view.webContents.executeJavaScript('document.querySelector("textarea").value');
      assert.equal(value, '走れメロス');
      assert.equal(await view.webContents.executeJavaScript('window.__parsed'), 1);
    } finally {
      legacy.server.close();
    }
  });

  /* The bar is a view of its own ABOVE the page, not a strip laid over it: the
     page used to run underneath, where it could be seen but not clicked. */
  await check('the page starts where the title bar ends, and never moves for a notice', async () => {
    const host = floatingWindow.get();
    const [site, controls] = host.contentView.children;
    const bar = () =>
      controls.webContents.executeJavaScript("document.getElementById('bar').getBoundingClientRect().height");
    const { height } = host.getContentBounds();
    const barHeight = await bar();
    const below = () => assert.deepEqual(
      [site.getBounds().y, site.getBounds().height],
      [barHeight, height - barHeight],
    );
    assert.ok(barHeight > 0);
    below();

    await waitFor(() => controls.getBounds().height === barHeight, { label: 'the last notice to fade', timeout: 12000 });
    floatingWindow.sendStatus({ kind: 'busy', text: 'A failure with a good deal to say. '.repeat(8) });
    await waitFor(() => controls.getBounds().height > barHeight, { label: 'a long notice to hang below the bar' });
    below();
    floatingWindow.sendStatus({ kind: 'ok', text: '' });
    await waitFor(() => controls.getBounds().height === barHeight, { label: 'the bar to shrink back' });

    /* The OCR Reader's two panes share what is left, and so does its overlay. */
    const browse = floatingWindow.openBrowse('about:blank');
    try {
      floatingWindow.setSplit(0.5);
      assert.equal(browse.getBounds().y, barHeight);
      assert.equal(site.getBounds().y, barHeight + browse.getBounds().height);
      assert.equal(browse.getBounds().height + site.getBounds().height, height - barHeight);
      floatingWindow.setOverlay(true);
      below();
    } finally {
      floatingWindow.closeBrowse();
    }
    below();
  });

  await check('the bar takes the sidebar colour exactly over the sidebar', async () => {
    const [site, controls] = floatingWindow.get().contentView.children;
    const split = () => controls.webContents.executeJavaScript(
      "getComputedStyle(document.getElementById('bar'), '::before').width");
    const becomes = (want, label) => waitFor(async () => (await split()) === want, { label });
    const run = (code) => site.webContents.executeJavaScript(`${code}; true`);

    await becomes('0px', 'no sidebar');
    await run(`document.body.insertAdjacentHTML('beforeend',
      '<aside class="site-sidebar" style="width:64px;height:9px;padding:4px;box-sizing:border-box"></aside>')`);
    await becomes('64px', 'the rail');
    await run("document.querySelector('.site-sidebar').style.width = '240px'");
    await becomes('240px', 'the full sidebar');
    floatingWindow.openBrowse('about:blank');
    await becomes('0px', 'the OCR Reader');
    floatingWindow.closeBrowse();
    await becomes('240px', 'the sidebar again');
    await run("document.querySelector('.site-sidebar').remove()");
    await becomes('0px', 'the sidebar gone');
  });

  await check('a drag moves the window without resizing it', async () => {
    const host = floatingWindow.get();
    const { screen } = require('electron');
    const real = screen.getCursorScreenPoint;
    let cursor = { x: 500, y: 100 };
    screen.getCursorScreenPoint = () => cursor;
    const before = host.getBounds();
    try {
      floatingWindow.startDrag();
      cursor = { x: 440, y: 130 };
      await waitFor(() => host.getBounds().x === before.x - 60, { label: 'the window to follow the cursor' });
    } finally {
      floatingWindow.endDrag();
      screen.getCursorScreenPoint = real;
    }
    const after = { ...before, x: before.x - 60, y: before.y + 30 };
    assert.deepEqual(host.getBounds(), after);
    assert.deepEqual(settings.get().windowBounds, after);
  });

  /* CI's display has no window manager, which is what maximizes on Linux, so the
     window's own answers are stood in for. The wiring around them is real. */
  await check('the maximize button toggles, and a drag pulls the window loose', async () => {
    const host = floatingWindow.get();
    const controls = host.contentView.children[1];
    const { screen } = require('electron');
    const real = screen.getCursorScreenPoint;
    const normal = host.getBounds();
    const full = { x: 0, y: 0, width: 1600, height: 900 };
    let maximized = false;
    const become = (value) => { maximized = value; host.emit(value ? 'maximize' : 'unmaximize'); };
    host.isMaximized = () => maximized;
    host.maximize = () => become(true);
    host.unmaximize = () => become(false);
    host.getNormalBounds = () => normal;
    host.getBounds = () => (maximized ? full : Object.getPrototypeOf(host).getBounds.call(host));
    const press = () => controls.webContents.executeJavaScript("document.getElementById('maximize').click()");
    const titled = (want) => waitFor(
      async () => (await controls.webContents.executeJavaScript("document.getElementById('maximize').title")) === want,
      { label: `the button to say ${want}` },
    );
    let cursor = { x: 800, y: 10 };
    screen.getCursorScreenPoint = () => cursor;
    try {
      await press();
      await titled('Restore');
      await press();
      await titled('Maximize');

      await press();
      await titled('Restore');
      floatingWindow.startDrag();
      cursor = { x: 802, y: 10 };
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(maximized, true, 'a click on the bar restored the window');
      cursor = { x: 820, y: 60 };
      await titled('Maximize');
      const want = { ...normal, x: Math.round(800 - normal.width / 2) + 20, y: 50 };
      await waitFor(() => host.getBounds().x === want.x, { label: 'the window to come loose under the cursor' });
      assert.deepEqual(host.getBounds(), want);
    } finally {
      floatingWindow.endDrag();
      screen.getCursorScreenPoint = real;
      for (const key of ['isMaximized', 'maximize', 'unmaximize', 'getNormalBounds', 'getBounds']) delete host[key];
      host.setBounds(normal);
    }
  });

  await check('the page can go fullscreen, and the bar gives way until it leaves', async () => {
    const host = floatingWindow.get();
    const [site, controls] = host.contentView.children;
    const before = site.getBounds();
    const saved = host.getNormalBounds();
    /* `true`: requestFullscreen needs a user gesture. */
    await site.webContents.executeJavaScript('document.documentElement.requestFullscreen()', true);
    await waitFor(() => host.isFullScreen() && site.getBounds().y === 0, { label: 'fullscreen' });
    await waitFor(
      () => site.getBounds().height === host.getContentBounds().height,
      { label: 'the page to fill the window' },
    );
    /* This Electron has no View#getVisible; the bar's own document knows. */
    const barShown = () => controls.webContents.executeJavaScript("document.visibilityState === 'visible'");
    await waitFor(async () => !(await barShown()), { label: 'the bar to go' });

    await site.webContents.executeJavaScript('document.exitFullscreen()', true);
    await waitFor(() => !host.isFullScreen() && site.getBounds().y === before.y, { label: 'leaving fullscreen' });
    await waitFor(
      () => site.getBounds().height === host.getContentBounds().height - before.y,
      { label: 'the page to sit below the bar again' },
    );
    await waitFor(barShown, { label: 'the bar to come back' });
    /* By hand: restoring the size is the window manager's job on Linux, and
       xvfb has none. */
    host.setBounds(saved);
  });

  await check('the companion identifies itself in the user agent', async () => {
    const view = floatingWindow.get().contentView.children[0];
    const ua = await view.webContents.executeJavaScript('navigator.userAgent');
    assert.match(ua, /KazuraDesktop\/\d/);
  });

  /* The local video player is extension/player.html itself, on a chrome.*
     adapter. Everything it does goes through runtime messaging to
     background.js, and from there to the offscreen document — so a broken
     adapter is a player that paints and then never answers a click. This
     drives each hop with no network: a message answered by the real
     background script, a storage write that announces itself, and a
     dictionary listing that has to stand up the offscreen document and OPFS
     to answer. */
  /* The Comics page's Lens requests cross the same bridge: the page posts a
     request it built, the preload lets through an id and a base64 body, and
     ipc.js hands it to ocr/lens-relay.js. The main process's fetch is stubbed
     here, so this proves the pass-through without calling Google. */
  await check('a Lens request from the page is relayed and answered', async () => {
    const view = floatingWindow.get().contentView.children[0];
    const realFetch = globalThis.fetch;
    const posted = [];
    globalThis.fetch = async (url, init) => {
      posted.push({ url, body: Buffer.from(init.body) });
      return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer };
    };
    try {
      const ask = (id, body) => view.webContents.executeJavaScript(`new Promise((resolve) => {
        const onMessage = (event) => {
          const data = event.data;
          if (!data || data.direction !== 'host' || data.type !== 'lens-result' || data.id !== ${JSON.stringify(id)}) return;
          window.removeEventListener('message', onMessage);
          resolve(data);
        };
        window.addEventListener('message', onMessage);
        window.postMessage({ source: 'kazura-desktop', direction: 'page', type: 'lens-request',
          id: ${JSON.stringify(id)}, body: ${JSON.stringify(body)} }, window.location.origin);
      })`);
      const answer = await ask('lens-smoke-1', Buffer.from([0x0a, 0x00]).toString('base64'));
      assert.equal(answer.ok, true);
      assert.equal(answer.body, Buffer.from([1, 2, 3]).toString('base64'));
      assert.equal(posted.length, 1);
      assert.match(posted[0].url, /lensfrontend-pa\.googleapis\.com/);
      assert.deepEqual([...posted[0].body], [0x0a, 0x00]);

      const refused = await ask('lens-smoke-2', Buffer.from('GET /').toString('base64'));
      assert.deepEqual([refused.ok, refused.error], [false, 'bad-request']);
      assert.equal(posted.length, 1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  /* The Comics library reads the user's own files by token. The OS dialog
     is stubbed with a temp file; the request crosses the real preload and
     ipc.js, and the page never sends or sees a path. */
  await check('a comic file is picked by token and read where it lies', async () => {
    const view = floatingWindow.get().contentView.children[0];
    const fsx = require('fs');
    const os = require('os');
    const tmp = fsx.mkdtempSync(path.join(os.tmpdir(), 'comic-smoke-'));
    const cbz = path.join(tmp, 'Volume.cbz');
    fsx.writeFileSync(cbz, Buffer.from('PK-comic-bytes'));
    const { dialog } = require('electron');
    const realDialog = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [cbz] });
    try {
      const ask = (fields) => view.webContents.executeJavaScript(`new Promise((resolve) => {
        const id = 'comic-smoke-' + Math.random().toString(36).slice(2);
        const onMessage = (event) => {
          const data = event.data;
          if (!data || data.direction !== 'host' || data.type !== 'comic-result' || data.id !== id) return;
          window.removeEventListener('message', onMessage);
          resolve(data);
        };
        window.addEventListener('message', onMessage);
        window.postMessage(Object.assign({ source: 'kazura-desktop', direction: 'page', id }, ${JSON.stringify(fields)}), window.location.origin);
      })`);
      const picked = await ask({ type: 'comic-pick', mode: 'files' });
      assert.equal(picked.ok, true, JSON.stringify(picked));
      assert.equal(picked.files.length, 1);
      assert.equal(picked.files[0].name, 'Volume.cbz');
      assert.ok(!JSON.stringify(picked).includes(tmp), 'the path must not reach the page');
      const token = picked.files[0].token;
      const read = await ask({ type: 'comic-read', token, start: 3, end: 8 });
      assert.equal(Buffer.from(read.body, 'base64').toString(), 'comic');
      const stat = await ask({ type: 'comic-stat', token });
      assert.deepEqual([stat.exists, stat.size], [true, 14]);
      const sneaky = await ask({ type: 'comic-read', token: '../../etc/passwd', start: 0, end: 4 });
      assert.deepEqual([sneaky.ok, sneaky.error], [false, 'bad-request']);
    } finally {
      dialog.showOpenDialog = realDialog;
    }
  });

  await check('the extension player runs on the hosted chrome.* adapter', async () => {
    const player = extensionHost.openPlayer();
    await player.ready;
    /* executeJavaScript's own errors do not say which snippet failed. */
    const run = (code) =>
      player.wc.executeJavaScript(code).catch((error) => {
        throw new Error(`${code.slice(0, 60)}…: ${error.message}`);
      });

    assert.equal(await run('typeof KazuraWordPopup'), 'object');
    assert.deepEqual(
      await run(`new Promise((resolve) => chrome.runtime.sendMessage({ type: 'GET_API_BASE' },
        (response) => resolve([response && response.ok, chrome.runtime.lastError || null])))`),
      [true, null],
    );
    assert.deepEqual(
      await run(`new Promise((resolve) => {
        chrome.storage.onChanged.addListener((changes) => resolve(changes.smoke));
        chrome.storage.local.set({ smoke: { n: 1 } });
      })`),
      { newValue: { n: 1 } },
    );
    assert.deepEqual(await run(`chrome.storage.local.get('smoke')`), { smoke: { n: 1 } });

    const listing = await run(`chrome.runtime.sendMessage({ type: 'DICT_LIST', payload: { language: 'Japanese' } })`);
    assert.equal(listing.ok, true, JSON.stringify(listing));
    assert.ok([...extensionHost.contexts.values()].some((c) => c.type === 'offscreen'));

    assert.match(
      await run(`chrome.tabCapture.getMediaStreamId({}).then(() => 'resolved', (e) => e.message)`),
      /not available in Kazura Desktop/,
    );

    /* Closing the last visible extension page takes the hidden background and
       offscreen windows with it. */
    player.win.close();
    await waitFor(() => extensionHost.contexts.size === 0, { label: 'the extension windows to close' });
  });

  /* The stubs are shell scripts; the shipped toolchain is Windows' own. */
  if (process.platform !== 'win32') {
    await check('the player aligns its primary track and switches to method 1', async () => {
      const release = fakeAlignToolchain();
      const video = path.join(userData, 'film.mp4');
      const subs = path.join(userData, 'film.ja.srt');
      fs.writeFileSync(video, 'not really a video');
      /* Long enough to cross a pipe's chunk size mid-character. */
      const cues = Array.from({ length: 1500 }, (_, i) => {
        const at = `00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`;
        return `${i + 1}\n${at},100 --> ${at},900\nあ日本語の字幕${i}\n`;
      }).slice(1);
      fs.writeFileSync(subs, cues.join('\n'));
      const english = path.join(userData, 'film.en.srt');
      fs.writeFileSync(english, '1\n00:00:01,000 --> 00:00:01,800\nfirst\n\n2\n00:00:05,000 --> 00:00:05,800\nlater\n');
      const before = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('kazura-align-'));

      const player = extensionHost.openPlayer();
      await player.ready;
      const run = (code) => player.wc.executeJavaScript(code);
      const button = () => run(`(() => {
        const btn = document.querySelector('.player__align');
        return btn && { phase: btn.dataset.phase, title: btn.title, disabled: btn.disabled,
                        next: btn.nextElementSibling.className };
      })()`);

      /* Through the real file input: only a File from there has a path. */
      const cdp = player.wc.debugger;
      cdp.attach();
      await waitFor(() => run(`!!document.querySelector('input[type=file][multiple]')`), { label: 'the splash' });
      const { root } = await cdp.sendCommand('DOM.getDocument');
      const { nodeId } = await cdp.sendCommand('DOM.querySelector', {
        nodeId: root.nodeId, selector: 'input[type=file][multiple]',
      });
      await cdp.sendCommand('DOM.setFileInputFiles', { nodeId, files: [video, subs, english] });
      cdp.detach();
      await waitFor(async () => Boolean(await button()), { label: 'the player bar' });

      assert.equal((await button()).disabled, true, 'pressable with no primary track');
      /* The pickers are greyed out until the file's own tracks are known. */
      await waitFor(() => run('!subtitleTracksSettling()'), { timeout: 20000, label: 'the file probe' });
      await run(`setPrimaryTrack('file:film.ja.srt'); setSecondaryTrack('file:film.en.srt')`);
      /* The secondary's id and start times, to the millisecond. */
      const secondary = () => run(`[state.secondaryId,
        ...secondaryTrack().cues.map((c) => Math.round(c.start * 1000))]`);
      assert.deepEqual(await button(), {
        phase: 'idle',
        title: "Align selected primary subtitle track with video's audio track",
        disabled: false,
        next: 'player__gear player__parse',
      });

      await run(`document.querySelector('.player__align').click()`);
      assert.deepEqual([(await button()).phase, (await button()).disabled], ['busy', true]);
      await waitFor(async () => (await button()).phase !== 'busy', { timeout: 20000, label: 'the alignment' });

      /* Method 1 is in use while the other two are held back. */
      const menu = (label) => run(`[...document.querySelector('.player__dd-btn[title="${label}"]')
        .nextElementSibling.querySelectorAll('.player__dd-item')]
        .filter((row) => row.textContent.startsWith('Aligned'))
        .map((row) => [row.textContent, row.disabled, !!row.querySelector('.player__dd-spinner svg')])`);
      const waiting = [
        ['Aligned (method 2) - generating...', true, true],
        ['Aligned (method 3) - generating...', true, true],
      ];
      assert.equal((await button()).phase, 'done');
      assert.equal(await run('primaryTrack().label'), 'Aligned (method 1)');
      assert.deepEqual(await menu('Primary'), [['Aligned (method 1)', false, false], ...waiting]);
      assert.deepEqual(await menu('Secondary'), waiting);
      /* The stub moves only the primary's first cue, so only the secondary cue
         beside it moves. */
      assert.deepEqual(await secondary(), ['shifted', 1100, 5000]);

      /* With the menu open, and the reader gone back to the original track. */
      await run(`setPrimaryTrack('file:film.ja.srt');
        document.querySelector('.player__dd-btn[title="Primary"]').click()`);
      release(true);
      await waitFor(() => run('alignRun === null'), { timeout: 20000, label: 'methods 2 and 3' });
      assert.deepEqual(await menu('Primary'),
        [1, 2, 3].map((n) => [`Aligned (method ${n})`, false, false]));
      assert.equal(await run(`!!document.querySelector('.player__dd-menu:not(.hidden)')`), true,
        'the open menu closed when a track arrived');
      assert.equal(await run('state.primaryId'), 'file:film.ja.srt', 'a later method took the slot');
      assert.deepEqual(await secondary(), ['file:film.en.srt', 1000, 5000]);
      await run(`setPrimaryTrack('aligned:ALASS')`);
      assert.deepEqual(await secondary(), ['shifted', 1200, 5000]);
      await run(`setPrimaryTrack('aligned:FFSUBSYNC')`);
      assert.deepEqual(await secondary(), ['shifted', 1100, 5000]);

      assert.equal(await run('state.subtitleError'), '');
      const done = await button();
      assert.deepEqual([done.phase, done.title, done.disabled],
        ['done', 'Aligned subtitle tracks generated', false]);
      assert.deepEqual(
        await run(`state.subTracks.filter((t) => t.kind === 'aligned').map((t) => [t.label, t.cues[0].start])`),
        [['Aligned (method 1)', 1.2], ['Aligned (method 2)', 1.3], ['Aligned (method 3)', 1.4]],
      );
      assert.equal(await run('primaryTrack().label'), 'Aligned (method 1)');
      assert.equal(
        await run(`trackById('aligned:FFSUBSYNC').cues.every((c, i) => c.text === 'あ日本語の字幕' + (i + 1))`),
        true, 'the text did not survive the pipe',
      );

      /* A split and a stretch, with the first cue pushed off the start. */
      assert.deepEqual(await run(`(() => {
        const cue = (text, start, end) => ({ text, start, end });
        const before = [cue('a', 1, 2), cue('b', 10, 12), cue('a', 100, 102), cue('c', 200, 202)];
        const after = [cue('b', 5, 7), cue('a', 110, 112), cue('c', 212, 214)];
        return shiftCues([cue('x', 1, 2), cue('y', 10.5, 11.5), cue('z', 97, 99), cue('w', 203, 204)],
          cueShifts(before, after)).map((c) => [c.text, c.start, c.end]);
      })()`), [['y', 5.5, 6.5], ['z', 107, 109], ['w', 215, 216]]);

      /* A generated translation of the original track, and one whose cues are
         still loading when the alignment lands, are carried too. */
      assert.deepEqual(await run(`(() => {
        const source = trackById('file:film.ja.srt');
        state.subTracks.push({ id: 'translated:x', kind: 'translated', label: 'English translation',
          lang: 'en', cues: source.cues.map((c) => ({ ...c, text: 'T' })), parsed: [],
          inFlight: new Set(), sourceTrackId: source.id });
        commitPrimaryTrack(source.id);
        commitSecondaryTrack('translated:x');
        commitPrimaryTrack('aligned:FFSUBSYNC');
        const shifted = [state.secondaryId, secondaryTrack().cues[0].start.toFixed(1)];
        commitPrimaryTrack(source.id);
        const back = state.secondaryId;
        state.subTracks = state.subTracks.filter((t) => t.id !== 'translated:x');
        return [...shifted, back];
      })()`), ['shifted', '1.2', 'translated:x']);
      assert.deepEqual(await run(`(async () => {
        const track = trackById('file:film.en.srt');
        const filling = fillEmbeddedTrackInBackground(track, 'secondary', NO_TRACK_ID);
        state.shiftSecondaryOnLoad = track.id;
        commitPrimaryTrack('aligned:FFSUBSYNC', { aligned: true });
        await filling;
        return [state.secondaryId, trackById(state.secondaryId).sourceTrackId];
      })()`), ['shifted', 'file:film.en.srt']);

      /* Again: declined does nothing; accepted starts from the original track,
         not from the aligned one that is now selected. */
      await run(`window.confirm = (text) => { window.__asked = text; return false; };
        document.querySelector('.player__align').click()`);
      assert.equal(await run('window.__asked'), 'Re-generate aligned subtitle tracks?');
      assert.equal((await button()).phase, 'done');
      await run(`window.confirm = () => true; document.querySelector('.player__align').click()`);
      assert.equal((await button()).phase, 'busy');
      await waitFor(() => run('alignRun === null'), { timeout: 20000, label: 'the second alignment' });
      assert.deepEqual(
        await run(`state.subTracks.filter((t) => t.kind === 'aligned').map((t) => [t.cues[0].start, t.sourceTrackId])`),
        [1.2, 1.3, 1.4].map((start) => [start, 'file:film.ja.srt']),
      );

      /* Pressing again before the run is over replaces it. */
      release(false);
      await run(`document.querySelector('.player__align').click()`);
      await waitFor(async () => (await button()).phase === 'done', { timeout: 20000, label: 'method 1' });
      await run(`document.querySelector('.player__align').click()`);
      assert.equal(await run('state.subTracks.some((t) => t.generating)'), false);
      await waitFor(async () => (await button()).phase === 'done', { timeout: 20000, label: 'method 1 again' });
      assert.deepEqual(await menu('Secondary'), waiting);

      /* Leaving the video abandons a run, and nothing is left on disk. */
      await run('backToSplash()');
      assert.equal(await run('state.aligning'), false);
      assert.equal(fs.readFileSync(video, 'utf8'), 'not really a video');
      await waitFor(
        () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('kazura-align-')).length === before.length,
        { label: 'the work folders to be deleted' },
      );
      player.win.close();
    });
  }

  server.close();

  clearTimeout(watchdog);
  const failed = results.filter((result) => !result.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  app.exit(failed.length ? 1 : 0);
});

/* A throw before app.exit would otherwise hang the runner forever. */
process.on('uncaughtException', (error) => {
  console.error('uncaught:', error);
  app.exit(1);
});
