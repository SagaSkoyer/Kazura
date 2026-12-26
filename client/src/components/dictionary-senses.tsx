/* The dictionary block inside the word popup.
 *
 * Sits below the AI contextual translation on purpose: the translation is what
 * the word means *here*, which is the more useful thing when reading, and the
 * dictionary is the reference behind it.
 *
 * Two levels of stepping, and they are different questions:
 *
 *   - **Which dictionary** — the header is the dictionary's name (the catalog's
 *     `dictionaries.title`, or the user's own rename of it, which is typed in
 *     the Dictionaries list in Settings rather than here), with a dropdown
 *     listing every *other* dictionary that has this word (`BrowsePicker`,
 *     shared with the Dictionary page's entries card). Only dictionaries
 *     with an entry appear, so the block opens on the highest-priority one that
 *     actually knows the lemma rather than on the highest-priority one full stop. Priority is the order the
 *     user dragged their dictionaries into in Settings.
 *   - **Which entry** — ‹ › steps through that one dictionary's entries. A lemma
 *     like 生 resolves to five unrelated entries (なま, き, うぶ, せい, いく), and
 *     stacking them all would bury the sentence's actual sense.
 *
 * It renders in three places, and only the senses are in its own flow: the
 * name (the switcher) and the entry's headword are portalled into `headTarget`,
 * right-aligned opposite Base Form in the popover's reference header, and the
 * ‹ 1/5 › stepper into `navTarget`, centred in the popover's reserved foot row
 * beside the frequency stars. Same layout as the extension's copy
 * (`dictHeadSlot` / `dictNavSlot` in extension/word-popup.js). A part whose
 * target is not mounted yet renders nothing until it is.
 *
 * Renders nothing at all when no dictionary is installed or the lemma misses,
 * so the popup keeps its existing shape for users who never install one.
 */

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useDictionaryLookup } from "@/hooks/use-dictionary-lookup";
import { BrowsePicker } from "@/components/browse-picker";

function formatDictionaryEntry(entry: any): string {
  if (!entry) return "";
  const headword = entry.terms?.[0] || entry.readings?.[0] || "";
  const reading = entry.readings?.[0] || "";
  const bits = [];
  if (headword) bits.push(headword);
  if (reading && reading !== headword) bits.push(reading);
  const senseList = entry.senses || [];
  const senses = senseList
    .map((sense: any, idx: number) => {
      const pos = sense.pos?.length ? `[${sense.pos.join(", ")}] ` : "";
      const gloss = (sense.gloss || []).join("; ");
      return gloss ? `${senseList.length > 1 ? `${idx + 1}. ` : ""}${pos}${gloss}` : "";
    })
    .filter(Boolean);
  return [bits.join(" - "), senses.join("\n")].filter(Boolean).join("\n");
}

