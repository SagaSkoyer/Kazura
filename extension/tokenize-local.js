/* Kazura — local subtitle tokenization.
 *
 * A browser port of `python-server/tokenization.py`, plus a segmenter for the
 * three languages that file can only handle with a native library. It turns a
 * subtitle cue into a parse-shaped object *without a network request*, so a
 * whole primary track can be tokenized, made clickable and painted
 * known/unknown the moment the cues are in hand.
 *
 * What this replaces
 * ------------------
 * Both video surfaces used to parse a sliding window of cues around the
 * playhead through `/api/video/parse-cue` (Gemini behind a shared SQL cache),
 * which is where every underline, click target and dictionary lookup came
 * from. That is now the *second* stage: it runs when the user clicks a word,
 * and only for the cue they clicked. The first stage is this file, and it is
 * synchronous.
 *
 * The accuracy trade, stated plainly
 * ----------------------------------
 * `docs/tokenization-routing.md` is the routing table this mirrors, and the
 * rows do not all port equally well:
 *
 * - **Whitespace languages** (English, Spanish, French, German, Russian,
 *   Italian, Portuguese, Hindi) are an exact port of `_preserving_word_tokens`
 *   below, elision rule included. Same tokens the server would have returned.
 * - **Japanese and Mandarin** go through `Intl.Segmenter`, whose word
 *   granularity is ICU's dictionary-based segmentation. It is genuinely good
 *   and it is not MeCab: expect it to split some compounds the server
 *   would have kept whole.
 * - **Korean** is the weakest rung. ICU segments Korean on spaces (eojeol),
 *   so particles and endings stay attached to their stem — which is exactly
 *   what `kiwipiepy` exists to separate. A Korean cue is therefore tokenized
 *   about as well as a whitespace language until the user clicks a word.
 *
 * All of it is provisional by design. Clicking a word sends that one cue
 * through the real parser, and the server's tokens replace these.
 *
 * The one invariant
 * -----------------
 * Tokens must tile the input exactly — `tokens.join("") === text` — because
 * `surface_form_start_char` / `_end_char` are offsets into the text and every
 * surface slices by them. Every branch here is written to preserve gaps rather
 * than to drop them, the same way `_preserve_gaps` / `_preserve_surfaces` do on
 * the server. `tokenize()` asserts it and falls back rather than returning a
 * token array that would slice wrong.
 *
 * NFKC, and why the text is normalized first
 * ------------------------------------------
 * `sentences.sentence_display` is stored NFKC-normalized and its offsets are
 * computed against that form (see `_calculate_surface_form_positions` and the
 * trap in `docs/project-overview.md`). A normalization that changes length
 * (`ﬁ` → `fi`) would otherwise slide every later offset, so the local parse
 * normalizes up front too. That also means a local parse and the server parse
 * that later replaces it describe the *same* string, and a word's offsets stay
 * comparable across the upgrade.
 */
