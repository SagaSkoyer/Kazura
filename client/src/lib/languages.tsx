import React from "react";

export interface Language {
  name: string;
  flag: React.ReactNode;
}

export const LANGUAGES: Language[] = [
  {
    name: "Japanese",
    flag: (
      <svg className="flag-svg w-5 h-3" viewBox="0 0 3 2">
        <rect width="3" height="2" fill="white"/>
        <circle cx="1.5" cy="1" r="0.6" fill="#bc002d"/>
      </svg>
    ),
  },
  {
    name: "Spanish",
    flag: (
      <svg className="flag-svg w-5 h-3" viewBox="0 0 3 2">
        <rect width="3" height="0.67" fill="#aa151b"/>
        <rect y="0.67" width="3" height="0.67" fill="#f1bf00"/>
        <rect y="1.33" width="3" height="0.67" fill="#aa151b"/>
      </svg>
    ),
  },
  {
    name: "French",
    flag: (
      <svg className="flag-svg w-5 h-3" viewBox="0 0 3 2">
        <rect width="1" height="2" fill="#0055a4"/>
        <rect x="1" width="1" height="2" fill="white"/>
        <rect x="2" width="1" height="2" fill="#ef4135"/>
      </svg>
    ),
  },
  {
    name: "German",
    flag: (
      <svg className="flag-svg w-5 h-3" viewBox="0 0 3 2">
        <rect width="3" height="0.67" fill="#000000"/>
        <rect y="0.67" width="3" height="0.67" fill="#dd0000"/>
        <rect y="1.33" width="3" height="0.67" fill="#ffce00"/>
      </svg>
    ),
  },
  {
    name: "Mandarin",
    flag: (
      <svg className="flag-svg w-5 h-3" viewBox="0 0 30 20">
        <rect width="30" height="20" fill="#de2910"/>
        <polygon points="5,1.6 6.2,5.2 2.3,3.2 7.7,3.2 3.8,5.2" fill="#ffde00"/>
        <polygon points="10,0.6 10.6,2.2 9,1.2 11,1.2 9.4,2.2" fill="#ffde00"/>
        <polygon points="12,2.6 12.6,4.2 11,3.2 13,3.2 11.4,4.2" fill="#ffde00"/>
        <polygon points="12,5.6 12.6,7.2 11,6.2 13,6.2 11.4,7.2" fill="#ffde00"/>
        <polygon points="10,7.6 10.6,9.2 9,8.2 11,8.2 9.4,9.2" fill="#ffde00"/>
      </svg>
    ),
  },
  {
    name: "Russian",
    flag: (
      <svg className="flag-svg w-5 h-3" viewBox="0 0 3 2">
        <rect width="3" height="0.67" fill="#FFFFFF"/>
        <rect y="0.67" width="3" height="0.67" fill="#0039A6"/>
        <rect y="1.33" width="3" height="0.67" fill="#D52B1E"/>
      </svg>
    ),
  },
  {
    name: "Korean",
    flag: (
      <svg className="flag-svg w-5 h-3" viewBox="0 0 3 2">
        <rect width="3" height="2" fill="#fff"/>
        <circle cx="1.5" cy="1" r="0.5" fill="#0047a0"/>
        <path d="M1.084,1.2774A0.5,0.5 0 0,1 1.916,0.7226A0.25,0.25 0 0,1 1.5,1A0.25,0.25 0 0,0 1.084,1.2774Z" fill="#cd2e3a"/>
        {/* Trigrams, clockwise from the hoist top: geon, gam, gon, ri. */}
        <g fill="#000">
          <g transform="translate(0.768,0.512) rotate(-56.31)">
            <rect x="-0.4" y="-0.24" width="0.8" height="0.12"/>
            <rect x="-0.4" y="-0.06" width="0.8" height="0.12"/>
            <rect x="-0.4" y="0.12" width="0.8" height="0.12"/>
          </g>
          <g transform="translate(2.232,0.512) rotate(56.31)">
            <rect x="-0.4" y="-0.24" width="0.33" height="0.12"/>
            <rect x="0.07" y="-0.24" width="0.33" height="0.12"/>
            <rect x="-0.4" y="-0.06" width="0.8" height="0.12"/>
            <rect x="-0.4" y="0.12" width="0.33" height="0.12"/>
            <rect x="0.07" y="0.12" width="0.33" height="0.12"/>
          </g>
          <g transform="translate(0.768,1.488) rotate(56.31)">
            <rect x="-0.4" y="-0.24" width="0.8" height="0.12"/>
            <rect x="-0.4" y="-0.06" width="0.33" height="0.12"/>
            <rect x="0.07" y="-0.06" width="0.33" height="0.12"/>
            <rect x="-0.4" y="0.12" width="0.8" height="0.12"/>
          </g>
          <g transform="translate(2.232,1.488) rotate(-56.31)">
            <rect x="-0.4" y="-0.24" width="0.33" height="0.12"/>
            <rect x="0.07" y="-0.24" width="0.33" height="0.12"/>
            <rect x="-0.4" y="-0.06" width="0.33" height="0.12"/>
            <rect x="0.07" y="-0.06" width="0.33" height="0.12"/>
            <rect x="-0.4" y="0.12" width="0.33" height="0.12"/>
            <rect x="0.07" y="0.12" width="0.33" height="0.12"/>
          </g>
        </g>
      </svg>
    ),
  },
  {
    name: "Italian",
    flag: (
      <svg className="flag-svg w-5 h-3" viewBox="0 0 3 2">
        <rect width="1" height="2" fill="#009246"/>
        <rect x="1" width="1" height="2" fill="white"/>
        <rect x="2" width="1" height="2" fill="#ce2b37"/>
      </svg>
    ),
  },
  {
    name: "Portuguese",
    flag: (
      <svg className="flag-svg w-5 h-3" viewBox="0 0 3 2">
        <rect width="3" height="2" fill="#f00"/>
        <rect width="1.2" height="2" fill="#060"/>
        {/* Armillary sphere and shield, simplified for a 20px-wide render. */}
        <circle cx="1.2" cy="1" r="0.4" fill="none" stroke="#ffe900" strokeWidth="0.1"/>
        <ellipse cx="1.2" cy="1" rx="0.4" ry="0.14" fill="none" stroke="#ffe900" strokeWidth="0.07"/>
        <path d="M1.05,0.82h0.3v0.22a0.15,0.15 0 0,1 -0.3,0z" fill="#fff" stroke="#d00" strokeWidth="0.07"/>
        <circle cx="1.2" cy="0.99" r="0.05" fill="#039"/>
      </svg>
    ),
  },
  {
    name: "Hindi",
    flag: (
      <svg className="flag-svg w-5 h-3" viewBox="0 0 3 2">
        <rect width="3" height="0.67" fill="#FF9933"/>
        <rect y="0.67" width="3" height="0.67" fill="white"/>
        <rect y="1.33" width="3" height="0.67" fill="#138808"/>
        <circle cx="1.5" cy="1" r="0.2" fill="#000080" fillOpacity="0.8"/>
      </svg>
    ),
  },
];

