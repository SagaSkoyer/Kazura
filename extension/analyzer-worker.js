/* Japanese and Korean morphological analysis, off the main thread.
 *
 * These two languages are the ones `tokenize-local.js` cannot serve on its own.
 * `Intl.Segmenter` shatters Japanese — 食べました comes back as 食/べ/ま/した, four
 * fragments none of which is a word — and leaves Korean glued at the eojeol, so
 * 한국어를 never matches 한국어 in the user's vocabulary. Neither failure is
 * fixable with a lemma table: both languages stack endings productively, so the
 * surface-form space is unbounded (see `docs/lemma-index-format.md`).
 *
 * The engines here are the same ones the server runs, deliberately:
 *
 *   Korean    kiwi-nlp        = Kiwi, the C++ engine `kiwipiepy` wraps, as wasm
 *   Japanese  kuromoji + IPADIC (MeCab-compatible Viterbi)
 *
 * Korean is pinned to 0.21.0 on both sides. 0.22 replaced the compact `sj.knlm`
 * language model with a 72 MB neural `cong.mdl` that cannot be omitted, taking
 * the model set from 41 MB to 104 MB for output that matched on every line
 * tested. `python-server/requirements.txt` pins `kiwipiepy` to match; the two
 * move together or the analyses drift apart.
 *
 * Where this runs, and why it is not in the page
 * ---------------------------------------------
 * The offscreen document owns this worker, for the same reason it owns
 * `dictionary-worker.js`: a content script cannot hold a wasm module across
 * navigations, and MV3 forbids compiling wasm in the service worker. Hosts talk
 * to it through `analyzer.js` -> background -> offscreen, and send a whole
 * subtitle track in one message rather than a cue at a time — a track is
 * hundreds of cues and the round trip, not the analysis, is the cost.
 *
 * The contract with the tokenizer
 * -------------------------------
 * `analyze()` returns spans that TILE the input exactly: every character of the
 * line is accounted for, including the whitespace and punctuation the engines
 * skip. `tokenize-local.js` indexes into the NFKC-normalized string with
 * `surface_form_start_char`/`_end_char` on every surface, so a gap would put a
 * word pop-up on the wrong characters. Both engines give (position, length),
 * which is what makes the gap-filling below exact rather than a `indexOf` guess.
 */

// kuromoji is a UMD bundle: with no `module`/`exports`/`define` in scope it
// falls through to its global branch and assigns `self.kuromoji`. A module
// worker is exactly that scope, so this side-effect import is the whole load.
// It contains no eval and no `new Function`, which is why Japanese can live
// here while Korean has to live in the sandbox — see kiwi-sandbox.js.
import "./vendor/kuromoji/kuromoji.js";
import { ANALYZER_FILES, analyzerAssetFetch } from "./analyzer-assets.js";

// The Kiwi model file list used to be declared here, so that the sandbox, the
// worker and the staging script could not disagree about it. It now lives in
// `analyzer-assets.js` for the same reason and one more caller: the warm-up
// download in background.js needs it before any engine exists. Still re-exported
// below, and still the list `offscreen.js` asks for over `kiwiModelFiles`.
const KIWI_MODEL_FILES = ANALYZER_FILES.Korean;

// Kiwi tags whose morpheme is a verb/adjective STEM: Kiwi returns 먹 for 먹었어요,
// and the dictionary form is the stem plus 다. Everything else is its own lemma.
const KIWI_STEM_TAGS = new Set(["VV", "VA", "VX", "VCP", "VCN", "XSV", "XSA"]);

// Kiwi tags that are not vocabulary: punctuation, symbols, and foreign spans.
// They still occupy characters, so they are emitted as tokens and marked.
const KIWI_SKIP_TAGS = new Set(["SF", "SP", "SS", "SE", "SO", "SW", "SB"]);

// Tags whose morpheme IS the vocabulary item when no stem is present.
const KIWI_CONTENT_TAGS = new Set([
  "NNG", "NNP", "NNB", "NR", "NP", "MAG", "MAJ", "MM", "IC", "XR", "SL", "SH", "SN",
]);

