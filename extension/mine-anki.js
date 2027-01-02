// Kazura Local Player — AnkiConnect delivery (piece 8b).
// ---------------------------------------------------------------------------
// Talks to the AnkiConnect addon (https://ankiweb.net/shared/info/2055492159)
// over its local HTTP endpoint, so a mined card shows up in Anki immediately.
//
// Fetched straight from this page rather than through the service worker: the
// media payloads are base64 screenshots and audio clips, and round-tripping
// megabytes through chrome.runtime.sendMessage just to make the same request is
// pure overhead. The page can reach 127.0.0.1 because manifest.json lists it in
// host_permissions.
//
// Anki being closed is a completely normal state, not an error. The caller
// falls back to Kazura storage, then the local queue, when delivery fails.
"use strict";

const ANKI_URL = "http://127.0.0.1:8765";
const ANKI_VERSION = 6;

// Mined cards go into the SAME note type that pre-learn .apkg exports build, so
// the collection ends up with one card layout however a note got there. There
// is one note type per supported language and they differ only in font stack
// and lang attribute — this table is the mirror of pre_learn_export._VARIANTS
// and has to move with it.
//
// The version is part of the NAME and (server-side) of the model ID. Bump it
// here and in pre_learn_export.MODEL_VERSION in the same commit whenever the
// fields, templates or CSS change: a new version is a new note type in the
// user's collection, which is what keeps a layout change from rewriting the
// note type their existing cards are attached to. See the note type versioning
// block in pre_learn_export.py and docs/anki-note-types.md.
const ANKI_MODEL_VERSION = "1.3";

const ANKI_SANS = '"Noto Sans", sans-serif';
const ANKI_VARIANTS = {
  default:    { label: "",           lang: "",        font: '"Noto Sans", "Noto Sans JP", "Noto Sans SC", "Noto Sans KR", "Noto Sans Devanagari", sans-serif' },
  japanese:   { label: "Japanese",   lang: "ja",      font: '"Noto Sans JP", sans-serif' },
  mandarin:   { label: "Mandarin",   lang: "zh-Hans", font: '"Noto Sans SC", sans-serif' },
  korean:     { label: "Korean",     lang: "ko",      font: '"Noto Sans KR", sans-serif' },
  spanish:    { label: "Spanish",    lang: "es",      font: ANKI_SANS },
  french:     { label: "French",     lang: "fr",      font: ANKI_SANS },
  german:     { label: "German",     lang: "de",      font: ANKI_SANS },
  italian:    { label: "Italian",    lang: "it",      font: ANKI_SANS },
  portuguese: { label: "Portuguese", lang: "pt",      font: ANKI_SANS },
  russian:    { label: "Russian",    lang: "ru",      font: ANKI_SANS },
  hindi:      { label: "Hindi",      lang: "hi",      font: '"Noto Sans Devanagari", "Noto Sans", sans-serif' },
};

// Alias -> variant key, for the ISO codes and older names a card's `language`
// can carry. Mirror of pre_learn_export._VARIANT_ALIASES.
const ANKI_VARIANT_ALIASES = {
  japanese: ["ja", "jp", "jpn"],
  mandarin: ["chinese", "simplified chinese", "chinese (simplified)", "mandarin chinese", "zh", "zh-cn", "zh-hans", "cmn"],
  korean: ["ko", "kor"],
  spanish: ["es", "spa", "castilian"],
  french: ["fr", "fra", "fre"],
  german: ["de", "deu", "ger"],
  italian: ["it", "ita"],
  portuguese: ["pt", "por", "pt-br", "brazilian portuguese"],
  russian: ["ru", "rus"],
  hindi: ["hi", "hin"],
};

const ANKI_VARIANT_BY_ALIAS = (() => {
  const map = {};
  for (const key of Object.keys(ANKI_VARIANTS)) map[key] = key;
  for (const [key, aliases] of Object.entries(ANKI_VARIANT_ALIASES)) {
    for (const alias of aliases) map[alias] = key;
  }
  return map;
})();

