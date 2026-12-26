/* Kazura — surface form to base lemma, in the browser.
 *
 * The lemmatize step of the video pipeline: tokenize -> **lemmatize** -> paint.
 * Without it every inflected word paints as unknown — 食べました against a known
 * 食べる, `hablamos` against `hablar`.
 *
 * This is a precomputed index, not an algorithm
 * --------------------------------------------
 * The method is taken from the working Migaku build in
 * `WORKING_ADDON_READ_ONLY_DO_NOT_EDIT/`, whose `core/` directory answers this
 * question with data rather than rules:
 *
 *   core/en.json, es.json, fr.json, de.json, it.json, pt.json, vi.json
 *     surface form -> [[lemma, pos, pronunciation, gender, inflectionLabels]]
 *     e.g. "15ms" -> [["15M", "propn", "", "", "PlrNtr"]]
 *          "2as"  -> [["2o",  "adj",   "", "", "PlrNtr"]]
 *
 *   core/zh.json, yue.json
 *     surface -> [[trad+simp, pinyin, pos, otherScript]]. Chinese does not
 *     inflect, so the index is there for SEGMENTATION rather than lemmatization.
 *
 * An earlier version of this file generated candidates with suffix rules and
 * had the caller confirm one. That is gone. Rules cannot express consonant
 * de-doubling (`bigger` -> `big`), stem changes, or suppletion (`went` -> `go`),
 * they need a different table per language anyway, and a rule that fires on the
 * wrong word is invisible — it just quietly fails to match. A lookup table is
 * the same thing with the guesswork already done, offline, once.
 *
 * Where the tables come from, and why the URL is the cache key
 * -----------------------------------------------------------
 * `LEMMA_TABLE_URLS` in `config.js` maps a language to a **public, immutable,
 * versioned** URL. That shape is doing real work:
 *
 *   - The URL is the cache key. A table is downloaded once per version and
 *     then read out of `chrome.storage.local` forever, on every page load, in
 *     every tab. Ship a replacement as a new filename (`zh.json` ->
 *     `zh.v2.json`) and every client re-downloads; overwrite the bytes at
 *     `zh.json` and nobody does.
 *   - A presigned URL could not do this. It changes every 15 minutes, so it is
 *     a different cache key every time and the table would be re-fetched on
 *     every single page load — which for a table of this size is the whole
 *     cost of the feature.
 *
 * A value with no scheme resolves inside the extension instead
 * (`lemma/ja.json`), which is how the bundled development copies are used.
 *
 * **A language absent from the map has no lemmatization.** That is a real,
 * visible degradation, not a silent one: inflected words paint as unknown until
 * the user clicks them, exactly as before this step existed, and for
 * Japanese/Mandarin/Korean the segmenter loses the table it uses to find word
 * boundaries. The format is documented in `docs/lemma-index-format.md`.
 *
 * Why loading is async and lookup is not
 * -------------------------------------
 * Painting is synchronous — `KazuraWordStates.apply()` runs inside a render,
 * and `tokenize-local.js` cuts a cue in one pass. Neither can await. So the
 * table is materialized ONCE per language by `load()`, which the hosts await
 * alongside `refreshWordStates()` before they tokenize, and every lookup after
 * that is a Map hit.
 */
