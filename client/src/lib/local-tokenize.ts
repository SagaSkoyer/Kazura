/* Local tokenization, on the website.
 *
 * The web host for `extension/tokenize-local.js` — the file the two video
 * surfaces paint from — and the web equivalent of `tokenizeTrackLocally()` in
 * `extension/content.js`. The Quick Reader is the only caller: the document
 * reader keeps its server parses, because a book arrives one sentence at a
 * time from a cache that already holds glosses, while a Quick Reader passage
 * arrives all at once and had to buy a Gemini call per sentence before it
 * could show the reader anything.
 *
 * What a local parse is and is not
 * --------------------------------
 * It is the real boundaries, the real lemmas and the reader's own vocabulary
 * painted over them, for nothing. It is not meanings: `word_translation` and
 * `sentence_translation` come back empty, and the Quick Reader fills them per
 * sentence through `/api/quick-reader/gloss-sentence`. `local_tokenized: true`
 * is the flag that says which of the two a parse is, on every surface.
 *
 * The three waits, and which of them are waits at all
 * ---------------------------------------------------
 * `prepareLocalTokenization` awaits exactly the things that CHOOSE the tokens,
 * because tokenizing before them lands would cut the passage one way and then
 * have to re-cut it:
 *
 *   Japanese, Korean  the analyzer. Not optional: ICU gives 食/べ/ま/した and
 *                     leaves 한국어를 glued. Normally already stored, because
 *                     the site warms it at load for the studied language.
 *   Mandarin          the lemma table, which is what `segmentTokensWithLemmas`
 *                     scans — for Mandarin the table IS the segmenter, and its
 *                     identity rows are load-bearing.
 *   The other eight   nothing. Tokens are a pure function of the text (an exact
 *                     port of `_preserving_word_tokens`), so the passage paints
 *                     immediately.
 *
 * The lemma table for those eight is therefore NOT awaited, and that is the one
 * place this file deliberately departs from the extension. There,
 * `tokenizeTrackLocally` awaits it for every language because the probe path
 * makes it nearly free — the offscreen document holds the built table and a
 * track asks it for the few thousand entries it needs. The website has no such
 * context to prime from (see `configureOnce` in `lemma-index.ts`), so a table
 * is a full build: 5.18 million keys and about fourteen seconds for Spanish.
 * Putting that in front of the first painted sentence would hand back exactly
 * the latency this route exists to remove. So the passage paints with surface
 * forms standing in for lemmas — which is what they already are for most
 * tokens in most languages — and `onLemmasResolved` fires when the table lands
 * and the inflections fold onto their dictionary forms.
 */

// @ts-ignore -- untyped extension module, defines window.KazuraLocalTokenize
import "../../../extension/tokenize-local.js";
import {
  analyzePassage,
  analyzerLanguage,
  analyzerReady,
  warmAnalyzer,
} from "./analyzer-host";
import { ensureLemmaTable } from "./lemma-index";
import { isKnownLemma, type WordStateLists } from "./word-states";

/* The reader's vocabulary, where the segmenter can reach it.
 *
 * `segmentTokensWithLemmas` consults TWO authorities about whether a span is a
 * word: the lemma table, and `window.KazuraWordStates.isKnownLemma` — a word
 * the reader has marked that the table happens to be missing. That second one
 * matters for Mandarin and Korean, where the table IS the segmenter, and
 * without it the same passage cuts one way in the extension and another on the
 * website for the same account. Agreement between surfaces is the whole reason
 * these files are shared, so the website supplies it too.
 *
 * The lists live in React Query, so they are pushed in here rather than read
 * out: this file is not a component. `setLocalVocabulary` is called from the
 * Quick Reader before it cuts anything.
 *
 * Only `isKnownLemma` is exposed, because that is the only member
 * `tokenize-local.js` touches — and the global is never overwritten if
 * something else already owns it, so a context where the extension's real
 * store exists keeps it.
 */
type VocabularyBridge = { isKnownLemma(lemma: string): boolean };

declare global {
  interface Window {
    KazuraWordStates?: VocabularyBridge | { isKnownLemma?: unknown };
  }
}

let vocabulary: WordStateLists | undefined;

export function setLocalVocabulary(lists: WordStateLists | undefined): void {
  vocabulary = lists;
  if (typeof window === "undefined" || window.KazuraWordStates) return;
  window.KazuraWordStates = {
    isKnownLemma: (lemma: string) => isKnownLemma(vocabulary, lemma),
  };
}

/** A parse as `tokenize-local.js` builds it. The fields the readers read are
 *  the same ones a server parse carries, which is what lets one component
 *  paint either. */
export type LocalParse = {
  sentence_display: string;
  sentence_translation: string;
  sentence_language: string;
  sentence_id: number | null;
  surface_forms: string[];
  base_forms: string[];
  word_translation: string[];
  word_readings: string[];
  surface_form_start_char: number[];
  surface_form_end_char: number[];
  is_non_word: boolean[];
  should_underline: boolean[];
  is_known: boolean[];
  is_blocked: boolean[];
  is_learning: boolean[];
  is_pre_learned: boolean[];
  gender: (string | null)[];
  frequency_community_dictionary: (number | null)[];
  parsed: boolean;
  local_tokenized: boolean;
};

