'use strict';

/* The settings file, and the one place that writes it.
 *
 * <userData>/settings.json, which on Windows is
 * %APPDATA%\Kazura Desktop\settings.json. Plain JSON and hand-editable on
 * purpose — it is the escape hatch when a hotkey has been bound to something
 * that cannot be pressed any more. Everything read back goes through
 * `normalizeSettings` (src/shared/settings-schema.js), so a hand-edit can make
 * the app behave oddly but cannot stop it starting.
 *
 * Writes are debounced because window bounds change on every drag frame.
 */

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const { DEFAULT_SETTINGS, normalizeSettings } = require('../shared/settings-schema');

const WRITE_DEBOUNCE_MS = 400;

let current = { ...DEFAULT_SETTINGS };
let writeTimer = null;
const listeners = new Set();

function file() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function load() {
  try {
    current = normalizeSettings(JSON.parse(fs.readFileSync(file(), 'utf8')));
  } catch (error) {
    /* A missing file is the first run. A corrupt one is a user who edited it
       badly, and the defaults are a better answer than a dialog they cannot
       dismiss — the bad file is left on disk rather than overwritten, so
       whatever they were trying to say is still there to be fixed. */
    if (error.code !== 'ENOENT') {
      console.error('[settings] could not read %s: %s', file(), error.message);
    }
    current = { ...DEFAULT_SETTINGS };
  }
  return current;
}

function flush() {
  writeTimer = null;
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), `${JSON.stringify(current, null, 2)}\n`, 'utf8');
  } catch (error) {
    console.error('[settings] could not write %s: %s', file(), error.message);
  }
}

function scheduleWrite() {
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = setTimeout(flush, WRITE_DEBOUNCE_MS);
}

function get() {
  return current;
}

/**
 * Merge a patch in and tell everyone who is listening.
 * Returns the settings as they ended up, which is not always what was asked
 * for — normalization has the last word.
 */
function update(patch) {
  const previous = current;
  current = normalizeSettings({ ...current, ...patch });
  scheduleWrite();
  for (const listener of listeners) {
    try {
      listener(current, previous);
    } catch (error) {
      console.error('[settings] listener failed: %s', error.message);
    }
  }
  return current;
}

function onChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Write immediately — for app shutdown, where the debounce would lose it. */
function flushNow() {
  if (writeTimer) clearTimeout(writeTimer);
  flush();
}

module.exports = { load, get, update, onChange, flushNow, file };
