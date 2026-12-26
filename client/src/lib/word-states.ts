/* The user's vocabulary lists, held client-side.
 *
 * `user_words` is four `text[]` columns of base forms (known,
 * blocked, learning, pre_learned) per user AND language. This is the website's
 * copy of them, and it — not the boolean arrays baked into a sentence parse —
 * is the answer to "does this user know this word?".
 *
 * Why the parse is not the answer
 * ------------------------------
 * `is_known` / `is_blocked` / `is_learning` / `is_pre_learned` /
 * `should_underline` are computed on the server when a sentence is fetched, and
 * both readers hold several parsed sentences at once (the document reader
 * prefetches ahead and behind; Quick Reader keeps the whole pasted text). The
 * moment a word's status changes, those booleans are wrong on every other
 * sentence on screen that contains the same word.
 *
 * Both readers used to fix that by refetching: the document reader invalidated
 * every visible sentence, while Quick Reader re-parsed every sentence it held.
 * That made a local paint change wait on repeated server work. Deriving from
 * this store instead costs nothing and is instantaneous.
 *
 * The extension holds the same lists the same way (`extension/word-states.js`),
 * against the same endpoint, with the same derivation rules. The two copies do
 * not talk to each other; each is corrected by the server on its own writes and
 * revalidates when its window regains focus.
 */
import { useQuery, type QueryClient } from "@tanstack/react-query";
import { apiRequest } from "./queryClient";
import { resolveLemma } from "./lemma-index";

export type WordListType = "known" | "blocked" | "learning" | "pre_learned";

/** The wire shape of `GET /api/user-words/:userId/:language`. */
export interface WordStateLists {
  userId: number;
  language: string;
  known: string[];
  blocked: string[];
  learning: string[];
  preLearned: string[];
}

/** Where one word stands, per the lists above. */
export interface WordStatus {
  known: boolean;
  blocked: boolean;
  learning: boolean;
  preLearned: boolean;
}

/** The `user_words` row a toggle response carries back. */
export interface UserWordsRow {
  known_words?: (string | null)[] | null;
  blocked_words?: (string | null)[] | null;
  learning_words?: (string | null)[] | null;
  pre_learned_words?: (string | null)[] | null;
}

const LIST_KEYS = ["known", "blocked", "learning", "preLearned"] as const;
type ListKey = (typeof LIST_KEYS)[number];

const LIST_KEY_FOR: Record<WordListType, ListKey> = {
  known: "known",
  blocked: "blocked",
  learning: "learning",
  pre_learned: "preLearned",
};

export function wordStatesKey(userId?: number, language?: string) {
  return ["/api/user-words", userId ?? null, language ?? null];
}

/** The lists hold base forms, NFKC-normalized to match what they are compared
 *  against — a row written before normalization was enforced would otherwise
 *  never match a parse. */
function toForms(values: (string | null)[] | null | undefined): string[] {
  return (values ?? [])
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .map((v) => v.normalize("NFKC"));
}

/* Membership sets, derived once per data object rather than per word.
 *
 * Every WordSegment on screen asks about its own lemma on every render, and a
 * committed learner's `known` list runs to tens of thousands of lemmas — a linear
 * scan per word per render would be the slowest thing on the page. The WeakMap
 * is keyed on the query data object, so React Query handing out a new object
 * (a refetch, an optimistic write) rebuilds them and nothing else does. */
const setsFor = new WeakMap<WordStateLists, Record<ListKey, Set<string>>>();

function sets(lists: WordStateLists): Record<ListKey, Set<string>> {
  let cached = setsFor.get(lists);
  if (!cached) {
    cached = {
      known: new Set(lists.known),
      blocked: new Set(lists.blocked),
      learning: new Set(lists.learning),
      preLearned: new Set(lists.preLearned),
    };
    setsFor.set(lists, cached);
  }
  return cached;
}