function ankiVariantForLanguage(language) {
  return ANKI_VARIANT_BY_ALIAS[String(language || "").trim().toLowerCase()] || "default";
}

// "Kazura Mandarin v1.3" — matches pre_learn_export._model_name exactly, or
// an .apkg import and an AnkiConnect mine land in two different note types.
function ankiModelNameForVariant(variant) {
  const label = (ANKI_VARIANTS[variant] || ANKI_VARIANTS.default).label;
  return (label ? `Kazura ${label}` : "Kazura") + ` v${ANKI_MODEL_VERSION}`;
}

function ankiModelNameForLanguage(language) {
  return ankiModelNameForVariant(ankiVariantForLanguage(language));
}

// Every Kazura note carries exactly three tags: the brand tag, the surface
// the card was mined on, and the language — no namespaced (`lang::…`) forms, so
// they read as plain words in Anki's sidebar.
//
// The same three are built for .apkg exports by pre_learn_export.anki_note_tags;
// keep the vocabulary here and there identical, or one route into Anki starts
// filing cards under tags the other never uses. `reader` is the website's own
// surface and only ever comes from there.
const ANKI_SOURCE_TAGS = {
  reader: "kazura-reader",
  youtube: "kazura-youtube",
  bilibili: "kazura-bilibili",
  netflix: "kazura-netflix",
  "local-video": "kazura-local-video",
};

// Anki splits tags on whitespace, so a two-word language has to be hyphenated
// or it lands as two tags.
function ankiLanguageTag(language) {
  return String(language || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "");
}

// Cards mined before `source` existed have no surface to name. They get the
// brand and language tags only — a wrong surface is worse than a missing one.
function ankiTagsForCard(card) {
  return [
    "kazura",
    ANKI_SOURCE_TAGS[String(card?.source || "").toLowerCase()],
    ankiLanguageTag(card?.language),
  ].filter(Boolean);
}

// Field order is the note type's contract and MUST match
// pre_learn_export.MODEL_FIELDS exactly — a mismatch would write a mined card's
// sentence into someone's audio field. Only ever append.
const ANKI_FIELDS = [
  "Vocab",
  "Vocab Definition",
  "Sentence",
  "Sentence Meaning",
  "Sentence Audio",
  "Word Audio",
  "Sentence Translation Audio",
  "Vocab Definition TTS",
  "Notes",
  "Image",
  "Dictionary Definition",
  // v1.1. Kana for Japanese, Hanyu Pinyin for Mandarin, blank for every other
  // language, whose parses carry no reading at all (READING_LANGUAGES in
  // python-server/gemini_client.py). One shared note type either way — the
  // template hides an empty Reading exactly as it hides an empty Image.
  "Reading",
];

// Which languages actually fill that field. Mirrors READING_LANGUAGES on the
// server; the variant key is what a card's `language` has already resolved to.
const ANKI_READING_VARIANTS = new Set(["japanese", "mandarin"]);

// Mirrors pre_learn_export._QFMT / _AFMT / card_css_for_variant.
// Only used when the note type does NOT already exist in the collection — if it
// does, we leave the user's own templates alone apart from teaching them
// {{Image}}. Two implementations of one layout is unfortunate but unavoidable
// with a Python exporter and a JS client; keep them in sync.
// The front carries no {{Image}} on purpose — the screenshot is a frame of the
// scene the word came from, so showing it on the prompt side gives the answer
// away.
//
// `langAttr` is the one thing that varies between languages here: it tells Anki
// (Qt WebEngine) which script the text is in, so a Han string renders with the
// Simplified Chinese face rather than the Japanese one, or vice versa.
function ankiCardFront(langAttr) {
  return `
<div class="row">
  <div class="inline-audio">{{Sentence Audio}}</div>
  <div class="lg"${langAttr}>{{Sentence}}</div>
</div>

<hr class="divider">

<div class="row">
  <div class="inline-audio">{{Word Audio}}</div>
  <div class="lg vocab-text"${langAttr}>{{Vocab}}</div>
</div>

{{#Notes}}<div class="info-box">{{Notes}}</div>{{/Notes}}

<script>
  document.querySelectorAll('.inline-audio .replay-button')
    .forEach(b => b.innerHTML = '\\u{1F3A7}');
</script>
`.trim();
}

