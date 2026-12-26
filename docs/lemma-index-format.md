# Lemma index format

One file per language, listed in **`LEMMA_TABLE_URLS`** in
`extension/config.js` and served from a public, versioned URL. It maps a
**surface form as it appears in text** to the **base lemma** the user's
vocabulary is keyed by, so the extension can answer "does this user know this
word?" for an inflected form without a network request.

`user_words` stores base forms directly (`text[]`), so a lemma from this table
is compared against the user's lists as-is — there is no id to resolve.

This is the file `extension/lemma-index.js` loads. Without it, a language has no
lemmatization: `hablamos` will not match a known `hablar`, and inflected words
paint as unknown until the user clicks them.

## File codes

| Language | Object | Language | Object |
|---|---|---|---|
| English | `English.json.gz` | Portuguese | `Portuguese.json.gz` |
| Spanish | `Spanish.json.gz` | Mandarin | `Chinese.json.gz` |
| French | `French.json.gz` | Russian | *not produced* |
| German | `German.json.gz` | Hindi | *not produced* |
| Italian | `Italian.json.gz` | | |

Objects live under `lemma-tables/` in the `sentencio-public-asset` bucket and
are named for the written language, which is why Mandarin reads `Chinese.json.gz`.
`Cantonese.json.gz` and `Vietnamese.json.gz` are uploaded too and match no study
language today.

These match the naming the Migaku build in
`WORKING_ADDON_READ_ONLY_DO_NOT_EDIT/core/` uses, so a table exported from there
drops in unchanged. `ru.json` and `hi.json` have no upstream equivalent and must
be generated; both are fusional, so a finite table covers them the way it covers
Spanish.

**Japanese and Korean are not on this list, and should not be added to it.**
They are served by `extension/analyzer.js` instead — kuromoji over IPADIC and
Kiwi, the same engines the server runs. See the analyzer section in `CLAUDE.md`.
Both are agglutinative — endings stack productively (食べ|させ|られ|たく|なかった),
so the set of surface forms is unbounded and no finite table can cover it. That
is why the Migaku build solves neither with a table: Japanese gets a MeCab/IPADIC
analyzer (`core/tokenInfo*.bin`, `connectionCosts.bin`, `fst.bin`) and Korean an
HMM over the Sejong tagset (`core/models_light/`). A partial table for either
would work on common forms and fail silently on the tail, which is worse than
the current honest degrade: raw ICU segmentation, no lemmatization, and a word
click that still reaches the real server parse.

## Shape

A single JSON object: surface form → analyses. Three value shapes are accepted
and all normalize to the same record internally.

**Full form** — the Migaku shape, positional:

```json
{
  "hablamos": [["hablar", "verb", "", "", "FinPrePlrP1"]],
  "15ms":     [["15M", "propn", "", "", "PlrNtr"]],
  "2as":      [["2o", "adj", "", "", "PlrNtr"]]
}
```

Positions are `[lemma, pos, pronunciation, gender, inflectionLabels]`. Only the
first is required; the rest may be `""`.

**Chinese positional form** — `zh.json` and `yue.json` upstream use a *four*-slot
array that disagrees with the one above about slot 0:

```json
{ "学习": [["学习 學習", "xue2 xi2", "un", "學習"]] }
```

Positions are `[scriptPair, pinyin, pos, otherScript]`, and slot 0 is the
simplified and traditional spellings joined by a space — **not** a lemma.
Arity is what distinguishes the two shapes, and a four-slot entry therefore
takes its lemma from the key instead. Chinese does not inflect, so the surface
*is* the lemma and slot 0 carries nothing we need. Reading it as one would put
`"学习 學習"` into `user_words` as a base form, and since that array is the
vocabulary identity, nothing would match it again.

**Short forms** — for a table you are generating yourself, where only the lemma
matters:

```json
{ "hablamos": "hablar" }
{ "hablamos": ["hablar"] }
{ "hablamos": [{ "lemma": "hablar", "pos": "verb" }] }
```

## Rules

- **Keys are NFKC-normalized and lowercased.** The loader normalizes lookups the
  same way, so `Hablamos` at the start of a sentence finds the `hablamos` key
  without a separate case-folded index. Lowercasing is the identity for scripts
  with no case, so Japanese and Chinese keys are just NFKC.
