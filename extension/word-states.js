/* Kazura — the user's vocabulary lists, held in the browser.
 *
 * `user_words` is four `text[]` columns of base forms (known, blocked,
 * learning, pre_learned) per user AND language. This keeps a copy of
 * them in memory and in chrome.storage.local, and it — not a parse response —
 * is what every surface asks "does this user know this word?".
 *
 * Why this exists
 * ---------------
 * A parse response carries `is_known` / `is_learning` / `is_pre_learned` as
 * booleans computed on the server at fetch time. The video surfaces parse a
 * sliding window of cues around the playhead, so a dozen lines are cached at
 * once, and the moment a word's status changes those booleans are wrong on
 * every OTHER cached line that contains the same word. That is silent for an
 * underline and destructive for mining: `/api/user-words/toggle` really
 * toggles, so mining a word from a line whose parse predates its graduation
 * asks for the state the word is already in, and the word is REMOVED from the
 * list it was just promoted to.
 *
 * So the parse keeps what only the server can know — the tokens, the offsets,
 * the glosses, the real lemmas and `is_non_word`, all of which are
 * stable for a given sentence — and `apply()` re-derives the four
 * per-user booleans and `should_underline` from this store immediately before
 * the line is painted or mined. A cached parse is then never stale, and no
 * cache invalidation is needed anywhere.
 *
 * Source of truth
 * ---------------
 * Postgres is still the long-term truth; this is a mirror that the server
 * corrects on every write. Every mutation goes through background.js's
 * TOGGLE_WORD, whose response carries the whole updated `user_words` row, and
 * background writes that back into the mirror — so a mirror can only be wrong
 * until the next round trip, and every round trip repairs it. Optimistic
 * changes go into the store (`localToggle`), never into a parse object, so
 * that a repaint recomputing from the store cannot undo them.
 *
 * Keyed per (user, language) like the row itself. The language is the one the
 * line was PARSED in — the caption track's language, which is what
 * its `base_forms` are lemmas of — not the account language the mining and
 * video preferences use. `apply()` refuses a parse from another language
 * rather than reporting every word as unknown.
 */