type LocalTokenizeApi = {
  parse(
    text: string,
    language: string,
    options?: { readings?: boolean },
  ): LocalParse | null;
  supports(language: string): boolean;
  needsLemmaIndex(language: string): boolean;
  isNonWord(...forms: string[]): boolean;
};

declare global {
  interface Window {
    KazuraLocalTokenize?: LocalTokenizeApi;
  }
}

function api(): LocalTokenizeApi | null {
  return window.KazuraLocalTokenize ?? null;
}

/** Whether this language cuts better once an engine has loaded — which is the
 *  only case where anything has to be awaited before painting. */
export function needsEngine(language: string): boolean {
  const local = api();
  return !!local && local.needsLemmaIndex(language);
}

/* Can a locally cut parse's `base_forms` be trusted as lemmas yet?
 *
 * It matters because the lemma is an identity, not a label: word audio is
 * cached under it, a mined card carries it, and `/api/word-tts` SYNTHESIZES
 * under it against the reader's TTS quota. Warming audio for a provisional
 * lemma spends a metered call on a key that is about to be replaced.
 *
 *   Japanese, Korean  final at cut time — the analyzer resolved them
 *                     (食べ -> 食べる) before anything was painted.
 *   Mandarin          final by nature: the language does not inflect, so the
 *                     surface IS the lemma.
 *   The other eight   NOT final. `tokenize-local.js` has no lemmatizer, so it
 *                     writes the surface form as a stand-in and the lemma
 *                     table folds it later (`resolveLocalLemmas`). Russian and
 *                     Hindi have no table at all, so for them a local parse's
 *                     lemmas never become final — only a gloss settles them.
 *
 * The three that are final are exactly `needsLemmaIndex`'s set, which is not a
 * coincidence: those are the languages where the index/analyzer chooses the
 * tokens, so it has already said what each one's lemma is.
 */
export function localLemmasAreFinal(language: string): boolean {
  return needsEngine(language);
}

export type LocalTokenizationState = {
  /** Whether the passage can be cut as well as it ever will be. False means
   *  the paint will be degraded (ICU fragments), not that it will be blank. */
  ready: boolean;
  /** True while a download the reader should be told about is outstanding. */
  awaitingAnalyzer: boolean;
};

/* Get whatever chooses this language's tokens into memory.
 *
 * Called once per paste, before anything is cut. Everything here is free when
 * it has already happened, which after the first passage of a session it has.
 */
export async function prepareLocalTokenization(
  language: string,
  lines: string[],
): Promise<LocalTokenizationState> {
  if (!api()) return { ready: false, awaitingAnalyzer: false };

  // Japanese and Korean: the analyzer chooses the tokens, so this is a real
  // await. `ready: false` here is not "paint it worse", it is "do not paint
  // words at all": ICU would hand back 食/べ/ま/した, and a fragment the reader
  // can click is a fragment they can write into `user_words`, where the text
  // array is the only vocabulary identity there is. The Quick Reader leaves
  // the passage as plain text and says why.
  if (analyzerLanguage(language)) {
    const ok = await analyzePassage(language, lines);
    return { ready: ok, awaitingAnalyzer: !ok };
  }

  // Mandarin: the lemma table is the segmenter. Awaited for the same reason.
  if (needsEngine(language)) {
    const status = await ensureLemmaTable(language);
    return { ready: status.ready, awaitingAnalyzer: false };
  }

  // The eight whitespace languages. Nothing to wait for; the table is only
  // lemmatizing and arrives on its own (see the header).
  return { ready: true, awaitingAnalyzer: false };
}

/* Load the lemma table for a whitespace language in the background.
 *
 * Resolves true only when the table actually landed AND can change something,
 * so a caller can skip the repaint rather than walk every token to discover
 * that nothing moved. Russian and Hindi are fusional table languages with no
 * uploaded file yet, and they answer false — not a failure, just nothing to
 * fold with.
 */
export async function loadLemmasInBackground(language: string): Promise<boolean> {
  if (!api() || needsEngine(language) || analyzerLanguage(language)) return false;
  const status = await ensureLemmaTable(language);
  return status.ready;
}

/* One sentence, cut locally.
 *
 * `readings: true` is the Quick Reader opting in to the free furigana/pinyin
 * that the video surfaces deliberately do without — see `localReading` in
 * `tokenize-local.js`. Returns null only for an empty line.
 */
export function localParse(text: string, language: string): LocalParse | null {
  const local = api();
  if (!local) return null;
  return local.parse(text, language, { readings: true });
}

/** Cut a whole passage. Call `prepareLocalTokenization` first. */
export function localParsePassage(
  lines: string[],
  language: string,
): (LocalParse | null)[] {
  return lines.map((line) => localParse(line, language));
}

/* Make sure the studied language's analyzer is on disk.
 *
 * Re-exported here so a component has one import for "the local route's
 * prerequisites" rather than reaching into the host for one function.
 */
export { warmAnalyzer, analyzerReady, analyzerLanguage };
