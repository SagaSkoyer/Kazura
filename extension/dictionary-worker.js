/* Owns the on-device dictionary storage: SQLite compiled to WASM, backed by OPFS.
 *
 * Dictionary content never comes from our API — the server stores only catalog
 * metadata and the public URL of a prebuilt SQLite file. This worker downloads
 * that file, drops it into OPFS, and answers lemma lookups locally, so a word
 * popup costs no network round-trip.
 *
 * WHY A WORKER, AND WHY EXACTLY ONE
 * FileSystemSyncAccessHandle only exists in worker contexts, so the main thread
 * could not do this even if we wanted it to. More importantly the SAH pool VFS
 * takes *exclusive* handles on its backing files: a second context calling
 * installOpfsSAHPoolVfs() with the same pool name fails to acquire them. That is
 * why this worker is spawned once, by the offscreen document, and everything
 * else messages it — see offscreen.js.
 *
 * WHY THE SAH POOL VFS RATHER THAN "opfs"
 * The plain `opfs` VFS relies on SharedArrayBuffer + Atomics.wait, which needs
 * COOP/COEP cross-origin isolation. Extension pages cannot set those headers, so
 * SharedArrayBuffer is unavailable and that VFS never installs. The SAH pool
 * variant uses sync access handles directly and has no such requirement.
 */

import sqlite3InitModule from './vendor/sqlite/index.mjs';

const POOL_NAME = 'kazura-dictionaries';

// Must match BUNDLE_SCHEMA_VERSION in Dictionary_Conversion/build_dictionary.py. A bundle whose
// meta.schema_version differs is rejected at install rather than half-working:
// the alternative is lookups that silently return nothing.
const BUNDLE_SCHEMA_VERSION = 2;

// Ordering mirrors the covering index the bundle ships
// (lemma, score DESC, entry_id), so SQLite reads it straight off the index with
// no sort step. `score` is Yomitan's own popularity figure, which is what keeps
// a lemma like 生 — five unrelated entries — from leading with an obscure one.
const LOOKUP_SQL = `
  SELECT e.payload AS payload
  FROM lemmas l
  JOIN entries e USING (entry_id)
  WHERE l.lemma = ?
  ORDER BY l.score DESC, l.entry_id
  LIMIT 20
`;

let poolUtil = null;
let initError = null;
const openDbs = new Map(); // dictionaryId -> OpfsSAHPoolDb

const dbPath = (dictionaryId) => `/dict-${dictionaryId}.sqlite3`;

const pathToId = (path) => {
  const match = /^\/dict-(\d+)\.sqlite3$/.exec(path);
  return match ? Number(match[1]) : null;
};

async function ensurePool() {
  if (poolUtil) return poolUtil;
  if (initError) throw initError;
  try {
    const sqlite3 = await sqlite3InitModule();
    poolUtil = await sqlite3.installOpfsSAHPoolVfs({ name: POOL_NAME });
    return poolUtil;
  } catch (e) {
    // Cached: if OPFS is unavailable the next call will fail identically, and
    // retrying re-downloads the WASM for nothing.
    initError = new Error(`SQLite/OPFS unavailable: ${e && e.message ? e.message : e}`);
    throw initError;
  }
}

function installedIds() {
  if (!poolUtil) return [];
  return poolUtil.getFileNames().map(pathToId).filter((id) => id !== null);
}

function openDb(dictionaryId) {
  let db = openDbs.get(dictionaryId);
  if (db) return db;
  db = new poolUtil.OpfsSAHPoolDb(dbPath(dictionaryId));
  openDbs.set(dictionaryId, db);
  return db;
}

function closeDb(dictionaryId) {
  const db = openDbs.get(dictionaryId);
  if (!db) return;
  try {
    db.close();
  } catch (_) {
    /* already gone */
  }
  openDbs.delete(dictionaryId);
}

function readMeta(db) {
  const rows = db.exec({
    sql: 'SELECT key, value FROM meta',
    rowMode: 'object',
    returnValue: 'resultRows',
  });
  const meta = {};
  for (const row of rows) meta[row.key] = row.value;
  return meta;
}

/* The bundle's own name — the LAST-RESORT title for the word pop-up's header.
 *
 * What the header actually says is the catalog's `dictionaries.title`, or the
 * user's local rename of it, both mirrored client-side and applied over this on
 * the way out of a lookup (see the names section of extension/background.js).
 * That is what makes correcting a title an UPDATE rather than a rebuild and
 * re-upload of a 75 MB bundle. This is what is left when neither is known — a
 * dictionary picked up before that mirror existed — and it is why the worker
 * still reads it: it needs no fetch, no session and no network.
 *
 * Cached — with the bundle's language, read below and needed on the same path —
 * because lookup runs on every word click and this would otherwise be a second
 * query per dictionary per click. The cache is dropped on install and remove,
 * which are the only two things that can change it.
 */
const metas = new Map();

