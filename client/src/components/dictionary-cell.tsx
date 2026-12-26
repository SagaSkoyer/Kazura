import { LOOKUP_FAILED, retryGloss, type GlossLookup } from "@/hooks/use-pre-learn-glosses";

/* How many of an entry's senses the cell shows before it stops. A JMdict-style
 * entry can carry a dozen, and a table row that grows to a dozen lines stops
 * being a table; the rest are on the tooltip, unannounced — a "+N more" line
 * would cost one of the two lines to say nothing the hover does not. */
const MAX_SENSES = 2;

/** The dictionary column: the first dictionary in the user's priority order
 *  that actually defines the word, one sense per line rather than everything run together
 *  behind a clamp. Each line truncates on its own, so a row is at most
 *  MAX_SENSES lines tall whatever the entry holds, and the whole entry —
 *  numbered there, since a tooltip has no line to count for you — sits on the
 *  hover.
 *
 *  The dictionary's own name is deliberately absent from the cell — it stays
 *  on the tooltip. A word with no entry is a dash rather than an empty cell —
 *  "your dictionaries do not have this" is an answer, and one a still-running
 *  lookup must not be mistaken for, which is what the skeleton below is for.
 *
 *  A FAILED lookup is neither of those and gets its own state. Rendering it as
 *  a skeleton is what let a transient worker error sit on screen as a spinner
 *  that never resolved; rendering it as a dash would be a lie about what the
 *  dictionaries hold. So it says so, and offers the retry — which is cheap,
 *  local and usually succeeds, since what fails here is contention rather than
 *  the word.
 *
 *  Shared by the Pre-Learn results word-choice step and the Vocabulary page;
 *  keep them on this one component rather than forking it. Both hosts put this
 *  cell in a `table-fixed` table, and have to: the per-sense `truncate` below
 *  sets `white-space: nowrap`, which under auto layout sizes the column to the
 *  longest sense the page holds and pushes the table into a horizontal
 *  scrollbar. A width on the `<th>` is only a hint the browser drops there. */
export function DictionaryCell({ word, entry }: { word: string; entry: GlossLookup | undefined }) {
  if (entry === undefined) {
    return (
      <div className="space-y-1 py-[3px]" aria-label="Looking up definition">
        <div className="reader-skeleton h-[11px] w-full" />
        <div className="reader-skeleton h-[11px] w-2/3" />
      </div>
    );
  }
  if (entry === LOOKUP_FAILED) {
    return (
      <button
        type="button"
        onClick={() => retryGloss(word)}
        title="The dictionary store could not be read for this word. Press to try again."
        className="text-muted-foreground underline underline-offset-2 hover:text-foreground"
      >
        Lookup failed — retry
      </button>
    );
  }
  if (entry === null) {
    return <span className="text-muted-foreground/50">-</span>;
  }
  const tooltip = [
    entry.dictionary,
    ...entry.senses.map((s, i) => (entry.senses.length > 1 ? `${i + 1}. ${s}` : s)),
  ].filter(Boolean).join("\n");
  return (
    <div title={tooltip}>
      {entry.senses.slice(0, MAX_SENSES).map((sense, i) => (
        <div key={i} className="truncate">{sense}</div>
      ))}
    </div>
  );
}
