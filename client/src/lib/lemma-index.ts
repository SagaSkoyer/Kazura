/* The lemma table, on the website.
 *
 * The web host for `extension/lemma-index.js` — the same file the video
 * surfaces use, with the extension's plumbing swapped out. Everything about
 * the table format lives there and is not repeated here; what this module
 * supplies is the two things a web page does differently:
 *
 *   - the URL comes straight from `LEMMA_TABLE_URLS` in `extension/config.js`,
 *     rather than from the service worker
 *   - the bytes live in the Cache API, rather than in `chrome.storage.local`
 *
 * Keyed by URL in both cases, for the reason config.js spells out: the URL is
 * the version, so a replacement table ships as a new filename and overwriting
 * bytes at an unchanged URL ships nothing.
 *
 * Why the website needs this at all
 * ---------------------------------
 * Pre-Learn's cheap route (`python-server/pre_learn_local.py`) tokenizes and
 * counts on the server, because `tokenize-local.js` is an exact port of the
 * server's own `cheap_tokenize` and running it twice would only create a
 * second implementation to keep in step. What the server genuinely cannot do
 * for the eight whitespace languages is LEMMATIZE: the table is a multi-
 * megabyte object per language that belongs in a browser cache, not in a
 * server process's memory. So the server hands over a list of distinct
 * surfaces and this module hands back a surface -> lemma map.
 *
 * Japanese, Korean and Mandarin never reach here. Their lemmas come from
 * fugashi/Kiwi/jieba on the server, which is also why their Pre-Learn is gated
 * on a server-side health check rather than on anything in this file.
 */

// The extension sources are plain browser scripts outside tsconfig's include,
// imported here for their side effect (they hang themselves off `window`) and
// for the URL map. Ignored by the type checker rather than duplicated: one
// copy of the format rules, and one list of table URLs.
// @ts-ignore -- untyped extension module, see above
import { LEMMA_TABLE_URLS } from "../../../extension/config.js";
// @ts-ignore -- untyped extension module, see above
import "../../../extension/lemma-index.js";

type Analysis = { lemma: string; pos: string; pronunciation: string };

type LemmaIndexApi = {
  configure(overrides: Record<string, unknown>): void;
  load(language: string): Promise<boolean>;
  isLoaded(language: string): boolean;
  hasTable(language: string): boolean;
  lookup(surface: string, language: string): Analysis[];
  candidates(surface: string, language: string): string[];
  resolve(
    surface: string,
    language: string,
    isLemma: (candidate: string) => boolean,
  ): string | null;
};

declare global {
  interface Window {
    KazuraLemmaIndex?: LemmaIndexApi;
  }
}

const CACHE_NAME = "kazura-lemma-tables-v1";
const TABLE_URLS = LEMMA_TABLE_URLS as Record<string, string>;

let configured = false;

/* Point the shared index at the web's URL source and byte store.
 *
 * The cache holds the INFLATED JSON text, not the downloaded body: the tables
 * are gzipped and `lemma-index.js` sniffs and inflates them itself, so storing
 * the original response would mean inflating again on every read. Same
 * reasoning as `extension/analyzer-assets.js`, opposite direction.
 */
function configureOnce(): LemmaIndexApi | null {
  const index = window.KazuraLemmaIndex;
  if (!index) return null;
  if (configured) return index;
  configured = true;

  index.configure({
    /* The website builds the table in full, like the extension's offscreen
     * store and unlike the extension's surfaces.
     *
     * Not an oversight and not a missed optimization: the primed path exists so
     * that many short-lived contexts can share one expensive build, and it is
     * paid for by a context that outlives them. The website has no such context
     * to prime from — the reader IS the only one — so there is nothing to ask
     * and the full build is the cheapest thing available. Nulling `prime`
     * explicitly rather than relying on the extension default failing to reach
     * a service worker that is not there. */
    prime: null,

    tableUrl: async (language: string) => TABLE_URLS[language] || null,

    readCache: async (_language: string, url: string) => {
      try {
        const hit = await caches.open(CACHE_NAME).then((c) => c.match(url));
        return hit ? await hit.json() : null;
      } catch {
        // No Cache API (a non-secure context, storage denied) costs a
        // re-download per session and nothing else.
        return null;
      }
    },

    writeCache: async (_language: string, url: string, raw: unknown) => {
      try {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(
          url,
          new Response(JSON.stringify(raw), {
            headers: { "Content-Type": "application/json" },
          }),
        );
      } catch {
        // Quota. Harmless — the table is re-fetched next time.
      }
    },
  });
  return index;
}

