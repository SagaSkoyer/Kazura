/* One word's dictionary entries, as a card: the headword with the word pop-up's
 * pronunciation control, then one dictionary entry — browsed with the pop-up's
 * own two controls. Shared by the Word Lookup page (one card per captured word)
 * and the shareable word page (`/dict/<code>/<word>`, one card), and the
 * headword links to that page.
 *
 * It used to stack everything: every entry of every installed dictionary, one
 * after another. For a lemma like 生 — five unrelated entries in each of
 * several dictionaries — that is a wall to scroll past rather than an answer,
 * and it was a second way of presenting the same data as the pop-up, on the one
 * page whose whole subject is the lookup. So this card now browses the same two
 * levels the pop-up does (`dictionary-senses.tsx`), through the same dropdown
 * (`browse-picker.tsx`):
 *
 *   - **Which dictionary** — named, with a dropdown listing every *other*
 *     dictionary that has this word. The store drops a dictionary with no entry
 *     for the lemma, so the card opens on the highest-priority one that
 *     actually knows it, in the order the user dragged their dictionaries into
 *     in Settings.
 *   - **Which entry** — ‹ 1/5 › steps through that dictionary's entries, and
 *     the count between the arrows is itself the dropdown, which lists them by
 *     headword and first gloss so a particular definition can be jumped to
 *     rather than stepped to. Every sense of the chosen entry is then shown;
 *     senses are what the entry means, not alternatives to each other.
 *
 * The pop-up's stepper is arrows alone because it sits over a sentence in a
 * fixed-height panel. Here there is room for the list, and it is the same
 * control either way.
 */