function ankiCardBack(langAttr) {
  return `
{{#Image}}<div class="card-image">{{Image}}</div>{{/Image}}

<div class="hidden">{{Word Audio}}</div>

<div class="row">
  <div class="inline-audio">{{Sentence Audio}}</div>
  <div class="lg"${langAttr}>{{Sentence}}</div>
</div>
<div class="md">{{Sentence Meaning}}</div>

<hr class="divider">

<div class="row">
  <div class="inline-audio">{{Word Audio}}</div>
  <div class="lg vocab-text"${langAttr}>{{Vocab}}</div>
</div>
{{#Reading}}<div class="reading"${langAttr}>{{Reading}}</div>{{/Reading}}
<div class="md vocab-text">{{Vocab Definition}}</div>

{{#Notes}}<div class="info-box">{{Notes}}</div>{{/Notes}}

<script>
  document.querySelectorAll('.inline-audio .replay-button')
    .forEach(b => b.innerHTML = '\\u{1F3A7}');
</script>

{{#Dictionary Definition}}<div class="info-box">{{Dictionary Definition}}</div>{{/Dictionary Definition}}
`.trim();
}

// The stylesheet is a VERBATIM copy of pre_learn_export._CSS_REST behind the
// per-language .card rule, so a note type created here and one that arrives in
// an .apkg are byte-identical rather than merely similar.
function ankiCardCss(font) {
  return `.card {
font-family: ${font};
text-align: center;
color: #8c8c8c;
}

.card, span, div {
color: #8c8c8c;
}

.vocab-text, .vocab-text * {
color: #ffffff;
}

b, strong {
color: #ffffff;
font-weight: inherit;
}

.lg { font-size: 40px; }
.md { font-size: 24px; }

/* The kana/pinyin line under the vocab word on the ANSWER side only — putting
   it on the front would hand over the pronunciation the card is testing. */
.reading {
font-size: 20px;
margin-top: 2px;
color: #c9c9c9;
}

.row {
display: flex;
align-items: center;
justify-content: center;
}

.divider {
margin: 20px auto;
height: 1px;
width: 90%;
background: rgba(201,201,201,0.25);
border: 0;
}

.hidden {
position: absolute;
width: 0;
height: 0;
overflow: hidden;
}

img {
max-height: 130px;
width: auto;
object-fit: contain;
}

/* Screenshots from the local player are the point of the card, not a small
   inline decoration, so they override the generic img cap above. */
.card-image {
margin: 16px auto 0;
}

.card-image img {
max-height: 260px;
max-width: 90%;
border-radius: 8px;
}

.inline-audio {
line-height: 0;
margin-right: 0.5em;
}

.inline-audio .replay-button {
all: unset;
font-size: 16px;
/* An emoji ignores the color above, and the headphones are dark on a dark card. */
filter: brightness(0) invert(1);
opacity: 0.5;
cursor: pointer;
vertical-align: middle;
}

.inline-audio .replay-button:hover {
opacity: 0.8;
}

.info-box {
margin: 20px auto;
padding: 14px 18px;
max-width: 60%;
background: rgba(255,255,255,0.06);
border: 1px solid rgba(255,255,255,0.25);
border-radius: 8px;
text-align: left;
}
`;
}

