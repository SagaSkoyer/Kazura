/* Japanese and Korean analysis, from a page's point of view.
 *
 * The twin of `lemma-index.js`: same job — turn a cue into words and lemmas
 * before anything is painted — for the two languages a lemma table cannot
 * serve. Both stack endings productively, so their surface-form space is
 * unbounded and a finite table covers the common forms and fails silently on
 * the tail. `docs/lemma-index-format.md` has the full reasoning.
 *
 * Nothing here does the work. The engines live in the offscreen document (and,
 * for Korean, a sandboxed frame inside it) because MV3 will not compile wasm in
 * a service worker and a content script cannot hold a module across
 * navigations. This file is the request end of that hop.
 *
 * A whole track goes in one message. A track is hundreds of cues and the round
 * trip, not the analysis, is what costs — `analyzeTrack` is called once when a
 * track is adopted, never per cue and never on playback.
 *
 * Results are cached per (language, cue text). Subtitle tracks repeat lines far
 * more than you would guess — recaps, choruses, "…" — and a repeat should not
 * cross the message boundary twice.
 *
 * Two hosts, one request end
 * --------------------------
 * `configure({ send })` swaps the hop, exactly as `configure()` does in
 * `lemma-index.js` and for the same reason: the website runs this file too, for
 * the Quick Reader's cheap route, and it has no service worker to message. The
 * extension keeps the default — background -> offscreen -> worker/sandbox —
 * while `client/src/lib/analyzer-host.ts` points it at engines it owns in the
 * page. Everything above this line is host-agnostic and must stay that way: a
 * second copy of the cache or of the track-at-a-time rule is a second set of
 * boundaries to disagree about.
 */
(() => {
  if (window.KazuraAnalyzer) return;

  // Languages with an analyzer. Everything else falls through to
  // `Intl.Segmenter` or the whitespace splitter in tokenize-local.js.
  const SUPPORTED = new Set(["Japanese", "Korean"]);

  const loaded = new Map();   // language -> Promise<boolean>
  const cache = new Map();    // `${language} ${line}` -> token array

  /* The default hop: the extension's service worker, which forwards to the
   * offscreen document. Resolves null rather than throwing on a dead port — a
   * failed analysis degrades the painting, it does not break the track. */
  function sendViaRuntime(message) {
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

  let transport = sendViaRuntime;

  /* Point this file at a different pair of engines.
   *
   * `send` takes the same `{ type, payload }` messages the service worker
   * answers (LOAD_ANALYZER, ANALYZE_TRACK) and resolves the same
   * `{ ok, available }` / `{ ok, results }` shapes. A host that configures
   * nothing gets the extension's hop, so forgetting is only possible in a
   * context where that hop exists.
   */
  function configure(overrides) {
    if (overrides && typeof overrides.send === "function") {
      transport = overrides.send;
    }
  }

  function send(message) {
    // Null on any failure, including a transport that throws synchronously:
    // every caller treats null as "the analyzer had nothing to say", which
    // degrades the painting rather than breaking the track.
    try {
      return Promise.resolve(transport(message)).catch(() => null);
    } catch (_) {
      return Promise.resolve(null);
    }
  }

  function supports(language) {
    return SUPPORTED.has(language);
  }

  /* Start the engine for a language. Idempotent and shared.
   *
   * Resolves false rather than throwing when there is no analyzer or the assets
   * cannot be reached — a missing dictionary must degrade the painting, not
   * break the track. A failure is not cached: the next track retries.
   */
  function load(language) {
    if (!supports(language)) return Promise.resolve(false);
    if (!loaded.has(language)) {
      const job = send({ type: "LOAD_ANALYZER", payload: { language } })
        .then((r) => !!(r && r.ok && r.available))
        .catch(() => false)
        .then((ok) => {
          if (!ok) loaded.delete(language);
          return ok;
        });
      loaded.set(language, job);
    }
    return loaded.get(language);
  }

  function isLoaded(language) {
    return loaded.has(language);
  }

  function key(language, line) {
    return `${language} ${line}`;
  }

  /* Analyze a whole track. Returns an array parallel to `lines`, each entry
   * either a token array or null where the analyzer had nothing to say.
   */
  async function analyzeTrack(language, lines) {
    if (!supports(language) || !Array.isArray(lines) || !lines.length) return null;
    if (!(await load(language))) return null;

    // Only ask about lines we have not already seen. Duplicate cues collapse
    // here, so the mapping back has to be by text, not by index.
    const wanted = [];
    const queued = new Set();
    for (const line of lines) {
      const k = key(language, line);
      if (cache.has(k) || queued.has(k)) continue;
      queued.add(k);
      wanted.push(line);
    }

    if (wanted.length) {
      const response = await send({
        type: "ANALYZE_TRACK",
        payload: { language, lines: wanted },
      });
      const results = response && response.ok ? response.results : null;
      if (Array.isArray(results)) {
        wanted.forEach((line, i) => {
          if (Array.isArray(results[i])) cache.set(key(language, line), results[i]);
        });
      }
    }

    return lines.map((line) => cache.get(key(language, line)) || null);
  }

  // One line, from the cache only. The painter runs synchronously per cue, so
  // it cannot await — `analyzeTrack` is what fills this in first.
  function analyzed(language, line) {
    if (!supports(language)) return null;
    return cache.get(key(language, line)) || null;
  }

  window.KazuraAnalyzer = {
    configure, load, isLoaded, supports, analyzeTrack, analyzed,
  };
})();