(() => {
  "use strict";

  if (window.KazuraLocalTokenize) return;

  // Mirrors WHITESPACE_LANGUAGES in python-server/tokenization.py. Keep the two
  // lists equal: a language in one and not the other is tokenized one way
  // locally and another way on the server, and the upgrade on word click would
  // visibly re-cut the line.
  const WHITESPACE_LANGUAGES = new Set([
    "English", "Spanish", "French", "German", "Russian", "Italian",
    "Portuguese", "Hindi",
  ]);

  // The languages with no word spaces. Japanese and Korean route to a real
  // analyzer here (kuromoji, Kiwi) with ICU only as a pre-load placeholder that
  // is never painted; Mandarin's ICU-plus-table cut IS its canonical route, and
  // `tokenization.py` follows it server-side with the table half of the same
  // algorithm. See the accuracy note in the file header.
  const SEGMENTER_LOCALES = {
    Japanese: "ja",
    Mandarin: "zh",
    Korean: "ko",
  };

  // Languages where the lemma index may SPLIT a token ICU produced, as well as
  // merge across ones it produced. Mandarin and Korean only — see step 3 of
  // `segmentTokensWithLemmas` for the measurement behind the exclusion.
  const SPLIT_LANGUAGES = new Set(["Mandarin", "Korean"]);

  /* Port of `_preserving_word_tokens`.
   *
   * Python: `\s+|X+(?:[-’']X+)*|[^\p{L}\p{N}\p{M}_\s]` where X is the word-char
   * class `[\p{L}\p{N}\p{M}_]`.
   *
   * The character classes are spelled out rather than abbreviated because the
   * two languages disagree about the shorthands. JS's `\w` is ASCII-only
   * regardless of flags, so it cannot stand in for Python's Unicode `\w`; and
   * `\p{M}` (combining marks) is in the class deliberately — without it a
   * Devanagari word comes apart at every vowel sign. Python's `\s` is wider
   * than JS's, so it is spelled as `\p{White_Space}`.
   *
   * The alternation order matters and is preserved: whitespace runs first,
   * then word runs (which may carry internal hyphens and apostrophes, so
   * "well-known" and "don't" stay one token), then any single remaining
   * character, which is punctuation or a symbol.
   */
  const WORD_CHAR = "[\\p{L}\\p{N}\\p{M}_]";
  const WORD_TOKEN_RE = new RegExp(
    `\\p{White_Space}+|${WORD_CHAR}+(?:[-’']${WORD_CHAR}+)*|[^\\p{L}\\p{N}\\p{M}_\\p{White_Space}]`,
    "gu",
  );

  // Port of the French elision rule: `l'`, `d'`, `j'` … split off the word they
  // are attached to, so "l'homme" is two tokens. `aujourd'hui` is one word that
  // happens to match the shape, and is excluded by name exactly as on the
  // server.
  const FRENCH_ELISION_RE = new RegExp(`^([ldnjscmtLDNJSCMT])([’'])(${WORD_CHAR}.*)$`, "u");
  const FRENCH_ELISION_EXCEPTIONS = new Set(["aujourd'hui", "aujourd’hui"]);

  function preservingWordTokens(text, french) {
    const tokens = text.match(WORD_TOKEN_RE) || [];
    if (!french) return tokens;
    const out = [];
    for (const token of tokens) {
      const m = FRENCH_ELISION_RE.exec(token);
      if (m && !FRENCH_ELISION_EXCEPTIONS.has(token.toLowerCase())) {
        // group 1 + the apostrophe that followed it, then the rest — the two
        // pieces still concatenate to the original token.
        out.push(m[1] + m[2], m[3]);
      } else {
        out.push(token);
      }
    }
    return out;
  }

  // One Intl.Segmenter per locale. Constructing one is not free and a track is
  // hundreds of cues, so they are built once and reused.
  const segmenters = new Map();

  function segmenterFor(locale) {
    if (segmenters.has(locale)) return segmenters.get(locale);
    let seg = null;
    try {
      if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
        seg = new Intl.Segmenter(locale, { granularity: "word" });
      }
    } catch (_) {
      // An unsupported locale throws rather than falling back to a default.
      seg = null;
    }
    segmenters.set(locale, seg);
    return seg;
  }

  /* Segment with ICU. `Intl.Segmenter` yields contiguous segments covering the
   * whole input, so the tile invariant holds by construction — including for
   * the whitespace and punctuation between words, which come back as segments
   * of their own with `isWordLike` false. We keep them: the surfaces need every
   * character to be accounted for, and `is_non_word` is what marks them inert.
   */
  function segmentTokens(text, locale) {
    const seg = segmenterFor(locale);
    if (!seg) return null;
    const tokens = [];
    for (const part of seg.segment(text)) {
      if (part.segment) tokens.push(part.segment);
    }
    return tokens.length ? tokens : null;
  }

  /* Segment a language with no word spaces, using the lemma index to correct
   * ICU in both directions.
   *
   * ICU gets two kinds of thing wrong, and they need opposite corrections:
   *
   *   over-split   食べました -> 食 / べ / ま / した   (Japanese inflection)
   *   over-joined  去了 -> one token, 上了 -> one token (Chinese aspect particle)
   *
   * An earlier version only handled the first, by taking any table span longer
   * than one character. That is merge-only: it can join what ICU split and can
   * never split what ICU joined, which is precisely the common Chinese error.
   *
   * So each position resolves in three steps:
   *
   *   1. A table span LONGER than ICU's token here wins — that is the merge
   *      case (北京 + 大学 -> 北京大学, 食 + べ + ま + した -> 食べました).
   *   2. Otherwise, if ICU's own token is in the table, ICU was right. Keep it.
   *      Longest-match wins, so 今天 stays 今天 even though 今 may be a word.
   *   3. Otherwise ICU produced something the table does not know. For the
   *      languages where ICU's characteristic error is over-joining, try to
   *      TILE it with table entries: 去了 -> 去 + 了, because both halves are
   *      words and 去了 is not.
   *
   * Step 3 is deliberately NOT enabled for Japanese, and the reason is a
   * measured failure rather than caution. Complete tiling is not the safeguard
   * it looks like: given a table holding 日, 本 and 語 but not 日本語 — an
   * ordinary gap in an incomplete table — it tiles ICU's correct 日本語 into
   * 日 / 本 / 語 and makes segmentation worse than no table at all. Japanese
   * compounds are dense enough that this is the common case, and ICU's error
   * there runs the other way anyway (over-splitting 食べました), which step 1
   * already fixes.
   *
   * Mandarin and Korean are the reverse: ICU over-joins (the aspect particle in
   * 去了, the whole eojeol in 한국어를), single-character words are ordinary
   * rather than suspicious, and splitting is the correction they need.
   *
   * The table is the authority, not the user's vocabulary: how a line is cut
   * should not depend on what someone happens to know. The vocabulary is a
   * second chance only, for a word the user has marked that the table lacks.
   *
   * Tiling of the LINE is preserved by construction: every branch advances the
   * cursor by exactly the length of what it pushed.
   */
  function segmentTokensWithLemmas(text, locale, language) {
    const icu = segmentTokens(text, locale);
    if (!icu) return null;

    const index = window.KazuraLemmaIndex;
    if (!index || typeof index.resolveSpan !== "function") return icu;

    const store = window.KazuraWordStates;
    const hasTable = !!index.hasTable?.(language);
    // See step 3 above: splitting an ICU token is only safe where ICU's error
    // is over-joining. Japanese is excluded by measurement, not by caution.
    const maySplit = SPLIT_LANGUAGES.has(language);
    const knowsWord = typeof store?.isKnownLemma === "function";
    if (!hasTable && !knowsWord) return icu;

    // "Is this span a word?" — the table first, the user's own vocabulary as a
    // fallback for a word they have marked that the table is missing.
    const isWord = (span) => {
      if (hasTable && index.isKnownSurface(span, language)) return true;
      return knowsWord ? !!index.resolve(span, language, store.isKnownLemma) : false;
    };

    // The longest table word starting at `from`, or 0 when there is none.
    const longestAt = (from, cap) => {
      const limit = Math.min(text.length, from + (cap || 12));
      for (let end = limit; end > from; end--) {
        if (isWord(text.slice(from, end))) return end - from;
      }
      return 0;
    };

    /* Split one ICU token into table words, or null if it cannot be covered
     * completely. Greedy longest-first, which is the standard maximum-matching
     * scan and is enough here: the input is one short token, not a sentence. */
    const tile = (from, length) => {
      const pieces = [];
      let at = from;
      const stop = from + length;
      while (at < stop) {
        const size = longestAt(at, stop - at);
        if (!size) return null;            // a gap the table cannot cover
        pieces.push(text.slice(at, at + size));
        at += size;
      }
      return pieces.length > 1 ? pieces : null;
    };

    // ICU's tokens by start offset, so a position the scan walks past can still
    // find the token ICU would have produced there.
    const icuAt = new Map();
    let cursor = 0;
    for (const token of icu) {
      icuAt.set(cursor, token);
      cursor += token.length;
    }

    const tokens = [];
    let i = 0;
    while (i < text.length) {
      const icuToken = icuAt.get(i);
      const icuLen = icuToken ? icuToken.length : 1;

      // 1. A longer table word than ICU found here.
      const best = longestAt(i);
      if (best > icuLen) {
        tokens.push(text.slice(i, i + best));
        i += best;
        continue;
      }

      if (!icuToken) {
        // The scan is mid-way through an ICU token; take one character and
        // re-sync at the next boundary.
        tokens.push(text[i]);
        i += 1;
        continue;
      }

      // 2. ICU agreed with the table, or the token is whitespace/punctuation
      //    the table has no opinion on.
      if (best === icuLen) {
        tokens.push(icuToken);
        i += icuLen;
        continue;
      }

      // 3. ICU produced something the table does not know. Split it only if the
      //    table can account for all of it.
      const pieces = (maySplit && icuLen > 1) ? tile(i, icuLen) : null;
      if (pieces) {
        for (const piece of pieces) tokens.push(piece);
      } else {
        tokens.push(icuToken);
      }
      i += icuLen;
    }
    return tokens.length ? tokens : icu;
  }

  /* The last-resort route, for a language in neither table and for a browser
   * without `Intl.Segmenter`.
   *
   * It splits on whitespace and punctuation but leaves runs of unspaced script
   * whole, which is deliberately conservative: for an unknown language, one
   * over-long token that the user can still click is a better answer than a
   * per-character split that would underline every character separately and
   * look broken.
   */
  function fallbackTokens(text) {
    return preservingWordTokens(text, false);
  }

  /* Tokenize one line. Returns an array of surface strings that concatenate
   * back to `text`, or null if there is nothing to tokenize.
   *
   * The tile check at the end is not paranoia about the regexes — it is about
   * `Intl.Segmenter`, whose output we do not control and which is the one route
   * here that could in principle drop or alter a character on some future ICU.
   * A token array that does not tile would slice every word wrong on every
   * surface, so a failure falls back rather than being painted.
   */
  function tokenize(text, language) {
    if (typeof text !== "string" || !text) return null;

    let tokens = null;
    if (WHITESPACE_LANGUAGES.has(language)) {
      tokens = preservingWordTokens(text, language === "French");
    } else if (SEGMENTER_LOCALES[language]) {
      tokens = segmentTokensWithLemmas(text, SEGMENTER_LOCALES[language], language);
    }
    if (!tokens || !tokens.length) tokens = fallbackTokens(text);
    if (!tokens.length) return null;

    if (tokens.join("") !== text) {
      const retry = fallbackTokens(text);
      if (retry.join("") === text) return retry;
      return null;
    }
    return tokens;
  }

  /* Whether a token is punctuation/symbol/whitespace rather than a word.
   *
   * Port of `python-server/word_filter.py`, and it has to give the same answer:
   * a token is a non-word when none of its forms carries a letter or a number,
   * tested after NFKC. `\p{L}`/`\p{N}` are the same properties the `regex`
   * module matches there; JS's `\w` is not a substitute for the same reason it
   * was not in Python.
   *
   * This is the one place a client re-derives the rule instead of reading
   * `is_non_word[]` off a parse — there is no parse yet. The server stays the
   * authority: the moment the real parse lands, its array replaces this one.
   */
  const HAS_WORD_CHAR = /[\p{L}\p{N}]/u;

  function isNonWord(...forms) {
    for (const form of forms) {
      if (typeof form === "string" && form && HAS_WORD_CHAR.test(form.normalize("NFKC"))) return false;
    }
    return true;
  }

  /* Build a parse-shaped object for one cue, with no network request.
   *
   * The shape is deliberately the same one `/api/video/parse-cue` returns, so
   * every consumer — `renderWordSegments`, `KazuraWordStates.apply`,
   * `KazuraWordPopup.open`, the mining card builder — reads it unchanged.
   * The fields that only the server can fill are present and empty rather than
   * absent, so a consumer never has to test for two shapes:
   *
   *   `word_readings`, `word_translation`  empty strings; the LLM writes these
   *   `sentence_translation`               empty; whole-cue translation is a
   *                                        different endpoint entirely
   *   `sentence_id`                        null — nothing is in the database yet,
   *                                        which is the point
   *   `base_forms`                         the surface form, provisionally. The
   *                                        real lemma needs the annotation call.
   *
   * There is no id column: `user_words` holds base forms, so the lemma IS the
   * identity and `base_forms` above is all the painter needs.
   * `KazuraWordStates.apply()` resolves an inflection through the lemma
   * index and writes the winner back into that array.
   *
   * `local_tokenized: true` is the flag every consumer keys off to know this is
   * stage one — it is what makes the word pop-up show its loading wipes, and
   * what tells `apply()` to resolve ids by form rather than trusting an array
   * that does not exist yet.
   */
  /* Numbered pinyin -> pinyin with tone marks.
   *
   * The Chinese lemma table stores CC-CEDICT's notation — `学习` is
   * `"xue2 xi2"` — and `READING_LANGUAGES` in `gemini_client.py` asks the model
   * for "Hanyu Pinyin with tone marks" precisely because an unqualified ask
   * drifts between marks, numbers and toneless (see the reading section of
   * CLAUDE.md). So a free reading taken from the table has to be converted
   * here, or the Quick Reader would paint `xue2 xi2` until a gloss landed and
   * `xuéxí` afterwards: one word, two notations, on one surface.
   *
   * The placement rule is the standard one — the mark goes on `a` or `e` where
   * there is one, on the `o` of `ou`, and otherwise on the last vowel, which is
   * what puts it on the second letter of `iu` and `ui`. Tone 5 (and 0) is
   * neutral and takes no mark. Syllables of one word join without a space, as
   * Hanyu Pinyin orthography does, with an apostrophe where the next syllable
   * opens on a vowel and would otherwise re-read (`Xi1 an1` -> `Xī'ān`).
   * Anything that does not parse as a syllable is passed through untouched.
   */
  const TONE_MARKS = {
    a: ["ā", "á", "ǎ", "à"],
    e: ["ē", "é", "ě", "è"],
    i: ["ī", "í", "ǐ", "ì"],
    o: ["ō", "ó", "ǒ", "ò"],
    u: ["ū", "ú", "ǔ", "ù"],
    "ü": ["ǖ", "ǘ", "ǚ", "ǜ"],
  };

  function markSyllable(syllable) {
    const match = /^([A-Za-zü:]+?)([0-5])$/.exec(syllable);
    if (!match) return syllable;
    // CC-CEDICT writes ü as "u:" and, in places, as "v".
    const body = match[1].replace(/u:/g, "ü").replace(/v/g, "ü").replace(/V/g, "Ü");
    const tone = Number(match[2]);
    if (!tone || tone === 5) return body;

    const lower = body.toLowerCase();
    let at = lower.indexOf("a");
    if (at < 0) at = lower.indexOf("e");
    if (at < 0) at = lower.indexOf("ou");
    if (at < 0) {
      for (let i = lower.length - 1; i >= 0; i--) {
        if ("aeiouü".includes(lower[i])) { at = i; break; }
      }
    }
    // No vowel to carry the mark — `n2`, `m2`, `ng4`, the syllabic
    // interjections. Untouched rather than stripped: dropping the digit would
    // turn 嗯 into a reading that claims a tone it does not have.
    if (at < 0) return syllable;
    const vowel = TONE_MARKS[lower[at]];
    if (!vowel) return syllable;
    const marked = vowel[tone - 1];
    return body.slice(0, at)
      + (body[at] === body[at].toUpperCase() ? marked.toUpperCase() : marked)
      + body.slice(at + 1);
  }

  function pinyinWithToneMarks(numbered) {
    if (typeof numbered !== "string" || !numbered) return "";
    const raw = numbered.trim().split(/\s+/).filter(Boolean);
    return raw.reduce((out, syllable, i) => {
      const marked = markSyllable(syllable);
      if (!i) return marked;
      /* The apostrophe only exists to stop two syllables reading as one, and
       * the test has to be made on the UNMARKED syllable: `an1` becomes `ān`,
       * whose first character is no longer in `[aeo]`, so testing the marked
       * form silently never fires and `Xi1 an1` joins into `Xīān`. */
      return out + (/^[aeoAEO]/.test(syllable) ? "'" : "") + marked;
    }, "");
  }

  /* The reading to paint above a token before anything has been glossed.
   *
   * Only Japanese and Mandarin have readings anywhere in Kazura —
   * `READING_LANGUAGES`, which is three files that move together — and they get
   * theirs from different places, both free:
   *
   *   Japanese  the analyzer's own kana (kuromoji reads IPADIC's 読み), already
   *             folded to hiragana for a kanji-bearing surface by
   *             `kanaReading` in analyzer-worker.js
   *   Mandarin  the lemma table's pinyin slot, converted above
   *
   * Both are the DICTIONARY-form answer, which is the honest limit of a free
   * reading: a heteronym is read in the one way the table lists, and an
   * inflection whose reading shifts is read as the analyzer found it. A gloss
   * press replaces the whole array with the model's in-context reading, which
   * is the upgrade the Quick Reader's auto-gloss is for.
   */
  function localReading(token, entry, language) {
    if (language === "Japanese") return (entry && entry.reading) || "";
    if (language !== "Mandarin") return "";
    const index = window.KazuraLemmaIndex;
    if (!index || !index.hasTable(language)) return "";
    const analyses = index.lookup(token, language) || [];
    return analyses.length ? pinyinWithToneMarks(analyses[0].pronunciation) : "";
  }

  function parse(text, language, options) {
    const raw = typeof text === "string" ? text : "";
    // Readings are opt-in because they are not free of CONSEQUENCE, only of
    // network: the video surfaces deliberately paint none until a cue is
    // glossed, and switching that on for them is a change to what a cue looks
    // like rather than to how fast it gets there. The Quick Reader asks; the
    // two video surfaces do not.
    const wantReadings = !!(options && options.readings);
    // NFKC first, for the offset reason in the file header. Everything below
    // indexes into `display`, never into `raw`.
    const display = raw.normalize("NFKC");

    /* Japanese and Korean come from a real morphological analyzer when one has
     * been loaded for the track. Neither can be served by ICU plus a lemma
     * table: ICU shatters 食べました into 食/べ/ま/した, four fragments none of
     * which is a word, and leaves 한국어를 glued so it never matches 한국어.
     *
     * `analyzed()` is a cache read, not a request — the whole track is analyzed
     * once when it is adopted, because this function runs per cue while
     * painting and cannot await. A cue the analyzer has not seen (a late
     * caption, a track that failed to load) falls through to ICU below, which
     * is degraded but never broken.
     */
    const analysis = window.KazuraAnalyzer
      ? window.KazuraAnalyzer.analyzed(language, display)
      : null;
    const tokens = analysis
      ? analysis.map((entry) => entry.surface)
      : tokenize(display, language);
    if (!tokens) return null;
    // The analyzer promises the same tiling the tokenizer does, but the offsets
    // below index into `display` on every surface — so a broken promise would
    // put a word pop-up on the wrong characters rather than fail loudly.
    const lemmas = analysis && tokens.join("") === display
      ? analysis.map((entry) => entry.lemma)
      : null;

    const surfaceForms = [];
    const baseForms = [];
    const startChars = [];
    const endChars = [];
    const nonWords = [];
    const readings = [];

    let cursor = 0;
    for (const [index, token] of tokens.entries()) {
      const start = cursor;
      cursor += token.length;
      surfaceForms.push(token);
      /* The lemma, from the best source that has one.
       *
       * The analyzer, where it ran: 食べ -> 食べる, 공부했 -> 공부하다. Otherwise
       * the surface form stands in until the annotation call supplies the real
       * one — for an uninflected token (most of Mandarin, and a great deal of
       * everything else) they are the same string, which is why matching the
       * user's vocabulary by form works as well as it does. Where they differ
       * and nothing resolved them, the word paints as unknown and clicking it
       * settles the question.
       *
       * `lemma-index.js` still gets its pass afterwards: `word-states.js`
       * resolves through the table for the languages that have one, and writes
       * the result back into this same array.
       */
      baseForms.push(lemmas ? lemmas[index] || token : token);
      startChars.push(start);
      endChars.push(cursor);
      const nonWord = isNonWord(token);
      nonWords.push(nonWord);
      // Never on punctuation: a reading over 。 is noise, and `is_non_word` is
      // the one rule that decides what counts as a word on every surface.
      readings.push(
        wantReadings && !nonWord
          ? localReading(token, analysis ? analysis[index] : null, language)
          : "",
      );
    }

    const n = surfaceForms.length;
    return {
      sentence_display: display,
      sentence_translation: "",
      sentence_language: language,
      sentence_id: null,
      surface_forms: surfaceForms,
      base_forms: baseForms,
      word_translation: new Array(n).fill(""),
      word_readings: readings,
      surface_form_start_char: startChars,
      surface_form_end_char: endChars,
      is_non_word: nonWords,
      // Everything is unknown until the word-state store says otherwise. A
      // non-word is never underlined, matching `word_state_arrays`.
      should_underline: nonWords.map((nonWord) => !nonWord),
      is_known: new Array(n).fill(false),
      is_blocked: new Array(n).fill(false),
      is_learning: new Array(n).fill(false),
      is_pre_learned: new Array(n).fill(false),
      gender: new Array(n).fill(null),
      frequency_community_dictionary: new Array(n).fill(null),
      parsed: false,
      local_tokenized: true,
    };
  }

  // Whether this language has a real local route, as opposed to falling through
  // to `fallbackTokens`. Hosts use it only for messaging; `parse()` always
  // returns something for a non-empty line.
  function supports(language) {
    return WHITESPACE_LANGUAGES.has(language)
      || (!!SEGMENTER_LOCALES[language] && !!segmenterFor(SEGMENTER_LOCALES[language]));
  }

  /* Which token in `to` is the token at `index` in `from`.
   *
   * A local parse and the server parse that replaces it do not agree on token
   * boundaries — that is the whole point of the upgrade. ICU may cut
   * 「日本語を」 into 日本語 / を where the server's tokenizer cuts 日本 / 語 / を,
   * so the word the user clicked can be at a different index, or gone.
   * Carrying the old index across would silently show them a different word's
   * reading and gloss.
   *
   * Character offsets are the stable thing between the two: both index into the
   * same NFKC-normalized sentence (see the header), so the token in `to` that
   * covers the clicked token's start is the same piece of text. Where the new
   * tokenization splits the old token, that resolves to the first piece, which
   * is the one under the pointer.
   *
   * Returns -1 when nothing covers it, which a caller must treat as "the panel
   * can no longer be upgraded" rather than as index 0.
   */
  function remapIndex(from, index, to) {
    if (!from || !to || !(index >= 0)) return -1;
    const start = from.surface_form_start_char?.[index];
    if (start == null) return -1;
    const starts = to.surface_form_start_char, ends = to.surface_form_end_char;
    if (!Array.isArray(starts) || !Array.isArray(ends)) return -1;
    for (let i = 0; i < starts.length; i++) {
      if (start >= starts[i] && start < ends[i]) return i;
    }
    // The offset can sit past the end of the new token array if the server
    // trimmed the text. Fall back to the last token that begins before it.
    for (let i = starts.length - 1; i >= 0; i--) {
      if (starts[i] <= start) return i;
    }
    return -1;
  }

  /* Whether this language's segmentation depends on the lemma index, and so
   * should not be cached before that index has loaded.
   *
   * Only the segmented languages: for them `segmentTokensWithLemmas` chooses
   * token boundaries from the index, so tokenizing early produces a measurably
   * worse cut (食 / べ / ま / した instead of 食べました) that would then be cached
   * for the life of the track. The whitespace languages are unaffected — their
   * tokens are a pure function of the text.
   */
  function needsLemmaIndex(language) {
    return !!SEGMENTER_LOCALES[language];
  }

  /* Every string this track will ever look up in the lemma table.
   *
   * The point of this is that a surface never has to hold the whole table. The
   * store (the offscreen document — see `lemma-index.js`) keeps the millions of
   * entries and answers with the handful a track actually touches, so the page
   * builds a Map of thousands instead of one of five million.
   *
   * That only works because the probe set is knowable in advance, and it is,
   * differently for each route:
   *
   * - **Whitespace languages** probe token surfaces and nothing else. The
   *   tokens are a pure function of the text (`preservingWordTokens` never
   *   consults the table), so they can be computed here, before the table
   *   exists. That is the case that matters — the big tables are all on this
   *   route, and a film's distinct tokens number in the thousands.
   *
   * - **Segmented languages** probe substrings, because for them the table
   *   CHOOSES the boundaries (`segmentTokensWithLemmas` walks longest-first
   *   over spans). The probe set is therefore every substring up to the longest
   *   key in the table, which is far larger than the answer and pointless to
   *   send. Those go over as raw lines and the store scans them itself, where
   *   the table already is.
   *
   * Lines are NFKC-normalized first because `parse()` indexes into the
   * normalized string and every lookup downstream is keyed off that, not off
   * the raw cue.
   *
   * Returns null when there is nothing to ask about.
   */
  function lemmaProbeRequest(lines, language) {
    const texts = [];
    for (const line of Array.isArray(lines) ? lines : []) {
      if (typeof line === "string" && line) texts.push(line.normalize("NFKC"));
    }
    if (!texts.length) return null;

    if (SEGMENTER_LOCALES[language]) {
      return { scanLines: Array.from(new Set(texts)) };
    }
    if (!WHITESPACE_LANGUAGES.has(language)) return null;

    const probes = new Set();
    const add = (token) => { if (token && token.trim()) probes.add(token); };
    for (const text of new Set(texts)) {
      for (const token of preservingWordTokens(text, false) || []) add(token);
      // French tokenizes elisions differently (`l'eau` -> `l'` + `eau`), and
      // `tokenize()` can still fall back to the non-French cut when ICU's
      // output fails the tile check. Both cuts are cheap; send both rather than
      // leave the fallback's tokens unlemmatized.
      if (language === "French") {
        for (const token of preservingWordTokens(text, true) || []) add(token);
      }
    }
    return probes.size ? { probes: Array.from(probes) } : null;
  }

  window.KazuraLocalTokenize = {
    tokenize, parse, isNonWord, supports, remapIndex, needsLemmaIndex,
    lemmaProbeRequest,
  };
})();