// The lang attribute for a variant, ready to interpolate into a template tag
// (leading space included, or empty for the multi-script default).
function ankiLangAttr(variant) {
  const lang = (ANKI_VARIANTS[variant] || ANKI_VARIANTS.default).lang;
  return lang ? ` lang="${lang}"` : "";
}

// ---------- transport ----------

async function ankiInvoke(action, params = {}, timeoutMs = 20000) {
  // YouTube content scripts are subject to the page's CORS context. Let the
  // extension service worker make the localhost request in that case.
  if (location.protocol !== "chrome-extension:") {
    const response = await bg({
      type: "ANKI_INVOKE",
      payload: { action, params, timeoutMs },
    });
    if (!response?.ok) {
      throw new AnkiError(response?.error || "AnkiConnect request failed", response?.kind || "unreachable");
    }
    return response.result;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(ANKI_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, version: ANKI_VERSION, params }),
      signal: controller.signal,
    });
  } catch (e) {
    // A refused connection is the ordinary "Anki isn't open" case.
    if (e?.name === "AbortError") throw new AnkiError("Anki didn't respond in time", "timeout");
    throw new AnkiError("Anki isn't running (or AnkiConnect isn't installed)", "unreachable");
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 403) {
    // AnkiConnect validates the request's Origin server-side and rejects
    // anything not in its webCorsOriginList. Extension pages send
    // chrome-extension://<id>, which isn't there by default.
    throw new AnkiError("AnkiConnect blocked this extension — add it to webCorsOriginList", "cors");
  }
  if (!res.ok) throw new AnkiError(`AnkiConnect returned HTTP ${res.status}`, "http");

  const body = await res.json().catch(() => null);
  if (!body || typeof body !== "object") throw new AnkiError("AnkiConnect sent an unreadable reply", "protocol");
  if (body.error) throw new AnkiError(body.error, "anki");
  return body.result;
}

class AnkiError extends Error {
  constructor(message, kind) {
    super(message);
    this.name = "AnkiError";
    this.kind = kind;
  }
}

// The origin the user has to whitelist in AnkiConnect's config. Shown verbatim
// in the setup instructions so it can be copied straight across.
function ankiExtensionOrigin() {
  return `chrome-extension://${chrome.runtime.id}`;
}

// The checklist behind the (i) bubble that sits next to the connection status
// on every surface that probes AnkiConnect — the mining card editor
// (mining.js), the mined-cards window (mined.js) — so the two cannot drift
// apart. Kept to four short lines: it is a hover tooltip, not a help page, and
// the longer per-failure prose still lives in each surface's help block.
const ANKI_SETUP_TIP_TITLE = "Anki not found";
function ankiSetupTipSteps() {
  return [
    "Open Anki on this computer and leave it running.",
    "Install the AnkiConnect add-on: Tools → Add-ons → Get Add-ons → 2055492159, then restart Anki.",
    `Still blocked? Add "${ankiExtensionOrigin()}" to webCorsOriginList in Tools → Add-ons → AnkiConnect → Config.`,
    "Press refresh to look again.",
  ];
}

// Fills a tooltip container with the checklist above. Both callers own the
// bubble's chrome (their own token blocks style it); this owns what it says.
function fillAnkiSetupTip(node) {
  if (!node) return;
  node.textContent = "";
  const title = document.createElement("strong");
  title.textContent = ANKI_SETUP_TIP_TITLE;
  node.appendChild(title);
  const list = document.createElement("ol");
  for (const step of ankiSetupTipSteps()) {
    const item = document.createElement("li");
    item.textContent = step;
    list.appendChild(item);
  }
  node.appendChild(list);
}

// ---------- collection setup ----------

// Keyed on deck+model so renaming either in the settings re-runs setup rather
// than silently addNote-ing into a deck that doesn't exist yet.
let ankiSetupFor = "";

// Surfaced in the mining status line when we had to alter the user's note type,
// since that's a change to their collection they didn't explicitly ask for.
let ankiSetupNotice = "";