const KIWI_NOUN_TAGS = new Set(["NNG", "NNP", "NNB", "NR", "XR"]);

// 하/되/시키 etc. — the suffixes that turn a noun into a verb or adjective.
const KIWI_VERBALIZER_TAGS = new Set(["XSV", "XSA"]);

let jaTokenizer = null;
let koKiwi = null;

/* Fill the gaps between engine spans so the result tiles the input.
 *
 * Both engines drop whitespace and can drop characters they do not model. The
 * painted line must still account for every character, so anything between the
 * end of one span and the start of the next is emitted as its own token with
 * `lemma === surface`.
 */
function tile(text, spans) {
  const out = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      const gap = text.slice(cursor, span.start);
      out.push({ surface: gap, lemma: gap, tag: "" });
    }
    // A span that overlaps what we already emitted would break the tiling; the
    // engines do not produce these, but a malformed one must not corrupt offsets.
    if (span.start < cursor) continue;
    out.push(span);
    cursor = span.start + span.surface.length;
  }
  if (cursor < text.length) {
    const rest = text.slice(cursor);
    out.push({ surface: rest, lemma: rest, tag: "" });
  }
  return out;
}

/* Kiwi's `str` is the MORPHEME, not the substring it came from.
 *
 * 했 analyses as 하 + 었, and with `integrateAllomorph` on, 았 normalizes to 었 —
 * so `str` is often a string that never appears in the line. Rebuilding a
 * surface from `str` therefore cannot tile. `position`/`length` are the span in
 * the input, and slicing those is what gives back the characters the user is
 * actually looking at.
 *
 * Several morphemes can also share one span: 했 is 하 (XSV) and 었 (EP) over the
 * same character. One painted token cannot be two morphemes, so a group is
 * merged and takes its lemma from the first content-bearing member — a learner
 * clicking 했 wants 하다, not the tense marker.
 */
function koreanLemma(morphs, surface) {
  for (const m of morphs) {
    if (KIWI_STEM_TAGS.has(m.tag)) {
      return m.str.endsWith("다") ? m.str : `${m.str}다`;
    }
    if (KIWI_CONTENT_TAGS.has(m.tag)) return m.str;
  }
  return surface;
}

function analyzeKorean(text) {
  const morphs = koKiwi.tokenize(text)
    .map((t) => ({ str: t.str, tag: t.tag, start: t.position, end: t.position + t.length }))
    .filter((m) => m.end > m.start)
    .sort((a, b) => a.start - b.start || b.end - a.end);

  const groups = [];
  for (const m of morphs) {
    const last = groups[groups.length - 1];
    // Overlapping spans are one painted token. So is a noun immediately followed
    // by 하/되 (XSV/XSA): 공부했어요 is 공부 + 하 + 었 + 어요, but the vocabulary
    // item a learner mines is 공부하다, and splitting it would mean they never
    // see the verb at all.
    const merges = last && (
      m.start < last.end
      || (m.start === last.end
          && KIWI_VERBALIZER_TAGS.has(m.tag)
          && last.morphs.some((x) => KIWI_NOUN_TAGS.has(x.tag)))
    );
    if (merges) {
      last.end = Math.max(last.end, m.end);
      last.morphs.push(m);
    } else {
      groups.push({ start: m.start, end: m.end, morphs: [m] });
    }
  }

  return tile(text, groups.map((g) => {
    const surface = text.slice(g.start, g.end);
    const noun = g.morphs.find((m) => KIWI_NOUN_TAGS.has(m.tag));
    const verbalizer = g.morphs.find((m) => KIWI_VERBALIZER_TAGS.has(m.tag));
    const lemma = noun && verbalizer
      ? `${noun.str}${verbalizer.str.endsWith("다") ? verbalizer.str : verbalizer.str + "다"}`
      : koreanLemma(g.morphs, surface);
    return { surface, lemma, tag: g.morphs[0].tag, start: g.start };
  }));
}