/** Where a word stands, or null when there is nothing to answer from — no
 *  lists loaded, or a token with no lemma at all (a non-word). Callers
 *  fall back to the parse's own booleans, which is where they were before this
 *  store existed. */
export function wordStatusFor(
  lists: WordStateLists | undefined,
  baseForm: string | null | undefined,
): WordStatus | null {
  if (!lists || typeof baseForm !== "string" || !baseForm) return null;
  const lemma = baseForm.normalize("NFKC");
  const s = sets(lists);
  return {
    known: s.known.has(lemma),
    blocked: s.blocked.has(lemma),
    learning: s.learning.has(lemma),
    preLearned: s.preLearned.has(lemma),
  };
}

async function fetchWordStates(userId: number, language: string): Promise<WordStateLists> {
  const res = await apiRequest("GET", `/api/user-words/${userId}/${encodeURIComponent(language)}`);
  const data = await res.json();
  return {
    userId,
    language,
    known: toForms(data?.known),
    blocked: toForms(data?.blocked),
    learning: toForms(data?.learning),
    preLearned: toForms(data?.preLearned),
  };
}

/* The lists for one (user, language).
 *
 * `staleTime` and `refetchOnWindowFocus` override the app-wide defaults
 * (Infinity / false) on purpose: every write from this tab updates the cache
 * directly, so the only way this can be wrong is a write made somewhere else —
 * the extension, another tab, another device. Coming back to the window is
 * exactly when that has become likely. */
export function useWordStates(userId?: number, language?: string) {
  return useQuery<WordStateLists>({
    queryKey: wordStatesKey(userId, language),
    queryFn: () => fetchWordStates(userId as number, language as string),
    enabled: !!userId && !!language,
    staleTime: 30_000,
    refetchOnWindowFocus: true,
  });
}

/* Apply a toggle to the cached lists exactly as
 * storage.toggle_word_with_exclusivity would: in the target list means remove;
 * otherwise add and clear the other three.
 *
 * Returns a rollback for the failed-request path, or null when there are no
 * lists to change (the caller then leaves the parse's own booleans alone).
 */
export function localToggle(
  queryClient: QueryClient,
  userId: number | undefined,
  language: string | undefined,
  baseForm: string | null | undefined,
  listType: WordListType,
): (() => void) | null {
  if (!userId || !language || typeof baseForm !== "string" || !baseForm) return null;
  const lemma = baseForm.normalize("NFKC");
  const key = wordStatesKey(userId, language);
  const before = queryClient.getQueryData<WordStateLists>(key);
  if (!before) return null;

  const target = LIST_KEY_FOR[listType];
  const next: WordStateLists = { ...before };
  if (before[target].includes(lemma)) {
    next[target] = before[target].filter((form) => form !== lemma);
  } else {
    for (const list of LIST_KEYS) next[list] = before[list].filter((form) => form !== lemma);
    next[target] = [...next[target], lemma];
  }

  queryClient.setQueryData<WordStateLists>(key, next);
  return () => queryClient.setQueryData<WordStateLists>(key, before);
}

/* Adopt the authoritative row a toggle response carries. Every mutation
 * therefore repairs the cache as a side effect, so a wrong copy survives at
 * most one round trip. */
export function ingestUserWordsRow(
  queryClient: QueryClient,
  userId: number | undefined,
  language: string | undefined,
  row: UserWordsRow | null | undefined,
) {
  if (!userId || !language || !row) return;
  queryClient.setQueryData<WordStateLists>(wordStatesKey(userId, language), {
    userId,
    language,
    known: toForms(row.known_words),
    blocked: toForms(row.blocked_words),
    learning: toForms(row.learning_words),
    preLearned: toForms(row.pre_learned_words),
  });
}

/* Is this string one of the reader's own base forms, in any of the four lists?
 *
 * The lists hold base forms, so this is a set membership test with nothing to
 * resolve — and it is also the validator handed to the lemma table, which
 * proposes candidate lemmas that this confirms. The twin of `isKnownLemma` in
 * `extension/word-states.js`.
 */