function resetAnkiSetupCache() { ankiSetupFor = ""; ankiSetupNotice = ""; }

// The template name used when we create the note type ourselves. Matches
// pre_learn_export.TEMPLATE_NAME so a collection that got this note type from an
// .apkg import and one that got it from here end up the same.
const ANKI_TEMPLATE_NAME = "READ & AUDIO - Bulk Sentence Card";

// Append the conditional image block to a template side. Placed at the end so
// it can't disturb a layout the user already has. Only ever applied to the
// answer side — the screenshot would give the prompt away on the front.
function appendImageBlock(side) {
  const src = String(side || "");
  if (src.includes("{{Image}}")) return src;
  return `${src}\n\n{{#Image}}<div class="card-image">{{Image}}</div>{{/Image}}`;
}

function appendDictionaryBlock(side) {
  const src = String(side || "");
  if (src.includes("{{Dictionary Definition}}")) return src;
  return `${src}\n\n{{#Dictionary Definition}}<div class="info-box">{{Dictionary Definition}}</div>{{/Dictionary Definition}}`;
}

// The reading goes under the vocab word, not appended at the end like the two
// blocks above: a kana or pinyin line only reads as a reading when it sits with
// the word it belongs to. So this splices it in after the Vocab row when it can
// find one, and falls back to appending rather than dropping it.
function appendReadingBlock(side) {
  const src = String(side || "");
  if (src.includes("{{Reading}}")) return src;
  const block = `{{#Reading}}<div class="reading">{{Reading}}</div>{{/Reading}}`;
  // Past the END of the vocab row, not just past {{Vocab}}'s own </div>: that
  // row is `display: flex`, so a block spliced inside it lands beside the word
  // instead of under it. Match the row close when there is one, and the inner
  // close only as a fallback for a template that never wrapped it.
  for (const marker of [/(\{\{Vocab\}\}\s*<\/div>\s*<\/div>)/, /(\{\{Vocab\}\}\s*<\/div>)/]) {
    if (marker.test(src)) return src.replace(marker, `$1\n${block}`);
  }
  return `${src}\n\n${block}`;
}

// Add only the .card-image rules to the user's existing styling, so a screenshot
// isn't capped by the note type's generic `img { max-height: 130px }`, and the
// .reading rule for the kana/pinyin line if their copy predates it.
async function mergedCssFor(modelName) {
  const current = await ankiInvoke("modelStyling", { modelName }).catch(() => null);
  let css = (current && current.css) || "";
  if (!css.includes(".card-image")) {
    css = `${css}\n\n.card-image { margin: 16px auto 0; }\n.card-image img { max-height: 260px; max-width: 90%; border-radius: 8px; }`;
  }
  if (!css.includes(".reading")) {
    css = `${css}\n\n.reading {\nfont-size: 20px;\nmargin-top: 2px;\ncolor: #c9c9c9;\n}`;
  }
  return css;
}

