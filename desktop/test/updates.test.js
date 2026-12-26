'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { createUpdates } = require('../src/main/updates');

function harness({ available = true, version = '0.1.9', portable = false } = {}) {
  const updater = new EventEmitter();
  const calls = [];
  const sent = [];
  const opened = [];
  updater.checkForUpdates = async () => ({ isUpdateAvailable: available, updateInfo: { version } });
  updater.downloadUpdate = async () => { calls.push('download'); };
  updater.quitAndInstall = (...args) => calls.push(['quit', ...args]);
  const updates = createUpdates({
    updater, portable, send: (state) => sent.push(state), openDownload: (v) => opened.push(v),
  });
  return { updater, updates, calls, sent, opened };
}

test('a check never downloads by itself', async () => {
  const { updater, updates, calls } = harness();
  assert.equal(updater.autoDownload, false);
  await updates.check();
  assert.deepEqual(updates.state(), { status: 'available', version: '0.1.9', action: 'install' });
  assert.deepEqual(calls, []);
});

test('the current version offers nothing', async () => {
  const { updates } = harness({ available: false });
  await updates.check();
  assert.equal(updates.state().status, 'none');
  await updates.install();
  assert.equal(updates.state().status, 'none');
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
  assert.deepEqual(updates.state(), { status: 'ready', version: '0.1.9', action: 'restart' });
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

test('the portable build opens its download instead', async () => {
  const { updates, calls, opened } = harness({ portable: true });
  await updates.check();
  assert.equal(updates.state().action, 'download');
  await updates.install();
  assert.deepEqual([calls, opened], [[], ['0.1.9']]);
});
