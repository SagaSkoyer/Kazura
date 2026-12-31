'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { createUpdates } = require('../src/main/updates');

function harness({ available = true, version = '1.0.9', current = '0.1.8', portable = false } = {}) {
  const updater = new EventEmitter();
  const calls = [];
  const sent = [];
  const opened = [];
  updater.checkForUpdates = async () => ({ isUpdateAvailable: available, updateInfo: { version } });
  updater.downloadUpdate = async () => { calls.push('download'); };
  updater.quitAndInstall = (...args) => calls.push(['quit', ...args]);
  const updates = createUpdates({
    updater, current, portable, send: (state) => sent.push(state), openDownload: (v) => opened.push(v),
  });
  return { updater, updates, calls, sent, opened };
}

test('a check never downloads by itself', async () => {
  const { updater, updates, calls } = harness();
  assert.equal(updater.autoDownload, false);
  await updates.check();
  assert.deepEqual(updates.state(), { status: 'available', version: '1.0.9', action: 'install' });
  assert.deepEqual(calls, []);
});

test('the current version offers nothing', async () => {
  const { updates } = harness({ available: false });
  await updates.check();
  assert.equal(updates.state().status, 'none');
  await updates.install();
  assert.equal(updates.state().status, 'none');
});

test('only a higher major version is offered', async () => {
  for (const [current, version, status] of [
    ['1.0.1001', '1.0.1002', 'none'],
    ['1.0.1001', '1.4.1050', 'none'],
    ['1.4.1050', '2.0.1060', 'available'],
    /* Skipped 2.0, and 2.3 was only a minor release: still a major away. */
    ['1.4.1050', '2.3.1090', 'available'],
    ['9.0.1100', '10.0.1101', 'available'],
  ]) {
    const { updates } = harness({ current, version });
    await updates.check();
    assert.equal(updates.state().status, status, `${current} -> ${version}`);
  }
});

test('press, progress, ready, press again', async () => {
  const { updater, updates, calls, sent } = harness();
  await updates.check();
  await updates.install();
  updater.emit('download-progress', { percent: 41.2 });
  updater.emit('download-progress', { percent: 41.9 });
  assert.equal(updates.state().progress, 0.41);
  assert.equal(sent.filter((state) => state.progress === 0.41).length, 1);
  updater.emit('update-downloaded');
  assert.deepEqual(updates.state(), { status: 'ready', version: '1.0.9', action: 'restart' });
  /* A periodic check must not take a finished download away. */
  await updates.check();
  assert.equal(updates.state().status, 'ready');
  await updates.install();
  assert.deepEqual(calls, ['download', ['quit', true, true]]);
});

test('a failed download can be pressed again', async () => {
  const { updater, updates, calls } = harness();
  await updates.check();
  updater.downloadUpdate = async () => { throw new Error('net'); };
  await updates.install();
  assert.equal(updates.state().status, 'error');
  updater.downloadUpdate = async () => { calls.push('retry'); };
  await updates.install();
  assert.deepEqual(calls, ['retry']);
});

test('a failed check says nothing', async () => {
  const { updater, updates, sent } = harness();
  updater.checkForUpdates = async () => { throw new Error('offline'); };
  await updates.check();
  assert.deepEqual(sent, []);
});

test('asking by hand offers a minor release, and a later check keeps it', async () => {
  const { updates, sent } = harness({ current: '1.0.1001', version: '1.0.1002' });
  await updates.check();
  assert.equal(updates.state().status, 'none');
  await updates.checkNow();
  assert.deepEqual(sent.at(-1), {
    status: 'available', version: '1.0.1002', action: 'install', asked: true, failed: false,
  });
  await updates.check();
  assert.equal(updates.state().status, 'available');
});

test('asking by hand is always answered', async () => {
  const { updater, updates, sent } = harness({ available: false });
  await updates.checkNow();
  assert.deepEqual(sent, [{ status: 'none', asked: true, failed: false }]);
  updater.checkForUpdates = async () => { throw new Error('offline'); };
  await updates.checkNow();
  assert.deepEqual(sent.at(-1), { status: 'none', asked: true, failed: true });
});

test('asking during a check of the app shares it and still gets an answer', async () => {
  const { updater, updates, sent } = harness({ current: '1.0.1001', version: '1.0.1002' });
  let asks = 0;
  const once = updater.checkForUpdates;
  updater.checkForUpdates = () => { asks += 1; return once(); };
  await Promise.all([updates.check(), updates.checkNow()]);
  assert.equal(asks, 1);
  assert.equal(sent.at(-1).asked, true);
  assert.equal(updates.state().status, 'available');
});

test('asking does not take a download away', async () => {
  const { updates, sent } = harness();
  await updates.check();
  await updates.install();
  await updates.checkNow();
  assert.equal(sent.at(-1).status, 'downloading');
  assert.equal(sent.at(-1).asked, true);
});

test('the portable build opens its download instead', async () => {
  const { updates, calls, opened } = harness({ portable: true });
  await updates.check();
  assert.equal(updates.state().action, 'download');
  await updates.install();
  assert.deepEqual([calls, opened], [[], ['1.0.9']]);
});