/** The language a user reads translations IN — `users.native_language`.
 *
 * Not to be confused with `lastLanguage`, which is the language they are
 * *learning*; the two are opposite ends of every translation. Anything that
 * labels translated content ("<language> Meaning") should resolve it through
 * here rather than saying "English", which is what the whole app assumed
 * before the column existed.
 *
 * English is the fallback because that is what every translation cached before
 * the column existed was written in, and the server's own resolver
 * (`native_language()` in routes.py) falls back the same way.
 */
export function nativeLanguageOf(user: unknown): string {
  return (user as { nativeLanguage?: string } | null)?.nativeLanguage || "English";
}

/** Study languages withheld from every picker, without being removed.
 *
 * These are not unsupported — the server parses them, the Anki note types
 * exist, TTS is configured — they are *not finished*, and shipping a picker
 * entry is a promise the rest of the pipeline cannot keep yet:
 *
 * - **Russian** and **Hindi** have no lemma table (`LEMMA_TABLE_URLS` in
 *   `extension/config.js` carries both commented out). The reader is fine —
 *   its lemmas come from the server parse — but the extension's video surfaces
 *   paint known-state from the local table and degrade to exact-match without
 *   one. In two heavily inflected languages that means a learner who knows
 *   `книга` sees `книгу`/`книги`/`книге` painted unknown. Their reading field
 *   is undefined too: the annotation prompt in `gemini_client.py` names a
 *   romanization rule for Latin, Japanese, Mandarin and Korean, and Cyrillic
 *   and Devanagari fall through every branch.
 * - **English** was never a study language here. It has no `LANGUAGE_TO_ISO`
 *   entry (so Forvo and the ISO-keyed paths cannot resolve it), no Anki
 *   variant beyond the default, and no flag in `LANGUAGES` below. It appears
 *   in the extension only as a *native* language, which is a different axis
 *   and stays available.
 *
 * Withheld, not deleted: every one of these is a table or a prompt line away
 * from working, and the code behind them is expected to be switched back on.
 * To re-enable one, delete it from this set (and, for English, give it a
 * `LANGUAGES` entry and a server ISO code first).
 *
 * An account already set to one of these keeps working — the server, the
 * reader and `LanguageFlag` in `header.tsx` all still know the language. It
 * simply cannot be picked again once switched away from.
 */
