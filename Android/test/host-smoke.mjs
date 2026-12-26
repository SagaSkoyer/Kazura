/* Smoke test for the Watch tab's chrome.* adapter, in headless Chromium.
 *
 *   node Android/test/host-smoke.mjs        (needs `playwright` resolvable)
 *
 * The Android app serves extension/ under
 * https://kazura.io/__kazura_android__/ and injects
 * `_android/chrome.js` into every extension page's <head>
 * (ExtensionAssets.kt). This test serves the same files at the same URLs, with
 * the same injection, through Playwright's request interception — so host.js
 * and chrome.js are exercised against the real background.js, offscreen.html
 * and player.html with no device and no network. Anything outside the prefix
 * answers 503, which is what the app looks like offline.
 *
 * It is the Android twin of the "extension player" check in
 * desktop/test-electron/smoke.js and drives the same hops: a message answered
 * by the real background script, a storage write that announces itself in
 * another frame, a dictionary listing that has to stand up the offscreen
 * document and OPFS, the popup opening and closing itself, and an
 * unimplemented API failing with the adapter's own wording.
 *
 * What it cannot see is the Kotlin half — the WebView, its profile, the file
 * chooser, fullscreen. Those need a device; see Android/README.md.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const EXTENSION = path.join(REPO, 'extension');
const HOST_ASSETS = path.join(REPO, 'Android', 'app', 'src', 'main', 'assets', 'kazura-host');

/* Must match ExtensionAssets.kt. */
const ORIGIN = 'https://kazura.io';
const PREFIX = '/__kazura_android__/';
const HOST_DIR = '_android/';
const NO_SHIM = new Set(['_android/host.html', 'kiwi-sandbox.html']);
const SHIM_TAG = `<script src="${PREFIX}${HOST_DIR}chrome.js"></script>`;

const TYPES = {
  html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css',
  json: 'application/json', wasm: 'application/wasm', png: 'image/png', svg: 'image/svg+xml',
  woff2: 'font/woff2', gz: 'application/gzip', txt: 'text/plain',
};

function inject(html) {
  const head = /<head[^>]*>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + SHIM_TAG + html.slice(head.index + head[0].length);
  const meta = /<meta[^>]*charset[^>]*>/i.exec(html);
  if (meta) return html.slice(0, meta.index + meta[0].length) + SHIM_TAG + html.slice(meta.index + meta[0].length);
  return SHIM_TAG + html;
}

async function serve(route) {
  const url = new URL(route.request().url());
  if (!url.pathname.startsWith(PREFIX)) {
    return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"offline"}' });
  }
  const relative = decodeURIComponent(url.pathname.slice(PREFIX.length));
  const base = relative.startsWith(HOST_DIR) ? HOST_ASSETS : EXTENSION;
  const file = path.resolve(base, relative.startsWith(HOST_DIR) ? relative.slice(HOST_DIR.length) : relative);
  if (!file.startsWith(base + path.sep)) return route.fulfill({ status: 404, body: 'Not found' });
  let body;
  try {
    body = await readFile(file);
  } catch {
    return route.fulfill({ status: 404, body: 'Not found' });
  }
  const ext = path.extname(file).slice(1).toLowerCase();
  if (ext === 'html' && !NO_SHIM.has(relative)) body = Buffer.from(inject(body.toString('utf8')));
  return route.fulfill({ status: 200, contentType: TYPES[ext] || 'application/octet-stream', body });
}

