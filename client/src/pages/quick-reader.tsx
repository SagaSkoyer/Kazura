import { useState, useRef, useCallback, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Loader2, Trash2, Zap, Bot } from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import { useQueryClient } from "@tanstack/react-query";
import {
  type SentenceData,
  type WordLookup,
  BottomNavigationBar,
  TTS_RESUME_REWIND_S,
  WordSegment,
  getLanguageForSentence,
  hoveredWordPlayRef,
  wordLookupFor,
  wrapTargetInSentence,
} from "@/pages/document-reader";
import { applyReaderTextScale } from "@/lib/reader-text-scale";
import { isDesktopCompanion, subscribeToDesktopText } from "@/lib/desktop-companion";
import { playWordAudio, prefetchWordAudio, prefetchSentenceAudio, pruneWordAudio } from "@/lib/word-audio";
import { contentHashFor, fetchQuickReaderSentenceAudioBlob } from "@/lib/audio-cache";
import {
  analyzerLanguage,
  loadLemmasInBackground,
  localLemmasAreFinal,
  localParse,
  localParsePassage,
  needsEngine,
  prepareLocalTokenization,
  setLocalVocabulary,
} from "@/lib/local-tokenize";
import {
  describeAnalyzerProgress,
  subscribeToAnalyzerProgress,
  type AnalyzerProgress,
} from "@/lib/analyzer-host";
import { resolveLocalLemmas, useWordStates } from "@/lib/word-states";
import type { TextFeed } from "@/lib/text-feed";

/* A Quick Reader sentence.
 *
 * `SentenceData` is the shape both readers paint, and these three fields are
 * what the cheap route adds on top of it:
 *
 *   local_tokenized        cut in the browser, so it carries boundaries and
 *                          lemmas but no meanings. The flag every consumer
 *                          keys off, exactly as it is on the video surfaces.
 *   llm_tokenized          whether the model chose these boundaries.
 *   raw                    the line as it was split, before NFKC. It is what
 *                          the content hash is taken over and what the gloss
 *                          and TTS calls send, so the hash this page computes
 *                          is the one the server would compute.
 */
type QuickSentence = SentenceData & {
  local_tokenized?: boolean;
  llm_tokenized?: boolean;
  raw?: string;
};

/* The OCR Reader renders this page in its own reader pane, which is a third of
 * a window rather than a route of its own (`@/pages/ocr-reader`). It is the
 * SAME page — the parse, the pop-up, the dock and every cost in the ladder are
 * unchanged — and these two props are the whole of the difference:
 *
 *   feed      where text arrives from, when it is not the companion's bridge.
 *             The OCR Reader is in this document, so there is nothing to post
 *             over and no readiness to announce; a crop it recognised is
 *             pushed straight in (`@/lib/text-feed`).
 *   embedded  drop the page heading, the input box and its Parse / Clear
 *             column, because in a third of a window every row spent on chrome
 *             is a row of the sentence being read — and there the camera IS
 *             the input: each region drawn replaces the passage, so a Clear
 *             would only ever clear what the next crop is about to replace.
 *             Nothing else changes: do not grow this into a "compact mode"
 *             with its own layout, or the two surfaces will start to drift.
 */