function dictionaryMeta(dictionaryId) {
  const hit = metas.get(dictionaryId);
  if (hit !== undefined) return hit;
  let meta = { title: '', language: '' };
  try {
    const row = readMeta(openDb(dictionaryId));
    meta = { title: row.title || '', language: row.word_language || '' };
  } catch (e) {
    // A bundle that will not open has bigger problems; the caller falls back to
    // a generic label rather than losing the entries.
    console.error('[dictionary-worker] could not read meta', dictionaryId, e);
  }
  metas.set(dictionaryId, meta);
  return meta;
}

const dictionaryTitle = (dictionaryId) => dictionaryMeta(dictionaryId).title;

/* The language the bundle is FOR, and the reason a lookup can be trusted not to
 * cross languages.
 *
 * `meta.word_language` is the app's own spelling of a study language — the same
 * string as `dictionaries.word_language` and `user_words.language`, written by
 * Dictionary_Conversion/build_dictionary.py from a fixed menu precisely so the
 * three agree. A lemma, by contrast, is a bare string: 生 is a word in Mandarin
 * and in Japanese, so a Chinese bundle answers a Japanese reader's click with
 * complete confidence, and every shared-script pair does the same.
 *
 * The ids a caller passes are scoped to the studied language already, so this is
 * the backstop rather than the mechanism — but it is the one that holds when the
 * caller's mirror is empty or stale and `lookup` falls back to everything OPFS
 * holds. It is read from the bundle rather than from that mirror because OPFS is
 * the thing being filtered: a dictionary installed under another account, or
 * before any mirror existed, still says what language it is for.
 *
 * A bundle that does not declare one is allowed through: refusing it would drop
 * a pre-`word_language` dictionary out of every lookup, and the caller's id list
 * is still scoping it.
 */
const dictionaryLanguage = (dictionaryId) => dictionaryMeta(dictionaryId).language;

/* Download the bundle, reporting progress as it streams.
 *
 * The object is a plain gzip file served under no Content-Encoding, so
 * Content-Length is the real size of what arrives and the progress bar needs no
 * figure from the catalog. That is deliberate: stored *with*
 * Content-Encoding: gzip, fetch() would inflate transparently while
 * Content-Length still reported the compressed size, running the bar to ~290%
 * — and an object that lost the header would hand raw gzip to SQLite and fail
 * every install with "file is not a database". Sniffing the magic bytes below
 * depends on no header at all. Same approach as lemma-index.js.
 */
async function download(url, onProgress) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);

  const total = Number(response.headers.get('Content-Length')) || 0;
  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  let lastReport = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    // Throttled: a 75 MB stream in 64 KB chunks is >1000 messages otherwise.
    if (loaded - lastReport > 1024 * 1024) {
      lastReport = loaded;
      onProgress(loaded, total);
    }
  }
  onProgress(loaded, total);

  const bytes = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/* Inflate if these bytes are gzip, pass them through if they are not.
 *
 * Keyed on the 1f 8b magic rather than on a header or the file extension, so a
 * bundle uploaded compressed and one uploaded raw both install. SQLite files
 * start with "SQLite format 3\0", so there is no ambiguity.
 */