async function waitFor(fn, label, timeout = 20000) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`ok   ${name}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`FAIL ${name}\n     ${error.stack || error}`);
  }
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 412, height: 860 } });
await context.route(`${ORIGIN}/**`, serve);
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(error));
await page.goto(`${ORIGIN}${PREFIX}${HOST_DIR}host.html?version=smoke`);

const frameFor = (file) => page.frames().find((f) => f.url().startsWith(`${ORIGIN}${PREFIX}${file}`));
const contexts = () => page.evaluate(() =>
  [...document.querySelectorAll('iframe')].map((f) => f.className));

await check('the background frame and the player both load', async () => {
  await waitFor(() => frameFor('_android/background.html'), 'the background frame');
  const player = await waitFor(() => frameFor('player.html'), 'the player frame');
  await player.waitForLoadState('load');
  assert.equal(await player.evaluate('typeof KazuraWordPopup'), 'object');
  assert.equal(await player.evaluate('typeof chrome.runtime.sendMessage'), 'function');
});

const player = frameFor('player.html');
const background = frameFor('_android/background.html');

await check('a message is answered by the real background.js', async () => {
  assert.deepEqual(
    await player.evaluate(`new Promise((resolve) => chrome.runtime.sendMessage({ type: 'GET_API_BASE' },
      (response) => resolve([response && response.ok, chrome.runtime.lastError || null])))`),
    [true, null],
  );
});

await check('a message to a tab that does not exist gets Chrome\'s wording', async () => {
  assert.equal(
    await player.evaluate(`chrome.tabs.sendMessage(99999, { type: 'PING' }).then(() => 'resolved', (e) => e.message)`),
    'Could not establish connection. Receiving end does not exist.',
  );
});

await check('storage writes announce themselves in every frame', async () => {
  const heard = background.evaluate(`new Promise((resolve) =>
    chrome.storage.onChanged.addListener((changes) => changes.smoke && resolve(changes.smoke)))`);
  await player.evaluate(`chrome.storage.local.set({ smoke: { n: 1, list: [1, 2] } })`);
  assert.deepEqual(await heard, { newValue: { n: 1, list: [1, 2] } });
  assert.deepEqual(await background.evaluate(`chrome.storage.local.get('smoke')`), { smoke: { n: 1, list: [1, 2] } });
  /* Values arrive as this realm's objects, not the host's. */
  assert.equal(await player.evaluate(`chrome.storage.local.get('smoke').then((r) => Array.isArray(r.smoke.list) && r.smoke.list instanceof Array)`), true);
  assert.deepEqual(await player.evaluate(`chrome.storage.local.get({ smoke: null, missing: 7 })`), { smoke: { n: 1, list: [1, 2] }, missing: 7 });
  await player.evaluate(`chrome.storage.local.remove('smoke')`);
  assert.deepEqual(await player.evaluate(`chrome.storage.local.get('smoke')`), {});
});

await check('a dictionary listing stands up the offscreen document', async () => {
  const listing = await player.evaluate(`chrome.runtime.sendMessage({ type: 'DICT_LIST', payload: { language: 'Japanese' } })`);
  assert.equal(listing.ok, true, JSON.stringify(listing));
  assert.ok((await contexts()).some((c) => c.includes('frame--offscreen')));
});

await check('the popup opens as a sheet and closes itself', async () => {
  await player.evaluate(`chrome.action.openPopup()`);
  const popup = await waitFor(() => frameFor('popup.html'), 'the popup frame');
  await popup.waitForLoadState('load');
  assert.equal(await page.evaluate(`document.getElementById('scrim').hidden`), false);
  /* Deferred: the frame is removed synchronously, under the evaluate. */
  await popup.evaluate('setTimeout(() => window.close(), 0)');
  await waitFor(async () => !(await contexts()).some((c) => c.includes('frame--popup')), 'the popup to close');
  assert.equal(await page.evaluate(`document.getElementById('scrim').hidden`), true);
});

await check('a page opened as a window stacks over the player, and back closes it', async () => {
  const win = await player.evaluate(`chrome.windows.create({ url: chrome.runtime.getURL('mined.html'), type: 'popup' })`);
  assert.equal(typeof win.id, 'number');
  await waitFor(() => frameFor('mined.html'), 'mined.html');
  assert.equal(await page.evaluate(`document.getElementById('bar').hidden`), false);
  assert.equal(await page.evaluate(`window.__kazuraHost.back()`), true);
  await waitFor(async () => !frameFor('mined.html'), 'mined.html to close');
  assert.equal(await page.evaluate(`window.__kazuraHost.back()`), false);
});

await check('an unimplemented API fails with the adapter\'s wording', async () => {
  assert.match(
    await player.evaluate(`chrome.tabCapture.getMediaStreamId({}).then(() => 'resolved', (e) => e.message)`),
    /not available in Kazura Android/,
  );
});

await check('no page threw at load', async () => {
  const frameErrors = errors.map((e) => String(e.message || e));
  assert.deepEqual(frameErrors, []);
});

await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