export type LemmaTableStatus = {
  language: string;
  /** Whether this language has a table at all. False is a normal state. */
  needed: boolean;
  /** Whether the table is loaded and usable right now. */
  ready: boolean;
  detail: string;
};

/* Load this language's table, reporting what happened in the words the
 * Pre-Learn dialog shows.
 *
 * A language with no table (Russian and Hindi today) is `needed: false`:
 * nothing is broken, the cheap route simply falls back to counting surface
 * forms, and the dialog says so rather than blocking. That is a real
 * degradation — `hablamos` and `hablar` stay two entries — but for a fusional
 * language with no table it is the only honest answer, and it is not the
 * silent-junk failure the CJK gate exists to prevent.
 */
export async function ensureLemmaTable(language: string): Promise<LemmaTableStatus> {
  const index = configureOnce();
  if (!index) {
    return {
      language,
      needed: true,
      ready: false,
      detail: "The lemma index failed to load in this browser.",
    };
  }
  if (!TABLE_URLS[language]) {
    return {
      language,
      needed: false,
      ready: false,
      detail: `No lemma table exists for ${language} yet, so words will be counted by their written form — "walked" and "walk" stay separate.`,
    };
  }
  const ok = await index.load(language);
  return ok
    ? { language, needed: true, ready: true, detail: `${language} lemma table ready` }
    : {
        language,
        needed: true,
        ready: false,
        detail: `The ${language} lemma table could not be downloaded. Words will be counted by their written form.`,
      };
}

/* The dictionary form of one surface, or null when the table cannot say.
 *
 * The single place anything on the website reaches `resolve()`, so the index's
 * configuration stays in this file. `isKnownLemma` is the user's own
 * vocabulary and it is the validator rather than a hint: a table often offers
 * several analyses for one surface, and the one the reader already holds in
 * `user_words` is the one their word should fold onto — otherwise a word they
 * know under one lemma paints as unknown under another, and that array IS the
 * vocabulary identity.
 *
 * Null for a language with no table (Russian and Hindi today), which callers
 * read as "keep the surface form" rather than as a failure.
 */
export function resolveLemma(
  surface: string,
  language: string,
  isKnownLemma: (candidate: string) => boolean,
): string | null {
  const index = configureOnce();
  if (!index || !index.hasTable(language)) return null;
  return index.resolve(surface, language, isKnownLemma);
}

/* The surface -> lemma map the server asked for.
 *
 * Only entries that actually change something are returned: a surface that is
 * its own lemma is left out, because the server already defaults to the
 * surface and sending it back would double the payload to say nothing.
 *
 * `isKnownLemma` is the user's own vocabulary, and it goes first deliberately.
 * A table often offers several analyses for one surface, and the one the
 * learner already has in `user_words` is the one their Pre-Learn should fold
 * onto — otherwise a word they know under one lemma reappears as a target
 * under another, and `user_words` (whose text array IS the vocabulary
 * identity) slowly grows two spellings of the same word.
 */
export function lemmatizeSurfaces(
  surfaces: string[],
  language: string,
  isKnownLemma?: (candidate: string) => boolean,
): Record<string, string> {
  const index = configureOnce();
  const out: Record<string, string> = {};
  if (!index || !index.hasTable(language)) return out;

  for (const surface of surfaces) {
    let lemma: string | null = null;
    if (isKnownLemma) lemma = index.resolve(surface, language, isKnownLemma);
    if (!lemma) {
      const analyses = index.lookup(surface, language);
      lemma = analyses.length ? analyses[0].lemma : null;
    }
    if (lemma && lemma !== surface) out[surface] = lemma;
  }
  return out;
}
