// Kazura extension config. Edit these to match your environment.
export const KAZURA_API_BASE = "https://kazura.io";

/* Lemma tables: surface form -> base lemma, one JSON per language.
 *
 * `extension/lemma-index.js` loads one before it tokenizes a subtitle track;
 * without it an inflected word paints as unknown, and for Japanese/Mandarin/
 * Korean the segmenter loses the table it uses to find word boundaries. Format
 * and the per-language guidance: `docs/lemma-index-format.md`.
 *
 * VERSION THE FILENAME WHEN YOU REPLACE A TABLE. Clients key their cache on
 * the URL, so:
 *   - an unchanged URL is never re-downloaded, on any page load, ever
 *   - a changed URL is a full re-download for everyone, immediately
 * That is the whole cache-invalidation story, and it is why a new table ships
 * as a new filename (`German.json.gz` -> `German.v2.json.gz`, updated below)
 * rather than as new bytes at the same key. Overwriting in place ships
 * nothing: every client already believes it has that URL.
 *
 * The objects are gzipped. `lemma-index.js` sniffs the gzip magic bytes and
 * inflates when it has to, so these load whether or not S3 was told to send
 * `Content-Encoding: gzip` — see the fetch in `load()`.
 *
 * The objects are public and immutable on purpose. A presigned URL would
 * change every 15 minutes and so could never be cached by anything, which for
 * tables this size is the difference between one download and one per page
 * load.
 *
 * THE HOST MUST BE IN `host_permissions` in manifest.json.
 * `sentencio-public-asset` is listed there; a different bucket or CDN is not.
 *
 * A value with no scheme is resolved inside the extension instead
 * (`lemma/ja.json` -> chrome.runtime.getURL), which is how the bundled
 * development copies in `extension/lemma/` are used.
 *
 * A language absent from this map simply has no lemmatization and degrades to
 * exact-match — see lemma-index.js. Commented-out entries below are the
 * languages whose tables have not been produced yet.
 */
// One public, read-only bucket for everything the extension downloads at
// runtime. Its policy grants s3:GetObject on these two prefixes and nothing
// else; the private bucket that holds audio and dictionary bundles is separate
// and still served through presigned URLs.
const ASSET_BASE = "https://sentencio-public-asset.s3.us-east-2.amazonaws.com";
const LEMMA_BASE = `${ASSET_BASE}/lemma-tables`;

export const LEMMA_TABLE_URLS = {
  English: `${LEMMA_BASE}/English.json.gz`,
  Spanish: `${LEMMA_BASE}/Spanish.json.gz`,
  French: `${LEMMA_BASE}/French.json.gz`,
  German: `${LEMMA_BASE}/German.json.gz`,
  Italian: `${LEMMA_BASE}/Italian.json.gz`,
  Portuguese: `${LEMMA_BASE}/Portuguese.json.gz`,
  // The app calls it Mandarin; the object is named for the written language.
  Mandarin: `${LEMMA_BASE}/Chinese.json.gz`,
  // Also uploaded, matching no study language today: Cantonese, Vietnamese.

  // Not listed yet. Replace FILEPATH with the uploaded object's URL.
  //
  // Russian and Hindi are ordinary table languages — fusional, so their
  // paradigms are finite and a lookup covers them the way it covers Spanish.
  // No table exists upstream for either; both have to be generated.
  // Russian: "FILEPATH",
  // Hindi: "FILEPATH",
  //
  // Japanese and Korean are deliberately absent rather than pending. Both are
  // agglutinative: stems take productive, stackable endings
  // (食べ|させ|られ|たく|なかった), so the surface-form space is unbounded and no
  // finite table can cover it. The Migaku build does not ship a table for
  // either — Japanese gets a MeCab/IPADIC analyzer (core/tokenInfo*.bin,
  // connectionCosts.bin, fst.bin) and Korean an HMM over the Sejong tagset
  // (core/models_light/). Adding a `Japanese:` line here would half-work on
  // common forms and fail silently on the tail, which is worse than the honest
  // degrade: today both fall back to raw ICU segmentation and no lemmatization,
  // and a word click still routes to the real server parse.
};

/* Japanese and Korean morphological analysis assets.
 *
 * The engines ship in the extension (`vendor/kuromoji`, `vendor/kiwi`); their
 * dictionaries do not — 17 MB of IPADIC and 41.6 MB of Kiwi model, fetched once
 * per version and cached, exactly like the lemma tables above.
 *
 * These two languages need an analyzer rather than a table because both stack
 * endings productively: 食べさせられたくなかった and 공부했어요 are built, not
 * listed, so no finite table can cover them. See `docs/lemma-index-format.md`.
 *
 * Staged and uploaded by `tools/fetch_analyzer_assets.py`, which also records
 * the two mistakes that fail silently: the Japanese objects must NOT carry
 * `Content-Encoding: gzip` (kuromoji gunzips them itself and `fetch` would beat
 * it to it), and Korean is pinned to 0.21.0 on both sides.
 *
 * A language absent here has no analyzer and falls back to `Intl.Segmenter`,
 * which shatters Japanese into single characters and leaves Korean glued at the
 * eojeol. That is a degraded build, not a broken one.
 */
export const ANALYZER_ASSET_URLS = {
  Japanese: `${ASSET_BASE}/analyzers/ja`,
  Korean: `${ASSET_BASE}/analyzers/ko`,
};