// Make sure the deck and note type exist and can hold a mined card.
//
// This note type is SHARED with pre-learn exports, so the user may well already
// have it — possibly with their own styling on top. So: create it when missing,
// but when it exists, change as little as possible. Append any field their copy
// is missing, and only touch the templates if they don't reference {{Image}} at
// all (otherwise a screenshot gets stored but never displayed).
//
// That repair path is for note types this build did not create: one pinned in
// the settings, or a note type from before the version suffix
// existed. A "Kazura … v1.3" the user already has was created whole by this
// code, so it never needs repairing — and the next version arrives as a NEW
// note type rather than as an edit to that one.
//
// `variant` decides the font and lang attribute of a note type we CREATE; it
// has no effect on one that already exists.
async function ensureAnkiCollection(deckName, modelName, variant = "default") {
  const key = `${deckName}\u0000${modelName}`;
  if (ankiSetupFor === key) return;
  ankiSetupNotice = "";

  const decks = await ankiInvoke("deckNames");
  if (!decks.includes(deckName)) await ankiInvoke("createDeck", { deck: deckName });

  const spec = ANKI_VARIANTS[variant] || ANKI_VARIANTS.default;
  const langAttr = ankiLangAttr(variant);

  const models = await ankiInvoke("modelNames");
  if (!models.includes(modelName)) {
    await ankiInvoke("createModel", {
      modelName,
      inOrderFields: ANKI_FIELDS,
      css: ankiCardCss(spec.font),
      isCloze: false,
      cardTemplates: [{
        Name: ANKI_TEMPLATE_NAME,
        Front: ankiCardFront(langAttr),
        Back: ankiCardBack(langAttr),
      }],
    });
    ankiSetupFor = key;
    return;
  }

  const existing = await ankiInvoke("modelFieldNames", { modelName }).catch(() => null);
  if (!Array.isArray(existing)) { ankiSetupFor = key; return; }

  // Append any field their copy is missing. Appending is safe; reordering or
  // removing would rewrite the contents of notes they already have.
  const added = [];
  for (const f of ANKI_FIELDS) {
    if (existing.includes(f)) continue;
    try {
      await ankiInvoke("modelFieldAdd", { modelName, fieldName: f, index: ANKI_FIELDS.indexOf(f) });
      added.push(f);
    } catch (e) {
      console.warn("[Kazura] could not add field", f, e);
    }
  }

  if (added.includes("Image") || added.includes("Dictionary Definition") || added.includes("Reading")) {
    const templates = await ankiInvoke("modelTemplates", { modelName }).catch(() => null);
    // All three blocks live on the answer side only, so that is the side we
    // patch. Reading in particular must never reach the front: it is the
    // pronunciation the card is asking for.
    const backs = templates ? Object.values(templates).map((s) => String(s.Back || "")).join("") : "";
    const rendersImage = backs.includes("{{Image}}");
    const rendersDictionary = backs.includes("{{Dictionary Definition}}");
    const rendersReading = backs.includes("{{Reading}}");
    if (templates && (!rendersImage || !rendersDictionary || !rendersReading)) {
      const patched = {};
      for (const [name, sides] of Object.entries(templates)) {
        patched[name] = {
          Front: sides.Front,
          Back: appendReadingBlock(appendDictionaryBlock(appendImageBlock(sides.Back))),
        };
      }
      try {
        await ankiInvoke("updateModelTemplates", { model: { name: modelName, templates: patched } });
        await ankiInvoke("updateModelStyling", { model: { name: modelName, css: await mergedCssFor(modelName) } });
        ankiSetupNotice = "Added new Kazura mining fields to your " + modelName + " note type";
      } catch (e) {
        console.warn("[Kazura] template update failed", e);
        ankiSetupNotice = "Added the fields, but couldn't update the " + modelName
          + " template - media or dictionary definitions may stay hidden until you add them";
      }
    } else {
      ankiSetupNotice = "Added new Kazura mining fields to your " + modelName + " note type";
    }
  }

  ankiSetupFor = key;
}

// ---------- sending ----------

// Anki note fields are HTML; the strings a card stores in them are not. They are
// plain text that may carry <b>/<i>/<u> and, crucially, real newlines — the
// dictionary definition is one line per sense (formatDictionaryEntry in
// word-popup.js), and the mining editor's rich fields keep the newlines the user
// typed (serializeRichField in mining.js emits "\n" for a <br>). Handed to Anki
// unchanged, every one of those collapses to a space and a numbered five-sense
// entry lands on the card as one run-on line.
//
// Only the line breaks are translated; the markup already in the string is left
// alone, since the sentence field arrives pre-highlighted. Mirrors
// anki_rich_text in python-server/pre_learn_export.py, which does the same job
// for the .apkg exports.
function ankiRichText(value) {
  return String(value == null ? "" : value).replace(/\r\n|\r|\n/g, "<br>");
}

