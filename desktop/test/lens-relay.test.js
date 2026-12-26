'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { relay, RelayError, MAX_IN_FLIGHT } = require('../src/main/ocr/lens-relay');
const { ENDPOINT, API_KEY } = require('../src/main/ocr/lens');

const LENS_REQUEST = Buffer.from([0x0a, 0x02, 0x08, 0x01]).toString('base64');

function okFetch(bytes, seen = []) {
  return async (url, init) => {
    seen.push({ url, init });
    return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => Uint8Array.from(bytes).buffer };
  };
}

test('posts the bytes to the Lens endpoint with the key, and returns the answer', async () => {
  const seen = [];
  const answer = await relay(LENS_REQUEST, { fetchImpl: okFetch([1, 2, 3], seen) });
  assert.equal(answer, Buffer.from([1, 2, 3]).toString('base64'));
  assert.equal(seen[0].url, ENDPOINT);
  assert.equal(seen[0].init.headers['X-Goog-Api-Key'], API_KEY);
  assert.deepEqual([...seen[0].init.body], [0x0a, 0x02, 0x08, 0x01]);
});

test('refuses something that is not a Lens request', async () => {
  for (const body of ['', 'not base64 at all!', Buffer.from('GET /').toString('base64'), undefined]) {
    await assert.rejects(relay(body, { fetchImpl: okFetch([]) }), (e) => e instanceof RelayError && e.code === 'bad-request');
  }
});

test('reports HTTP failures and unreachable hosts as codes', async () => {
  await assert.rejects(
    relay(LENS_REQUEST, { fetchImpl: async () => ({ ok: false, status: 429 }) }),
    (e) => e.code === 'http-429',
  );
  await assert.rejects(
    relay(LENS_REQUEST, { fetchImpl: async () => { throw new TypeError('fetch failed'); } }),
    (e) => e.code === 'network',
  );
});

test('caps the requests in flight', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = async () => {
    await gate;
    return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const pending = Array.from({ length: MAX_IN_FLIGHT }, () => relay(LENS_REQUEST, { fetchImpl: slow }));
  await assert.rejects(relay(LENS_REQUEST, { fetchImpl: slow }), (e) => e.code === 'busy');
  release();
  await Promise.all(pending);
  /* And the slots come back. */
  await relay(LENS_REQUEST, { fetchImpl: okFetch([]) });
});
