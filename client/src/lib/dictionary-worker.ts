/* Web-app dictionary store: SQLite/WASM over OPFS, in a worker.
 *
 * This is the browser-tab twin of `extension/dictionary-worker.js`. The two are
 * deliberately separate files rather than one shared module: the extension ships
 * raw files that Chrome loads directly, while this one goes through Vite, so
 * there is no build path that could feed both without adding a bundling step to
 * tools/build_zip.py — which exists precisely to stay simple. Keep the SQL, the
 * file naming and BUNDLE_SCHEMA_VERSION below in sync with that file and with
 * Dictionary_Conversion/build_dictionary.py.
 *
 * Note that kazura.io and the extension are different origins, so this store
 * is genuinely separate storage — a dictionary installed in one does not appear
 * in the other. That is browser origin isolation, not a bug.
 *
 * FileSystemSyncAccessHandle only exists in DEDICATED workers — not in a
 * SharedWorker, which is why the obvious cure for the per-origin lock below is
 * not available. The SAH pool VFS takes exclusive handles for the whole origin,
 * so a second tab contends; `ensurePool` retries rather than latching, and the
 * note in dictionary-store.ts records what was tried.
 */

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';

const POOL_NAME = 'kazura-dictionaries';

// Must match BUNDLE_SCHEMA_VERSION in Dictionary_Conversion/build_dictionary.py.
const BUNDLE_SCHEMA_VERSION = 2;

// Ordering matches the bundle's covering index (lemma, score DESC, entry_id),
// so this reads straight off the index with no sort. `score` is Yomitan's own
// popularity figure, which is what keeps a lemma like 生 — five unrelated
// entries — from leading with an obscure one.
const LOOKUP_SQL = `
  SELECT e.payload AS payload
  FROM lemmas l
  JOIN entries e USING (entry_id)
  WHERE l.lemma = ?
  ORDER BY l.score DESC, l.entry_id
  LIMIT 20
`;

let poolUtil: any = null;
let initError: Error | null = null;
const openDbs = new Map<number, any>();

const dbPath = (dictionaryId: number) => `/dict-${dictionaryId}.sqlite3`;

function pathToId(path: string): number | null {
  const match = /^\/dict-(\d+)\.sqlite3$/.exec(path);
  return match ? Number(match[1]) : null;
}

/* The pool is BORROWED, not owned: taken under a lock, given back when idle.
 *
 * `installOpfsSAHPoolVfs` takes exclusive OPFS sync access handles for the whole
 * ORIGIN. Held for the life of the page — which is what this used to do — one
 * kazura.io tab locked every other tab out of its own dictionaries for as
 * long as it stayed open, and a reader open in two tabs is an ordinary thing to
 * do. (A SharedWorker would give the origin a single context to hold it, except
 * that `createSyncAccessHandle` does not exist in a SharedWorker at all — see
 * the note in dictionary-store.ts.)
 *
 * Two mechanisms, and both are needed:
 *
 * **`pauseVfs()` / `unpauseVfs()`** unregister the VFS and drop the handles
 * without touching the files, so a tab can hold the pool for the milliseconds a
 * lookup needs and leave it free the rest of the time.
 *
 * **A Web Lock around that** is what makes the handover work. The obvious
 * alternative — retry the pool open until it succeeds — actively does not:
 * a failed `installOpfsSAHPoolVfs` can leave handles acquired behind it, so a
 * polling waiter starts blocking ITSELF, and measurably kept failing for eight
 * seconds against a pool the other tab had already released. `navigator.locks`
 * queues the waiter instead, with no attempt made until the holder is actually
 * done, and grants it the instant the holder releases: handover is bounded by
 * the holder's idle delay rather than by a retry schedule, and nothing is ever
 * attempted twice.
 *
 * Four rules keep it correct:
 *
 *   - **Pause requires every db closed**, and an unpause invalidates every db
 *     object opened before it. So the release closes them, and `openDb` must
 *     never be called across a lease boundary — which it cannot be, since every
 *     handler re-enters `ensurePool` first.
 *   - **Never release mid-operation.** `activeOps` counts what is in flight and
 *     the idle timer is a no-op while anything is running, which is what stops a
 *     75 MB install from having the VFS pulled out from under it.
 *   - **The idle delay is the handover cost**, and it is set from measurement.
 *     Every other tab waits at most this long for its turn; this tab pays one
 *     unpause coming back after it, and that was measured at ~3ms (a warm
 *     lookup is 7ms, a lookup straight after a pause is 10ms). Since holding
 *     the lease buys almost nothing, the delay only has to outlast a burst —
 *     a quarter second covers the gaps inside Pre-Learn's gloss column and a
 *     run of word clicks, while keeping a tab switch imperceptible.
 *   - **A browser with no `navigator.locks` still works**, single-tab, exactly
 *     as before: the lock helpers degrade to no-ops and contention surfaces as
 *     the error below rather than as a wait.
 */
