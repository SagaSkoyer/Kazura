'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { mimeFor, resolveSiteRequest } = require('../src/shared/site-paths');

const get = (url) => resolveSiteRequest('GET', url);

test('the API, other hosts and writes belong to the network', () => {
  assert.equal(get('https://kazura.io/api/auth/user'), null);
  assert.equal(get('https://kazura.io/api'), null);
  assert.equal(get('https://sentencio-public-asset.s3.us-east-2.amazonaws.com/x.gz'), null);
  assert.equal(get('https://kazura.io.evil.test/'), null);
  assert.equal(get('http://localhost:5173/quick-reader'), null);
  assert.equal(resolveSiteRequest('POST', 'https://kazura.io/quick-reader'), null);
});

test('routes fall back to index.html and hashed assets do not', () => {
  assert.deepEqual(get('https://kazura.io/'), { root: 'site', path: 'index.html', fallback: true });
  assert.deepEqual(get('https://kazura.io/r/read/47?x=1'), { root: 'site', path: 'r/read/47', fallback: true });
  /* /apiary is a page, not the API. */
  assert.equal(get('https://kazura.io/apiary').fallback, true);
  assert.deepEqual(get('https://kazura.io/assets/index-abc.js'), {
    root: 'site', path: 'assets/index-abc.js', fallback: false,
  });
  assert.equal(get('https://kazura.io/word/ja/%E8%B5%B0%E3%82%8B').path, 'word/ja/走る');
  assert.equal(get('https://kazura.io/word/ja/%E8').path, 'index.html');
});

test('the fonts come from the extension folder', () => {
  assert.deepEqual(get('https://kazura.io/__kazura_app__/fonts/ui.css'), {
    root: 'fonts', path: 'ui.css', fallback: false,
  });
});

test('module scripts and wasm get the types a browser insists on', () => {
  assert.match(mimeFor('assets/a-1.2.js'), /^text\/javascript/);
  assert.equal(mimeFor('sqlite3.wasm'), 'application/wasm');
  assert.equal(mimeFor('none'), 'application/octet-stream');
});