(() => {
  "use strict";

  if (window.KazuraLemmaIndex) return;

  // Language name -> file code. These are the names the surfaces use
  // (`popupLanguage()` / `state.language`), and the codes match Migaku's own
  // file naming so a table exported from there drops straight in.
  const FILE_CODES = {
    English: "en",
    Spanish: "es",
    French: "fr",
    German: "de",
    Italian: "it",
    Portuguese: "pt",
    Russian: "ru",
    Hindi: "hi",
    Japanese: "ja",
    Mandarin: "zh",
    Korean: "ko",
  };

  // Per language: a Map of surface form -> array of analyses, or null when the
  // language has no table (never shipped, or the fetch failed). Null is cached
  // deliberately — a missing file must not be re-requested for every cue.
  const tables = new Map();
  const loading = new Map();

  /* Whether the STORE has a table for this language, which is not the same
   * question as whether `tables` holds any entry for it.
   *
   * On the primed path (below) a surface holds only the entries its own track
   * touched, so a track of numerals and proper nouns can legitimately prime to
   * zero hits against a table of five million. Reading "no entries" as "no
   * table" there would tell `segmentTokensWithLemmas` to stop consulting the
   * index halfway through a language that has one.
   */
  const present = new Map();

  function send(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          void chrome.runtime.lastError;
          resolve(response);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  /* Where the URL and the cached bytes come from.
   *
   * Everything below this line — the file codes, the two positional shapes,
   * the gzip sniff, longest-match segmentation — is the same on any surface
   * that lemmatizes, and there is exactly one copy of it. What is NOT the same
   * is the plumbing: inside the extension the URL comes from the service
   * worker and the bytes live in `chrome.storage.local`, while the website has
   * neither and uses `LEMMA_TABLE_URLS` directly with the Cache API.
   *
   * So the transport is injected and the table logic is not. `configure()` is
   * what the web host (`client/src/lib/lemma-index.ts`) calls before its first
   * `load()`; the extension calls nothing and keeps the chrome defaults. Do
   * not fork this file to add a host — the format rules would then exist
   * twice, and a table that lemmatizes one way in the reader and another way
   * on a video is worse than one that fails.
   *
   * `prime` is the fourth member and the one that decides which of this file's
   * two roles a context is playing. Set (the extension default), `load()`
   * fetches a track-sized subset from the store and builds a Map of thousands.
   * Null, the context IS the store and `load()` does the full build — which is
   * what the offscreen document and the website both want, for opposite
   * reasons: the offscreen document because it answers everyone else's primes,
   * the website because it has no offscreen document to ask.
   */
  const transport = {
    tableUrl: async (language) => {
      const r = await send({ type: "GET_LEMMA_TABLE_URL", payload: { language } });
      return (r?.ok && typeof r.url === "string" && r.url) ? r.url : null;
    },
    readCache: (language, url) => chromeReadCache(language, url),
    writeCache: (language, url, raw) => chromeWriteCache(language, url, raw),
    prime: async (language, request) => {
      const r = await send({ type: "LEMMA_PRIME", payload: { language, ...request } });
      if (!r?.ok) throw new Error(r?.error || `lemma prime failed for ${language}`);
      return { hasTable: !!r.hasTable, entries: r.entries || [] };
    },
  };

  function configure(overrides) {
    Object.assign(transport, overrides || {});
  }

  // One entry per language: { url, raw }. `raw` is the parsed JSON exactly as
  // downloaded; the Map is rebuilt from it on load, which is far cheaper than
  // the transfer and avoids storing a shape chrome.storage cannot hold anyway.
  const CACHE_PREFIX = "kazura_lemma_";

  async function chromeReadCache(language, url) {
    try {
      const key = CACHE_PREFIX + language;
      const stored = (await chrome.storage.local.get(key))[key];
      // The URL is the version. A different one means a different table, and
      // the old bytes are simply dropped by the write below.
      return stored && stored.url === url ? stored.raw : null;
    } catch (_) {
      return null;
    }
  }

  async function chromeWriteCache(language, url, raw) {
    try {
      await chrome.storage.local.set({ [CACHE_PREFIX + language]: { url, raw } });
    } catch (_) {
      // A quota failure costs a re-download next time, nothing worse. The
      // manifest asks for unlimitedStorage, so this should not happen.
    }
  }

  /* Normalize a surface form to the shape the table is keyed by.
   *
   * NFKC to match `storage.normalize_text()` and everything else in the
   * pipeline, then lowercased — Migaku's tables are keyed lowercase ("15ms",
   * "2as", "3ª"), which is what makes a sentence-initial capital resolve
   * without a separate case-folded index. Lowercasing is the identity for the
   * scripts that have no case.
   */
  function key(form) {
    if (typeof form !== "string" || !form) return "";
    return form.normalize("NFKC").toLowerCase();
  }

  /* Build the lookup Map from the parsed file.
   *
   * Accepts Migaku's array-of-arrays shape and a plain surface->lemma object,
   * because a hand-built or exported table is much easier to produce in the
   * simple form and there is no reason to reject it. Both normalize to the
   * same internal record.
   */
  /* Parse the response body, inflating it first if it arrived gzipped.
   *
   * The tables are stored gzipped, and whether the browser has already
   * decompressed one by the time we see it depends on a header we do not
   * control from here: with `Content-Encoding: gzip` set on the object, fetch
   * inflates it transparently and `res.json()` is enough; without it, the body
   * is raw DEFLATE bytes and `res.json()` throws on the first byte.
   *
   * Sniffing the two-byte gzip magic (1f 8b) settles it at runtime, so a table
   * loads correctly under either bucket configuration and re-uploading one
   * without the header is not a silent breakage.
   */
  async function readJson(res) {
    const buffer = await res.arrayBuffer();
    const head = new Uint8Array(buffer, 0, Math.min(2, buffer.byteLength));
    const gzipped = head.length === 2 && head[0] === 0x1f && head[1] === 0x8b;
    if (!gzipped) return JSON.parse(new TextDecoder().decode(buffer));

    if (typeof DecompressionStream !== "function") {
      throw new Error("gzipped lemma table but no DecompressionStream");
    }
    const stream = new Blob([buffer])
      .stream()
      .pipeThrough(new DecompressionStream("gzip"));
    return JSON.parse(await new Response(stream).text());
  }

  function buildTable(raw) {
    const table = new Map();
    if (!raw || typeof raw !== "object") return table;
    for (const surface of Object.keys(raw)) {
      const k = key(surface);
      if (!k) continue;
      const value = raw[surface];
      const analyses = [];

      if (typeof value === "string") {
        // { "hablamos": "hablar" }
        analyses.push({ lemma: value, pos: "", pronunciation: "", gender: "", labels: "" });
      } else if (Array.isArray(value)) {
        for (const entry of value) {
          if (typeof entry === "string") {
            // { "hablamos": ["hablar"] }
            analyses.push({ lemma: entry, pos: "", pronunciation: "", gender: "", labels: "" });
          } else if (Array.isArray(entry) && entry.length) {
            // Two positional shapes ship in the wild, and they disagree about
            // slot 0:
            //
            //   arity 5, alphabetic:  [lemma, pos, pronunciation, gender, labels]
            //     "hablamos" -> ["hablar", "v", "a\u02c8\u03b2lamos", "", "IndPrs1Plr"]
            //
            //   arity 4, Chinese:     [scriptPair, pinyin, pos, otherScript]
            //     "\u5b66\u4e60" -> ["\u5b66\u4e60 \u5b78\u7fd2", "xue2 xi2", "un", "\u5b78\u7fd2"]
            //
            // Slot 0 of the Chinese shape is the simplified and traditional
            // spellings joined by a space, NOT a lemma. Reading it as one puts
            // "\u5b66\u4e60 \u5b78\u7fd2" into `user_words` as a base form, and since that
            // array IS the vocabulary identity, nothing would ever match it
            // again. Chinese does not inflect, so the surface is its own lemma
            // and slot 0 carries no lemma information we need.
            const cjkPair = entry.length === 4;
            analyses.push({
              lemma: cjkPair ? surface : String(entry[0] ?? ""),
              pos: String((cjkPair ? entry[2] : entry[1]) ?? ""),
              pronunciation: String((cjkPair ? entry[1] : entry[2]) ?? ""),
              gender: cjkPair ? "" : String(entry[3] ?? ""),
              labels: cjkPair ? "" : String(entry[4] ?? ""),
            });
          } else if (entry && typeof entry === "object") {
            // { "hablamos": [{ "lemma": "hablar", "pos": "verb" }] }
            analyses.push({
              lemma: String(entry.lemma ?? ""),
              pos: String(entry.pos ?? ""),
              pronunciation: String(entry.pronunciation ?? ""),
              gender: String(entry.gender ?? ""),
              labels: String(entry.labels ?? ""),
            });
          }
        }
      }

      const cleaned = analyses.filter((a) => a.lemma);
      if (cleaned.length) table.set(k, cleaned);
    }
    return table;
  }

  /* Materialize the whole table. The store's path, and the website's.
   *
   * This is the expensive one and the reason the primed path below exists: the
   * Spanish table is 15 MB gzipped, 148 MB of JSON, 5.18 million keys, and
   * turning it into the Map costs about 25 seconds and 2.3 GB of heap. That is
   * fine ONCE, in a document that outlives every tab. It was never fine on the
   * main thread of a YouTube page, once per page load, which is what it used to
   * be.
   */
  function loadFull(language) {
    const promise = (async () => {
      const url = await transport.tableUrl(language);
      if (!url) throw new Error(`no lemma table configured for ${language}`);

      // Cache first. This is the common path after the first ever load, and it
      // is what stops the table being re-downloaded on every page.
      let raw = await transport.readCache(language, url);
      if (!raw) {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`lemma table ${language}: ${res.status}`);
        raw = await readJson(res);
        await transport.writeCache(language, url, raw);
      }
      return buildTable(raw);
    })()
      .then((table) => {
        tables.set(language, table.size ? table : null);
        present.set(language, table.size > 0);
        return table.size > 0;
      })
      .catch(() => {
        // No table configured for this language is the expected state, not an
        // error. Cached as null so it is asked once, not once per cue, and
        // deliberately not logged.
        tables.set(language, null);
        present.set(language, false);
        return false;
      });
    return promise;
  }

  /* Fetch just the entries this track touches, from the store.
   *
   * Merges rather than replaces: a page outlives a track (a YouTube SPA
   * navigation, the player's six entrances), and an already-painted parse still
   * holds the analyses it resolved through. Nothing here would be invalidated
   * by dropping them, but keeping them means the second video of a session
   * re-primes only what the first did not already cover.
   */
  function loadPrimed(language, request) {
    return transport.prime(language, request)
      .then((answer) => {
        const existing = tables.get(language);
        const table = existing instanceof Map ? existing : new Map();
        for (const [surface, analyses] of answer.entries || []) {
          if (Array.isArray(analyses) && analyses.length) table.set(surface, analyses);
        }
        tables.set(language, table);
        present.set(language, answer.hasTable);
        return answer.hasTable;
      })
      .catch(() => {
        // NOT cached as "no table", unlike the full path above. A prime fails
        // because the store was mid-build or the offscreen document was still
        // coming up, and the next track should get the lemmatization rather
        // than inherit a verdict from a transient miss. Same rule as the
        // morphological analyzer's `load()`.
        return !!present.get(language);
      });
  }

  /* Load one language's table. Idempotent, and safe to call concurrently —
   * every caller awaits the same in-flight promise.
   *
   * `probeRequest` comes from `KazuraLocalTokenize.lemmaProbeRequest()` and
   * names the strings this track will look up. Supplied, and with a `prime`
   * transport configured, only those are fetched. Absent — the website, the
   * store itself, or a caller that just wants the language ready — the whole
   * table is built.
   *
   * Resolves to true when a table is in hand. A false is not an error the
   * caller has to handle: it means this language has no lemmatization, and
   * everything downstream degrades to exact-match, which is where it was
   * before this step existed.
   */
  function load(language, probeRequest) {
    const primed = !!transport.prime && !!probeRequest;

    // The full path answers once and is done — an answer already in hand, or
    // one already on its way, is the answer. The primed path has something new
    // to ask on every track, so it never short-circuits.
    if (!primed) {
      if (tables.has(language)) return Promise.resolve(!!present.get(language));
      const inFlight = loading.get(language);
      if (inFlight) return inFlight;
    }

    if (!FILE_CODES[language]) {
      tables.set(language, null);
      present.set(language, false);
      return Promise.resolve(false);
    }

    // Chained, not shared: two primes for one language are two different track
    // subsets and both are wanted. Serializing them keeps the merge above from
    // interleaving, and costs nothing — a track primes once.
    const previous = loading.get(language) || Promise.resolve(false);
    const promise = previous
      .catch(() => false)
      .then(() => (primed ? loadPrimed(language, probeRequest) : loadFull(language)))
      .finally(() => { if (loading.get(language) === promise) loading.delete(language); });

    loading.set(language, promise);
    return promise;
  }

  function isLoaded(language) {
    return tables.has(language);
  }

  function hasTable(language) {
    // `present`, not `tables`: on the primed path a track can hold zero of a
    // real table's entries, and the segmenter must still consult the index.
    if (present.has(language)) return !!present.get(language);
    return !!tables.get(language);
  }

  /* Answer a prime. The store side of `loadPrimed`, and the only thing in this
   * file that requires the whole table to be in hand.
   *
   * Two request shapes, matching the two probe routes in
   * `KazuraLocalTokenize.lemmaProbeRequest`:
   *
   * - `probes` — look each one up. The whitespace languages, where the caller
   *   already knows its tokens.
   * - `scanLines` — walk every substring of every line and keep the hits. The
   *   segmented languages, where the table is what finds the boundaries, so the
   *   caller cannot know what to ask for and the scan belongs where the table
   *   is. Bounded by the longest key the table actually holds, which makes the
   *   scan exact rather than merely cheap: a span longer than that could not
   *   have matched anyway.
   *
   * Returns entries already keyed by `key()` and already in the internal
   * analysis shape, so the receiving surface constructs its Map directly and
   * `buildTable` never runs there.
   */
  function probe(language, { probes, scanLines } = {}) {
    const table = tables.get(language);
    const answer = { hasTable: hasTable(language), entries: [] };
    if (!table) return answer;

    const seen = new Set();
    const take = (surface) => {
      const k = key(surface);
      if (!k || seen.has(k)) return false;
      const analyses = table.get(k);
      if (!analyses) return false;
      seen.add(k);
      answer.entries.push([k, analyses]);
      return true;
    };

    for (const surface of Array.isArray(probes) ? probes : []) {
      if (typeof surface === "string") take(surface);
    }

    if (Array.isArray(scanLines) && scanLines.length) {
      // Code units, not code points: `resolveSpan` slices with String.prototype
      // .slice, so a key holding an astral character is longer to it than its
      // character count suggests.
      let maxKeyLen = 0;
      for (const k of table.keys()) if (k.length > maxKeyLen) maxKeyLen = k.length;
      for (const line of scanLines) {
        if (typeof line !== "string") continue;
        for (let start = 0; start < line.length; start++) {
          const limit = Math.min(line.length, start + maxKeyLen);
          for (let end = start + 1; end <= limit; end++) take(line.slice(start, end));
        }
      }
    }
    return answer;
  }

  // Every analysis the table holds for this surface form. Empty when the table
  // has never heard of it, which for a real word usually means the table is
  // incomplete rather than that the word is not one.
  function lookup(surface, language) {
    const table = tables.get(language);
    if (!table) return [];
    return table.get(key(surface)) || [];
  }

  /* Candidate lemmas for a surface form, best first.
   *
   * The surface itself leads: most tokens already ARE their lemma, and a table
   * that maps a word to something else should not displace the literal reading
   * when the literal reading is what the user's vocabulary holds. Then the
   * table's own analyses, in file order — Migaku keeps ambiguity as several
   * entries rather than resolving it, and so do we.
   */
  function candidates(surface, language) {
    const form = typeof surface === "string" ? surface.normalize("NFKC") : "";
    if (!form) return [];
    const out = [form];
    const seen = new Set([form]);
    const lower = form.toLowerCase();
    if (lower !== form) { seen.add(lower); out.push(lower); }
    for (const analysis of lookup(form, language)) {
      if (analysis.lemma && !seen.has(analysis.lemma)) {
        seen.add(analysis.lemma);
        out.push(analysis.lemma);
      }
    }
    return out;
  }

  /* The first candidate `isLemma` accepts, or null.
   *
   * `isLemma` is the authority — today the user's own vocabulary via
   * `KazuraWordStates.isKnownLemma`. The table proposes; it confirms.
   */
  function resolve(surface, language, isLemma) {
    if (typeof isLemma !== "function") return null;
    for (const candidate of candidates(surface, language)) {
      if (isLemma(candidate)) return candidate;
    }
    return null;
  }

  /* Whether this span is a word the table knows at all, regardless of the
   * user's vocabulary.
   *
   * Used by the segmenter rather than the painter. Migaku's zh.json exists for
   * exactly this: Chinese does not inflect, so the index's job there is to say
   * where one word ends and the next begins.
   */
  function isKnownSurface(surface, language) {
    const table = tables.get(language);
    if (!table) return false;
    return table.has(key(surface));
  }

  /* Longest-match over a span, for the languages where segmenting and
   * lemmatizing are the same job.
   *
   * `Intl.Segmenter` cuts 食べました into 食 / べ / ま / した, so lemmatizing what
   * it produced cannot help — nothing it produced was ever a word. This walks
   * from `start` trying the longest substring first and returns the longest one
   * the table recognizes.
   *
   * `accept` decides what counts as a hit. The segmenter passes "the table has
   * this surface", so segmentation improves for every word in the table rather
   * than only the ones the user knows.
   *
   * Returns `{ end, lemma }` or null. Bounded by `maxLen` because the cost is
   * (length x lookups) per position and a subtitle cue is not a corpus.
   */
  function resolveSpan(text, start, language, accept, maxLen = 12) {
    if (typeof text !== "string" || typeof accept !== "function") return null;
    const limit = Math.min(text.length, start + maxLen);
    for (let end = limit; end > start; end--) {
      const span = text.slice(start, end);
      if (!span.trim()) continue;
      const hit = accept(span);
      if (hit) return { end, lemma: typeof hit === "string" ? hit : span };
    }
    return null;
  }

  window.KazuraLemmaIndex = {
    configure, load, isLoaded, hasTable, lookup, candidates, resolve,
    isKnownSurface, resolveSpan, probe, FILE_CODES,
  };
})();