const POOL_LOCK = 'kazura-dictionary-pool';
const IDLE_RELEASE_MS = 250;
// The pool can still be held by something outside our lock — a tab running an
// older build, or one whose handles the browser has not reaped yet — so the
// take is retried a few times before giving up rather than failing instantly.
const OPEN_ATTEMPTS = 8;
const OPEN_RETRY_MS = 300;
// Long enough to sit behind a big import, short enough never to look hung.
const LOCK_WAIT_MS = 20000;

let activeOps = 0;
let releaseTimer: ReturnType<typeof setTimeout> | null = null;
let releaseLock: (() => void) | null = null;
// The lock request in flight, shared by every caller that asks while it is
// pending. See takeLock for why one context must never queue twice.
let pendingLock: Promise<void> | null = null;

function isPoolHeldElsewhere(e: any): boolean {
  return e?.name === 'NoModificationAllowedError' || /Access Handle/i.test(e?.message ?? '');
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function closeAllDbs() {
  Array.from(openDbs.keys()).forEach(closeDb);
}

function busyError(): Error {
  return new Error(
    'The dictionary store is busy in another tab of this site. ' +
      'It frees up a moment after that tab stops using it.',
  );
}

/* Hold the lock until `releaseLock()` is called. Resolves once it is ours.
 *
 * Bounded, because the queue is fair but not fast: a tab importing a 75 MB
 * bundle legitimately holds the lease for the whole import, and a word click
 * behind it would otherwise wait with no upper limit and no way to say so. The
 * abort turns that into the same "busy in another tab" the caller already
 * handles — a wait long enough to cover any ordinary operation, short enough
 * that the UI is never simply stuck.
 *
 * ONE REQUEST PER CONTEXT, however many callers are asking — that is what
 * `pendingLock` is for, and leaving it out deadlocks this worker against
 * itself with no second tab in sight.
 *
 * `releaseLock` is only set once the grant has landed, so it cannot stand in
 * for "a request is already out". Concurrent callers — four of them, when the
 * Definition column's gate opens — all see it null and all call
 * `locks.request`. Web Locks are exclusive per *origin* and do not care that
 * the requests came from one worker, so the first is granted and the rest
 * queue behind it. Meanwhile `activeOps` counts every one of them, and both
 * `releaseIfContended` and `scheduleRelease` decline to release while it is
 * above zero — so the waiters are blocked on a lock that will only be released
 * when the waiters stop waiting. Nothing breaks that cycle except the
 * `LOCK_WAIT_MS` abort, 20s later, which reports "busy in another tab" for a
 * lock this worker was holding all along.
 *
 * Sharing the request closes it: whoever asks while one is out gets the same
 * promise, so a context queues behind itself exactly never. Note that the
 * counting in the dispatcher must stay where it is — moving `activeOps` past
 * the acquire to "fix" the same deadlock would let the idle timer pause the
 * VFS under an operation that had already been granted the pool.
 */
function takeLock(): Promise<void> {
  if (releaseLock) return Promise.resolve();
  const locks = (navigator as any).locks;
  if (!locks) return Promise.resolve();
  if (pendingLock) return pendingLock;
  pendingLock = new Promise<void>((granted, fail) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LOCK_WAIT_MS);
    locks
      .request(POOL_LOCK, { signal: controller.signal }, () =>
        new Promise<void>((release) => {
          clearTimeout(timer);
          releaseLock = () => {
            releaseLock = null;
            release();
          };
          granted();
        }),
      )
      .catch((e: any) => {
        clearTimeout(timer);
        // Abort means we waited out the bound and someone else still holds it.
        // Any other lock failure must not deadlock the store: fall through to
        // the open attempt, which succeeds or reports contention itself.
        if (e?.name === 'AbortError') fail(busyError());
        else granted();
      });
  }).finally(() => {
    // Cleared either way: on a grant `releaseLock` short-circuits every later
    // caller until the lease is given back, and on a failure the next
    // operation has to be free to ask again.
    pendingLock = null;
  });
  return pendingLock;
}

