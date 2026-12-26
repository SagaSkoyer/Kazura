/* The Japanese and Korean analyzer assets, cached across sessions.
 *
 * `analyzer-worker.js` runs kuromoji over IPADIC and `kiwi-sandbox.js` runs
 * Kiwi; the engines ship in the extension but their data does not — 17 MB of
 * IPADIC and 41.6 MB of Kiwi model, listed under `ANALYZER_ASSET_URLS` in
 * `config.js`. This file is the store that keeps those bytes between sessions.
 *
 * Why a store, when fetch already has a cache
 * -------------------------------------------
 * It did not have one that survives. The two load paths used plain `fetch()`,
 * which leans on the HTTP cache — evictable, opaque, and not something we can
 * ask "do I already have this?" before a user opens a video. The lemma tables
 * have had a real store since they shipped (`chrome.storage.local`, keyed by
 * URL, in `lemma-index.js`); the analyzers never got the equivalent, which is
 * most of why the first video of a session sat unpainted for a minute.
 *
 * The Cache API rather than `chrome.storage.local`, because these are binary:
 * `chrome.storage` holds JSON, so 41.6 MB of model would have to be base64'd
 * (a third larger, and a string that size to parse on every read). A Cache
 * entry is a Response — the bytes, keyed by URL, natively.
 *
 * Every extension context shares one origin, so the service worker, the
 * offscreen document and the worker inside it all see the same cache. That is
 * what lets the warm-up download (background.js, no video open) and the engine
 * build (offscreen.js, video open) be the same bytes fetched once.
 *
 * The URL is the version, exactly as it is for the lemma tables
 * -------------------------------------------------------------
 * A cache hit is keyed on the full URL, so a replacement model ships as a new
 * prefix in `ANALYZER_ASSET_URLS` (`analyzers/ko` -> `analyzers/ko-v2`) and
 * every client re-downloads. Overwriting the bytes at an unchanged URL ships
 * nothing. `pruneAnalyzerCache()` is what drops the superseded entries so a
 * version bump does not leave 41.6 MB behind forever.
 *
 * What is stored is the DECODED body
 * ----------------------------------
 * `put()` here stores the bytes `arrayBuffer()` produced and replays them from
 * a bare `new Response(bytes)` with no `Content-Encoding`. That matters because
 * the two languages disagree about transport encoding and both must keep
 * working:
 *
 *   - Japanese `.dat.gz` objects are served WITHOUT `Content-Encoding: gzip`
 *     (see tools/fetch_analyzer_assets.py — kuromoji gunzips them itself with
 *     fflate). `arrayBuffer()` therefore yields the raw gzip bytes, and that is
 *     what gets stored and replayed. kuromoji sees what it saw before.
 *   - Were a Korean object ever served gzipped, `fetch` would have already
 *     inflated it by the time we read it, and storing the inflated bytes under
 *     no encoding header replays them identically.
 *
 * Storing the raw `Response` instead would put a `Content-Encoding` header in
 * the cache and inflate a second time on read — the same silent failure the
 * upload notes warn about, moved one layer down.
 */

// One cache for both languages. Bump the name only if the stored SHAPE changes
// (it holds decoded bodies, see above); a new model version is a new URL and
// needs no bump.
export const ANALYZER_CACHE_NAME = "kazura-analyzer-v1";

/* The objects each engine actually reads.
 *
 * Japanese is not a choice — it is exactly the set kuromoji's DictionaryLoader
 * requests off `dicPath`, in `vendor/kuromoji/kuromoji.js`. Adding a name here
 * that it never asks for would download bytes nothing reads; omitting one it
 * does ask for would leave a network fetch in the middle of an otherwise warm
 * build, which is invisible until you are offline.
 *
 * Korean is the list `analyzer-worker.js` used to own and `offscreen.js` asked
 * it for over a message. It moved here because a third caller (the warm-up in
 * background.js) now needs it too, and the point of that message was that one
 * copy exists — not that the worker is where it lives. The worker still
 * re-exports it, and `tools/fetch_analyzer_assets.py` still stages exactly it.
 */
export const ANALYZER_FILES = {
  Japanese: [
    "base.dat.gz", "check.dat.gz",
    "tid.dat.gz", "tid_pos.dat.gz", "tid_map.dat.gz",
    "cc.dat.gz",
    "unk.dat.gz", "unk_pos.dat.gz", "unk_map.dat.gz",
    "unk_char.dat.gz", "unk_compat.dat.gz", "unk_invoke.dat.gz",
  ],
  Korean: [
    "sj.knlm", "sj.morph", "default.dict",
    "combiningRule.txt", "extract.mdl", "typo.dict",
  ],
};

/* Every object URL for one language, or [] when it has no analyzer.
 *
 * Nine of the eleven study languages land in that second case and it is the
 * expected state, not an error: they are served by a lemma table or by nothing
 * at all. See config.js.
 */
export function analyzerAssetUrls(language, base) {
  const names = ANALYZER_FILES[language];
  if (!names || !base) return [];
  const prefix = String(base).replace(/\/+$/, "");
  return names.map((name) => `${prefix}/${name}`);
}

/* The health check: is every object for this language already downloaded?
 *
 * Cheap — a Cache lookup, no network, no engine build — which is what lets
 * background.js ask it on startup and the video surfaces ask it before they
 * decide whether to say anything to the user.
 */
export async function analyzerAssetsReady(language, base) {
  const urls = analyzerAssetUrls(language, base);
  if (!urls.length) return false;
  try {
    const cache = await caches.open(ANALYZER_CACHE_NAME);
    const hits = await Promise.all(urls.map((url) => cache.match(url)));
    return hits.every(Boolean);
  } catch (_) {
    // No Cache API, or storage refused. Treat it as "not stored" — the load
    // path still works, it just goes to the network like it used to.
    return false;
  }
}