/* The kana reading of a Japanese token, or "" when it would say nothing.
 *
 * IPADIC stores readings in katakana for every word, so タベマシタ is what
 * kuromoji hands back for 食べました. Two rules turn that into the thing the
 * Quick Reader paints above the word, and both exist to agree with what a
 * later gloss call overwrites it with (`READING_LANGUAGES` in
 * `gemini_client.py` asks for "kana, never rōmaji", hiragana for kanji and
 * katakana left alone — see the reading section of CLAUDE.md):
 *
 *   - A surface with no kanji in it gets no reading at all. コーヒー and され
 *     are already spelled in kana, and a reading that repeats the surface
 *     verbatim is the noise the Latin-script languages had theirs removed for.
 *     It is also what keeps コーヒー off こーひー.
 *   - Anything with kanji gets the katakana folded to hiragana, which is the
 *     script furigana is written in.
 *
 * Only Japanese and Mandarin have readings anywhere in Kazura; Korean is
 * deliberately not in that set, so `analyzeKorean` sets none.
 */
const HAS_KANJI = /\p{Script=Han}/u;

function kanaReading(surface, reading) {
  if (!reading || reading === "*") return "";
  if (!HAS_KANJI.test(surface)) return "";
  // Katakana and hiragana are 0x60 apart for the whole syllabary. The long
  // vowel mark ー, the small kana and the iteration marks sit outside that
  // range and are left as they are, which is correct for all of them.
  return reading.replace(/[\u30A1-\u30F6]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0x60));
}

function analyzeJapanese(text) {
  const spans = jaTokenizer.tokenize(text).map((t) => ({
    surface: t.surface_form,
    // IPADIC's 原形. kuromoji writes "*" when it has none — an unknown word,
    // where the surface is the best lemma available.
    lemma: t.basic_form && t.basic_form !== "*" ? t.basic_form : t.surface_form,
    tag: t.pos || "",
    // kuromoji's word_position is 1-based over the input string.
    start: t.word_position - 1,
    // Free furigana for the Quick Reader. The video surfaces do not ask for it
    // (`parse()` only fills `word_readings` when its caller opts in), so this
    // rides along unused there rather than changing what a cue paints.
    reading: kanaReading(t.surface_form, t.reading),
  }));
  return tile(text, spans);
}

function analyze(language, lines) {
  const run = language === "Korean" ? analyzeKorean
    : language === "Japanese" ? analyzeJapanese
    : null;
  if (!run) return null;
  return lines.map((line) => {
    // One bad line must not fail a whole track: a cue that throws degrades to a
    // single token rather than taking the other three hundred with it.
    try {
      return run(line);
    } catch (_) {
      return [{ surface: line, lemma: line, tag: "" }];
    }
  });
}

/* Korean arrives already analysed.
 *
 * The sandbox holds the Kiwi instance, so it sends back raw morphemes and the
 * grouping/lemma rules above run here — one implementation, whichever side the
 * engine happens to live on.
 */
function adoptKoreanMorphemes(lines, results) {
  return lines.map((line, i) => {
    const morphs = results[i];
    if (!Array.isArray(morphs)) return [{ surface: line, lemma: line, tag: "" }];
    koKiwi = { tokenize: () => morphs };
    try {
      return analyzeKorean(line);
    } catch (_) {
      return [{ surface: line, lemma: line, tag: "" }];
    } finally {
      koKiwi = null;
    }
  });
}

let jaLoading = null;