/* Give the handles and the lock back, so whoever is queued gets its turn. */
function releaseLease() {
  try {
    if (poolUtil && !poolUtil.isPaused()) {
      closeAllDbs();
      poolUtil.pauseVfs();
    }
  } catch (e) {
    // Still holding the pool is impolite, not broken, so this never propagates.
    console.warn('[dictionary-worker] could not release the pool', e);
  } finally {
    if (releaseLock) releaseLock();
  }
}

/* Hand over at once when someone is actually queued behind us.
 *
 * The idle delay alone makes every alternation between two tabs cost that
 * delay, which is felt as lag on a word click. `navigator.locks.query()` says
 * whether anyone is waiting for this exact lock, so the common case — nobody is
 * — keeps the lease and its speed, and the contended case gives it up
 * immediately instead of after a timer. One cheap query per operation.
 */
async function releaseIfContended() {
  const locks = (navigator as any).locks;
  if (!locks || !releaseLock || activeOps > 0) return;
  try {
    const state = await locks.query();
    const queued = (state.pending ?? []).some((request: any) => request.name === POOL_LOCK);
    if (queued && activeOps === 0) releaseLease();
  } catch {
    // The idle timer is the fallback; a failed query is not worth reporting.
  }
}

function scheduleRelease() {
  if (releaseTimer) clearTimeout(releaseTimer);
  releaseTimer = setTimeout(() => {
    releaseTimer = null;
    if (activeOps > 0) return;
    releaseLease();
  }, IDLE_RELEASE_MS);
}

async function openOrUnpause() {
  let last: any = null;
  for (let attempt = 0; attempt < OPEN_ATTEMPTS; attempt++) {
    try {
      if (poolUtil) {
        if (poolUtil.isPaused()) {
          // Anything opened before the pause refers to handles we no longer hold.
          closeAllDbs();
          await poolUtil.unpauseVfs();
        }
        return poolUtil;
      }
      const sqlite3 = await sqlite3InitModule();
      poolUtil = await (sqlite3 as any).installOpfsSAHPoolVfs({ name: POOL_NAME });
      return poolUtil;
    } catch (e: any) {
      last = e;
      if (!isPoolHeldElsewhere(e)) throw e;
      await wait(OPEN_RETRY_MS);
    }
  }
  throw last;
}

async function ensurePool() {
  if (initError) throw initError;
  await takeLock();
  try {
    return await openOrUnpause();
  } catch (e: any) {
    if (isPoolHeldElsewhere(e)) {
      // Transient by definition — the other holder will let go — so this is
      // never cached, or the page stays dictionary-less after it has.
      if (releaseLock) releaseLock();
      throw busyError();
    }
    // takeLock's own timeout arrives here already worded; do not cache it.
    if (/busy in another tab/.test(e?.message ?? '')) throw e;
    initError = new Error(`SQLite/OPFS unavailable: ${e?.message ?? e}`);
    throw initError;
  }
}

function installedIds(): number[] {
  if (!poolUtil) return [];
  return poolUtil
    .getFileNames()
    .map(pathToId)
    .filter((id: number | null): id is number => id !== null);
}

function openDb(dictionaryId: number) {
  let db = openDbs.get(dictionaryId);
  if (db) return db;
  db = new poolUtil.OpfsSAHPoolDb(dbPath(dictionaryId));
  openDbs.set(dictionaryId, db);
  return db;
}

function closeDb(dictionaryId: number) {
  const db = openDbs.get(dictionaryId);
  if (!db) return;
  try {
    db.close();
  } catch {
    /* already gone */
  }
  openDbs.delete(dictionaryId);
}

function readMeta(db: any): Record<string, string> {
  const rows = db.exec({
    sql: 'SELECT key, value FROM meta',
    rowMode: 'object',
    returnValue: 'resultRows',
  });
  const meta: Record<string, string> = {};
  for (const row of rows) meta[row.key] = row.value;
  return meta;
}

/* The bundle's own name — the LAST-RESORT title for the word pop-up's header.
 *
 * What the header actually says is the catalog's `dictionaries.title`, or the
 * user's local rename of it, both mirrored in localStorage and applied over this on
 * the way out of a lookup (see the names section of dictionary-store.ts).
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
const metas = new Map<number, { title: string; language: string }>();

function dictionaryMeta(dictionaryId: number): { title: string; language: string } {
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

const dictionaryTitle = (dictionaryId: number): string => dictionaryMeta(dictionaryId).title;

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
 * the thing being filtered: a dictionary installed by another account, or before
 * any mirror existed, still says what language it is for.
 *
 * A bundle that does not declare one is allowed through: refusing it would drop
 * a pre-`word_language` dictionary out of every lookup, and the caller's id list
 * is still scoping it.
 */