export function DictionarySenses({
  lemma,
  onSelectionChange,
  headTarget,
  navTarget,
}: {
  lemma?: string;
  onSelectionChange?: (definition: string) => void;
  headTarget?: HTMLElement | null;
  navTarget?: HTMLElement | null;
}) {
  const { groups } = useDictionaryLookup(lemma);
  const [source, setSource] = useState(0);
  const [index, setIndex] = useState(0);

  // Reset when the popup moves to another word, otherwise the carousel opens
  // partway through the new word's entries — and, now, possibly in a dictionary
  // that does not even have the new lemma. (The dropdown closes itself: it is
  // given the lemma as its reset key.)
  useEffect(() => {
    setSource(0);
    setIndex(0);
  }, [lemma]);

  const safeSource = Math.min(source, Math.max(0, groups.length - 1));
  const group = groups[safeSource];
  const entries = group?.entries ?? [];
  const safeIndex = Math.min(index, Math.max(0, entries.length - 1));
  const entry = entries[safeIndex];
  const selectedDefinition = useMemo(() => formatDictionaryEntry(entry), [entry]);

  useEffect(() => {
    onSelectionChange?.(selectedDefinition);
  }, [onSelectionChange, selectedDefinition]);

  if (!lemma || !entry) return null;

  /* What a dictionary is called here — the store already applies the rename
   * mirror on the way out of every lookup, so this is just `title`. The rename
   * itself is typed in the Dictionaries list in Settings. */
  const nameOf = (candidate: { title: string }) => candidate.title;

  const many = entries.length > 1;
  const step = (delta: number) =>
    setIndex((i) => (i + delta + entries.length) % entries.length);

  // The headword this entry is filed under, when it differs from what was
  // clicked — the disambiguator that makes stepping through 生's entries legible.
  const headword = entry.terms[0] || entry.readings[0] || "";
  const reading = entry.readings[0] || "";
  const showHeadword = headword && headword !== lemma;
  const showReading = reading && reading !== headword;

  // Where the word "Dictionary" used to be. With one dictionary the name is a
  // plain label; with more it is the switch between them.
  const head = (
    <>
      <BrowsePicker
        options={groups.map((candidate, i) => ({
          id: candidate.dictionaryId,
          label: nameOf(candidate) || `Dictionary ${i + 1}`,
          count: candidate.entries.length,
        }))}
        value={safeSource}
        onChange={(i) => {
          setSource(i);
          // Entry 1 of the dictionary just picked — the old index means
          // nothing in a different list of entries.
          setIndex(0);
        }}
        label={nameOf(group) || "Dictionary"}
        title={nameOf(group) || "Dictionary"}
        resetKey={lemma}
        className="mb-0.5"
        // No hover recolour: this has to read as the same grey, at the same
        // size, as "Base Form" beside it. The chevron is the affordance.
        triggerClassName="text-2xs font-semibold uppercase tracking-wide text-foreground/35"
      />
      {(showHeadword || showReading) && (
        // Given the base form's line box (0.875rem at the inherited 1.5) so it
        // sits level with the base form across the row.
        <p className="max-w-full break-words font-reader text-[calc(0.75rem*var(--reader-text-scale,1))] leading-[calc(0.875rem*1.5*var(--reader-text-scale,1))] text-foreground/55">
          {showHeadword && headword}
          {showHeadword && showReading ? " · " : ""}
          {showReading && reading}
        </p>
      )}
    </>
  );

  const nav = many && (
    <div className="flex items-center gap-0.5">
      <button
        type="button"
        onClick={() => step(-1)}
        className="rounded p-0.5 text-foreground/30 transition-colors hover:bg-muted hover:text-foreground/70"
        aria-label="Previous dictionary entry"
      >
        <ChevronLeft className="h-3 w-3" />
      </button>
      <span className="text-2xs tabular-nums text-foreground/35">
        {safeIndex + 1}/{entries.length}
      </span>
      <button
        type="button"
        onClick={() => step(1)}
        className="rounded p-0.5 text-foreground/30 transition-colors hover:bg-muted hover:text-foreground/70"
        aria-label="Next dictionary entry"
      >
        <ChevronRight className="h-3 w-3" />
      </button>
    </div>
  );

  return (
    <>
      {headTarget && createPortal(head, headTarget)}
      {navTarget && nav && createPortal(nav, navTarget)}

      {/* Every sense, uncapped: some entries have a dozen and silently dropping
          them is worse than a scroll, and the pop-up's body is the one scroller
          (it is a fixed height, so a list capped here would be a second
          scrollbar inside the first). Font size scales with the reader text
          size setting (--reader-text-scale), same as the rest of the pop-up.
          pt-0.5 rather than mt-0.5: this is a direct child of the popover
          body's space-y-2, which would override a margin, and the 2px on top
          of its 8px is what puts the senses half a line under the header. */}
      <ol className="space-y-1 pt-0.5 text-[calc(0.875rem*var(--reader-text-scale,1))]">
        {entry.senses.map((sense, i) => (
          <li key={i} className="leading-snug">
            {entry.senses.length > 1 && (
              <span className="mr-1 text-2xs tabular-nums text-foreground/30">{i + 1}.</span>
            )}
            {sense.pos && sense.pos.length > 0 && (
              <span className="mr-1 text-2xs italic text-foreground/40">
                {sense.pos.join(", ")}
              </span>
            )}
            <span>{sense.gloss.join("; ")}</span>
            {/* Usage notes qualify the sense rather than being one, so they sit
                under it, muted and unnumbered — the same as .swp__sense-note in
                the extension's copy of this panel. */}
            {sense.notes?.map((note, j) => (
              <span key={j} className="mt-px block text-[0.82em] text-foreground/50">
                {note}
              </span>
            ))}
          </li>
        ))}
      </ol>
    </>
  );
}