(() => {
  "use strict";

  const CACHE_KEY = "kazura_word_states";
  const LISTS = ["known", "blocked", "learning", "preLearned"];

  // The loaded lists, or null when nothing has been loaded yet (signed out, or
  // the fetch failed). Null is the "leave the parse alone" signal: every
  // surface degrades to the server's booleans, which is where it was before
  // this store existed.
  let current = null;
  const listeners = new Set();

  // When the lists in hand last came from the server (a load, a toggle
  // response, or another surface's write relayed through the mirror).
  let lastServerTruthAt = 0;
  // How stale the copy has to be before regaining focus is worth a request.
  // Changes made in an extension surface arrive through the mirror within
  // milliseconds and never need this; it exists for the website, which writes
  // the same rows and cannot reach the mirror.
  const REVALIDATE_AFTER_MS = 30000;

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

  /* The four lists, as sets of NFKC-normalized lemma strings.
   *
   * `user_words` columns are `text[]` of base forms — there is no vocab id any
   * more, so a list entry and a parse's `base_forms[i]` are the same kind of
   * thing and compare directly. Normalized on the way in because that is what
   * they are compared against; a row written before normalization was enforced
   * would otherwise never match. */
  function toSet(values) {
    const set = new Set();
    for (const value of Array.isArray(values) ? values : []) {
      if (typeof value === "string" && value) set.add(value.normalize("NFKC"));
    }
    return set;
  }

  function sameMembers(a, b) {
    if (!a || a.size !== b.size) return false;
    for (const value of b) if (!a.has(value)) return false;
    return true;
  }

  /* Take a set of lists as the truth. The payload shape is what background.js
   * caches: plain arrays, since chrome.storage cannot hold a Set.
   *
   * Returns whether anything actually CHANGED, so a revalidation that confirms
   * what we already had doesn't repaint every surface for nothing. */
  function adopt(payload) {
    if (!payload || !payload.language) return false;
    const next = {
      userId: payload.userId ?? null,
      language: payload.language,
      known: toSet(payload.known),
      blocked: toSet(payload.blocked),
      learning: toSet(payload.learning),
      preLearned: toSet(payload.preLearned),
    };
    const changed = !current
      || current.language !== next.language
      || current.userId !== next.userId
      || !LISTS.every((list) => sameMembers(current[list], next[list]));
    current = next;
    lastServerTruthAt = Date.now();
    return changed;
  }

  function notify() {
    for (const cb of Array.from(listeners)) {
      try { cb(); } catch (_) {}
    }
  }

  // Another surface (or this one's own toggle, confirmed by the server) has
  // written the mirror. Adopt it only if it is the row we are showing —
  // a player tab on a Spanish film must ignore a YouTube tab's Japanese write.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[CACHE_KEY]) return;
    const next = changes[CACHE_KEY].newValue;
    if (!next || !current) return;
    if (next.language !== current.language || (next.userId ?? null) !== current.userId) return;
    if (adopt(next)) notify();
  });

  /* Load this user+language's lists from the server. Surfaces call it on
   * sign-in, on a language change and on a track change; `isLoaded` below is
   * how the hot paths avoid asking again for a row already held. */
  async function load({ userId, language } = {}) {
    if (!userId || !language) { current = null; return false; }
    const r = await send({ type: "GET_WORD_STATES", payload: { userId, language } });
    if (!r?.ok || !r.states) return false;
    const changed = adopt(r.states);
    if (changed) notify();
    return changed;
  }

  // Whether the lists in hand are the ones this language needs. Callers use it
  // to skip a reload; they must NOT use it to decide whether the copy is fresh,
  // which is the mirror's job — every toggle writes the server's own row back.
  function isLoaded(language) {
    if (!current) return false;
    return !language || current.language === language;
  }

  /* Re-read the row from the server if the copy in hand has had time to drift.
   *
   * Every write made in an extension surface comes back through the mirror, so
   * the only way this copy can be wrong is a write that never passed through
   * background.js — the website marking words known, a pre-learn export, a
   * second browser profile. Regaining focus is when that has just become
   * likely: the user was somewhere else. Bounded by REVALIDATE_AFTER_MS so
   * flicking between tabs is not a request each time.
   */
  async function revalidate() {
    if (!current?.userId || Date.now() - lastServerTruthAt < REVALIDATE_AFTER_MS) return;
    await load({ userId: current.userId, language: current.language });
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) revalidate();
  });
  window.addEventListener("focus", () => revalidate());

  /* Whether this exact lemma is one the user has an opinion about.
   *
   * The four lists hold base forms, so this is a direct set membership test —
   * no id to resolve, no map to consult. It is also the validator handed to
   * `KazuraLemmaIndex`, which proposes candidate lemmas that this confirms.
   */
  function isKnownLemma(lemma) {
    if (!current || typeof lemma !== "string" || !lemma) return false;
    const form = lemma.normalize("NFKC");
    return current.known.has(form) || current.blocked.has(form)
      || current.learning.has(form) || current.preLearned.has(form);
  }

  /* The lemma to judge token `i` by, resolving an inflection if we can.
   *
   * A server parse already carries the real lemma in `base_forms`, so it is
   * used as-is. A locally tokenized parse carries the SURFACE form there as a
   * stand-in (`tokenize-local.js` has no lemmatizer), so the lemma index gets a
   * chance to turn 食べました into 食べる — proposing candidates that
   * `isKnownLemma` confirms.
   *
   * A win is written back into `base_forms[i]`, which is what makes the rest of
   * the system follow: the pop-up's Base Form row, the word-state toggle and
   * the mined card all read that array, so resolving here means they all send
   * 食べる rather than 食べました. Idempotent — a resolved lemma resolves to
   * itself on the next paint.
   */
  function lemmaAt(parsed, i) {
    const bases = Array.isArray(parsed.base_forms) ? parsed.base_forms : null;
    const raw = bases?.[i] || parsed.surface_forms?.[i] || "";
    if (!raw) return "";
    const form = raw.normalize("NFKC");
    if (!parsed.local_tokenized) return form;

    if (isKnownLemma(form)) return form;
    const index = window.KazuraLemmaIndex;
    if (!index || !current?.language) return form;
    const resolved = index.resolve(form, current.language, isKnownLemma);
    if (resolved && bases) bases[i] = resolved;
    return resolved || form;
  }

  function column(parsed, key, length, fill) {
    if (!Array.isArray(parsed[key]) || parsed[key].length !== length) {
      parsed[key] = new Array(length).fill(fill);
    }
    return parsed[key];
  }

  /* Re-derive a parse's per-user status arrays from the store, in place.
   *
   * Returns false — leaving the parse untouched — when there is nothing to
   * derive from: no store, no tokens, or a parse from a different language.
   *
   * The derivation mirrors the server's `word_state_arrays` in routes.py: a
   * word is underlined while the user has neither marked it known nor ignored
   * it. It keys on `base_forms` — the same lemma strings the four lists hold,
   * so membership is a direct set test with nothing to resolve. Non-words are
   * skipped, leaving their all-false arrays untouched, which is what the
   * surfaces paint inert text from. Keep the two in step.
   */
  function apply(parsed) {
    if (!current || !parsed) return false;
    if (parsed.sentence_language && parsed.sentence_language !== current.language) return false;
    const bases = Array.isArray(parsed.base_forms) ? parsed.base_forms : null;
    const surfaces = Array.isArray(parsed.surface_forms) ? parsed.surface_forms : null;
    const n = bases?.length || surfaces?.length || 0;
    if (!n) return false;

    const known = column(parsed, "is_known", n, false);
    const blocked = column(parsed, "is_blocked", n, false);
    const learning = column(parsed, "is_learning", n, false);
    const preLearned = column(parsed, "is_pre_learned", n, false);
    const underline = column(parsed, "should_underline", n, true);

    for (let i = 0; i < n; i++) {
      if (parsed.is_non_word?.[i]) continue;   // 「。」 — leave it inert
      // Resolves an inflection on a locally tokenized parse, and writes the
      // lemma back so the toggle and the mined card use it too.
      const lemma = lemmaAt(parsed, i);
      if (!lemma) { underline[i] = true; continue; }

      const isKnown = current.known.has(lemma);
      const isUserBlocked = current.blocked.has(lemma);

      known[i] = isKnown;
      blocked[i] = isUserBlocked;
      learning[i] = current.learning.has(lemma);
      preLearned[i] = current.preLearned.has(lemma);
      underline[i] = !isKnown && !isUserBlocked;
    }
    return true;
  }

  /* Where one lemma stands. Mining asks before requesting a graduation:
   * /api/user-words/toggle really toggles, so asking for the state a word is
   * already in would remove it. */
  function stateFor(lemma) {
    const form = typeof lemma === "string" && lemma ? lemma.normalize("NFKC") : "";
    if (!current || !form) return null;
    return {
      known: current.known.has(form),
      blocked: current.blocked.has(form),
      learning: current.learning.has(form),
      preLearned: current.preLearned.has(form),
    };
  }

  /* Does this line still hold a word in a fully unknown state — not known,
   * not blocked, not learning, and not pre-learned?
   *
   * The video surfaces ask this to decide which of the cog's two Translation
   * line modes a cue gets — the "no unknown words" mode is for the lines the
   * reader can already read, which includes lines whose remaining words are
   * merely being learned or pre-learned. `should_underline` is the wrong
   * signal for this: it is true for those words too (`!isKnown &&
   * !isUserBlocked`), so testing it here left every learning/pre-learned-only
   * line still counted as "has unknown words" and never blurred.
   *
   * Returns null when there is nothing to decide from, which the callers read
   * as "assume unknown words" and fall back to the default mode. Non-words
   * never count.
   */
  function hasUnknownWords(parsed) {
    if (!parsed) return null;
    // Re-derive first; without a store this leaves the server's snapshot,
    // which is the best answer available.
    if (!apply(parsed)) return null;
    const known = parsed.is_known;
    const blocked = parsed.is_blocked;
    const learning = parsed.is_learning;
    const preLearned = parsed.is_pre_learned;
    if (![known, blocked, learning, preLearned].every(Array.isArray)) return null;
    for (let i = 0; i < known.length; i++) {
      if (parsed.is_non_word?.[i]) continue;
      if (!known[i] && !blocked[i] && !learning[i] && !preLearned[i]) return true;
    }
    return false;
  }

  /* Apply a toggle to the store optimistically, exactly as
   * storage.toggle_word_with_exclusivity would: in the target list means
   * remove; otherwise add and clear the other three.
   *
   * Returns a function that puts the store back, for the failed-request path,
   * or null when there is no store to change (the caller then falls back to
   * flipping the parse itself).
   */
  function localToggle(lemma, listType) {
    const form = typeof lemma === "string" && lemma ? lemma.normalize("NFKC") : "";
    const key = listType === "pre_learned" ? "preLearned" : listType;
    if (!current || !form || !LISTS.includes(key)) return null;

    const before = {};
    for (const list of LISTS) before[list] = current[list].has(form);

    if (current[key].has(form)) {
      current[key].delete(form);
    } else {
      for (const list of LISTS) current[list].delete(form);
      current[key].add(form);
    }
    notify();

    return () => {
      if (!current) return;
      for (const list of LISTS) {
        if (before[list]) current[list].add(form);
        else current[list].delete(form);
      }
      notify();
    };
  }

  /* Adopt the authoritative `user_words` row a toggle response carries, so the
   * answer is right in this surface's memory before the storage round trip
   * gets back to it. background.js writes the same row to the mirror for
   * everyone else. */
  function ingestRow(row, language) {
    if (!row || !current) return false;
    const rowLanguage = row.language || language || current.language;
    if (rowLanguage !== current.language) return false;
    const changed = adopt({
      userId: current.userId,
      language: current.language,
      known: row.known_words,
      blocked: row.blocked_words,
      learning: row.learning_words,
      preLearned: row.pre_learned_words,
    });
    if (changed) notify();
    return changed;
  }

  function onChange(cb) {
    if (typeof cb !== "function") return () => {};
    listeners.add(cb);
    return () => listeners.delete(cb);
  }

  window.KazuraWordStates = {
    load, apply, hasUnknownWords, localToggle, ingestRow,
    // Exported for `tokenize-local.js`, which validates candidate spans against
    // it while segmenting — see the segmented-language branch there.
    isKnownLemma,
    stateFor, isLoaded, onChange, revalidate,
  };
})();