const dictionaryLanguage = (dictionaryId: number): string => dictionaryMeta(dictionaryId).language;

/* The object is a plain gzip file served under no Content-Encoding, so
 * Content-Length is the real size of what arrives and the progress bar needs no
 * figure from the catalog. Stored *with* Content-Encoding: gzip, fetch() would
 * inflate transparently while Content-Length still reported the compressed
 * size, overshooting the bar to ~290% — and an object that lost the header
 * would hand raw gzip to SQLite and fail every install with "file is not a
 * database". Sniffing the magic bytes below depends on no header at all.
 */
async function download(
  url: string,
  onProgress: (loaded: number, total: number) => void,
): Promise<Uint8Array> {
  /* A cross-origin GET the bucket does not allow fails as an opaque TypeError
   * ("Failed to fetch") with no status and nothing in the response — the
   * browser never hands the page the reply. That is the one failure this
   * surface has that the extension does not: the extension lists the bucket in
   * `host_permissions`, so its fetches are exempt from CORS, and a bucket with
   * no CORS configuration therefore serves the extension perfectly while every
   * website install dies here. Name that case rather than repeating the
   * browser's wording, which sends the reader looking at their connection.
   * The bucket needs GET/HEAD from the site origin — see the upload step in
   * docs/adding-official-dictionaries.md.
   */
  let response: Response;
  try {
    response = await fetch(url);
  } catch (e: any) {
    throw new Error(
      `Could not reach the dictionary file (${new URL(url).host}). The browser ` +
        `blocked or could not complete the request — if you are online, the ` +
        `bundle host is not allowing downloads from this site. (${e?.message ?? e})`,
    );
  }
  if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);

  const total = Number(response.headers.get('Content-Length')) || 0;
  const reader = response.body!.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  let lastReport = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    // Throttled: 75 MB in 64 KB chunks is >1000 postMessage calls otherwise.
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
async function gunzipIfNeeded(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  if (typeof DecompressionStream !== 'function') {
    throw new Error('This browser cannot decompress the dictionary bundle.');
  }
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function install(
  payload: { dictionaryId: number; url: string; schemaVersion?: number },
  post: (m: any) => void,
) {
  await ensurePool();
  const { dictionaryId, url, schemaVersion } = payload;

  if (schemaVersion != null && schemaVersion !== BUNDLE_SCHEMA_VERSION) {
    throw new Error(
      `Bundle schema v${schemaVersion} is not supported here (expects v${BUNDLE_SCHEMA_VERSION}).`,
    );
  }

  const compressed = await download(url, (loaded, total) => {
    post({ type: 'progress', dictionaryId, phase: 'download', loaded, total });
  });

  post({ type: 'progress', dictionaryId, phase: 'store', loaded: 0, total: 0 });
  const bytes = await gunzipIfNeeded(compressed);

  closeDb(dictionaryId);
  metas.delete(dictionaryId);
  try {
    poolUtil.unlink(dbPath(dictionaryId));
  } catch {
    /* not previously installed */
  }

  // The pool pre-allocates a fixed number of backing files; without headroom
  // importDb fails once past the default capacity.
  poolUtil.reserveMinimumCapacity(installedIds().length + 2);
  poolUtil.importDb(dbPath(dictionaryId), bytes);

  // Prove it opens and is the expected shape before reporting success, so a
  // truncated download fails here rather than as silently empty lookups later.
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

async function remove({ dictionaryId }: { dictionaryId: number }) {
  await ensurePool();
  closeDb(dictionaryId);
  metas.delete(dictionaryId);
  try {
    poolUtil.unlink(dbPath(dictionaryId));
  } catch {
    /* already absent — reconcile treats this as success */
  }
  return { dictionaryId };
}

async function list() {
  await ensurePool();
  const installed = installedIds();
  return {
    installed,
    // `installed` stays a bare id array because every existing caller reads it
    // that way. The titles ride alongside for the settings pane, which lists
    // the dictionaries the user can drag.
    dictionaries: installed.map((dictionaryId) => ({
      dictionaryId,
      title: dictionaryTitle(dictionaryId),
    })),
  };
}

/* `dictionaryIds` arrives in the user's priority order and results come back in
 * that same order — callers render them as a sequence, so ordering is contract.
 * A dictionary with no entry for the lemma drops out entirely, which is what
 * makes the pop-up open on the highest-priority dictionary that actually has the
 * word rather than on an empty block. Dictionaries not present locally are
 * skipped rather than erroring.
 *
 * Called with no ids the order is OPFS's, which is arbitrary — so
 * `dictionary-store.ts` passes the stored priority order rather than relying on
 * this.
 *
 * `language` — the app's spelling of the language being studied — is enforced
 * against each bundle's own `meta.word_language` however the ids were arrived
 * at, the fallback below included. See `dictionaryLanguage` above for why that
 * backstop has to exist and why it reads the bundle rather than the caller.
 */
async function lookup({
  lemma,
  dictionaryIds,
  language,
}: {
  lemma: string;
  dictionaryIds?: number[];
  language?: string;
}) {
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
  const requested = (dictionaryIds?.length ? dictionaryIds : installedIds()).filter((id) =>
    available.has(id),
  );
  // The language filter is applied after the fallback, not before it: the
  // fallback — every installed dictionary, in OPFS order — is the case it most
  // exists for.
  const ids = (requested.length ? requested : installedIds()).filter(
    (id) => !language || !dictionaryLanguage(id) || dictionaryLanguage(id) === language,
  );

  const results: any[] = [];
  for (const dictionaryId of ids) {
    let rows: any[];
    try {
      rows = openDb(dictionaryId).exec({
        sql: LOOKUP_SQL,
        bind: [lemma],
        rowMode: 'object',
        returnValue: 'resultRows',
      });
    } catch (e) {
      // One bad dictionary must not take the whole popup down.
      console.error('[dictionary-worker] lookup failed', dictionaryId, e);
      continue;
    }
    if (!rows.length) continue;

    const entries = [];
    for (const row of rows) {
      let parsed: any;
      try {
        parsed = JSON.parse(row.payload);
      } catch {
        continue;
      }
      // `terms` and `readings` are plural because one entry merges every
      // headword of a Yomitan sequence — 食べる and 喰べる are one card, not
      // two. A dictionary with no readings (any Latin-script one) leaves that
      // array empty rather than repeating the term into it.
      entries.push({
        terms: parsed.terms ?? [],
        readings: parsed.readings ?? [],
        senses: parsed.senses ?? [],
      });
    }
    if (entries.length) results.push({ dictionaryId, title: dictionaryTitle(dictionaryId), entries });
  }
  return { lemma, results };
}

const HANDLERS: Record<string, (payload: any, post: (m: any) => void) => Promise<any>> = {
  // Answered without touching the pool, so it distinguishes "the worker script
  // never loaded" from "OPFS will not open" — two failures that otherwise look
  // identical from the page.
  ping: async () => 'pong',
  // The lease state, for diagnosing multi-tab behaviour without a debugger.
  // Deliberately does not acquire: asking must not change the answer.
  diag: async () => ({
    opened: !!poolUtil,
    paused: poolUtil ? poolUtil.isPaused() : null,
    activeOps,
    initError: initError ? initError.message : null,
  }),
  install,
  remove: remove as any,
  list: list as any,
  lookup: lookup as any,
};

/* A dedicated worker, and it has to be one.
 *
 * A SharedWorker would give the SAH pool the single per-origin context it wants
 * — but `FileSystemFileHandle.prototype.createSyncAccessHandle` is undefined in
 * a SharedWorker (Chrome 141, verified), so the pool cannot open there at all.
 * The script loads and answers messages perfectly well, which makes that a very
 * convincing dead end. See the long note in dictionary-store.ts.
 */
self.onmessage = async (event: MessageEvent) => {
  const { id, type, payload } = event.data ?? {};
  const post = (message: any) => self.postMessage(message);

  const handler = HANDLERS[type];
  if (!handler) {
    post({ id, ok: false, error: `Unknown message type: ${type}` });
    return;
  }
  // The lease is counted here rather than inside each handler: every one of
  // them acquires the pool through `ensurePool`, and the release must not fire
  // between a handler's own calls.
  activeOps++;
  try {
    const result = await handler(payload ?? {}, post);
    post({ id, ok: true, result });
  } catch (e: any) {
    post({ id, ok: false, error: e?.message ?? String(e) });
  } finally {
    activeOps--;
    scheduleRelease();
    void releaseIfContended();
  }
};