export const WITHHELD_STUDY_LANGUAGES: ReadonlySet<string> = new Set([
  "English",
  "Russian",
  "Hindi",
]);

/** Study languages a user may actually choose. Every picker reads this. */
export const SELECTABLE_LANGUAGES: Language[] = LANGUAGES.filter(
  (language) => !WITHHELD_STUDY_LANGUAGES.has(language.name),
);

/** Names only, for the pickers that render their own flags (`header.tsx`). */
export const SELECTABLE_LANGUAGE_NAMES: string[] = SELECTABLE_LANGUAGES.map(
  (language) => language.name,
);

/** Study languages whose tokens carry a `reading`, and the test for one.
 *
 * A reading answers "how is this pronounced?" for a script that does not say
 * so, which is true of exactly the two logographic languages here. Hangul,
 * Cyrillic, Devanagari and the Latin alphabet all spell out their own
 * pronunciation, so a reading there is either a verbatim copy of the word
 * (the Latin-script languages were literally asked to "repeat the surface
 * form as-is") or a second spelling in an alphabet the learner is trying to
 * stop needing (Korean's romanization).
 *
 * The server no longer requests one for the others — `READING_LANGUAGES` in
 * `python-server/gemini_client.py` is the same list, and the extension's
 * `KazuraWordPopup` carries it a third time (`hasReading` in
 * `extension/word-popup.js`). One rule, three places; change them together.
 *
 * This gates *display*, not just the request, and has to: `sentences` rows are
 * content-hashed and shared, so lines parsed before the change keep their
 * readings and are never re-parsed. Without the check a Korean or Spanish
 * sentence cached earlier would still paint one.
 *
 * Distinct from the user's `hide_reading` preference, which hides a reading
 * that legitimately exists. This says the language has none at all.
 */
export const READING_LANGUAGES: ReadonlySet<string> = new Set([
  "Japanese",
  "Mandarin",
]);

export function languageHasReading(language?: string | null): boolean {
  if (!language) return false;
  if (READING_LANGUAGES.has(language)) return true;
  // `sentence_language` is normally one of the full names above, but older
  // rows and the extension's callers can carry an ISO code or "Chinese".
  const value = language.trim().toLowerCase();
  return (
    value.startsWith("ja") || value.startsWith("jp") ||
    value.startsWith("zh") || value.startsWith("mandarin") ||
    value.startsWith("chinese") || value === "cmn"
  );
}