// Maps a mined card onto the shared "Kazura" note type.
//
// Sentence Translation Audio and Vocab Definition TTS are filled when
// `mining_translation_tts` is on — the same preference the website's pre-learn
// and saved-sentence exports read, and it is meant to apply to mined cards too.
// Reading is the note type's own field as of v1.1 — kana or pinyin, filled only
// for the two languages that have one. Notes stays empty: there is no Source
// field and the user didn't want one smuggled in here, so a mined card carries
// only what earns its place on it.
function ankiFieldsForCard(card, mediaTags) {
  return {
    "Vocab": card.word || card.wordSurface || "",
    "Vocab Definition": ankiRichText(card.wordTranslation),
    // Pre-escaped with the mined word wrapped in <b> (see highlightTargetWord).
    "Sentence": ankiRichText(card.sentenceHighlighted || card.sentence),
    "Sentence Meaning": ankiRichText(card.sentenceTranslation),
    "Sentence Audio": mediaTags.audio || "",
    "Word Audio": mediaTags.wordAudio || "",
    "Sentence Translation Audio": mediaTags.sentenceTranslationAudio || "",
    "Vocab Definition TTS": mediaTags.vocabDefinitionTts || "",
    "Notes": "",
    "Image": mediaTags.image || "",
    "Dictionary Definition": ankiRichText(card.dictionaryDefinition),
    // Not through ankiRichText: a reading is a single token of kana or pinyin
    // with no markup and no line breaks, so it is treated like Vocab above.
    // Gated on the card's language, not merely on the value being present: a
    // card mined from a line parsed before readings were dropped still carries
    // one, and on a Korean or Spanish note that would be a romanization or a
    // verbatim copy of the word.
    "Reading": ANKI_READING_VARIANTS.has(ankiVariantForLanguage(card.language))
      ? (card.wordReading || "")
      : "",
  };
}

// Put one card into Anki, with its media already loaded. Throws on failure.
//
// Split out from sendCardToAnki because the mined-cards window (mined.js) ships
// cards whose media came back from S3 rather than from the local IndexedDB
// store, and whose bookkeeping is a server row rather than a queue entry. The
// collection setup, the field mapping and the note tags have to be identical
// however the card got here, so only the media source and the bookkeeping
// differ between the two callers — the tags come off the card itself for that
// reason, not from an argument each caller would fill in its own way.
async function deliverCardToAnki(card, media, deckName) {
  const deck = deckName || opts.ankiDeck || "Kazura Mining";
  // The note type follows the card's language ("Kazura Mandarin v1.3" and
  // its siblings), same as pre-learn exports, unless the user has pinned one in
  // the settings. A pinned note type still gets the card's variant for setup,
  // so if it has to be created it is created in the right script.
  const variant = ankiVariantForLanguage(card.language);
  const modelName = opts.ankiModel || ankiModelNameForVariant(variant);

  await ensureAnkiCollection(deck, modelName, variant);

  // Media has to be in the collection before the note references it,
  // otherwise the note shows a broken [sound:]/<img> tag.
  const tags = { image: "", audio: "", wordAudio: "", sentenceTranslationAudio: "", vocabDefinitionTts: "" };
  if (media?.image && card.imageName) {
    await ankiInvoke("storeMediaFile", { filename: card.imageName, data: media.image });
    tags.image = `<img src="${card.imageName}">`;
  }
  if (media?.audio && card.audioName) {
    await ankiInvoke("storeMediaFile", { filename: card.audioName, data: media.audio });
    tags.audio = `[sound:${card.audioName}]`;
  }
  if (media?.wordAudio && card.wordAudioName) {
    await ankiInvoke("storeMediaFile", { filename: card.wordAudioName, data: media.wordAudio });
    tags.wordAudio = `[sound:${card.wordAudioName}]`;
  }

  // Spoken English for the gloss and the sentence meaning. Fetched here rather
  // than carried on the card because it is derived from text the card already
  // has and cached server-side — see loadTranslationTtsMedia in mining.js. This
  // is the one place both AnkiConnect callers meet (the local queue in
  // player.js/content.js and the mined-cards window), so honouring
  // `mining_translation_tts` here covers all of them.
  const translationTts = await loadTranslationTtsMedia(card);
  for (const [slot, tag] of [
    ["sentenceTranslation", "sentenceTranslationAudio"],
    ["vocabDefinition", "vocabDefinitionTts"],
  ]) {
    const clip = translationTts[slot];
    if (!clip) continue;
    try {
      await ankiInvoke("storeMediaFile", {
        filename: clip.name,
        data: await blobToBase64(clip.blob),
      });
      tags[tag] = `[sound:${clip.name}]`;
    } catch (e) {
      // A missing translation clip must not cost the user the whole card.
      console.warn("[Kazura] translation TTS media store failed", clip.name, e);
    }
  }

  return await ankiInvoke("addNote", {
    note: {
      deckName: deck,
      modelName,
      fields: ankiFieldsForCard(card, tags),
      tags: ankiTagsForCard(card),
      options: { allowDuplicate: false, duplicateScope: "deck" },
    },
  });
}