import { useEffect, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { BookOpen, ChevronLeft, ChevronRight } from "lucide-react";
import {
  memoLookupLemma,
  type DictionaryEntry,
  type DictionaryResult,
} from "@/lib/dictionary-store";
import { useForvoPronunciations } from "@/hooks/use-forvo";
import { PronunciationButtons, PronunciationList } from "@/components/word-pronunciation";
import { BrowsePicker } from "@/components/browse-picker";
import { useAuth } from "@/contexts/AuthContext";
import { wordUrl } from "@/lib/word-url";

export type WordMatch = {
  /** What was on screen. */
  surface: string;
  /** The dictionary form, when it differs from the surface. */
  lemma: string;
  /** The key a dictionary answered for, or null when none did. */
  matchedKey: string | null;
  /** null while the lookup is in flight. */
  results: DictionaryResult[] | null;
};

export function keysFor(word: { surface: string; lemma: string }): string[] {
  const keys = [word.lemma, word.surface, word.surface.toLowerCase()]
    .map((key) => key.normalize("NFKC").trim())
    .filter(Boolean);
  return Array.from(new Set(keys));
}

/** The first key any installed dictionary has an entry for. */
export async function lookupFirstHit(
  keys: string[],
): Promise<{ key: string | null; results: DictionaryResult[] }> {
  for (const key of keys) {
    try {
      const { results } = await memoLookupLemma(key);
      if (results.length) return { key, results };
    } catch (err) {
      console.warn("[kazura] word lookup failed for", key, err);
    }
  }
  return { key: null, results: [] };
}

/* How an entry is named in the entry dropdown: the headword it is filed under
 * when that differs from the word looked up (生 → なま, き, うぶ…), and its first
 * gloss, which for a Latin-script dictionary is the only thing telling two
 * entries apart. */
function entryLabel(entry: DictionaryEntry, key: string): string {
  const headword = entry.terms[0] || entry.readings[0] || "";
  const reading = entry.readings[0] || "";
  // The word looked up is the card's own heading — repeating it in all five
  // options is what pushes the part that tells them apart off the end.
  const filed = [headword === key ? "" : headword, reading && reading !== headword ? reading : ""]
    .filter(Boolean)
    .join(" · ");
  const gloss = entry.senses[0]?.gloss?.join("; ") || "";
  const parts = [filed, gloss].filter(Boolean);
  return parts.join(" — ") || filed || "Entry";
}

export function WordEntries({
  match,
  language,
  linkToPage = true,
  actions,
  badge,
  floating = false,
}: {
  match: WordMatch;
  language: string;
  /** Link the headword to its shareable page. Off on that page itself. */
  linkToPage?: boolean;
  /** A row of controls under the headword — the Comics pop-up's word-status
   *  buttons and Pickaxe. The Dictionary page and the word page pass none. */
  actions?: ReactNode;
  /** A pill beside the pronunciation control. */
  badge?: ReactNode;
  /** The Comics pop-up: over a page image, where the card needs its outline
   *  and the pop-up surface. On a page, tone alone separates it. */
  floating?: boolean;
}) {
  const key = match.matchedKey || match.lemma || match.surface;
  const href = linkToPage ? wordUrl(key, language) : null;
  // The pop-up's own pronunciation control, playing the dictionary form — the
  // word the reader's pop-up plays too (its base form, not the surface).
  const forvo = useForvoPronunciations(key, language);
  // Synthesized speech needs a session, so a signed-out visitor to the word
  // page is offered the recordings alone, and no speaker when there are none.
  const { isAuthenticated } = useAuth();
  const canPlay = isAuthenticated || forvo.pronunciations.length > 0;
  const [showPronunciations, setShowPronunciations] = useState(false);
  const stopAudio = forvo.stop;
  useEffect(() => stopAudio, [stopAudio]);

  const groups = match.results || [];
  const [source, setSource] = useState(0);
  const [index, setIndex] = useState(0);

  /* Back to dictionary 1, entry 1 when the card is given another word — or the
     same word's answers again, which is what the Word Lookup page's second
     pass lands (a lemma the browser's table resolved after the surface was
     already on screen). A stale index means nothing in a different list. */
  const resetKey = `${match.surface}\u0000${match.matchedKey}\u0000${groups.length}`;
  useEffect(() => {
    setSource(0);
    setIndex(0);
  }, [resetKey]);

  const safeSource = Math.min(source, Math.max(0, groups.length - 1));
  const group = groups[safeSource];
  const entries = group?.entries ?? [];
  const safeIndex = Math.min(index, Math.max(0, entries.length - 1));
  const entry = entries[safeIndex];
  const many = entries.length > 1;
  const step = (delta: number) => setIndex((i) => (i + delta + entries.length) % entries.length);

  // What this entry is filed under, when it differs from the word looked up —
  // the disambiguator that makes stepping through 生's entries legible.
  const headword = entry ? entry.terms[0] || entry.readings[0] || "" : "";
  const reading = entry?.readings[0] || "";
  const showHeadword = headword && headword !== key;
  const showReading = reading && reading !== headword;

  return (
    <section
      className={`rounded-2xl border p-4 sm:p-5 space-y-3 ${
        floating
          ? "bg-card"
          : "border-transparent bg-ui-bg-secondary [.color-scheme-contrast_&]:border-border"
      }`}
    >
      <div>
        <div className="flex flex-wrap items-center gap-x-2">
          {href ? (
            <Link
              href={href}
              className="font-reader text-2xl underline-offset-4 hover:underline"
              title="Open this word's page"
            >
              {key}
            </Link>
          ) : (
            <span className="font-reader text-2xl">{key}</span>
          )}
          {canPlay && (
            <PronunciationButtons
              forvo={forvo}
              expanded={showPronunciations}
              onToggle={() => setShowPronunciations(!showPronunciations)}
            />
          )}
          {badge}
        </div>
        {actions && <div className="mt-2 flex items-center gap-1">{actions}</div>}
        {canPlay && showPronunciations && (
          <PronunciationList forvo={forvo} tts={isAuthenticated} />
        )}
      </div>

      {entry && (
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-ui-border-soft pt-3">
            <div className="flex min-w-0 items-center gap-1.5">
              <BookOpen className="h-3.5 w-3.5 shrink-0 text-foreground/40" />
              <BrowsePicker
                options={groups.map((candidate, i) => ({
                  id: candidate.dictionaryId,
                  label: candidate.title || `Dictionary ${i + 1}`,
                  count: candidate.entries.length,
                }))}
                value={safeSource}
                onChange={(i) => {
                  setSource(i);
                  // Entry 1 of the dictionary just picked — the old index means
                  // nothing in a different list of entries.
                  setIndex(0);
                }}
                label={group.title || "Dictionary"}
                title={group.title || "Dictionary"}
                resetKey={resetKey}
                align="start"
                triggerClassName="text-xs font-medium uppercase tracking-wide text-muted-foreground transition-colors hover:text-foreground"
              />
            </div>
            {many && (
              <div className="ml-auto flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => step(-1)}
                  className="rounded p-0.5 text-foreground/30 transition-colors hover:bg-ui-surface-hover hover:text-foreground/70"
                  aria-label="Previous dictionary entry"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <BrowsePicker
                  options={entries.map((candidate, i) => ({
                    id: i,
                    label: `${i + 1}. ${entryLabel(candidate, key)}`,
                    count: candidate.senses.length,
                  }))}
                  value={safeIndex}
                  onChange={setIndex}
                  label={`${safeIndex + 1}/${entries.length}`}
                  title="Pick an entry"
                  ariaLabel="Pick a dictionary entry"
                  // Wider and taller than the pop-up's: these options carry a
                  // gloss, and the page has the room the pop-up does not.
                  menuClassName="max-h-72 min-w-[14rem] max-w-[26rem]"
                  resetKey={resetKey}
                  triggerClassName="px-0.5 text-xs tabular-nums text-foreground/50 transition-colors hover:text-foreground/80"
                />
                <button
                  type="button"
                  onClick={() => step(1)}
                  className="rounded p-0.5 text-foreground/30 transition-colors hover:bg-ui-surface-hover hover:text-foreground/70"
                  aria-label="Next dictionary entry"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            )}
          </div>

          <div className="space-y-1">
            {(showHeadword || showReading) && (
              <p className="font-reader text-sm text-foreground/55">
                {showHeadword && headword}
                {showHeadword && showReading ? " · " : ""}
                {showReading && reading}
              </p>
            )}
            {/* Every sense, uncapped: some entries have a dozen, and a sense is
                part of what the entry means rather than an alternative to the
                others — the entry dropdown above is where alternatives live. */}
            <ol className="space-y-0.5 text-sm">
              {entry.senses.map((sense, i) => (
                <li key={i} className="leading-snug">
                  {entry.senses.length > 1 && (
                    <span className="mr-1 text-2xs tabular-nums text-foreground/30">
                      {i + 1}.
                    </span>
                  )}
                  {sense.pos?.length ? (
                    <span className="mr-1 text-2xs italic text-foreground/40">
                      {sense.pos.join(", ")}
                    </span>
                  ) : null}
                  {(sense.gloss || []).join("; ")}
                  {/* Usage notes qualify the sense rather than being one, so
                      they sit under it, muted and unnumbered — the same as
                      .swp__sense-note in the extension's copy of this panel. */}
                  {sense.notes?.map((note, j) => (
                    <span key={j} className="mt-px block text-xs text-foreground/50">
                      {note}
                    </span>
                  ))}
                </li>
              ))}
            </ol>
          </div>
        </>
      )}
    </section>
  );
}
