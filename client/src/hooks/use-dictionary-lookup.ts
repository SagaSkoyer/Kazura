/* Look a lemma up in the dictionaries stored in this browser's OPFS.
 *
 * The word popup already has everything it needs to call this: the parse gives
 * it `baseForm`, and base forms are NFKC-normalized server-side by
 * storage.normalize_text() — the same normalization the dictionary builder
 * applies to every lemma in the bundle. So the value goes straight in as a key
 * with no massaging. If that ever diverges, lookups fail silently rather than
 * erroring, which is why both sides document the contract.
 *
 * Answers come through the session memo in dictionary-store, so a lemma the
 * reader prewarmed while it waited out the word's double-press window is
 * already in hand when the panel mounts — see prefetchDictionaryLookup.
 */

import { useEffect, useState } from 'react';
import { memoLookupLemma, peekLemma, type DictionaryResult } from '@/lib/dictionary-store';

/* Grouped by dictionary, in the order the worker returned them — that order is
 * the user's priority, and a dictionary with no entry for this lemma is not in
 * the list at all. So `groups[0]` is the highest-priority dictionary that
 * actually has the word, which is what the pop-up opens on, and the rest are
 * what its dropdown offers.
 *
 * This used to flatten the groups into one entry list, which lost the boundary
 * between dictionaries entirely: stepping through the entries walked from one
 * dictionary into the next with nothing saying so.
 */
const EMPTY: DictionaryResult[] = [];

/**
 * Resolve a lemma without rendering anything, so the answer is waiting when the
 * pop-up asks for it. Failures are swallowed: this is speculative work, and
 * `useDictionaryLookup` will surface (or rather, quietly hide) the same error
 * when it runs for real.
 */
export function prefetchDictionaryLookup(lemma?: string): void {
  if (!lemma) return;
  memoLookupLemma(lemma).catch(() => {});
}

export function useDictionaryLookup(lemma?: string, enabled = true) {
  // Seeded synchronously from the memo when the lemma is already resolved, so a
  // prewarmed word paints its Dictionary block on the popup's first frame
  // instead of growing it a microtask later.
  const seed = enabled && lemma ? peekLemma(lemma) : undefined;
  const [groups, setGroups] = useState<DictionaryResult[]>(() => seed ?? EMPTY);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!enabled || !lemma) {
      setGroups(EMPTY);
      return;
    }
    const known = peekLemma(lemma);
    if (known) {
      setGroups(known);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    // memoLookupLemma short-circuits on the cached hasAnyDictionary() hint, so a
    // user with no dictionaries pays one OPFS check per session rather than
    // booting SQLite on every word click.
    memoLookupLemma(lemma)
      .then((r) => {
        if (cancelled) return;
        setGroups(r.results);
      })
      .catch((err) => {
        // A missing or corrupt dictionary must not break the popup — but it
        // must not be invisible either. Every outcome on this path renders as
        // an absent Dictionary block: no dictionaries installed, a lemma no
        // bundle has, OPFS refusing to open, a worker that died. Only the last
        // two are faults, and without this line they are indistinguishable
        // from the first two while debugging.
        console.warn('[kazura] dictionary lookup failed for', lemma, err);
        if (!cancelled) setGroups(EMPTY);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [lemma, enabled]);

  return { groups, loading };
}
