'use strict';

/* The bundled UI, in the real window, against a stand-in for the server.
 *
 * `test/site-paths.test.js` covers which requests are the app's own. What it
 * cannot cover is that everything else still reaches the server the way a
 * browser would have sent it, once Electron is intercepting https — and the way
 * that breaks is quiet: the page paints, reads work, and every save comes back
 * 403 because a header went missing. So this runs a TLS server under
 * kazura.io's name on loopback, loads the real `dist/app`, and looks at what
 * arrives.
 *
 *     npm run build:app            (repository root)
 *     npm run test:site            (needs a display and openssl)
 */

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { app, session } = require('electron');

app.disableHardwareAcceleration();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kazura-site-'));
app.setPath('userData', path.join(tmp, 'user'));
app.on('window-all-closed', () => {});

const PORT = 18443;
const ASSET_HOST = 'sentencio-public-asset.s3.us-east-2.amazonaws.com';
app.commandLine.appendSwitch(
  'host-resolver-rules',
  `MAP kazura.io:443 127.0.0.1:${PORT}, MAP ${ASSET_HOST}:443 127.0.0.1:${PORT}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`,
);
app.commandLine.appendSwitch('no-proxy-server');

const extensionHost = require('../src/main/extension-host');
extensionHost.registerScheme();
const floatingWindow = require('../src/main/floating-window');
const ipc = require('../src/main/ipc');
const settings = require('../src/main/settings');

setTimeout(() => {
  console.error('watchdog: the suite did not finish');
  app.exit(1);
}, 60000);

const USER = { id: 1, email: 'reader@example.com', username: 'reader', lastLanguage: 'Japanese', nativeLanguage: 'English' };
const seen = [];

function startServer() {
  const key = path.join(tmp, 'key.pem');
  const cert = path.join(tmp, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '2', '-subj', '/CN=kazura.io'], { stdio: 'ignore' });
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (request, response) => {
    let length = 0;
    request.on('data', (chunk) => { length += chunk.length; });
    request.on('end', () => {
      const { host, origin, cookie } = request.headers;
      seen.push({ method: request.method, host, url: request.url, origin, cookie, length, agent: request.headers['user-agent'] });
      if (host === ASSET_HOST) {
        if (origin === 'https://kazura.io') response.setHeader('Access-Control-Allow-Origin', origin);
        response.end(Buffer.alloc(5e6));
        return;
      }
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/api/auth/login') {
        response.setHeader('Set-Cookie', 'kazura_session=abc; Path=/; HttpOnly; Secure; SameSite=Lax');
        response.end(JSON.stringify(USER));
      } else if (request.url === '/api/auth/user') {
        response.statusCode = 401;
        response.end('{}');
      } else {
        response.end('{}');
      }
    });
  });
  return new Promise((resolve) => server.listen(PORT, '127.0.0.1', () => resolve(server)));
}

async function until(probe, label) {
  for (let i = 0; i < 200; i += 1) {
    const value = await Promise.resolve().then(probe).catch(() => null);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

app.whenReady().then(async () => {
  const server = await startServer();
  const ses = session.fromPartition('persist:kazura');
  ses.setCertificateVerifyProc((_request, done) => done(0));

  settings.load();
  ipc.register({});
  floatingWindow.create();
  const { webContents } = floatingWindow.get().contentView.children[0];
  const run = (code) => webContents.executeJavaScript(`(async () => { ${code} })()`);

  await until(() => run('return document.querySelector("input[type=password], button") !== null'), 'the sign-in page');
  assert.equal(await run('return location.href'), 'https://kazura.io/quick-reader');
  assert.equal(await run('return isSecureContext'), true);
  assert.deepEqual(seen.filter((r) => r.host === 'kazura.io' && !r.url.startsWith('/api/')), [],
    'a file of the UI was fetched from the server');
  console.log('ok   the UI is read from disk, at the site\'s own address');

  assert.equal(await run('await document.fonts.load("16px Inter"); return document.fonts.check("16px Inter")'), true);
  assert.deepEqual(await run('const r = await fetch("/assets/gone.js"); return r.status'), 404);
  assert.match(await run('return (await fetch("/r/read/47")).headers.get("content-type")'), /^text\/html/);
  console.log('ok   fonts, routes and stale assets');

  await run('await fetch("/api/auth/login", { method: "POST", body: "{}" })');
  await run('await fetch("/api/user-words/toggle", { method: "POST", body: "{}" })');
  const write = seen.find((r) => r.url === '/api/user-words/toggle');
  assert.equal(write.origin, 'https://kazura.io', '_check_origin would refuse this write');
  assert.match(write.cookie, /kazura_session=abc/);
  assert.match(write.agent, /KazuraDesktop\/\d/);
  console.log('ok   a write carries the session, the origin and the app\'s mark');

  await run(`const form = new FormData(); form.append('file', new Blob([new Uint8Array(12e6)]), 'book.epub');
    await fetch('/api/documents/upload', { method: 'POST', body: form });`);
  assert.ok(seen.find((r) => r.url === '/api/documents/upload').length > 12e6);
  console.log('ok   a book-sized upload arrives whole');

  /* The dictionary worker's own fetch, from a worker. */
  const bytes = await run(`const source = 'fetch("https://${ASSET_HOST}/d.db.gz").then((r) => r.arrayBuffer()).then((b) => postMessage(b.byteLength), (e) => postMessage(String(e)))';
    const worker = new Worker(URL.createObjectURL(new Blob([source])));
    return new Promise((resolve) => { worker.onmessage = (event) => resolve(event.data); });`);
  assert.equal(bytes, 5e6);
  assert.equal(seen.find((r) => r.host === ASSET_HOST).origin, 'https://kazura.io');
  console.log('ok   a dictionary downloads from the asset bucket');

  /* The pop-up, from the state the updater sends to the button it answers. */
  const card = () => run('const c = document.querySelector("[data-app-update]"); return c && c.innerText');
  assert.equal(await card(), null);
  ipc.sendUpdateState({ status: 'available', version: '0.1.99', action: 'install' });
  assert.match(await until(card, 'the update pop-up'), /New version available[\s\S]*0\.1\.99[\s\S]*Later[\s\S]*Update/);
  if (process.env.SHOTS) {
    await new Promise((resolve) => setTimeout(resolve, 600));
    fs.writeFileSync(path.join(process.env.SHOTS, 'update.png'), (await webContents.capturePage()).toPNG());
  }
  ipc.sendUpdateState({ status: 'downloading', version: '0.1.99', action: 'install', progress: 0.4 });
  await until(async () => /Downloading/.test(await card()), 'the download to be reported');
  if (process.env.SHOTS) {
    await new Promise((resolve) => setTimeout(resolve, 600));
    fs.writeFileSync(path.join(process.env.SHOTS, 'downloading.png'), (await webContents.capturePage()).toPNG());
  }
  ipc.sendUpdateState({ status: 'ready', version: '0.1.99', action: 'restart' });
  await until(async () => /Restart now/.test(await card()), 'the restart button');
  await run('[...document.querySelectorAll("[data-app-update] button")].find((b) => b.textContent === "Later").click()');
  await until(async () => (await card()) === null, 'Later to put it away');
  console.log('ok   the update pop-up');

  server.close();
  app.exit(0);
}).catch((error) => {
  console.error('FAIL', error.stack || error);
  app.exit(1);
});