/* kuromoji fetches its own dictionary, so the cache has to be put under it.
 *
 * `dicPath` is the bucket prefix and the loader appends `/<name>.dat.gz`, then
 * gunzips with fflate itself. That is why those objects must NOT be served with
 * `Content-Encoding: gzip`: fetch would inflate them first and fflate would then
 * be handed plain bytes. Recorded again in tools/fetch_analyzer_assets.py.
 *
 * Doing its own fetching is also why the store in `analyzer-assets.js` cannot
 * simply be read on its behalf: `BrowserDictionaryLoader.loadArrayBuffer` calls
 * the global `fetch` directly, `TokenizerBuilder` exposes no way to substitute
 * a loader, and a Cache API entry is invisible to a plain `fetch`. So the
 * global is wrapped for the duration of this worker, for URLs under the
 * dictionary prefix only — everything else goes straight through untouched.
 *
 * kuromoji's URL join collapses every run of slashes, so what arrives here is
 * `https:/host/...`. On an https page that resolves RELATIVE to the site (it
 * does not on http://localhost), so both spellings of the prefix must match and
 * the real URL is rebuilt before anything is fetched.
 *
 * The wrap is safe to keep permanently because this worker runs exactly two
 * things: the code in this file, and kuromoji. Neither fetches anything else.
 */
let jaDicPath = null;
const workerFetch = self.fetch.bind(self);

/* One dictionary file, or a rejection kuromoji can hear.
 *
 * Its loader reports a failed fetch, but gunzips in a promise nobody catches:
 * a body that is not gzip leaves `build()` waiting forever. So the check is
 * made here, where throwing reaches its error callback.
 */
async function dictionaryFile(url) {
  const response = await analyzerAssetFetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) throw new Error(`${url}: not gzip data`);
  return new Response(bytes);
}

self.fetch = function kazuraAnalyzerFetch(input, init) {
  const url = typeof input === "string" ? input : input?.url;
  if (jaDicPath && typeof url === "string") {
    const collapsed = jaDicPath.replace(/\/+/g, "/");
    for (const prefix of [jaDicPath, collapsed]) {
      if (url.startsWith(prefix)) return dictionaryFile(jaDicPath + url.slice(prefix.length));
    }
  }
  return workerFetch(input, init);
};

function loadJapanese(dicPath) {
  if (!jaLoading) {
    // Set before the build, since the build is what does the fetching. Kept
    // afterwards: kuromoji re-reads nothing, but a failed build clears
    // `jaLoading` and the retry uses the same prefix.
    jaDicPath = String(dicPath).replace(/\/+$/, "") + "/";
    jaLoading = new Promise((resolve, reject) => {
      self.kuromoji.builder({ dicPath }).build((error, tokenizer) => {
        if (error) { jaLoading = null; reject(error); return; }
        jaTokenizer = tokenizer;
        resolve(true);
      });
    });
  }
  return jaLoading;
}

self.addEventListener("message", async (event) => {
  const { id, op, payload } = event.data || {};
  try {
    if (op === "kiwiModelFiles") {
      // offscreen fetches these; the list lives here so the sandbox, the worker
      // and the staging script cannot disagree about which files exist.
      self.postMessage({ id, ok: true, files: KIWI_MODEL_FILES });
      return;
    }
    if (op === "loadJapanese") {
      await loadJapanese(payload.dicPath);
      self.postMessage({ id, ok: true });
      return;
    }
    if (op === "analyzeJapanese") {
      if (!jaTokenizer) throw new Error("japanese analyzer not loaded");
      self.postMessage({ id, ok: true, results: analyze("Japanese", payload.lines) });
      return;
    }
    if (op === "adoptKorean") {
      self.postMessage({
        id, ok: true,
        results: adoptKoreanMorphemes(payload.lines, payload.results),
      });
      return;
    }
    throw new Error(`unknown op: ${op}`);
  } catch (error) {
    self.postMessage({ id, ok: false, error: error?.message || String(error) });
  }
});

self.KazuraAnalyzerWorker = {
  KIWI_MODEL_FILES, KIWI_STEM_TAGS, KIWI_SKIP_TAGS,
  KIWI_CONTENT_TAGS, KIWI_NOUN_TAGS, KIWI_VERBALIZER_TAGS,
  tile, analyze, analyzeKorean, analyzeJapanese, adoptKoreanMorphemes,
  _inject(ja, ko) { jaTokenizer = ja; koKiwi = ko; },
};