export default function QuickReader({ feed, embedded = false }: { feed?: TextFeed; embedded?: boolean } = {}) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [inputText, setInputText] = useState("");
  const [sentences, setSentences] = useState<QuickSentence[]>([]);
  const [isParsing, setIsParsing] = useState(false);
  const [parseProgress, setParseProgress] = useState("");
  /* Which sentences have a gloss in flight, for the pop-up's wipe. A set
   * rather than one index because the focused sentence and the one after it
   * are fetched together. */
  const [glossPending, setGlossPending] = useState<ReadonlySet<number>>(new Set());
  /* Why glossing stopped, when it has. Shown once, in the status line, and it
   * is also the thing that stops the auto-gloss trying again: the usual reason
   * is an exhausted Gemini quota, and arrow-keying down a pasted novel would
   * otherwise fire one doomed request per sentence. The passage stays readable
   * either way: the words, their lemmas and the reader's own vocabulary are
   * all local. */
  const [glossError, setGlossError] = useState("");
  /* Whether this language's lemma table has finished loading. It is the
   * trigger for the fold below rather than a thing the page draws: before it,
   * a locally cut token carries its surface form as a stand-in lemma. */
  const [lemmaTableReady, setLemmaTableReady] = useState(false);
  const [translationVisibility, setTranslationVisibility] = useState<boolean[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [hideReading, setHideReading] = useState(false);
  const [hideUnderline, setHideUnderline] = useState(false);
  const [wordByWord, setWordByWord] = useState(false);
  // The word whose pop-up is open, as (sentence index, token index) — set by
  // a click and by an arrow press alike, so the arrows step on from a panel
  // opened by hand and the speaker plays the word on screen. Same shape and
  // same reasoning as the reader's `wordSelection`.
  const [wordSelection, setWordSelection] = useState<
    { sentence: number; index: number } | null
  >(null);
  const selectedWordIndex = wordSelection?.index ?? null;
  const wordSelectionRef = useRef(wordSelection);
  wordSelectionRef.current = wordSelection;
  const wordAudioRef = useRef<HTMLAudioElement | null>(null);
  // Cache resolved per-word audio URLs (Forvo or word-TTS blob) by
  // `${language}|${word}` so repeated plays don't re-hit the network.

  useEffect(() => {
    const loadPreferences = async () => {
      if (!user?.id) return;
      const selectedLanguage = user.lastLanguage || "Japanese";
      try {
        const response = await fetch(`/api/user-preferences/${user.id}/${selectedLanguage}`);
        if (response.ok) {
          const prefs = await response.json();
          setHideReading(prefs.hide_reading === "YES");
          setHideUnderline(prefs.hide_underline === "YES");
          setWordByWord(prefs.word_by_word === "YES");
        } else if (response.status === 404) {
          setHideReading(false);
          setHideUnderline(false);
          setWordByWord(false);
        }
      } catch (error) {
        console.error('Failed to load user preferences:', error);
        setHideReading(false);
        setHideUnderline(false);
        setWordByWord(false);
      }
    };

    loadPreferences();

    const handleHideReadingChanged = (event: CustomEvent) => {
      setHideReading(event.detail);
    };
    const handleHideUnderlineChanged = (event: CustomEvent) => {
      setHideUnderline(event.detail);
    };
    const handleWordByWordChanged = (event: CustomEvent) => {
      setWordByWord(event.detail);
    };
    const handleReaderTextSizeChanged = (event: CustomEvent) => {
      applyReaderTextScale(event.detail);
    };
    window.addEventListener('hideReadingChanged', handleHideReadingChanged as EventListener);
    window.addEventListener('hideUnderlineChanged', handleHideUnderlineChanged as EventListener);
    window.addEventListener('wordByWordChanged', handleWordByWordChanged as EventListener);
    window.addEventListener('readerTextSizeChanged', handleReaderTextSizeChanged as EventListener);
    return () => {
      window.removeEventListener('hideReadingChanged', handleHideReadingChanged as EventListener);
      window.removeEventListener('hideUnderlineChanged', handleHideUnderlineChanged as EventListener);
      window.removeEventListener('wordByWordChanged', handleWordByWordChanged as EventListener);
      window.removeEventListener('readerTextSizeChanged', handleReaderTextSizeChanged as EventListener);
    };
  }, [user]);


  // Audio state
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);
  const [isPlayingAudio, setIsPlayingAudio] = useState(false);
  const [currentAudio, setCurrentAudio] = useState<HTMLAudioElement | null>(null);
  const [currentAudioHash, setCurrentAudioHash] = useState<string | null>(null);

  const sentenceRefs = useRef<(HTMLDivElement | null)[]>([]);

  /* The language every call on this page is keyed by.
   *
   * The account's study language, not anything derived from the text. Same
   * rule as the video surfaces' settings panel: a caption track's language is
   * not the row the preferences are written under, and a pasted passage's
   * script is not what the reader is studying.
   */
  const language = user?.lastLanguage || "Japanese";

  // The vocabulary lists. WordSegment reads them through the same hook and the
  // same query key, so this costs no extra request; the page needs them to
  // fold a locally cut surface form onto a lemma the reader already holds.
  const { data: wordStates } = useWordStates(user?.id, language);
  // Read inside `parseText`, which is rebuilt every render but runs long after
  // the render that started it.
  const wordStatesRef = useRef(wordStates);
  wordStatesRef.current = wordStates;

  /* The raw split lines, by index.
   *
   * Everything the server is told about a sentence is this string: the gloss
   * call's `sentence`, the TTS call's `text`, and the content hash both are
   * keyed by. `sentence_display` is its NFKC form, which is what offsets index
   * into and what gets painted — close enough to look interchangeable and far
   * enough to hash differently, so the two are kept apart deliberately.
   */
  const rawSentencesRef = useRef<string[]>([]);
  const sentencesRef = useRef<QuickSentence[]>([]);
  sentencesRef.current = sentences;

  /* Bumped by every paste and every clear.
   *
   * A gloss in flight when the passage changes belongs to text that is no
   * longer on screen, and applying it would annotate whatever sentence now
   * holds that index. Same guard, and the same name, as `parseGen` on the
   * local player.
   */
  const parseGenRef = useRef(0);
  const glossInFlightRef = useRef(new Map<number, Promise<QuickSentence | null>>());

  const markGlossPending = useCallback((index: number, pending: boolean) => {
    setGlossPending((prev) => {
      if (pending === prev.has(index)) return prev;
      const next = new Set(prev);
      if (pending) next.add(index);
      else next.delete(index);
      return next;
    });
  }, []);

  /* Take an annotated parse as this sentence's parse.
   *
   * `local_tokenized` is forced false rather than left to the spread: the
   * server's response does not carry the flag, so spreading it over a local
   * parse would leave the old `true` behind and every consumer would go on
   * believing the sentence has no meanings — including `ensureGloss` below,
   * which would then buy them a second time.
   */
  const adoptParse = useCallback((index: number, parsed: Partial<QuickSentence>) => {
    setSentences((prev) => {
      if (!prev[index]) return prev;
      const next = [...prev];
      next[index] = { ...next[index], ...parsed, local_tokenized: false };
      return next;
    });
  }, []);

  /* Buy the meanings for one sentence, once.
   *
   * The whole sentence in one call — a gloss and a reading for every token —
   * which is what makes it worth storing: the row lands in `sentences` under
   * (text, language, prior context) and is shared with every later reader of
   * the same line, the video surfaces included. The per-word route this
   * replaces stored nothing, so every re-click of every word was a fresh call.
   *
   * The tokens the browser cut are sent and used as given, so the line does not
   * re-cut under the reader while they are looking at it and the answer lines
   * up with the spans already painted. The row is therefore stored with
   * `llm_tokenized` false — the model did not choose these boundaries — which
   * is what keeps a video surface's robot live on the same line.
   *
   * Memoized per index: the focused sentence and its neighbour are asked for
   * together, and a word click on a sentence already being glossed must join
   * that promise rather than start a second call.
   */
  const ensureGloss = useCallback(
    (index: number): Promise<QuickSentence | null> => {
      const sentence = sentencesRef.current[index];
      const raw = rawSentencesRef.current[index];
      if (!user?.id || !sentence || !raw) return Promise.resolve(null);
      // Nothing to cut yet — the passage is still showing as plain text while
      // an analyzer loads. The auto-gloss runs again once it is painted.
      if (!sentence.surface_forms?.length) return Promise.resolve(null);
      // Already annotated: by the cache sweep, or by an earlier pass of this
      // function.
      if (!sentence.local_tokenized) return Promise.resolve(sentence);
      const existing = glossInFlightRef.current.get(index);
      if (existing) return existing;

      const gen = parseGenRef.current;
      const job = (async () => {
        try {
          const response = await fetch("/api/quick-reader/gloss-sentence", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sentence: raw,
              language,
              userId: user.id,
              sentenceIndex: index + 1,
              totalSentences: rawSentencesRef.current.length,
              // The real preceding sentences, and the same five the LLM route
              // sends: text + language + this context is the shared cache key,
              // so two routes that disagreed about it would store two rows for
              // one line.
              priorContext: rawSentencesRef.current.slice(Math.max(0, index - 5), index),
              // The boundaries already on screen, and the lemmas resolved for
              // them.
              //
              // These tile the NFKC form while `sentence` above is the raw
              // line, which looks like a mismatch and is not:
              // `_validate_surface_forms` normalizes both sides before
              // comparing. Sending the display form instead would pass too —
              // but it would change the content hash, and this page's rows (and
              // `/api/quick-reader/cached-sentences`) have always been keyed by
              // the raw line, so it would miss every row already stored for it.
              tokens: (sentence.surface_forms || []).slice(),
              baseForms: (sentence.base_forms || []).slice(),
            }),
          });
          if (!response.ok) {
            let message = "the glosses could not be fetched";
            try {
              message = (await response.json())?.message || message;
            } catch {
              // A non-JSON error body: the status is all there is to report.
            }
            // Suspends the auto-gloss for the rest of this passage — see
            // `glossError`. Named rather than swallowed: a silently unglossed
            // sentence is indistinguishable from one the model had nothing to
            // say about.
            if (gen === parseGenRef.current) setGlossError(message);
            return null;
          }
          const parsed = (await response.json()) as QuickSentence;
          if (gen !== parseGenRef.current) return null;
          adoptParse(index, parsed);
          return parsed;
        } catch (error) {
          if (gen === parseGenRef.current) {
            setGlossError(error instanceof Error ? error.message : String(error));
          }
          return null;
        } finally {
          glossInFlightRef.current.delete(index);
          if (gen === parseGenRef.current) markGlossPending(index, false);
        }
      })();

      glossInFlightRef.current.set(index, job);
      markGlossPending(index, true);
      return job;
    },
    [user?.id, language, adoptParse, markGlossPending],
  );

  /* Gloss the focused sentence and the one after it.
   *
   * The reader's attention is the trigger, so a word click on the sentence
   * they are reading already has its answer, and stepping down with the arrow
   * keys lands on a sentence fetched a moment ago. Nothing else on this page
   * spends: a paste paints for free, scrolling costs nothing, and these two
   * calls are the only paid thing that happens without a press.
   *
   * Both are no-ops on a sentence that came back from the cache sweep already
   * annotated, which on re-read of a passage is all of them.
   */
  useEffect(() => {
    if (!sentences.length || glossError) return;
    void ensureGloss(selectedIndex);
    void ensureGloss(selectedIndex + 1);
    /* On `sentences` itself, not on `sentences.length`.
     *
     * The placeholders are painted at full length before anything is cut, so
     * the length is already final by the first run of this effect — and at
     * that point `ensureGloss` correctly declines, because a sentence with no
     * tokens has nothing to send. Keying on the length would mean nothing
     * ever asked again once the cut landed, and the first sentence of every
     * passage would stay unglossed.
     *
     * Re-running on each adoption is harmless: `ensureGloss` returns the
     * sentence untouched once it is annotated, and joins the existing promise
     * while one is in flight. */
  }, [sentences, selectedIndex, glossError, ensureGloss]);

  /* The segmenter's second authority, pushed where it can reach it.
   *
   * For Mandarin and Korean the lemma table IS the segmenter, and a word the
   * reader has marked known that the table is missing is accepted as a span on
   * its own evidence. `tokenize-local.js` reads that off
   * `window.KazuraWordStates`, which only the extension defines, so without
   * this the same passage would cut one way there and another here for the
   * same account.
   */
  useEffect(() => {
    setLocalVocabulary(wordStates);
  }, [wordStates]);

  /* Re-cut once the vocabulary arrives, if it arrived late.
   *
   * The port of `_recutForWordStates` in `extension/content.js`, and it exists
   * because the cut depends on the vocabulary for the segmented languages: a
   * passage cut before the lists landed can differ from one cut after, and the
   * local parse is kept. The whitespace languages have no such dependency and
   * are skipped.
   *
   * Only sentences still carrying a local parse are re-cut, which is the one
   * thing the extension does not have to think about. A glossed sentence holds
   * the server's tokens and its glosses are positional — re-cutting it would
   * throw away something that was paid for.
   */
  const vocabRecutRef = useRef(false);
  useEffect(() => {
    if (!wordStates || vocabRecutRef.current) return;
    if (!needsEngine(language)) return;
    // Nothing has been cut yet (the passage is still placeholders, or the
    // analyzer is still arriving), so there is nothing to re-cut and the guard
    // must stay down — latching it here is what would make this effect miss
    // the cut it exists for.
    if (!sentencesRef.current.some((sentence) => sentence.local_tokenized)) return;
    vocabRecutRef.current = true;
    setSentences((prev) => {
      let changed = false;
      const next = prev.map((sentence) => {
        if (!sentence.local_tokenized || !sentence.raw) return sentence;
        const parse = localParse(sentence.raw, language);
        if (!parse) return sentence;
        changed = true;
        return { ...sentence, ...parse, sentence_id: undefined, local_tokenized: true };
      });
      return changed ? next : prev;
    });
    // On `sentences`, not its length: the length is final from the
    // placeholders on, so this has to be told when the CUT landed.
  }, [wordStates, language, sentences]);

  /* Fold locally cut surface forms onto the lemmas the table knows.
   *
   * Two things have to arrive before this can say anything, and either can be
   * last: the lemma table (a download and a build) and the reader's own
   * vocabulary lists (a request). So it runs whenever either changes rather
   * than at a point in the parse, which is also what settles the colours when
   * a word is marked known in another tab.
   *
   * `resolveLocalLemmas` is idempotent and reports whether it moved anything,
   * so this converges: the pass after a successful fold changes nothing and
   * the effect stops re-running. Server parses are left alone — they already
   * carry the real lemma.
   */
  useEffect(() => {
    if (!lemmaTableReady && !wordStates) return;
    setSentences((prev) => {
      let changed = false;
      for (const sentence of prev) {
        if (resolveLocalLemmas(sentence, language, wordStates)) changed = true;
      }
      // Mutated in place — an open pop-up holds that same object — so handing
      // back a new array is what tells React about it.
      return changed ? [...prev] : prev;
    });
  }, [lemmaTableReady, wordStates, language, sentences]);

  /* Parsing takes the text as an argument rather than reading `inputText` off
   * state, because the Desktop Companion pushes a grab in and parses it in the
   * same tick — and state written in that tick is not readable from it. The
   * Parse button passes what is in the box; the companion passes what it just
   * read off the screen.
   *
   * What this does, and what it deliberately no longer does
   * ------------------------------------------------------
   * It used to send every sentence of the passage through
   * `/api/quick-reader/parse-sentence` — a metered Gemini call each, three at a
   * time — and the reader watched a counter. The passage is now cut in the
   * browser by `extension/tokenize-local.js`, the same file all four video
   * surfaces paint from, which costs nothing and writes nothing: real
   * boundaries, real lemmas, the reader's own vocabulary painted over them, and
   * free readings for Japanese and Mandarin. Meanings are bought afterwards,
   * one sentence at a time, by the auto-gloss above.
   *
   * The SQL sweep in the middle stays, and it is not redundant with any of
   * that: a row somebody has already parsed is free to read and strictly
   * richer than a local cut, so a passage read twice — or a line anyone has
   * ever watched on a video surface — arrives fully annotated for nothing.
   */
  const parseText = async (raw: string) => {
    const text = raw.trim();
    if (!text || !user?.id) return;

    const gen = ++parseGenRef.current;
    setIsParsing(true);
    setParseProgress("Splitting sentences...");
    setSentences([]);
    setTranslationVisibility([]);
    setSelectedIndex(0);
    setGlossPending(new Set());
    setGlossError("");
    setLemmaTableReady(false);
    vocabRecutRef.current = false;
    glossInFlightRef.current.clear();
    rawSentencesRef.current = [];
    stopAudio();

    try {
      // Step 1: split into sentences (instant, no Gemini).
      const splitResponse = await fetch("/api/quick-reader/split", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, language }),
      });

      if (!splitResponse.ok) {
        const body = await splitResponse.text();
        let message = "Failed to split text";
        try {
          const err = JSON.parse(body);
          message = err.message || message;
        } catch {
          // Not JSON; the default message stands.
        }
        throw new Error(message);
      }

      const splitData = await splitResponse.json();
      const rawSentences: string[] = splitData.sentences;
      const totalSentences = rawSentences.length;
      if (gen !== parseGenRef.current) return;
      rawSentencesRef.current = rawSentences;

      // Step 2: the text on screen immediately, as plain sentences. This is
      // also what a Japanese or Korean reader sees while an analyzer is still
      // arriving — plain text rather than the ICU fragments 食/べ/ま/した,
      // which would write nonsense into `user_words` if they were clickable.
      const placeholders: QuickSentence[] = rawSentences.map((line, idx) => ({
        sentence_index: idx + 1,
        total_sentences: totalSentences,
        sentence_display: line,
        sentence_translation: "",
        sentence_language: language,
        document_title: "",
        progress_percentage: 0,
        surface_forms: [],
        base_forms: [],
        word_translation: [],
        word_readings: [],
        surface_form_start_char: [],
        surface_form_end_char: [],
        should_underline: [],
        is_known: [],
        is_blocked: [],
        is_learning: [],
        is_pre_learned: [],
        is_non_word: [],
        gender: [],
        raw: line,
      }));
      setSentences(placeholders);
      setTranslationVisibility(new Array(totalSentences).fill(false));

      // Step 3: whatever chooses this language's tokens — the analyzer for
      // Japanese and Korean, the lemma table for Mandarin, nothing for the
      // eight whitespace languages. Normally already in hand, because the site
      // warms it at load for the studied language.
      setParseProgress("Cutting into words...");
      const state = await prepareLocalTokenization(language, rawSentences);
      if (gen !== parseGenRef.current) return;

      /* Step 4: paint.
       *
       * Except for Japanese and Korean with no analyzer, which are left as the
       * plain placeholders from step 2. ICU cuts 食べました into 食/べ/ま/した and
       * leaves 한국어를 glued — four fragments that are not words, and one word
       * that will not match. Painting those as clickable would invite the
       * reader to mark a fragment known, and `user_words` holds base forms as
       * its only identity, so that writes a non-word into their vocabulary for
       * good. Plain text is the honest degradation, and it is the same call
       * `localParseCue` makes on the video surfaces by refusing to cache a cue
       * the analyzer never saw.
       *
       * Mandarin is deliberately not in this gate: there ICU alone is a real
       * segmentation that the table corrects, rather than nothing.
       *
       * The content hash is computed here rather than taken off a parse
       * response, because under this route most sentences will not have one —
       * and Listen and the audio cache are both keyed by it.
       */
      const analyzerMissing = analyzerLanguage(language) && !state.ready;
      const parses = analyzerMissing
        ? rawSentences.map(() => null)
        : localParsePassage(rawSentences, language);
      const hashes = await Promise.all(rawSentences.map((line) => contentHashFor(line)));
      if (gen !== parseGenRef.current) return;

      /* Whether the cut just made was already vocabulary-aware.
       *
       * The segmenter reads the lists through the bridge in
       * `lib/local-tokenize.ts`, so a cut made while they were loaded needs no
       * re-cut — and saying so here is what keeps the effect above from
       * repeating the work for the common case where they were. */
      vocabRecutRef.current = !!wordStatesRef.current;

      setSentences((prev) => prev.map((sentence, index) => {
        const parse = parses[index];
        return {
          ...sentence,
          ...(parse || {}),
          sentence_index: index + 1,
          total_sentences: totalSentences,
          document_title: "",
          progress_percentage: 0,
          content_hash: hashes[index],
          raw: rawSentences[index],
          local_tokenized: !!parse,
          // A local parse has no row behind it, and `SentenceData` spells that
          // absence `undefined` where `tokenize-local.js` spells it null.
          sentence_id: parse?.sentence_id ?? undefined,
        };
      }));

      if (analyzerMissing) {
        setParseProgress(
          `The ${language} word analysis could not be loaded, so any sentence nobody has `
          + `read before is shown as plain text — without it this language cannot be split `
          + `into words. It is retried on the next paste.`,
        );
      } else {
        setParseProgress("");
      }

      // Step 5: the free SQL sweep. Every row anyone has already parsed, in
      // one request, painted over the local cut — strictly richer, and it
      // consumes nothing. A miss stays local until it is focused.
      try {
        const cacheResponse = await fetch("/api/quick-reader/cached-sentences", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sentences: rawSentences, language }),
        });
        if (cacheResponse.ok) {
          const cacheData = await cacheResponse.json();
          if (gen !== parseGenRef.current) return;
          const cachedByIndex = new Map<number, SentenceData>(
            (cacheData.sentences || []).map(
              (sentence: SentenceData) => [sentence.sentence_index - 1, sentence],
            ),
          );
          if (cachedByIndex.size) {
            setSentences((prev) => prev.map((sentence, index) => {
              const hit = cachedByIndex.get(index);
              return hit
                ? { ...sentence, ...hit, raw: rawSentences[index], local_tokenized: false }
                : sentence;
            }));
          }
        }
      } catch {
        // A cache lookup failure costs the reader a gloss call per sentence
        // they focus, and nothing else.
      }

      // Step 6: start the lemma table for the eight languages where it only
      // lemmatizes and therefore did not have to be waited for. The folding
      // itself is the effect below, which also covers the vocabulary lists
      // arriving — either can be the one that lands last. See the header of
      // lib/local-tokenize.ts for why this is not awaited above.
      void loadLemmasInBackground(language).then((ready) => {
        if (ready && gen === parseGenRef.current) setLemmaTableReady(true);
      });
    } catch (error: any) {
      if (gen === parseGenRef.current) setParseProgress(`Error: ${error.message}`);
    } finally {
      if (gen === parseGenRef.current) setIsParsing(false);
    }
  };

  /* Say what the wait is, when there is one.
   *
   * Japanese and Korean cannot be cut into words at all until 17 MB / 41.6 MB
   * of dictionary has arrived, and `describeAnalyzerProgress` is the extension's
   * own wording for that download — imported rather than restated, so this page
   * cannot drift from the popup, the streaming card and the local player about
   * whether it has finished.
   *
   * Normally silent: the site warms the studied language's analyzer when it
   * loads, so by the time anything is pasted this is a cache lookup that
   * reports "ready" and sets nothing. Only non-terminal frames are shown —
   * `parseText` owns the line either side of them.
   */
  useEffect(() => {
    if (!isParsing) return;
    return subscribeToAnalyzerProgress(language, (frame: AnalyzerProgress) => {
      const text = describeAnalyzerProgress(frame, language);
      if (text && !text.done) setParseProgress(text.title);
    });
  }, [isParsing, language]);

  const handleParse = () => parseText(inputText);

  /* The Desktop Companion's screen grabs arrive here.
   *
   * Subscribing is also how the host is told the reader is mounted — it holds
   * captured text until it hears that, so a grab taken during a page load is
   * delivered rather than lost. See `client/src/lib/desktop-companion.ts`.
   *
   * The subscription is made once, and reaches `parseText` through a ref for
   * the same reason `startWordAudioRef` exists below: `parseText` closes over
   * `currentAudio` (through `stopAudio`) and is rebuilt every render, so a
   * memoized copy captured at subscribe time would stop the wrong audio — or
   * none. Re-subscribing instead would re-announce readiness on every render. */
  const parseTextRef = useRef(parseText);
  parseTextRef.current = parseText;

  useEffect(() => {
    const onText = ({ text, autoParse }: { text: string; autoParse: boolean }) => {
      setInputText(text);
      if (autoParse) void parseTextRef.current(text);
    };
    /* A feed replaces the bridge rather than joining it: inside the OCR Reader
       the host's capture buttons deliver to the pane that asked for them, and
       announcing readiness here as well would have a screen grab land in a
       third of a window instead of the window the reader pressed it in. */
    if (feed) return feed.subscribe(onText);
    if (!isDesktopCompanion()) return;
    return subscribeToDesktopText(onText);
  }, [feed]);

  const handleClear = () => {
    // Bumped so a gloss still in flight cannot annotate whatever ends up at
    // its index next.
    parseGenRef.current++;
    glossInFlightRef.current.clear();
    rawSentencesRef.current = [];
    setSentences([]);
    setTranslationVisibility([]);
    setInputText("");
    setSelectedIndex(0);
    setParseProgress("");
    setGlossPending(new Set());
    setGlossError("");
    setLemmaTableReady(false);
    stopAudio();
  };

  const handleToggleTranslation = (index: number) => {
    setTranslationVisibility((prev) => {
      const next = [...prev];
      next[index] = !next[index];
      return next;
    });
  };


  // Word statuses used to be reconciled here by re-parsing every sentence on
  // screen after a toggle — a metered request each (see
  // client/src/lib/word-states.ts). WordSegment now paints from the word-state
  // store, so a toggle repaints every sentence holding that word for free.

  // Audio controls
  const stopAudio = () => {
    if (currentAudio) {
      currentAudio.pause();
      currentAudio.currentTime = 0;
    }
    setCurrentAudio(null);
    setCurrentAudioHash(null);
    setIsPlayingAudio(false);
    setIsLoadingAudio(false);
  };

  const handlePlayPause = async () => {
    if (!sentences[selectedIndex]) return;
    const sentence = sentences[selectedIndex];
    const contentHash = sentence.content_hash;
    if (!contentHash) return;

    // If already playing this sentence, toggle pause
    if (currentAudioHash === contentHash && currentAudio) {
      if (isPlayingAudio) {
        currentAudio.pause();
        setIsPlayingAudio(false);
      } else {
        // A clip that played to the end starts over, as the reader's does;
        // rewinding it would replay only its last second. A paused one resumes
        // a second before where it stopped, so the word the pause landed in the
        // middle of is heard whole. See TTS_RESUME_REWIND_S.
        try {
          currentAudio.currentTime = currentAudio.ended
            ? 0
            : Math.max(0, currentAudio.currentTime - TTS_RESUME_REWIND_S);
        } catch (_) { /* not seekable yet — resume where it is */ }
        currentAudio.play();
        setIsPlayingAudio(true);
      }
      return;
    }

    // Stop previous audio
    stopAudio();
    setIsLoadingAudio(true);

    try {
      // Usually already downloaded by the prefetch effect below. The raw line
      // goes with it: under the cheap route a sentence has no `sentences` row
      // until it is glossed, and the TTS route takes the text from here rather
      // than answering 404 for a line nobody has paid for yet.
      const blob = await fetchQuickReaderSentenceAudioBlob(
        contentHash,
        sentence.sentence_language || user?.lastLanguage || "Japanese",
        sentence.raw || rawSentencesRef.current[selectedIndex],
      );
      const audioUrl = URL.createObjectURL(blob);
      const audio = new Audio(audioUrl);

      audio.onended = () => {
        setIsPlayingAudio(false);
      };

      await audio.play();
      setCurrentAudio(audio);
      setCurrentAudioHash(contentHash);
      setIsPlayingAudio(true);
    } catch (error) {
      console.error("TTS error:", error);
    } finally {
      setIsLoadingAudio(false);
    }
  };

  const scrollToSentence = (index: number) => {
    sentenceRefs.current[index]?.scrollIntoView({
      behavior: "smooth",
      block: "center",
    });
  };

  const handleMoveUp = () => {
    if (selectedIndex > 0) {
      const newIndex = selectedIndex - 1;
      setSelectedIndex(newIndex);
      scrollToSentence(newIndex);
    }
  };

  const handleMoveDown = () => {
    if (selectedIndex < sentences.length - 1) {
      const newIndex = selectedIndex + 1;
      setSelectedIndex(newIndex);
      scrollToSentence(newIndex);
    }
  };

  // ---------- Word-by-word navigator ----------

  // Same three-part navigator audio as the reader (document-reader.tsx): a word
  // stepped onto while the previous one is still speaking waits for it rather
  // than cutting it off, and `wordAudioSeqRef` invalidates an in-flight resolve
  // once something newer has taken over. The two pages move together.
  const queuedWordRef = useRef<WordLookup | null>(null);
  const wordAudioSeqRef = useRef(0);
  const startWordAudioRef = useRef<(lookup: WordLookup) => void>(() => {});

  const stopWordAudio = useCallback(() => {
    wordAudioSeqRef.current++;
    queuedWordRef.current = null;
    if (wordAudioRef.current) {
      try { wordAudioRef.current.pause(); } catch (_) {}
      wordAudioRef.current = null;
    }
  }, []);

  const startWordAudio = useCallback(async (lookup: WordLookup) => {
    const seq = ++wordAudioSeqRef.current;
    const playQueued = () => {
      const next = queuedWordRef.current;
      queuedWordRef.current = null;
      if (next) startWordAudioRef.current(next);
    };
    // Same shared resolver as the reader — see lib/word-audio.
    const audio = await playWordAudio(queryClient, lookup.word, lookup.language, () => {
      if (wordAudioSeqRef.current !== seq) return;
      wordAudioRef.current = null;
      playQueued();
    });
    if (wordAudioSeqRef.current !== seq) {
      if (audio) { try { audio.pause(); } catch (_) {} }
      return;
    }
    wordAudioRef.current = audio;
    if (!audio) playQueued();
  }, [queryClient]);
  startWordAudioRef.current = startWordAudio;

  const clearWordSelection = useCallback(() => {
    stopWordAudio();
    setWordSelection(null);
  }, [stopWordAudio]);

  // A word's pop-up opened or closed. Closing gives the selection up only if
  // it is still that word's: stepping on closes the old panel after the new
  // one has already claimed it.
  const handleWordPopupToggle = useCallback(
    (sentence: number, index: number, open: boolean) => {
      if (open) {
        setWordSelection({ sentence, index });
        return;
      }
      const current = wordSelectionRef.current;
      if (current && current.sentence === sentence && current.index === index) {
        clearWordSelection();
      }
    },
    [clearWordSelection],
  );

  const wordLookupAt = useCallback(
    (sentence: SentenceData | undefined, index: number | null) => wordLookupFor(sentence, index, user),
    [user],
  );

  const getNavigableWordIndices = useCallback((sentence: SentenceData | undefined): number[] => {
    if (!sentence?.surface_form_start_char?.length) return [];
    const out: number[] = [];
    for (let i = 0; i < sentence.surface_form_start_char.length; i++) {
      if (sentence.is_non_word?.[i]) continue;
      if (sentence.is_blocked?.[i]) continue;
      out.push(i);
    }
    return out;
  }, []);

  // With no pop-up open either arrow opens the sentence's first word; from
  // there they step forward and back one word at a time, within whichever
  // sentence the open pop-up belongs to. Same rule as the reader's moveWord.
  const moveWord = useCallback((delta: number) => {
    const current = wordSelectionRef.current;
    const sentenceIdx = current?.sentence ?? selectedIndex;
    const sentence = sentences[sentenceIdx];
    const navs = getNavigableWordIndices(sentence);
    if (!navs.length) return;
    let target: number;
    if (!current) {
      target = navs[0];
    } else {
      const pos = navs.indexOf(current.index);
      const startPos = pos === -1 ? (delta > 0 ? -1 : navs.length) : pos;
      const nextPos = Math.max(0, Math.min(navs.length - 1, startPos + delta));
      if (nextPos === startPos) return;
      target = navs[nextPos];
    }
    setWordSelection({ sentence: sentenceIdx, index: target });
    // Landing on a word opens its pop-up but does not speak it — audio only
    // plays on an explicit request (the speaker button or the Space hotkey).
  }, [sentences, selectedIndex, getNavigableWordIndices]);

  // The word the navigator is on, as (word, language) — the same pair the
  // pop-up looks up, so both share one cache entry.
  const selectedWordLookup = useCallback(() => {
    if (!wordSelection) return null;
    return wordLookupAt(sentences[wordSelection.sentence], wordSelection.index);
  }, [wordLookupAt, sentences, wordSelection]);

  // The speaker button and the Space hotkey are an explicit "say it again", so
  // they cut whatever is playing rather than queueing behind it.
  const playSelectedWord = useCallback(async () => {
    const lookup = selectedWordLookup();
    if (!lookup) return;
    stopWordAudio();
    startWordAudio(lookup);
  }, [selectedWordLookup, stopWordAudio, startWordAudio]);

  // Warm the audio as soon as the navigator lands on a word.
  useEffect(() => {
    const lookup = selectedWordLookup();
    if (!lookup) return;
    prefetchWordAudio(queryClient, lookup.word, lookup.language);
  }, [selectedWordLookup, queryClient]);

  /* The reader's audio pipeline (document-reader.tsx), over the selected
   * sentence and the one after it: the selected sentence's TTS, then its word
   * clips (Forvo *and* the TTS fallback), and only then — on an idle task —
   * the next sentence's TTS and its word clips. The generation guard drops
   * stale work after a move or a new parse; word clips outside those two
   * sentences are dropped from the cache.
   *
   * The two halves no longer qualify on the same thing, and that is the point.
   *
   * Sentence TTS needs only the content hash, which this page now computes at
   * paint time — so it warms immediately, for a glossed sentence and an
   * unglossed one alike (the raw line travels with the request).
   *
   * Word clips are keyed by LEMMA, and `/api/word-tts` synthesizes under that
   * key against the reader's TTS quota. A locally cut whitespace-language
   * sentence carries the surface form there as a stand-in, so warming it would
   * buy a metered clip for `hablamos` and then buy `hablar` again once the
   * lemma table folded. So they wait for lemmas that are final:
   * `localLemmasAreFinal` for the three CJK languages (resolved at cut time),
   * the table having folded for the eight, or the sentence having been glossed
   * — which the focused one is, within a moment, so in practice this is a
   * short delay rather than a withheld feature.
   */
  const audioPrefetchGenerationRef = useRef(0);
  useEffect(() => {
    const current = sentences[selectedIndex];
    if (!current) return;
    const next = sentences[selectedIndex + 1];

    const generation = ++audioPrefetchGenerationRef.current;
    const isStale = () => generation !== audioPrefetchGenerationRef.current;
    const fallbackLanguage = user?.lastLanguage || "Japanese";
    const fetchSentenceAudio = async (sentence: QuickSentence | undefined) => {
      if (!sentence?.content_hash) return;
      try {
        await fetchQuickReaderSentenceAudioBlob(
          sentence.content_hash,
          sentence.sentence_language || fallbackLanguage,
          sentence.raw,
        );
      } catch (error) {
        // Non-fatal: the play button retries, and word clips still warm.
        console.error("Failed to prefetch sentence audio", error);
      }
    };
    const lemmasFinal = (sentence: QuickSentence | undefined) =>
      !!sentence
      && (!sentence.local_tokenized || localLemmasAreFinal(language) || lemmaTableReady);
    const currentLookups = lemmasFinal(current)
      ? getNavigableWordIndices(current).map((i) => wordLookupAt(current, i))
      : [];
    const nextLookups = lemmasFinal(next)
      ? getNavigableWordIndices(next).map((i) => wordLookupAt(next, i))
      : [];

    const lazy = (fn: () => void) => {
      const ric = (window as unknown as {
        requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => void;
      }).requestIdleCallback;
      if (typeof ric === "function") ric(fn, { timeout: 2000 });
      else window.setTimeout(fn, 0);
    };

    void (async () => {
      await fetchSentenceAudio(current);
      if (isStale()) return;
      await prefetchSentenceAudio(queryClient, currentLookups);
      if (isStale()) return;

      lazy(() => void (async () => {
        if (isStale()) return;
        await fetchSentenceAudio(next);
        if (isStale()) return;
        await prefetchSentenceAudio(queryClient, nextLookups);
        // Not when there was nothing to warm: an empty keep list would drop
        // every clip already held, including the ones a previous pass warmed
        // for these same two sentences before their lemmas settled.
        if (!isStale() && (currentLookups.length || nextLookups.length)) {
          pruneWordAudio([...currentLookups, ...nextLookups]);
        }
      })().catch(() => {}));
    })().catch(() => {});

    return () => {
      if (audioPrefetchGenerationRef.current === generation) {
        audioPrefetchGenerationRef.current++;
      }
    };
  }, [sentences, selectedIndex, getNavigableWordIndices, wordLookupAt, queryClient,
      user?.lastLanguage, language, lemmaTableReady]);

  // Clear word selection on sentence change or toggle-off.
  useEffect(() => {
    clearWordSelection();
  }, [selectedIndex, clearWordSelection]);
  useEffect(() => {
    if (!wordByWord) clearWordSelection();
  }, [wordByWord, clearWordSelection]);

  // Handle keyboard navigation
  useEffect(() => {
    if (sentences.length === 0) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      // Skip shortcuts when typing in the input textarea (or any editable field)
      const target = event.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable) {
          return;
        }
      }

      // 'P' or 'A' plays audio for the currently hovered word
      if (event.key === 'p' || event.key === 'P' || event.key === 'a' || event.key === 'A') {
        if (hoveredWordPlayRef.current) {
          event.preventDefault();
          hoveredWordPlayRef.current();
          return;
        }
      }

      // Space or 'R' plays the word whose pop-up is open; with none open it
      // plays/pauses the sentence TTS.
      if (event.key === ' ' || event.key === 'r' || event.key === 'R') {
        event.preventDefault();
        if (selectedWordIndex !== null) {
          playSelectedWord();
        } else {
          handlePlayPause();
        }
        return;
      }

      // Up/Down for sentence navigation
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        handleMoveUp();
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        handleMoveDown();
      } else if (event.key === 'ArrowLeft' && (wordByWord || selectedWordIndex !== null)) {
        event.preventDefault();
        moveWord(-1);
      } else if (event.key === 'ArrowRight' && (wordByWord || selectedWordIndex !== null)) {
        event.preventDefault();
        moveWord(1);
      } else if (event.key === 't' || event.key === 'T') {
        event.preventDefault();
        handleToggleTranslation(selectedIndex);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [sentences, selectedIndex, currentAudio, currentAudioHash, isPlayingAudio, wordByWord, selectedWordIndex, moveWord, playSelectedWord]);

  const renderWordSegments = (sentence: SentenceData, sentenceIdx: number) => {
    const segments: React.ReactNode[] = [];
    const text = sentence.sentence_display;
    const startChars = sentence.surface_form_start_char || [];
    const endChars = sentence.surface_form_end_char || [];
    let lastEnd = 0;

    for (let i = 0; i < startChars.length; i++) {
      if (startChars[i] > lastEnd) {
        segments.push(
          <span key={`gap-${i}`}>{text.substring(lastEnd, startChars[i])}</span>
        );
      }
      const word = text.substring(startChars[i], endChars[i]);
      segments.push(
        <WordSegment
          key={i}
          word={word}
          translation={sentence.word_translation?.[i]}
          baseForm={sentence.base_forms?.[i]}
          surfaceForm={sentence.surface_forms?.[i]}
          reading={sentence.word_readings?.[i]}
          hideReading={hideReading}
          hideUnderline={hideUnderline}
          shouldUnderline={sentence.should_underline?.[i]}
          isKnown={sentence.is_known?.[i]}
          isBlocked={sentence.is_blocked?.[i]}
          isLearning={sentence.is_learning?.[i]}
          isPreLearned={sentence.is_pre_learned?.[i]}
          isNonWord={sentence.is_non_word?.[i]}
          userId={user?.id}
          language={getLanguageForSentence(sentence, user)}
          sentenceId={sentence.sentence_id}
          sentenceDisplay={sentence.sentence_display}
          sentenceTranslation={sentence.sentence_translation}
          savedSentenceTarget={wrapTargetInSentence(text, startChars[i], endChars[i])}
          frequencyCommunity={sentence.frequency_community_dictionary?.[i]}
          /* The meanings for this sentence are on their way, so the pop-up
             waits with a wipe rather than claiming the word has none. */
          glossPending={glossPending.has(sentenceIdx)}
          isSelectedForWordNav={
            wordSelection?.sentence === sentenceIdx && wordSelection?.index === i
          }
          onOpenChange={(isOpen) => handleWordPopupToggle(sentenceIdx, i, isOpen)}
        />
      );
      lastEnd = endChars[i];
    }
    if (lastEnd < text.length) {
      segments.push(
        <span key="trailing">{text.substring(lastEnd)}</span>
      );
    }
    return segments;
  };

  return (
    <div className={embedded ? "space-y-3" : "space-y-4 max-w-4xl mx-auto"}>
      {/* Input Section — the page itself, no card around it (matches the Library) */}
      <section className={embedded ? "space-y-2" : "space-y-3"}>
        {!embedded && (
          <div className="flex items-center gap-2">
            <Zap className="h-5 w-5 text-primary" />
            <h2 className="text-2xl font-semibold leading-none tracking-tight">Quick Translate</h2>
          </div>
        )}
        {/* The two data hooks are for the Desktop Companion's compatibility
            path: when it meets a build of this site older than its own bridge,
            it fills this input and presses Parse directly. It prefers these
            attributes and falls back to matching on shape, so removing them
            does not break it today — it makes it guess. See
            `desktop/src/main/preload/site.js`. */}
        {/* The two controls stack to the RIGHT of the box rather than under
            it. Vertical room is the scarce thing on every surface this page
            renders on — a phone, and the OCR Reader's reader pane, where each
            row of chrome is a row of the sentence being read — and a button
            row costs 40px of it while the column beside the box costs none.
            The column is a fixed width so it does not re-flow when "Parse"
            becomes "Parsing...".

            The box's resting height is the column's own: two 40px buttons and
            the 8px between them, so its bottom edge lands on Clear's. That is
            a fixed height rather than a `rows` count because `rows` answers in
            lines of text and the thing it has to agree with is measured in
            buttons. It costs nothing in either direction — the row is already
            as tall as the column, so the embedded box simply stops being
            short of it, and the full-width one stops overhanging it by a line
            — and `resize-y` still drags it taller. */}
        {/* Not drawn in the OCR Reader: there the camera is the input, and
            every crop replaces the passage — see `embedded` above. */}
        {!embedded && (
        <div className="flex items-start gap-2">
          <Textarea
            data-quick-reader-input
            placeholder="Paste your text here..."
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            disabled={isParsing}
            className="resize-y flex-1 min-w-0 h-[88px] border-ui-border-soft"
          />
          <div className="flex w-28 shrink-0 flex-col gap-2">
            <Button
              data-quick-reader-parse
              variant="soft"
              className="w-full"
              onClick={handleParse}
              disabled={isParsing || !inputText.trim()}
            >
              {isParsing ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Parsing...
                </>
              ) : (
                <>
                  <Bot className="h-4 w-4" />
                  Parse
                </>
              )}
            </Button>
            <Button
              variant="soft"
              className="w-full"
              onClick={handleClear}
              disabled={isParsing && sentences.length === 0}
            >
              <Trash2 className="h-4 w-4" />
              Clear
            </Button>
          </div>
        </div>
        )}
        {parseProgress && (
          <p className={`text-sm ${parseProgress.startsWith("Error") ? "text-destructive" : "text-muted-foreground"}`}>
            {parseProgress}
          </p>
        )}
        {/* Why the meanings stopped arriving. The passage stays readable —
            the words, their lemmas and the reader's own vocabulary are all
            local — so this is a note rather than an error state. */}
        {glossError && !isParsing && (
          <p className="text-sm text-muted-foreground">
            Words and readings are painted locally. Sentence meanings have
            paused: {glossError}
          </p>
        )}
      </section>

      {/* Reader Section */}
      {sentences.length > 0 && (
        <div className="space-y-4 mb-28 pb-4">
          {sentences.map((sentence, index) => {
            const isSelected = index === selectedIndex;
            const showTranslation = translationVisibility[index];
            const opacity = isSelected ? "opacity-100" : "opacity-50";

            return (
              <div
                key={sentence.sentence_index}
                ref={(el) => { sentenceRefs.current[index] = el; }}
                className={`${opacity} transition-opacity duration-200 cursor-pointer`}
                onClick={() => setSelectedIndex(index)}
              >
                <div className="py-3 space-y-4">
                  <div className="text-[calc(1.25rem*var(--reader-text-scale,1))] md:text-[calc(1.5rem*var(--reader-text-scale,1))] lg:text-[calc(1.875rem*var(--reader-text-scale,1))] leading-relaxed">
                    {renderWordSegments(sentence, index)}
                  </div>

                  {showTranslation && (
                    <div className="text-[calc(1.125rem*var(--reader-text-scale,1))] md:text-[calc(1.25rem*var(--reader-text-scale,1))] text-muted-foreground leading-relaxed pt-2 border-t">
                      {/* The sentence translation arrives with the glosses —
                          one call fills both — so while that is in flight this
                          waits instead of showing an empty line under a
                          border. */}
                      {sentence.sentence_translation || (glossPending.has(index)
                        ? <span className="inline-block h-4 w-48 animate-pulse rounded bg-muted align-middle" />
                        : "")}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Bottom dock — the reader's own component, so the two pages share one
          set of controls in one place: prev/next sentence, listen, translate,
          and the word navigator as a second pill when it is enabled. The
          position is not in the dock; it sits above the text, as the reader's
          does under its title. */}
      {sentences.length > 0 && (
        <BottomNavigationBar
          isPlayingAudio={isPlayingAudio}
          isLoadingAudio={isLoadingAudio}
          currentAudio={currentAudio}
          onMoveUp={handleMoveUp}
          onMoveDown={handleMoveDown}
          onPlayPause={handlePlayPause}
          onToggleTranslation={() => handleToggleTranslation(selectedIndex)}
          wordByWord={wordByWord}
          hasWordSelection={selectedWordIndex !== null}
          onPrevWord={() => moveWord(-1)}
          onNextWord={() => moveWord(1)}
          onPlaySelectedWord={playSelectedWord}
        />
      )}
    </div>
  );
}
