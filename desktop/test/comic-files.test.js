'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const comicFiles = require('../src/main/comic-files');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'comic-files-'));
  const store = path.join(root, 'store');
  const volume = path.join(root, 'Volume 1');
  fs.mkdirSync(path.join(volume, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(volume, '002.png'), 'page two');
  fs.writeFileSync(path.join(volume, 'sub', '001.png'), 'page one');
  fs.writeFileSync(path.join(volume, 'notes.txt'), 'not a page');
  fs.writeFileSync(path.join(volume, '.hidden.png'), 'hidden');
  const cbz = path.join(root, 'Vol 2.cbz');
  fs.writeFileSync(cbz, Buffer.from('0123456789abcdef'));
  comicFiles.init(store);
  return { root, store, volume, cbz };
}

const dialogFor = (filePaths) => async () => ({ canceled: false, filePaths });

test('a picked file is read by token, a range at a time', async () => {
  const { cbz } = sandbox();
  const [file] = await comicFiles.pick({ mode: 'files', showOpenDialog: dialogFor([cbz]) });
  assert.equal(file.name, 'Vol 2.cbz');
  assert.equal(file.size, 16);
  assert.match(file.token, /^[0-9a-f]{32}$/);
  assert.equal(Buffer.from(await comicFiles.read(file.token, 4, 10), 'base64').toString(), '456789');
  assert.deepEqual(await comicFiles.stat(file.token), { exists: true, size: 16 });
});

test('a folder pick lists its pages and archives, named under the folder, skipping the rest', async () => {
  const { volume } = sandbox();
  const files = await comicFiles.pick({ mode: 'folder', showOpenDialog: dialogFor([volume]) });
  assert.deepEqual(files.map((f) => f.name).sort(), ['Volume 1/002.png', 'Volume 1/sub/001.png']);
});

test('tokens survive a restart, and the same file keeps one token', async () => {
  const { cbz, store } = sandbox();
  const [first] = await comicFiles.pick({ mode: 'files', showOpenDialog: dialogFor([cbz]) });
  const [again] = await comicFiles.pick({ mode: 'files', showOpenDialog: dialogFor([cbz]) });
  assert.equal(again.token, first.token);
  comicFiles.init(store);
  assert.equal((await comicFiles.stat(first.token)).exists, true);
});

test('a moved file stats as missing; a forgotten or invented token reads nothing', async () => {
  const { cbz, root } = sandbox();
  const [file] = await comicFiles.pick({ mode: 'files', showOpenDialog: dialogFor([cbz]) });
  fs.renameSync(cbz, path.join(root, 'moved.cbz'));
  assert.deepEqual(await comicFiles.stat(file.token), { exists: false, size: 0 });
  await assert.rejects(comicFiles.read(file.token, 0, 4), (e) => e.code === 'missing');
  comicFiles.forget(file.token);
  await assert.rejects(comicFiles.read(file.token, 0, 4), (e) => e.code === 'unknown-file');
  await assert.rejects(comicFiles.read('../../etc/passwd', 0, 4), (e) => e.code === 'bad-request');
  await assert.rejects(comicFiles.read('0'.repeat(32), 0, 4), (e) => e.code === 'unknown-file');
});

test('reads are bounded, and a cancelled picker picks nothing', async () => {
  const { cbz } = sandbox();
  const [file] = await comicFiles.pick({ mode: 'files', showOpenDialog: dialogFor([cbz]) });
  await assert.rejects(comicFiles.read(file.token, 0, comicFiles.MAX_READ + 1), (e) => e.code === 'too-large');
  await assert.rejects(comicFiles.read(file.token, 10, 4), (e) => e.code === 'bad-request');
  assert.deepEqual(await comicFiles.pick({ mode: 'files', showOpenDialog: async () => ({ canceled: true, filePaths: [] }) }), []);
});
