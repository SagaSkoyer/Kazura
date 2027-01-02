'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { DEFAULT_SETTINGS, isValidAccelerator, normalizeSettings } = require('../src/shared/settings-schema');

test('an empty file yields the defaults', () => {
  assert.deepEqual(normalizeSettings({}), { ...DEFAULT_SETTINGS });
  assert.deepEqual(normalizeSettings(null), { ...DEFAULT_SETTINGS });
  assert.deepEqual(normalizeSettings('nonsense'), { ...DEFAULT_SETTINGS });
});

/* The one that matters on launch: globalShortcut.register throws on a
 * malformed accelerator, and settings.json is a file a user can hand-edit. */
test('a malformed hotkey falls back to the default instead of reaching Electron', () => {
  assert.equal(normalizeSettings({ captureHotkey: 'garbage' }).captureHotkey, DEFAULT_SETTINGS.captureHotkey);
  assert.equal(normalizeSettings({ captureHotkey: 'Alt+' }).captureHotkey, DEFAULT_SETTINGS.captureHotkey);
  assert.equal(normalizeSettings({ captureHotkey: 42 }).captureHotkey, DEFAULT_SETTINGS.captureHotkey);
});

test('a bare key is refused — a global hotkey with no modifier eats that key everywhere', () => {
  assert.equal(isValidAccelerator('Q'), false);
  assert.equal(isValidAccelerator('F5'), false);
  assert.equal(isValidAccelerator('Alt+Q'), true);
  assert.equal(isValidAccelerator('Alt+Shift+Q'), true);
  assert.equal(isValidAccelerator('CommandOrControl+Shift+F12'), true);
});

test('two keys with no modifier between them is not an accelerator', () => {
  assert.equal(isValidAccelerator('Q+W'), false);
  assert.equal(isValidAccelerator('Alt+Q+W'), false);
});

test('modifiers alone are not an accelerator', () => {
  assert.equal(isValidAccelerator('Alt+Shift'), false);
  assert.equal(isValidAccelerator('Control'), false);
});

/* Empty is meaningful — it means "no global binding" — where malformed is not. */
test('an empty hotkey is kept as "unbound"', () => {
  assert.equal(normalizeSettings({ captureHotkey: '' }).captureHotkey, '');
  assert.equal(normalizeSettings({ toggleWindowHotkey: null }).toggleWindowHotkey, '');
});

test('the site URL loses its trailing slash so route joins stay clean', () => {
  assert.equal(normalizeSettings({ siteUrl: 'https://kazura.io/' }).siteUrl, 'https://kazura.io');
  assert.equal(normalizeSettings({ siteUrl: 'http://localhost:5173//' }).siteUrl, 'http://localhost:5173');
});

test('a non-http URL is refused', () => {
  assert.equal(normalizeSettings({ siteUrl: 'file:///etc/passwd' }).siteUrl, DEFAULT_SETTINGS.siteUrl);
  assert.equal(normalizeSettings({ siteUrl: 'javascript:alert(1)' }).siteUrl, DEFAULT_SETTINGS.siteUrl);
  assert.equal(normalizeSettings({ siteUrl: 'not a url' }).siteUrl, DEFAULT_SETTINGS.siteUrl);
});

test('opacity is clamped to a range the window can be found again in', () => {
  assert.equal(normalizeSettings({ opacity: 0 }).opacity, 0.2);
  assert.equal(normalizeSettings({ opacity: -3 }).opacity, 0.2);
  assert.equal(normalizeSettings({ opacity: 9 }).opacity, 1);
  assert.equal(normalizeSettings({ opacity: 0.6 }).opacity, 0.6);
  assert.equal(normalizeSettings({ opacity: 'half' }).opacity, 1);
});

test('remembered bounds are clamped up to a usable size, not discarded', () => {
  assert.deepEqual(normalizeSettings({ windowBounds: { x: 4, y: 5, width: 10, height: 10 } }).windowBounds, {
    x: 4, y: 5, width: 320, height: 240,
  });
});

test('incomplete bounds are dropped', () => {
  assert.equal(normalizeSettings({ windowBounds: { x: 1, y: 2 } }).windowBounds, null);
  assert.equal(normalizeSettings({ windowBounds: 'maximized' }).windowBounds, null);
});

test('an unknown key in the file does not survive normalization', () => {
  const result = normalizeSettings({ captureHotkey: 'Alt+Shift+Q', somethingElse: 'kept?' });
  assert.equal('somethingElse' in result, false);
});

test('booleans have to be booleans', () => {
  assert.equal(normalizeSettings({ alwaysOnTop: 'yes' }).alwaysOnTop, DEFAULT_SETTINGS.alwaysOnTop);
  assert.equal(normalizeSettings({ alwaysOnTop: false }).alwaysOnTop, false);
});

test('fallbackEngine is null or a string, never an empty string', () => {
  assert.equal(normalizeSettings({ fallbackEngine: '' }).fallbackEngine, null);
  assert.equal(normalizeSettings({ fallbackEngine: 'windows-ocr' }).fallbackEngine, 'windows-ocr');
});

test('show/hide moves off a combination a capture hotkey now owns', () => {
  /* A settings file from before Word Lookup took Alt+Shift+W. */
  const migrated = normalizeSettings({ toggleWindowHotkey: 'Alt+Shift+W' });
  assert.equal(migrated.lookupHotkey, 'Alt+Shift+W');
  assert.equal(migrated.toggleWindowHotkey, DEFAULT_SETTINGS.toggleWindowHotkey);
  /* And to unbound when its default is taken as well. */
  const crowded = normalizeSettings({
    toggleWindowHotkey: 'Alt+Shift+W',
    captureHotkey: DEFAULT_SETTINGS.toggleWindowHotkey,
  });
  assert.equal(crowded.toggleWindowHotkey, '');
});

test('the old "other methods" switch becomes the all-methods choice', () => {
  const method = (aligner) => normalizeSettings({ aligner }).aligner.method;
  assert.equal(method({ method: 'FFSUBSYNC', otherMethods: true }), 'ALL');
  assert.equal(method({ method: 'ALASS', otherMethods: false }), 'ALASS');
  assert.equal(method({ method: 'ALASS' }), 'ALASS');
});
