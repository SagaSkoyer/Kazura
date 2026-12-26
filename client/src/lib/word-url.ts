/* Shareable word-page URLs: `/dict/<code>/<word>`, e.g. `/dict/ja/食べる`.
 *
 * The word itself is the identifier, not a numeric id: (base form, language) is
 * already `dictionary_base_words`' primary key, so the text is stable, needs no
 * column, and gives every word a page — including one no parse has ever seen
 * and that therefore has no row. Non-Latin paths are ordinary URLs (they travel
 * percent-encoded and browsers display them decoded, as Wikipedia and Jisho do).
 *
 * The code is ISO 639-1. A few country-code spellings people reach for (`jp`,
 * `cn`, `kr`) are accepted and redirected to the canonical one, so a link has
 * one spelling to be shared under. The pages were at `/word/…` before; App.tsx
 * redirects that prefix here, and must keep doing so for links already shared.
 */

const CODE_BY_LANGUAGE: Record<string, string> = {
  English: "en",
  Japanese: "ja",
  Spanish: "es",
  French: "fr",
  German: "de",
  Mandarin: "zh",
  Russian: "ru",
  Korean: "ko",
  Italian: "it",
  Portuguese: "pt",
  Hindi: "hi",
};

const LANGUAGE_BY_CODE: Record<string, string> = Object.fromEntries(
  Object.entries(CODE_BY_LANGUAGE).map(([language, code]) => [code, language]),
);

const CODE_ALIASES: Record<string, string> = { jp: "ja", cn: "zh", kr: "ko" };

/** The page for `word` in `language`, or null for a language with no code. */
export function wordUrl(word: string, language: string): string | null {
  const code = CODE_BY_LANGUAGE[language];
  const text = word.normalize("NFKC").trim();
  if (!code || !text) return null;
  return `/dict/${code}/${encodeURIComponent(text)}`;
}

export type WordRoute = {
  language: string;
  word: string;
  /** The canonical URL, when the one visited spelled the code differently. */
  canonical: string | null;
};

/** Read `/dict/:code/:word` params back into a (language, word) pair. */
export function parseWordRoute(code: string, rawWord: string): WordRoute | null {
  const lower = (code || "").toLowerCase();
  const canonicalCode = CODE_ALIASES[lower] ?? lower;
  const language = LANGUAGE_BY_CODE[canonicalCode];
  if (!language) return null;

  // The router may hand the segment over encoded or already decoded; decoding
  // a decoded word is a no-op unless it holds a literal "%", which then throws
  // and is kept as it came.
  let word = rawWord || "";
  try {
    word = decodeURIComponent(word);
  } catch {
    /* already decoded */
  }
  // NFKC, like every lemma in a dictionary bundle and every stored base form.
  word = word.normalize("NFKC").trim();
  if (!word) return null;

  const canonical = canonicalCode !== code ? wordUrl(word, language) : null;
  return { language, word, canonical };
}