/* One object, cache first.
 *
 * `fetch()` does not consult the Cache API, so anything that wants these bytes
 * has to come through here (or, for kuromoji, through the shim in
 * analyzer-worker.js that routes its internal fetches this way).
 */
export async function analyzerAssetFetch(url) {
  try {
    const hit = await (await caches.open(ANALYZER_CACHE_NAME)).match(url);
    if (hit) return hit;
  } catch (_) {
    // fall through to the network
  }
  return fetch(url);
}

// Progress fires per chunk, and a 41.6 MB download is tens of thousands of
// them. The bar cannot show more than a few hundred distinct positions, and
// every report is a runtime message to whichever surfaces are listening.
const PROGRESS_STEP_BYTES = 512 * 1024;

function concatChunks(chunks, length) {
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// One download per (language, base) per context. The warm-up and a video
// opening can ask at the same moment, and two passes would mean 41.6 MB
// downloaded twice into the same cache entries.
const inFlight = new Map();

async function downloadAnalyzerAssets(language, base, onProgress) {
  const urls = analyzerAssetUrls(language, base);
  if (!urls.length) return false;

  const report = typeof onProgress === "function" ? onProgress : () => {};
  const cache = await caches.open(ANALYZER_CACHE_NAME);

  const present = await Promise.all(urls.map((url) => cache.match(url)));
  const missing = urls.filter((_, i) => !present[i]);
  if (!missing.length) {
    report({ phase: "stored", loaded: 0, total: 0, files: 0, filesDone: 0, done: false });
    return true;
  }

  let loaded = 0;
  let total = 0;
  let filesDone = 0;
  let reportedAt = -PROGRESS_STEP_BYTES;

  // `total` can lag `loaded` for two reasons: the headers of a file that has
  // not started yet are not in yet, and a gzipped transport would make
  // content-length the COMPRESSED size while `loaded` counts inflated bytes.
  // Either way a bar must not exceed its track, so the reported total is the
  // larger of the two.
  const tick = (force) => {
    if (!force && loaded - reportedAt < PROGRESS_STEP_BYTES) return;
    reportedAt = loaded;
    report({
      phase: "downloading",
      loaded,
      total: Math.max(total, loaded),
      files: missing.length,
      filesDone,
      done: false,
    });
  };

  tick(true);

  // In parallel, so the content-lengths of all of them are known within the
  // first round trip and the bar has a real denominator almost immediately.
  // Six or twelve objects is not enough concurrency to be worth throttling.
  await Promise.all(missing.map(async (url) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: ${response.status}`);
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > 0) total += declared;

    let bytes;
    const reader = response.body?.getReader?.();
    if (reader) {
      // Streamed rather than awaited whole, so a 36 MB object moves the bar
      // while it arrives instead of after it.
      const chunks = [];
      let length = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        length += value.byteLength;
        loaded += value.byteLength;
        tick(false);
      }
      bytes = concatChunks(chunks, length);
    } else {
      bytes = new Uint8Array(await response.arrayBuffer());
      loaded += bytes.byteLength;
    }

    // A bare Response: bytes only, no headers. See the note at the top of this
    // file about why the original Response must not go in as-is.
    await cache.put(url, new Response(bytes));
    filesDone += 1;
    tick(true);
  }));

  // "stored", not "ready", and deliberately not `done`. Downloading is only
  // half the wait on the path that goes on to build an engine, and a terminal
  // frame here would tell every surface it was finished while the user still
  // had a 41.6 MB wasm heap to wait for. Whoever called this owns the terminal
  // frame — see `ensureAnalyzer` and `loadAnalyzer` in offscreen.js.
  report({
    phase: "stored",
    loaded,
    total: Math.max(total, loaded),
    files: missing.length,
    filesDone,
    done: false,
  });
  return true;
}

/* Make sure every object for a language is in the cache, downloading what is
 * missing. Resolves true when the language has assets and they are now stored,
 * false when it has no analyzer at all.
 *
 * This does NOT build an engine. That separation is the point: the warm-up in
 * background.js wants the bytes on disk long before any video is open, and
 * building a 41.6 MB wasm heap for a video the user has not started would cost
 * memory for nothing.
 */
export function ensureAnalyzerAssets(language, base, onProgress) {
  const key = `${language} ${base}`;
  if (!inFlight.has(key)) {
    // A failure must not be remembered as done — the next video, or the next
    // startup, should retry rather than paint unanalysed forever. Same rule as
    // `analyzerLoads` in offscreen.js.
    const job = downloadAnalyzerAssets(language, base, onProgress)
      .finally(() => inFlight.delete(key));
    inFlight.set(key, job);
  }
  return inFlight.get(key);
}

/* Drop cached objects that no configured URL points at any more.
 *
 * Called after a successful ensure, with the whole `ANALYZER_ASSET_URLS` map:
 * a model version bump changes the prefix, and without this the superseded set
 * would sit in the cache forever — 41.6 MB the user cannot see or clear from
 * inside the extension.
 */
export async function pruneAnalyzerCache(assetUrlsByLanguage) {
  const keep = new Set();
  for (const [language, base] of Object.entries(assetUrlsByLanguage || {})) {
    for (const url of analyzerAssetUrls(language, base)) keep.add(url);
  }
  if (!keep.size) return;
  try {
    const cache = await caches.open(ANALYZER_CACHE_NAME);
    const stale = (await cache.keys()).filter((request) => !keep.has(request.url));
    await Promise.all(stale.map((request) => cache.delete(request)));
  } catch (_) {
    // Stale bytes are wasted space, not a broken build.
  }
}