async function gunzipIfNeeded(bytes) {
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  if (typeof DecompressionStream !== 'function') {
    throw new Error('This browser cannot decompress the dictionary bundle.');
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function install({ dictionaryId, url, schemaVersion }, post) {
  await ensurePool();

  if (schemaVersion != null && schemaVersion !== BUNDLE_SCHEMA_VERSION) {
    throw new Error(
      `Bundle schema v${schemaVersion} is not supported by this extension ` +
      `(expects v${BUNDLE_SCHEMA_VERSION}). Update the extension.`
    );
  }

  const compressed = await download(url, (loaded, total) => {
    post({ type: 'progress', dictionaryId, phase: 'download', loaded, total });
  });

  post({ type: 'progress', dictionaryId, phase: 'store', loaded: 0, total: 0 });
  const bytes = await gunzipIfNeeded(compressed);

  // Re-installing replaces: drop any previous copy so importDb is not writing
  // over a file that an open handle still refers to.
  closeDb(dictionaryId);
  metas.delete(dictionaryId);
  try {
    poolUtil.unlink(dbPath(dictionaryId));
  } catch (_) {
    /* not previously installed */
  }

  // The pool pre-allocates a fixed number of backing files; without headroom
  // importDb fails once more dictionaries than the default capacity are added.
  poolUtil.reserveMinimumCapacity(installedIds().length + 2);
  poolUtil.importDb(dbPath(dictionaryId), bytes);

  // Prove it opens and is the shape we expect before reporting success —
  // a corrupt or truncated download otherwise surfaces later as empty lookups.
  const db = openDb(dictionaryId);
  const meta = readMeta(db);
  const stored = Number(meta.schema_version);
  if (stored !== BUNDLE_SCHEMA_VERSION) {
    closeDb(dictionaryId);
    poolUtil.unlink(dbPath(dictionaryId));
    throw new Error(`Bundle reports schema v${stored}, expected v${BUNDLE_SCHEMA_VERSION}`);
  }
  const entryCount = db.exec({
    sql: 'SELECT COUNT(*) AS n FROM entries',
    rowMode: 'object',
    returnValue: 'resultRows',
  })[0].n;

  return { dictionaryId, bytes: bytes.length, entryCount, meta };
}

async function remove({ dictionaryId }) {
  await ensurePool();
  closeDb(dictionaryId);
  metas.delete(dictionaryId);
  try {
    poolUtil.unlink(dbPath(dictionaryId));
  } catch (_) {
    /* already absent — reconcile treats this as success */
  }
  return { dictionaryId };
}

async function list() {
  await ensurePool();
  const installed = installedIds();
  return {
    installed,
    // `installed` stays a bare id array because every existing caller — the
    // popup, the website's store bridge, the background sync — reads it that
    // way. The titles ride alongside for the settings panes, which list the
    // dictionaries the user can drag.
    dictionaries: installed.map((dictionaryId) => ({
      dictionaryId,
      title: dictionaryTitle(dictionaryId),
    })),
  };
}

/* Look one lemma up across the given dictionaries.
 *
 * `dictionaryIds` arrives in the user's priority order and the results come back
 * in that same order — the caller renders them as a sequence, so ordering is the
 * contract, not an incidental detail. A dictionary with no entry for the lemma
 * drops out of the list entirely, which is what makes the pop-up open on the
 * highest-priority dictionary that actually has the word rather than on an empty
 * block. Dictionaries that are not installed locally are skipped rather than
 * erroring: the sync pass may not have finished.
 *
 * Called with no ids the order is OPFS's, which is arbitrary — so the callers
 * that care (background.js, dictionary-store.ts) pass the stored priority order
 * rather than relying on this.
 *
 * `language` — the app's spelling of the language being studied — is enforced
 * against each bundle's own `meta.word_language` however the ids were arrived
 * at, the fallback below included. See `dictionaryLanguage` above for why that
 * backstop has to exist and why it reads the bundle rather than the caller.
 */
async function lookup({ lemma, dictionaryIds, language }) {
  await ensurePool();
  if (!lemma) return { lemma, results: [] };

  const available = new Set(installedIds());
  // A requested id this store does not hold is dropped — but dropping ALL of
  // them falls back to everything installed rather than answering "no entries".
  //
  // The requested list is the caller's priority mirror, and a mirror can be
  // wrong in a way OPFS cannot: it is written from the account's server-side
  // listing, while the files here are whatever this browser actually
  // downloaded. Sign in as someone else, install on a second device, or let a
  // rename of the studied language reshuffle the keys, and the intersection can
  // come out empty — at which point every lookup returns nothing while Settings
  // cheerfully lists the dictionaries as installed on this device.
  //
  // Both callers document this fallback ("a stale mirror degrades to
  // 'unordered' rather than to 'no results'"); only the empty-input half of it
  // was implemented. An explicitly requested set is still honoured when any of
  // it is present, so this loosens nothing a caller asked for.
  const requested = (dictionaryIds && dictionaryIds.length ? dictionaryIds : installedIds())
    .filter((id) => available.has(id));
  // The language filter is applied after the fallback, not before it: the
  // fallback — every installed dictionary, in OPFS order — is the case it most
  // exists for.
  const ids = (requested.length ? requested : installedIds()).filter(
    (id) => !language || !dictionaryLanguage(id) || dictionaryLanguage(id) === language,
  );

  const results = [];
  for (const dictionaryId of ids) {
    let rows;
    try {
      rows = openDb(dictionaryId).exec({
        sql: LOOKUP_SQL,
        bind: [lemma],
        rowMode: 'object',
        returnValue: 'resultRows',
      });
    } catch (e) {
      // One bad dictionary must not take the popup down with it.
      console.error('[dictionary-worker] lookup failed', dictionaryId, e);
      continue;
    }
    if (!rows.length) continue;

    const entries = [];
    for (const row of rows) {
      let payload;
      try {
        payload = JSON.parse(row.payload);
      } catch (_) {
        continue;
      }
      // `terms` and `readings` are plural because one entry merges every
      // headword of a Yomitan sequence — 食べる and 喰べる are one card, not
      // two. A dictionary with no readings (any Latin-script one) leaves that
      // array empty rather than repeating the term into it.
      entries.push({
        terms: payload.terms || [],
        readings: payload.readings || [],
        senses: payload.senses || [],
      });
    }
    if (entries.length) results.push({ dictionaryId, title: dictionaryTitle(dictionaryId), entries });
  }
  return { lemma, results };
}

const HANDLERS = { install, remove, list, lookup };

self.onmessage = async (event) => {
  const { id, type, payload } = event.data || {};
  const post = (message) => self.postMessage(message);

  const handler = HANDLERS[type];
  if (!handler) {
    post({ id, ok: false, error: `Unknown message type: ${type}` });
    return;
  }
  try {
    const result = await handler(payload || {}, post);
    post({ id, ok: true, result });
  } catch (e) {
    post({ id, ok: false, error: e && e.message ? e.message : String(e) });
  }
};