- **Lemma values are NFKC-normalized and keep their real casing.** They are
  matched against `dictionary_base_words.base_form`, which is stored NFKC by
  `storage.normalize_text()`; a lemma that does not match one is simply never
  found. Proper nouns keep their capital (`15M`, not `15m`).
- **Ambiguity is kept, not resolved.** A surface with several readings gets
  several entries, in preference order. The extension tries each in turn against
  the user's vocabulary and takes the first that matches, so a wrong candidate
  costs nothing.
- **Identity entries are welcome but not required.** `{"hablar": "hablar"}` is
  harmless; the loader tries the surface form itself before consulting the table
  anyway.
- **For Japanese, Mandarin and Korean the table also drives segmentation**, and
  it corrects ICU in two different directions depending on the language:

  | | ICU's characteristic error | What the table does |
  |---|---|---|
  | Japanese | over-splits — 食べました → 食 / べ / ま / した | **merges** across ICU tokens |
  | Mandarin | over-joins — 去了, 上了, 放在 stay one token | **merges and splits** |
  | Korean | over-joins — a whole eojeol, 한국어를 | **merges and splits** |

  So the Chinese table earns its keep by holding **ordinary words including
  single-character ones** (去, 了, 上): splitting only fires when every piece of
  an ICU token is in the table and the whole token is not. Its identity rows
  (`"学习": "学习"`) are therefore load-bearing — segmentation is driven by key
  presence, so a word with nothing to lemmatize still needs a row. Do not strip
  them the way you would for an alphabetic table.

  Japanese is coded merge-only, and splitting there would be unsafe with an
  incomplete table: given 日, 本 and 語 but not 日本語 — an ordinary gap — it
  would tile ICU's correct 日本語 into three characters and be worse than no
  table at all. Both branches stay in `tokenize-local.js` for Japanese and
  Korean because ICU still runs for them; they simply have no table to consult
  (see Files above), so the correction step is inert.

  Coverage therefore matters far more for these three than for the others —
  and for Japanese and Korean it is the reason a table is not the tool at all
  (see the note under Files above).

## Size and hosting

Upload the file somewhere public and immutable, then add it to
`LEMMA_TABLE_URLS` in `extension/config.js`:

```js
export const LEMMA_TABLE_URLS = {
  Mandarin: "https://sentencio-public-asset.s3.us-east-2.amazonaws.com/lemma-tables/Chinese.json.gz",
};
```

**Gzip the file.** These compress about 5x. `lemma-index.js` sniffs the gzip
magic bytes and inflates with `DecompressionStream` when the body arrives still
compressed, so a table loads whether or not the object carries
`Content-Encoding: gzip`. Setting the header anyway is better — the browser
inflates natively and its own HTTP cache can hold the result — but forgetting it
is not a silent breakage.

**Version the object name when you replace a table.** The URL is the cache key:
the extension stores the downloaded table in `chrome.storage.local` against the
URL it came from, so an unchanged URL is never re-downloaded on any page load,
and a changed one is a full re-download for everyone. Overwriting the bytes at
`Chinese.json.gz` ships nothing — every client already believes it holds that
URL. A replacement therefore goes up as `Chinese.v2.json.gz` with the map
updated to match.

That is also why the objects are public rather than presigned. A presigned URL
changes every 15 minutes, so it is a different cache key each time and the table
would be re-fetched on every single page load.

**The host must be in `host_permissions`** in `manifest.json`.
`sentencio-public-asset` already is, so another object in `lemma-tables/` needs
no manifest change; a different bucket or CDN does.

A value with no scheme is resolved inside the extension instead
(`lemma/ja.json` → `chrome.runtime.getURL`), which is how the bundled
development copies in `extension/lemma/` are used.

Nothing is chunked or lazily paged today: a table is fetched once per language,
on the first video in that language, and held in memory for the life of the
page. If a table gets large enough that this hurts, chunking is the change to
make — Migaku's own `<lang>.db.json` files are chunked (`{"1": {…}}`) for
exactly that reason.

## Checking a file

```bash
python tools/check_lemma_index.py extension/lemma/es.json
```

It reports entry counts and fails on the mistakes that are silent at runtime:
keys that are not NFKC, keys with uppercase, empty lemmas, and malformed values.
A key that is not normalized does not raise anywhere — it simply never matches.
