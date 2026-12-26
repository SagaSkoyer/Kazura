/* Dictionary headline for a whole list of words at once.
 *
 * The Pre-Learn word-choice step shows a Dictionary Definition column next to
 * every word
 * it is offering, which is a few hundred to a few thousand lookups rather than
 * the reader's one-word-per-click. That rules out `memoLookupLemma`: its memo
 * is capped at 500 entries and drops the lot when it fills, so a list this size
 * would thrash it and re-boot SQLite for words it had already answered.
 *
 * So this keeps its own uncapped cache and feeds `lookupLemma` through a small
 * concurrency gate — the worker answers one query at a time anyway, and the
 * gate is what stops a thousand rows from queueing a thousand promises on
 * mount. Cache misses resolve to `null`, which the column renders as a dash:
 * "this word is not in your dictionaries" is an answer, not a pending state.
 *
 * The worker drops a dictionary with no row for the lemma, so `results` is
 * already in priority order with the misses removed. That is not quite enough
 * on its own: a dictionary can hold a row whose entry carries no printable
 * sense (a headword-only or cross-reference-only card), and taking `results[0]`
 * unconditionally would print a dash for a word the NEXT dictionary defines
 * perfectly well. So `summarize` walks the list in order and answers with the
 * first dictionary that has an actual definition — the same pair the word
 * pop-up would open on, since the pop-up renders the whole ordered list and
 * the first thing a reader sees in it is that same first non-empty block.
 *
 * THREE ANSWERS, NOT TWO, and the third is the one that matters. A lookup that
 * *errors* is not a word no dictionary has: rendering the two the same way is
 * how a transient worker failure became an indefinite skeleton — see
 * `LOOKUP_FAILED` below.
 */

import { useEffect, useState } from "react";
import { lookupLemma, hasAnyDictionary, type DictionaryResult } from "@/lib/dictionary-store";

export type PreLearnGloss = {
  /** `dictionaries.title`, under any local rename. */
  dictionary: string;
  /** The senses of the first entry that has any, one string per sense — the column puts each on
   *  its own line, the way the word pop-up's dictionary block does, rather
   *  than running them together behind a single semicolon-joined clamp. */
  senses: string[];
};

/* The lookup errored rather than answering.
 *
 * Deliberately distinct from `null` ("no dictionary has this word") and from
 * `undefined` ("still looking"), because all three used to collapse into one of
 * the other two and the column had no way to say "this went wrong, press to try
 * again". The failure is CACHED: an earlier revision left it out of the cache
 * on the theory that "a later render retries", but the lookup effect is keyed
 * on the word list, so for a stable list there is no later render — the word
 * simply stayed a skeleton for as long as the page was open. A cached failure
 * plus a visible retry is the honest version of that.
 */
export const LOOKUP_FAILED = Symbol("dictionary-lookup-failed");

/** What the column gets for one word: an entry, `null` for no entry,
 *  `LOOKUP_FAILED` for an error, `undefined` (absent) for still looking. */
export type GlossLookup = PreLearnGloss | null | typeof LOOKUP_FAILED;

const cache = new Map<string, GlossLookup>();
const inFlight = new Map<string, Promise<void>>();

/* One at a time, and that is not a throughput compromise.
 *
 * The worker is single-threaded and every operation shares one OPFS pool, so a
 * wider gate never produced a second answer any sooner — what it did produce
 * was four concurrent `ensurePool()` calls, which is precisely the shape that
 * used to deadlock the pool lock against itself (the long note on `takeLock` in
 * lib/dictionary-worker.ts). That bug is fixed at its source; this stays at one
 * because the concurrency was buying nothing to begin with.
 */
const MAX_CONCURRENT = 1;
let active = 0;
const queue: (() => void)[] = [];

/* A lookup that fails is retried before it is remembered as a failure — the
 * errors this path sees (a busy pool, a worker still starting) are transient by
 * nature. The backoff happens OUTSIDE the gate, so a failing word waits on its
 * own time rather than holding the only slot. */
const ATTEMPTS = 3;
const RETRY_MS = 400;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function gate<T>(run: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      active++;
      run()
        .then(resolve, reject)
        .finally(() => {
          active--;
          const next = queue.shift();
          if (next) next();
        });
    };
    if (active < MAX_CONCURRENT) start();
    else queue.push(start);
  });
}

/* Repaint, coalesced to one frame.
 *
 * Every mounted column subscribes, so an answer reaches the table it belongs to
 * regardless of which effect happened to request it — an answer landing after
 * its own effect was torn down (a page change, a keystroke in the search box)
 * used to be written to the cache and then never rendered. The frame is what
 * keeps a few thousand Pre-Learn rows from re-rendering the table a few
 * thousand times; it replaces a fixed batch of 25, which made every cell wait
 * for the slowest word in its batch rather than painting when its own answer
 * arrived.
 */
const listeners = new Set<() => void>();
let frame: number | null = null;

function notify(): void {
  if (frame !== null) return;
  frame = requestAnimationFrame(() => {
    frame = null;
    listeners.forEach((listener) => listener());
  });
}

function summarize(results: DictionaryResult[]): PreLearnGloss | null {
  // In priority order: the first dictionary with a printable definition wins.
  // Entries are walked too, for the same reason the dictionaries are — an
  // entry with nothing to show is not the dictionary's answer for the word,
  // it is one card of it, and the next one may well be a definition.
  for (const result of results) {
    for (const entry of result.entries) {
      const senses = entry.senses
        .map((s) => s.gloss.join("; "))
        .filter(Boolean);
      if (senses.length > 0) return { dictionary: result.title, senses };
    }
  }
  return null;
}

function resolveWord(word: string): Promise<void> {
  const running = inFlight.get(word);
  if (running) return running;
  const p = (async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        const answer = await gate(async () => {
          if (!(await hasAnyDictionary())) return null;
          return summarize((await lookupLemma(word)).results);
        });
        cache.set(word, answer);
        return;
      } catch (err) {
        if (attempt < ATTEMPTS) {
          await wait(RETRY_MS * attempt);
          continue;
        }
        // Logged for the same reason as the reader's popup: a failed lookup
        // and a word no dictionary has both used to render identically, and
        // only one of them is a bug. The cell now says so too, but the console
        // is where the cause is.
        console.warn("[kazura] dictionary lookup failed for", word, err);
        cache.set(word, LOOKUP_FAILED);
        return;
      }
    }
  })().finally(() => {
    inFlight.delete(word);
    notify();
  });
  inFlight.set(word, p);
  return p;
}

/** Look one word up again after a failure, from the cell that is showing it. */
export function retryGloss(word: string): void {
  if (!word) return;
  cache.delete(word);
  notify();
  void resolveWord(word);
}

/**
 * Look every word up, cheaply and out of band. Returns what is known so far;
 * the map grows as answers land. A word absent from the map is still being
 * looked up, `null` means "no dictionary has it" and `LOOKUP_FAILED` means the
 * lookup errored.
 */
export function usePreLearnGlosses(
  words: string[],
  enabled = true,
): Map<string, GlossLookup> {
  const [, setTick] = useState(0);

  useEffect(() => {
    const listener = () => setTick((t) => t + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  const key = enabled ? words.join(" ") : "";

  useEffect(() => {
    if (!enabled || words.length === 0) return;
    for (const word of words) {
      if (word && !cache.has(word)) void resolveWord(word);
    }
    // `key` stands in for the word list; the array identity changes on every
    // render of the page and the contents are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);

  return cache;
}