export function isKnownLemma(
  lists: WordStateLists | undefined,
  lemma: string | null | undefined,
): boolean {
  if (!lists || typeof lemma !== "string" || !lemma) return false;
  const form = lemma.normalize("NFKC");
  const s = sets(lists);
  return s.known.has(form) || s.blocked.has(form)
    || s.learning.has(form) || s.preLearned.has(form);
}

/** The shape `resolveLocalLemmas` needs. A server parse and a local one both
 *  satisfy it; only a local one is touched. */
type ParseLemmas = {
  base_forms?: string[];
  surface_forms?: string[];
  is_non_word?: boolean[];
  local_tokenized?: boolean;
};

/* Fold a locally tokenized parse's surface forms onto their dictionary forms.
 *
 * The website half of `lemmaAt` in `extension/word-states.js`, and it exists
 * for the same reason: `tokenize-local.js` has no lemmatizer, so it writes the
 * SURFACE form into `base_forms` as a stand-in, and 食べました will not match a
 * reader who knows 食べる until the lemma table has had a look. A win is
 * written back into `base_forms[i]`, which is what makes the rest of the system
 * follow — the pop-up's base-form row, the word-state toggle and a mined card
 * all read that array, so resolving here means every one of them sends 食べる.
 *
 * Mutates in place and returns whether anything moved. In place rather than
 * rebuilding, because an open pop-up and a mining draft hold that same object —
 * the same rule as `adoptParse` on the video surfaces. Idempotent: a resolved
 * lemma resolves to itself on the next pass.
 *
 * A server parse is left alone: it already carries the real lemma.
 */
export function resolveLocalLemmas(
  parse: ParseLemmas | null | undefined,
  language: string | undefined,
  lists: WordStateLists | undefined,
): boolean {
  if (!parse?.local_tokenized || !language) return false;
  const bases = parse.base_forms;
  if (!Array.isArray(bases)) return false;
  const known = (candidate: string) => isKnownLemma(lists, candidate);

  let changed = false;
  for (let i = 0; i < bases.length; i++) {
    if (parse.is_non_word?.[i]) continue;
    const raw = bases[i] || parse.surface_forms?.[i] || "";
    if (!raw) continue;
    const form = raw.normalize("NFKC");
    // Already a form the reader holds — nothing a table could improve, and
    // asking would risk folding it onto a different analysis of itself.
    if (known(form)) {
      if (bases[i] !== form) { bases[i] = form; changed = true; }
      continue;
    }
    const resolved = resolveLemma(form, language, known);
    if (resolved && resolved !== bases[i]) {
      bases[i] = resolved;
      changed = true;
    }
  }
  return changed;
}

/** What a word should look like, from the store when there is one and from the
 *  parse's own booleans when there is not.
 *
 *  The derivation matches the server's `word_state_arrays` in routes.py and the
 *  extension's in word-states.js: a word is underlined while the user has
 *  neither marked it known nor ignored it. Non-words (punctuation, symbols,
 *  whitespace) never reach here — they carry no vocab id, so `live` is null and
 *  the parse's own all-false answer stands, and `WordSegment` paints them as
 *  plain text before asking anyway. Change one of the three and change the
 *  others. */
export function resolveWordStatus(options: {
  live: WordStatus | null;
  isKnown: boolean;
  isBlocked: boolean;
  isLearning: boolean;
  isPreLearned: boolean;
  shouldUnderline: boolean;
}) {
  const { live } = options;
  if (!live) {
    return {
      known: options.isKnown,
      blocked: options.isBlocked,
      learning: options.isLearning,
      preLearned: options.isPreLearned,
      shouldUnderline: options.shouldUnderline,
    };
  }

  return {
    known: live.known,
    blocked: live.blocked,
    learning: live.learning,
    preLearned: live.preLearned,
    shouldUnderline: !live.known && !live.blocked,
  };
}