// Push one queued card into Anki. Returns { ok, noteId } or { ok:false, error,
// kind } — it never throws, because a delivery failure is a normal outcome the
// caller reports as "queued locally" rather than an error to recover from.
async function sendCardToAnki(card) {
  if (!opts.ankiEnabled) return { ok: false, error: "Anki sending is off", kind: "disabled" };

  try {
    const media = await loadCardMedia(card);
    const noteId = await deliverCardToAnki(card, media, opts.ankiDeck);

    // Delivered — mark it so an .apkg export can skip cards already in Anki.
    await updateMineQueueItem(card.id, { status: "sent", ankiNoteId: noteId, sentAt: new Date().toISOString() });
    return { ok: true, noteId };
  } catch (e) {
    const kind = e instanceof AnkiError ? e.kind : "unknown";
    // A duplicate isn't a failure worth nagging about — the card is in Anki.
    if (kind === "anki" && /duplicate/i.test(e.message)) {
      await updateMineQueueItem(card.id, { status: "duplicate" });
      return { ok: true, duplicate: true };
    }
    await updateMineQueueItem(card.id, { status: "queued", lastError: e?.message || String(e) });
    return { ok: false, error: e?.message || String(e), kind };
  }
}

// Probe Anki for the settings panel: is it reachable, and is this extension
// allowed to talk to it?
async function checkAnkiConnection() {
  try {
    const v = await ankiInvoke("version", {}, 4000);
    return { ok: true, version: v };
  } catch (e) {
    return {
      ok: false,
      error: e?.message || String(e),
      kind: e instanceof AnkiError ? e.kind : "unknown",
      origin: ankiExtensionOrigin(),
    };
  }
}

// Retry every card the queue still owes Anki — used by the "Send to Anki"
// button after the user starts Anki or fixes the origin whitelist.
async function flushQueueToAnki(onProgress) {
  const list = await readMineQueue();
  const pending = list.filter((c) => c.status !== "sent" && c.status !== "duplicate");
  let sent = 0, failed = 0, lastError = "";
  for (let i = 0; i < pending.length; i++) {
    if (onProgress) onProgress(i + 1, pending.length);
    const r = await sendCardToAnki(pending[i]);
    if (r.ok) sent++;
    else {
      failed++;
      lastError = r.error;
      // Anki closed or blocked means every remaining card fails the same way;
      // don't grind through hundreds of identical timeouts.
      if (r.kind === "unreachable" || r.kind === "cors" || r.kind === "disabled") break;
    }
  }
  return { sent, failed, pending: pending.length, lastError };
}
