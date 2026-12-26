'use strict';

/* `chrome.storage.local` for the extension pages the companion hosts.
 *
 * One file per key under <userData>/extension-storage/, not one JSON file for
 * the lot: the lemma-index cache keeps a whole decompressed table under a
 * single key (tens of MB for Spanish), and rewriting every key on every
 * `set()` would mean rewriting that table on every word toggle. The file name
 * is a hash because keys are arbitrary strings and Windows file names are
 * case-insensitive; the key itself is stored inside the file.
 *
 * Values are JSON, exactly as Chrome stores them — the preload round-trips
 * through JSON before anything reaches here, so a value that Chrome would turn
 * into `{}` turns into `{}` here too.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

let directory = null;

function init(dir) {
  directory = dir;
  fs.mkdirSync(directory, { recursive: true });
}

function fileFor(key) {
  return path.join(directory, `${crypto.createHash('sha256').update(key).digest('hex').slice(0, 40)}.json`);
}

function readEntry(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function read(key) {
  const entry = readEntry(fileFor(key));
  return entry && entry.key === key ? entry : null;
}

function allKeys() {
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readEntry(path.join(directory, name)))
    .filter(Boolean)
    .map((entry) => entry.key);
}

/* `get()` takes a key, an array of keys, an object of defaults, or nothing
 * (everything) — the four shapes chrome.storage accepts. */
function get(keys) {
  const out = {};
  if (keys == null) {
    for (const key of allKeys()) out[key] = read(key).value;
    return out;
  }
  if (typeof keys === 'string') keys = [keys];
  if (Array.isArray(keys)) {
    for (const key of keys) {
      const entry = read(String(key));
      if (entry) out[key] = entry.value;
    }
    return out;
  }
  for (const [key, fallback] of Object.entries(keys)) {
    const entry = read(key);
    out[key] = entry ? entry.value : fallback;
  }
  return out;
}

/* Written to a temp file and renamed, so a crash mid-write leaves the old
 * value rather than half of the new one. Returns the change set for
 * `storage.onChanged`. */
function set(items) {
  const changes = {};
  for (const [key, value] of Object.entries(items || {})) {
    if (value === undefined) continue;
    const previous = read(key);
    const file = fileFor(key);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ key, value }), 'utf8');
    fs.renameSync(`${file}.tmp`, file);
    changes[key] = previous ? { oldValue: previous.value, newValue: value } : { newValue: value };
  }
  return changes;
}

function remove(keys) {
  const changes = {};
  for (const key of typeof keys === 'string' ? [keys] : keys || []) {
    const previous = read(String(key));
    if (!previous) continue;
    fs.rmSync(fileFor(String(key)), { force: true });
    changes[key] = { oldValue: previous.value };
  }
  return changes;
}

function clear() {
  return remove(allKeys());
}

module.exports = { init, get, set, remove, clear };
