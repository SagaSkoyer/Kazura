import { softSelectContent, softSelectTrigger } from "@/components/ui/select";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useLocation, useRoute } from "wouter";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  ArrowLeft,
  Check,
  Download,
  EyeOff,
  GraduationCap,
  Loader2,
  Pickaxe,
  RefreshCw,
  Sparkles,
  Wand2,
  X,
} from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import { apiRequest } from "@/lib/queryClient";
import { useQueryClient } from "@tanstack/react-query";
import { ingestUserWordsRow, wordStatesKey } from "@/lib/word-states";
import { pollPreLearnJob } from "@/lib/pre-learn-job";
import { ensureLemmaTable, lemmatizeSurfaces } from "@/lib/lemma-index";
import { useToast } from "@/hooks/use-toast";
import { usePreLearnGlosses, LOOKUP_FAILED, type GlossLookup } from "@/hooks/use-pre-learn-glosses";
import { DictionaryCell } from "@/components/dictionary-cell";
import type { PreLearnRow, PreLearnResponse, InScopeWord } from "@/components/pre-learn-dialog";
import { PreLearnCoverage } from "@/components/pre-learn-coverage";
import { PreLearnExportDialog } from "@/components/pre-learn-export-dialog";
import { MarkAllPreLearnedButton } from "@/components/mark-all-pre-learned-button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Slider } from "@/components/ui/slider";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

// Frequency tiers for the "include words at or more common than this tier"
// filter. Each tier's `cap` is exclusive: e.g. selecting "Common - Top 10k"
// keeps rows whose `frequency_community_dictionary` is < 10000.
const FREQUENCY_TIERS = [
  { value: "5000",  label: "Very Common - Top 5k",  cap: 5000  },
  { value: "10000", label: "Common - Top 10k",      cap: 10000 },
  { value: "20000", label: "Standard - Top 20k",    cap: 20000 },
  { value: "30000", label: "Uncommon - Top 30k",    cap: 30000 },
  { value: "40000", label: "Rare - Top 40k",        cap: 40000 },
] as const;

// How the word list is ordered, and therefore which words the "Words to learn"
// slider keeps when it cuts the list short. Each option reads a field the rows
// already carry, so switching order costs nothing — except "document", whose
// count is over a different span and may have to be fetched once (see
// `loadDocumentCounts`).
type OrderKey = "selection" | "document" | "global" | "appearance";

const ORDER_OPTIONS: { value: OrderKey; label: string }[] = [
  { value: "selection",  label: "Most common in selection" },
  { value: "document",   label: "Most common in document" },
  { value: "global",     label: "Most common globally" },
  { value: "appearance", label: "Order appearing in text" },
];

// Sorted last, whichever direction: a word with no number for the chosen key
// should sit at the end of the list rather than at the front of it, because the
// front is what the slider keeps.
const NO_KEY = Number.MAX_SAFE_INTEGER;

/* Order rows by whole word-groups.
 *
 * Rows are grouped by word first and the groups are what get sorted, so a
 * word's example rows stay adjacent — each row repeats the word and its
 * dictionary entry, and a sort that interleaved two words would scatter one
 * word's cards down the table.
 * The sort is stable within a tie (`i` is the group's original position), so
 * equally common words keep the order the server produced.
 */
function orderRows(
  rows: MutableRow[],
  order: OrderKey,
  docCounts: Record<string, number> | null,
): MutableRow[] {
  const groups = new Map<string, MutableRow[]>();
  for (const r of rows) {
    const g = groups.get(r.word);
    if (g) g.push(r);
    else groups.set(r.word, [r]);
  }

  const decorated = Array.from(groups.entries()).map(([word, wordRows], i) => {
    const first = wordRows[0];
    let key: number;
    switch (order) {
      case "selection":
        // Occurrences in the analyzed range. Descending, hence the negation.
        key = -(first.occurrences ?? 0);
        break;
      case "document":
        // Occurrences in the whole work. `docCounts` is null while it loads,
        // and stays null when the range already WAS the whole document — in
        // both cases the range's own count is the honest stand-in, and in the
        // second it is the identical number.
        key = -(docCounts ? docCounts[word] ?? 0 : first.occurrences ?? 0);
        break;
      case "global":
        // A community-dictionary frequency RANK: 1 is the most common word in
        // the language, so this one sorts ascending.
        key = typeof first.frequencyCommunityDictionary === "number"
          ? first.frequencyCommunityDictionary
          : NO_KEY;
        break;
      case "appearance":
        key = typeof first.firstIndex === "number" ? first.firstIndex : NO_KEY;
        break;
    }
    return { wordRows, key, i };
  });

  decorated.sort((a, b) => a.key - b.key || a.i - b.i);
  return decorated.flatMap((d) => d.wordRows);
}

type WordStatus = "known" | "learning" | "ignored" | "pre_learned" | "unknown";
type CachedResult = PreLearnResponse & {
  documentTitle?: string;
  /** Panel state persisted alongside the rows — see the load effect. */
  ui?: {
    orderBy?: OrderKey;
    deckOrderBy?: OrderKey;
    wordsLimit?: number | null;
    lockedLimit?: number | null;
    examplesPerWord?: number;
  };
};

// ─── Status icon config (matches saved-sentences.tsx) ─────────────────────────
const STATUS_CONFIG: Record<
  Exclude<WordStatus, "unknown">,
  { icon: React.ElementType; label: string; listType: string; color: string }
> = {
  pre_learned: { icon: Sparkles,      label: "Pre-Learned", listType: "pre_learned", color: "text-amber-500" },
  learning:    { icon: GraduationCap, label: "Learning",    listType: "learning",    color: "text-blue-500"  },
  known:       { icon: Check,         label: "Known",       listType: "known",       color: "text-green-500" },
  ignored:     { icon: EyeOff,        label: "Ignored",     listType: "blocked",     color: "text-gray-400"  },
};

// ─── Types for local mutable rows ─────────────────────────────────────────────
type MutableRow = PreLearnRow & {
  _id: number;         // stable key, never changes
  // The status this word had when the run classified it. The status filters
  // read THIS, not the live `status`, so marking a word Known from its row does
  // not make the row vanish under the pointer mid-edit — the same stability the
  // old server-side skip had, where the list was decided once and then stayed
  // put. Persisted with the row so a refresh doesn't re-snapshot and hide the
  // work the user just did.
  _initialStatus: WordStatus;
  refreshing?: boolean;
};

let _nextId = 0;
function addIds(rows: (PreLearnRow & Partial<MutableRow>)[]): MutableRow[] {
  return rows.map((r) => ({
    ...r,
    _id: _nextId++,
    _initialStatus: r._initialStatus ?? ((r.status as WordStatus) || "unknown"),
  }));
}

/* Insert new rows immediately after the last row of the word they belong to.
 *
 * The row array has to stay grouped by word, because `orderRows` sorts WORD
 * GROUPS and takes each group's position from where its first row sits — which
 * is the tiebreaker whenever two words share a sort key (equal occurrence
 * counts, or an ordering with no key at all). Appending an extra example to the
 * end of the array left a word's cards split across it: the word held its place
 * only through its original first row, so removing that one card jumped the
 * whole word to the bottom of the table. A card is removed one at a time and
 * must move nothing else, so the array is kept contiguous instead.
 */
function insertRowsByWord(
  rows: MutableRow[],
  additions: Map<string, MutableRow[]>,
): MutableRow[] {
  const lastIndex = new Map<string, number>();
  rows.forEach((r, i) => { if (additions.has(r.word)) lastIndex.set(r.word, i); });

  const out: MutableRow[] = [];
  rows.forEach((r, i) => {
    out.push(r);
    if (lastIndex.get(r.word) === i) out.push(...additions.get(r.word)!);
  });
  // A word with no row left to sit beside (it was filtered out from under the
  // request) goes on the end rather than being dropped.
  for (const [word, extra] of Array.from(additions.entries())) {
    if (!lastIndex.has(word)) out.push(...extra);
  }
  return out;
}

// Render text containing <b>...</b> tags with the wrapped portion bolded and
// given a faint accent-color highlight (matches the reader word-highlight).
// color-mix keeps the tint theme-aware (cream / dark / B&W). UI only — the
// exported Anki cards are unaffected.
function renderWithBold(text: string | undefined | null): React.ReactNode {
  if (!text) return text ?? "";
  const parts = text.split(/(<b>[\s\S]*?<\/b>)/g);
  return parts.map((part, i) => {
    const m = part.match(/^<b>([\s\S]*?)<\/b>$/);
    return m ? (
      <b
        key={i}
        className="rounded bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-[3px] py-[1px]"
      >
        {m[1]}
      </b>
    ) : (
      <span key={i}>{part}</span>
    );
  });
}

/* The community-dictionary frequency rank, to the nearest thousand.
 *
 * The exact rank is false precision — nothing downstream distinguishes the
 * 8,412th most common word from the 8,700th — and the thousand is the unit the
 * tier filter above the table is already set in, so the column and the filter
 * read in the same numbers. Anything inside the first thousand rounds to zero,
 * which would read as "no rank"; those say "<1,000" instead. */
function formatGlobalFrequency(rank: number | null | undefined): string {
  if (typeof rank !== "number") return "-";
  if (rank < 1000) return "<1,000";
  return (Math.round(rank / 1000) * 1000).toLocaleString();
}

/* The truncation in DictionaryCell only bites because this table is
 * `table-fixed`: `truncate` sets `white-space: nowrap`, and under auto layout
 * a column sized to nowrap content grows to the longest sense it holds — a
 * width on the `<th>` is only a hint the browser drops in that case — which
 * pushed the table into a horizontal scrollbar. Do not take the fixed layout
 * off this table without giving these cells a width some other way.
 *
 * The dictionary's own name is deliberately absent from the cell here: the
 * column is headed "Dictionary Definition", and on a list of a thousand
 * words the same name repeating above every cell was noise. It stays on the
 * tooltip (see DictionaryCell in components/dictionary-cell.tsx, shared with
 * the Vocabulary page). */

/* Double-click to edit, Enter to save.
 *
 * The generated cells are the LLM's first answer, not the last word: a gloss
 * that reads oddly or an example with a typo used to cost a whole regeneration
 * to fix, which is a Gemini call for a one-character correction. This edits the
 * row in place instead, and the row is what the export writes out.
 *
 * The draft is the RAW text, `<b>` tags and all, rather than the rendered
 * version: the tags are what the exported card bolds on, so hiding them from
 * the editor would let a save silently strip them.
 *
 * Escape cancels, blur saves — a click away from a half-typed edit reads as
 * "keep it" far more often than as "throw it away", and Escape is there for the
 * other case.
 */
function EditableField({
  value,
  onSave,
  className,
  children,
}: {
  value: string;
  onSave: (next: string) => void;
  className?: string;
  children: React.ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const ref = useRef<HTMLTextAreaElement>(null);

  // A refresh or a regeneration replaces the text under a cell that is not
  // being edited; one that IS being edited keeps the user's draft.
  useEffect(() => { if (!editing) setDraft(value); }, [value, editing]);
  useEffect(() => { if (editing) ref.current?.focus(); }, [editing]);

  if (editing) {
    const commit = () => {
      setEditing(false);
      if (draft !== value) onSave(draft);
    };
    return (
      <textarea
        ref={ref}
        value={draft}
        rows={Math.max(1, Math.min(8, Math.ceil(draft.length / 42) + draft.split("\n").length - 1))}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); commit(); }
          else if (e.key === "Escape") { e.preventDefault(); setDraft(value); setEditing(false); }
        }}
        onBlur={commit}
        className="w-full resize-y rounded-lg border border-ui-border-soft bg-background px-1.5 py-1 text-sm leading-snug focus:outline-none focus:ring-1 focus:ring-ring"
      />
    );
  }

  return (
    <div
      onDoubleClick={() => setEditing(true)}
      title="Double-click to edit, Enter to save"
      className={["cursor-text rounded px-0.5 -mx-0.5 hover:bg-muted/60", className].filter(Boolean).join(" ")}
    >
      {value ? children : <span className="text-muted-foreground/50">-</span>}
    </div>
  );
}

/* The Dictionary Definition cell on the sentence step, editable like the
 * generated cells beside it — with two differences that come from what it
 * holds.
 *
 * It is not the model's answer but the dictionary's, so the draft opens on the
 * looked-up senses rather than on empty, one per line (the shape
 * `anki_rich_text` splits on server-side), and clearing the field puts the
 * dictionary's own text back — the same "blank restores the catalog's answer"
 * convention as renaming a dictionary in Settings. A cell with nothing to show
 * yet is left un-editable: a draft opened over the loading skeleton would be
 * overwritten the moment the lookup lands.
 *
 * And it belongs to the WORD, not to the card. The cell is a rowSpan across
 * every example of the word, so the edit is written to all of that word's rows
 * — the opposite of the gloss beside it, which each card carries its own copy
 * of.
 *
 * An untouched cell still exports blank, as every pre-learn row always has
 * (`docs/anki-note-types.md`); typing here is what puts a definition on the
 * card.
 */
function dictionaryDraft(entry: GlossLookup | undefined): string {
  // A failed lookup has no senses to seed the editor with — it is not an
  // answer, so it drafts as blank exactly like a word nothing defines.
  return entry && entry !== LOOKUP_FAILED ? entry.senses.join("\n") : "";
}

function DictionaryDefinitionCell({
  word,
  entry,
  override,
  onSave,
}: {
  word: string;
  entry: GlossLookup | undefined;
  override?: string;
  onSave: (next: string) => void;
}) {
  const edited = typeof override === "string" && override !== "";
  if (entry === undefined && !edited) return <DictionaryCell word={word} entry={undefined} />;
  // A failed lookup stays inside the editable wrapper: its retry is a single
  // click and the double-click still opens the editor, so a word whose lookup
  // will not come back can still be given a definition by hand.
  return (
    <EditableField
      value={edited ? override! : dictionaryDraft(entry)}
      onSave={onSave}
    >
      <DictionaryCell
        word={word}
        entry={
          edited
            ? { dictionary: "", senses: override!.split("\n").filter((l) => l.trim()) }
            : entry
        }
      />
    </EditableField>
  );
}

// ─── Component ────────────────────────────────────────────────────────────────
export default function PreLearnResults() {
  const [, params] = useRoute<{ id: string }>("/pre-learn/:id");
  const [, navigate] = useLocation();
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [meta, setMeta] = useState<Omit<CachedResult, "rows" | "inScopeWords" | "ui"> | null>(null);
  const [rows, setRows] = useState<MutableRow[]>([]);
  const [inScopeWords, setInScopeWords] = useState<InScopeWord[]>([]);
  const [missing, setMissing] = useState(false);

  // Track which base forms are currently being status-toggled (per word, not per row)
  const [togglingWords, setTogglingWords] = useState<Set<string>>(new Set());

  const [exportOpen, setExportOpen] = useState(false);

  // Has the user run example-sentence generation yet? Rows arrive empty from
  // /api/pre-learn/classify and stay that way until Generate Sentences runs.
  const [generated, setGenerated] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [genProgress, setGenProgress] = useState<{ done: number; total: number } | null>(null);

  // Filter controls: frequency cap.
  const [frequencyFilterEnabled, setFrequencyFilterEnabled] = useState(false);
  const [frequencyTier, setFrequencyTier] = useState<string>("10000");

  // Bring back words the user has already placed. These four checkboxes used to
  // be the dialog's "Skip words that are in status", asked before the run and
  // baked into the classify request — see the block comment in
  // `pre-learn-dialog.tsx`. Classify now returns every in-scope word, so the
  // choice is made here instead and changing your mind is a checkbox press
  // rather than a re-run.
  //
  // They are phrased as an inclusion and default to all-off, which is the same
  // list as the old all-on skip: a word you have already placed is not what
  // Pre-Learn is for, and re-adding one is the deliberate act.
  const [includeStatus, setIncludeStatus] = useState<
    Record<Exclude<WordStatus, "unknown">, boolean>
  >({ ignored: false, learning: false, known: false, pre_learned: false });

  // How many example sentences to ask the LLM for per word on Generate. Input
  // is a free-text string so the user can clear/retype; clamped to 1–5 when
  // sent to the API.
  const [examplesPerWordInput, setExamplesPerWordInput] = useState<string>("1");
  const examplesPerWordSetting = Math.max(
    1,
    Math.min(5, parseInt(examplesPerWordInput, 10) || 1),
  );

  // ── Ordering + the "Words to learn" cut ────────────────────────────────────
  // `orderBy` decides the order of the list AND, through the slider, which
  // words are in it at all. `wordsLimit` is null for "all of them"; see the
  // slider block below for why that is a null rather than a number.
  const [orderBy, setOrderBy] = useState<OrderKey>("selection");
  // The order the GENERATED deck is presented and exported in, and the reason
  // there are two of these. `orderBy` above decides which words make the cut,
  // so it is settled the moment generation is paid for; this one only decides
  // the sequence the cards come out in, changes nothing about membership, and
  // therefore stays editable on the sentence step. It follows `orderBy` while
  // the word-choice step is open so a user who never touches it gets the
  // ordering they picked there.
  const [deckOrderBy, setDeckOrderBy] = useState<OrderKey>("selection");
  const [wordsLimit, setWordsLimit] = useState<number | null>(null);
  // The ceiling generation locked in, so widening the slider afterwards cannot
  // pull in words that were never generated for.
  const [lockedLimit, setLockedLimit] = useState<number | null>(null);
  // Whole-document occurrence counts, for the "Most common in document"
  // ordering. Null means "not loaded" — the sort falls back to the range's own
  // counts, which is the same number when the range was the whole document.
  const [docCounts, setDocCounts] = useState<Record<string, number> | null>(null);
  const [docCountsLoading, setDocCountsLoading] = useState(false);

  const documentId = params?.id;
  // Ephemeral pre-learns (header Pre-Learn button) navigate with an "eph-"
  // prefix since they have no user_documents row. Export skips mark-mined
  // for them by passing documentId=undefined to the export dialog.
  const userDocumentId =
    documentId && !documentId.startsWith("eph-") ? Number(documentId) : undefined;
  // The other half of that route key. An ephemeral pre-learn still has a
  // `base_documents` row behind it, and the whole-document word count is asked
  // for by whichever of the two ids the run used.
  const baseDocumentId =
    documentId && documentId.startsWith("eph-") ? Number(documentId.slice(4)) : undefined;

  useEffect(() => {
    if (!documentId) return;
    try {
      const raw = sessionStorage.getItem(`pre-learn-result:${documentId}`);
      if (!raw) { setMissing(true); return; }
      const parsed = JSON.parse(raw) as CachedResult;
      const { rows: rawRows, inScopeWords: rawInScope, ui, ...rest } = parsed;
      setMeta(rest);
      setRows(addIds(rawRows));
      setInScopeWords(rawInScope || []);
      // The ordering and the slider are persisted with the rows, not re-derived
      // from them. After generation the two are what say which words were paid
      // for — a refresh that reset them to "all, in the default order" would
      // put ungenerated words back in the table with cells that can never be
      // filled, which is the same hole the locked filters exist to close.
      if (ui) {
        if (ui.orderBy) setOrderBy(ui.orderBy);
        // Older cached results predate the deck ordering; they fall back to the
        // selection ordering, which is the order their table was already in.
        setDeckOrderBy(ui.deckOrderBy ?? ui.orderBy ?? "selection");
        setWordsLimit(ui.wordsLimit ?? null);
        setLockedLimit(ui.lockedLimit ?? null);
        if (ui.examplesPerWord) setExamplesPerWordInput(String(ui.examplesPerWord));
      } else if (!rawRows.some((r) => typeof r.occurrences === "number")) {
        // The LLM route counts nothing, so its rows have no occurrences and
        // "most common in selection" would order them all alike. Their
        // first-appearance index is real, so that is the honest default there.
        setOrderBy("appearance");
        setDeckOrderBy("appearance");
      }
      // If the cached rows already carry example sentences (e.g. user
      // refreshed the page after generating), keep the UI in the unlocked
      // state instead of forcing them through generation again.
      setGenerated(rawRows.some((r) => r.exampleSentence));
    } catch {
      setMissing(true);
    }
  }, [documentId]);

  // Apply the user-controlled filters: hidden statuses, then the frequency cap.
  // This is the first of three stages — filter, order, then cut to the slider's
  // count — and `selectedRows` at the end of them is what everything downstream
  // reads: the table, Generate Sentences, Export and the
  // coverage bars. A word that does not survive all three is never generated for and
  // never exported, which is what makes hiding one as cheap as skipping was.
  const filteredRows = useMemo(() => {
    const tier = frequencyFilterEnabled
      ? FREQUENCY_TIERS.find((t) => t.value === frequencyTier)
      : undefined;
    return rows.filter((r) => {
      const status = r._initialStatus;
      // An unset word ("unknown", or an empty status) is the point of the list
      // and is never hidden by these four.
      if (status && status !== "unknown" && !includeStatus[status]) return false;
      if (!tier) return true;
      const f = r.frequencyCommunityDictionary;
      return typeof f === "number" && f < tier.cap;
    });
  }, [rows, frequencyFilterEnabled, frequencyTier, includeStatus]);

  // Whether this run counted anything. The cheap route counts every word in
  // the range; the LLM route dedupes per sentence and never did, so its rows
  // carry no `occurrences` and the two frequency orderings have nothing to
  // sort on.
  const hasOccurrences = useMemo(
    () => rows.some((r) => typeof r.occurrences === "number"),
    [rows],
  );

  // ── Stage 2: ordering ──────────────────────────────────────────────────────
  // The order is not cosmetic here — it decides WHICH words the slider below
  // keeps, so "the first N words in this order" is the whole selection
  // mechanism. Rows are ordered in whole word-groups rather than individually,
  // because after generation a word owns one row per example: a sort that
  // interleaved two words' rows would scatter one word's cards down the
  // table.
  const orderedRows = useMemo(
    () => orderRows(filteredRows, orderBy, docCounts),
    [filteredRows, orderBy, docCounts],
  );

  // The distinct words, in that order. This is what the slider indexes into.
  const orderedWords = useMemo(() => {
    const seen: string[] = [];
    const set = new Set<string>();
    for (const r of orderedRows) {
      if (set.has(r.word)) continue;
      set.add(r.word);
      seen.push(r.word);
    }
    return seen;
  }, [orderedRows]);

  // ── Stage 3: the slider's cut ──────────────────────────────────────────────
  // `wordsLimit` is null until the user touches the slider, which means "all of
  // them" — and keeps meaning that as the filters move the total, rather than
  // freezing at whatever the count happened to be when the page opened.
  //
  // The ceiling is the count at generation time once generation has run, for
  // the same reason the filters lock: Generate Sentences fills only the words
  // that were selected when it ran, and it is one-shot. Widening past that
  // would put words with permanently empty definition and example cells into
  // the table and into the export. Narrowing stays free — it can only drop
  // rows that were already paid for.
  const sliderMax = generated && lockedLimit !== null
    ? Math.min(lockedLimit, orderedWords.length)
    : orderedWords.length;
  const wordsLimitEffective = Math.min(
    wordsLimit === null ? sliderMax : wordsLimit,
    sliderMax,
  );

  const selectedRows = useMemo(() => {
    const keep = new Set(orderedWords.slice(0, wordsLimitEffective));
    return orderedRows.filter((r) => keep.has(r.word));
  }, [orderedRows, orderedWords, wordsLimitEffective]);

  // What the table renders and what the export writes out. Identical to
  // `selectedRows` on the word-choice step; on the sentence step it is that
  // same set re-sorted by the deck ordering, which is a presentation choice and
  // never a membership one — the cut above has already happened, so re-ordering
  // here cannot pull in a word nothing was generated for.
  const displayRows = useMemo(
    () => (generated ? orderRows(selectedRows, deckOrderBy, docCounts) : selectedRows),
    [generated, selectedRows, deckOrderBy, docCounts],
  );

  // The headline number, and the thing the filters exist to move: how many
  // distinct words the user is signing up to learn. Counted over unique base
  // forms rather than rows, because Generate Sentences expands each word into
  // one row per example — after a x3 generation `rows.length` is three times
  // the number of words and means nothing to the user.
  const selectedWords = useMemo(
    () => new Set(selectedRows.map((r) => r.word)),
    [selectedRows],
  );
  const wordsToLearn = selectedWords.size;
  // Read by `handleRemove`, which runs outside the render and needs to know
  // whether the row it is dropping was inside the slider's cut.
  const selectedWordsRef = useRef(selectedWords);
  selectedWordsRef.current = selectedWords;
  const totalWords = useMemo(
    () => new Set(rows.map((r) => r.word)).size,
    [rows],
  );
  const filteredOutCount = totalWords - wordsToLearn;
  // How much of that gap is the slider rather than the filters, so the two
  // controls each account for their own subtraction.
  const beyondLimitCount = orderedWords.length - wordsToLearn;

  // The Dictionary Definition column, on both steps. Looked up against the dictionaries
  // this browser already holds in OPFS, so the column costs no request and no
  // quota — it is the same local store the reader's word pop-up reads, and a
  // user with none installed simply gets dashes.
  const glosses = usePreLearnGlosses(
    useMemo(() => Array.from(new Set(selectedRows.map((r) => r.word))), [selectedRows]),
  );

  // Persist rows back to sessionStorage whenever they change so a refresh
  // doesn't lose edits.
  useEffect(() => {
    if (!documentId || !meta) return;
    try {
      sessionStorage.setItem(
        `pre-learn-result:${documentId}`,
        JSON.stringify({
          ...meta,
          rows,
          inScopeWords,
          ui: { orderBy, deckOrderBy, wordsLimit, lockedLimit, examplesPerWord: examplesPerWordSetting },
        }),
      );
    } catch { /* quota exceeded — ignore */ }
  }, [rows, meta, documentId, inScopeWords, orderBy, deckOrderBy, wordsLimit, lockedLimit, examplesPerWordSetting]);

  // ── Coverage bars ───────────────────────────────────────────────────────────
  // Two readings of the same in-scope list, over two fixed denominators (fixed
  // in the sense that they don't change when rows are removed):
  //
  //   Unique words   — one vote per lemma. What the page has always shown.
  //   Comprehension  — each lemma weighted by `occurrences`, so the answer is
  //                    the share of the RUNNING TEXT the user covers. The two
  //                    diverge by a lot and the gap is the useful part: the
  //                    frequent words are the ones already known, so a list of
  //                    300 new words moves comprehension a few points where it
  //                    moves word-list coverage tens of them.
  //
  // Both read `inScopeWords`, which carries every lemma in the range with its
  // status and its count, so hiding the words you already know does not move
  // either percentage — those words are counted through their status either
  // way. Only the `rowWordSet` branch touches the selected list, and it fires
  // solely for words with no status.
  //
  // That branch is what makes the bars answer the slider. `rowWordSet` is the
  // slider's cut, so dropping the count from 800 words to 200 removes 600 words
  // from the New segment and each bar's "X% → Y%" reads as the coverage those
  // 200 words actually buy. That is the point of the control: pick an order,
  // drag the count, watch what it is worth — and the comprehension bar is what
  // says whether it was worth much.
  //
  // Pre-Learning and New are counted apart, and the split is the whole point of
  // the last two segments: Pre-Learning is what the account already holds and
  // does not move when the slider does, while New is exactly the unset words
  // this run is proposing — so the hatched segment IS the slider's cut.
  //
  // The comprehension reading is dropped whole (null, and the bar is not drawn)
  // if any in-scope word arrives without a count, rather than weighting the
  // words that have one and silently under-counting the rest. That happens for
  // a result restored from a `sessionStorage` copy written before
  // `inScopeWords` carried occurrences.
  const coverage = useMemo(() => {
    const rowWordSet = selectedWords;
    const words = { known: 0, learning: 0, preLearning: 0, newWords: 0, total: 0 };
    const tokens = { known: 0, learning: 0, preLearning: 0, newWords: 0, total: 0 };
    let ignored = 0, ignoredTokens = 0;
    let weighted = true;

    for (const w of inScopeWords) {
      const n = typeof w.occurrences === "number" ? w.occurrences : null;
      if (n === null) weighted = false;
      const s = w.status;
      if (s === "ignored") { ignored++; ignoredTokens += n ?? 0; continue; }
      words.total++;
      tokens.total += n ?? 0;
      const bucket =
        s === "known" ? "known"
        : s === "learning" ? "learning"
        : s === "pre_learned" ? "preLearning"
        : rowWordSet.has(w.word) ? "newWords"
        // word is in scope but no longer in the rows list → denominator only
        : null;
      if (!bucket) continue;
      words[bucket]++;
      tokens[bucket] += n ?? 0;
    }

    return {
      unique: words,
      comprehension: weighted && tokens.total > 0 ? tokens : null,
      ignored,
      ignoredTokens: weighted ? ignoredTokens : null,
    };
  }, [inScopeWords, selectedWords]);

  // ── "Most common in document" ──────────────────────────────────────────────
  // The other three orderings sort on numbers the rows already carry. This one
  // needs a count over a DIFFERENT span — the whole work, not the analyzed
  // range — so it is fetched, once, the first time the ordering is chosen.
  //
  // It cannot spend. The count is the cheap route's own analysis (the
  // tokenizer plus a lemma table or fugashi/Kiwi) over the document, the same
  // thing `pre_learn_local` does for a range, and it reaches no model and
  // writes no `sentences` row. The map it produces is stored under the
  // document's content hash, so it is also the cache hit a later Pre-Learn of
  // the rest of the text gets.
  //
  // Two shortcuts before any of that: a range that already covered the whole
  // document has these counts in `occurrences` (`spanIsWholeDocument`), and a
  // span anyone has analyzed before answers from the shared table inline.
  //
  // The in-flight guard is a ref, not the `docCountsLoading` state, and the
  // rows are read through a ref too. Both are deliberate: this effect starts a
  // long request, and anything of its own that it puts in the dependency array
  // — the loading flag it sets, the row list a status toggle rewrites — would
  // re-run it and cancel the request it is still waiting on.
  const docCountsRequested = useRef(false);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  useEffect(() => {
    // Either dropdown can ask for it — the word-choice step's "select words by
    // order of" and the sentence step's deck ordering read the same map.
    if (orderBy !== "document" && deckOrderBy !== "document") return;
    if (docCountsRequested.current) return;
    if (!user || !meta || rowsRef.current.length === 0) return;
    if (meta.spanIsWholeDocument) return;
    if (!userDocumentId && !baseDocumentId) return;

    const docPayload = userDocumentId
      ? { documentId: userDocumentId }
      : { baseDocumentId };
    docCountsRequested.current = true;
    let cancelled = false;

    (async () => {
      setDocCountsLoading(true);
      try {
        const prepRes = await apiRequest(
          "POST", "/api/pre-learn/document-frequencies/prepare",
          { userId: user.id, ...docPayload },
        );
        const prep = (await prepRes.json()) as {
          contentHash: string;
          cached: boolean;
          route: "server" | "browser";
          needsLemmas: string[];
          health: { ready: boolean; detail: string };
        };
        if (cancelled) return;
        if (!prep.health.ready) throw new Error(prep.health.detail);

        // The browser's half, and only when nobody has analyzed this document
        // before: the eight whitespace languages keep their lemmas in a table
        // the server does not hold. Same trade the Pre-Learn dialog makes, and
        // the same trust boundary on the far side — the server re-tokenizes and
        // takes only the surface -> lemma opinion.
        let lemmas: Record<string, string> = {};
        let tableAvailable = false;
        if (!prep.cached && prep.route === "browser" && prep.needsLemmas.length) {
          const table = await ensureLemmaTable(meta.language);
          tableAvailable = table.ready;
          if (table.ready) {
            // The user's own vocabulary breaks ties between a table's competing
            // analyses, exactly as it does in the dialog, so a word folds onto
            // the spelling they already know it under.
            const known = new Set<string>();
            try {
              const wordsRes = await apiRequest(
                "GET", `/api/user-words/${user.id}/${encodeURIComponent(meta.language)}`,
              );
              const lists = (await wordsRes.json()) as Record<string, string[]>;
              for (const key of ["known", "learning", "preLearned", "blocked"]) {
                for (const word of lists[key] || []) known.add(word);
              }
            } catch (e) {
              console.warn("Pre-Learn: could not read word states", e);
            }
            lemmas = lemmatizeSurfaces(
              prep.needsLemmas, meta.language, (candidate) => known.has(candidate),
            );
          }
        }
        if (cancelled) return;

        const res = await apiRequest("POST", "/api/pre-learn/document-frequencies", {
          userId: user.id,
          ...docPayload,
          contentHash: prep.contentHash,
          lemmas,
          tableAvailable,
          // Only the words on this page need a sort key. A book's map is tens
          // of thousands of entries and this list is a few thousand at most.
          words: Array.from(new Set(rowsRef.current.map((r) => r.word))),
        });
        const submitted = (await res.json()) as
          { ready?: boolean; counts?: Record<string, number>; jobId?: number };
        const data = submitted.jobId
          ? await pollPreLearnJob<{ counts?: Record<string, number> }>(
              submitted.jobId, user.id,
            )
          : submitted;
        if (cancelled) return;
        setDocCounts(data.counts || {});
      } catch (err: any) {
        if (cancelled) return;
        // Falling back silently would be indistinguishable from a working
        // "document" ordering, since the fallback key is the selection count —
        // so say so and put the dropdown back where it was. Clearing the guard
        // makes re-picking the option a retry.
        docCountsRequested.current = false;
        toast({
          title: "Could not count the whole document",
          description: err?.message || "Unknown error",
          variant: "destructive",
        });
        if (orderBy === "document") setOrderBy("selection");
        if (deckOrderBy === "document") setDeckOrderBy("selection");
      } finally {
        setDocCountsLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [orderBy, deckOrderBy, user, meta, userDocumentId, baseDocumentId, toast]);

  // ── Mark All Pre-Learned ───────────────────────────────────────────────────
  const [markingAllPreLearned, setMarkingAllPreLearned] = useState(false);

  // One request for the whole selection, not one per word. The per-word
  // toggle route reads all four `user_words` arrays into Python and writes
  // them back, so firing hundreds of those in parallel had them overwrite each
  // other and most of the marks never reached the database — while every
  // response still echoed its own word as written, so the page showed a
  // complete success. `/api/user-words/bulk-add` does the set in one UPDATE,
  // and is add-only, so pressing the button twice cannot toggle words back off.
  const handleMarkAllPreLearned = useCallback(async () => {
    if (!user || !meta) return;
    const unset = selectedRows.filter((r) => !r.status || r.status === "unknown");
    if (unset.length === 0) return;

    setMarkingAllPreLearned(true);
    // Deduplicate by word so a lemma with several example rows is sent once.
    const uniqueWords = Array.from(new Set(unset.map((r) => r.word)));
    try {
      const res = await apiRequest("POST", "/api/user-words/bulk-add", {
        userId: user.id,
        language: meta.language,
        baseForms: uniqueWords,
        listType: "pre_learned",
      });
      const data = await res.json();
      // The route answers in the spelling we sent, so no normalization has to
      // be reproduced here to match the rows back up.
      const updatedWords = new Set<string>(data.accepted || []);
      const skipped: string[] = data.skipped || [];

      if (updatedWords.size > 0) {
        queryClient.invalidateQueries({ queryKey: wordStatesKey(user.id, meta.language) });
        setRows((prev) =>
          prev.map((r) =>
            (!r.status || r.status === "unknown") && updatedWords.has(r.word)
              ? { ...r, status: "pre_learned" }
              : r,
          ),
        );
        setInScopeWords((prev) =>
          prev.map((w) =>
            (!w.status || w.status === "unknown") && updatedWords.has(w.word)
              ? { ...w, status: "pre_learned" }
              : w,
          ),
        );
      }

      if (skipped.length > 0) {
        toast({
          title: `${skipped.length} word${skipped.length === 1 ? "" : "s"} skipped`,
          description: "They carry no letter or number, so they are not words.",
        });
      }
    } catch (err: any) {
      toast({
        title: "Could not mark the words as pre-learned",
        description: err?.message || "Unknown error",
        variant: "destructive",
      });
    } finally {
      setMarkingAllPreLearned(false);
    }
  }, [user, meta, selectedRows, toast, queryClient]);

  // Shared disabled condition for the Mark All Pre-Learned button (top-right
  // action column and the export-complete dialog): nothing in flight and at
  // least one word still has no status to set.
  const markAllPreLearnedDisabled =
    markingAllPreLearned || selectedRows.every((r) => r.status && r.status !== "unknown");

  // ── Remove row ─────────────────────────────────────────────────────────────
  // Dropping a row is a subtraction, never a swap. The selection is "the first
  // N words of this order", so removing a word's last row shortens the list the
  // window is taken over and the next word along slides into it — which after
  // generation is a word nothing was generated for, and it arrives as a row
  // with empty definition and example cells. N therefore comes down with it, on
  // both the live slider and the ceiling generation locked in: 20 words minus
  // three removals is 17 generated words, not 20 with three blanks. That also
  // keeps the coverage bars honest, since they read the same cut.
  //
  // Removing one example of a word that still has others is not that — the word
  // stays in the list and the count does not move.
  const handleRemove = useCallback((id: number) => {
    const prev = rowsRef.current;
    const row = prev.find((r) => r._id === id);
    if (!row) return;
    const next = prev.filter((r) => r._id !== id);
    // Keep the ref in step so two clicks inside one render don't undo each
    // other — the state itself lands a render later.
    rowsRef.current = next;
    setRows(next);

    const wordGone = !next.some((r) => r.word === row.word);
    if (!wordGone || !selectedWordsRef.current.has(row.word)) return;
    // A null `wordsLimit` means "all of them" and needs no adjustment: the cut
    // follows the list down on its own. A locked ceiling is not a count the
    // user chose, but it caps the same window, so it comes down either way.
    setWordsLimit((n) => (n === null ? null : Math.max(0, n - 1)));
    setLockedLimit((n) => (n === null ? null : Math.max(0, n - 1)));
  }, []);

  // ── Status toggle ──────────────────────────────────────────────────────────
  const handleToggleStatus = useCallback(
    async (word: string, listType: string, currentStatus: WordStatus) => {
      if (!user || !meta) return;
      const language = meta.language;

      setTogglingWords((s) => new Set(s).add(word));
      try {
        const res = await apiRequest("POST", "/api/user-words/toggle", {
          userId: user.id,
          language,
          baseForm: word,
          listType,
        });
        const data = await res.json();

        // Determine the new status from the server response
        const updated = data.user_words || {};
        const baseForm = data.baseForm ?? word;
        let newStatus: WordStatus = "unknown";
        if (baseForm) {
          if ((updated.known_words || []).includes(baseForm))            newStatus = "known";
          else if ((updated.learning_words || []).includes(baseForm))    newStatus = "learning";
          else if ((updated.blocked_words || []).includes(baseForm))     newStatus = "ignored";
          else if ((updated.pre_learned_words || []).includes(baseForm)) newStatus = "pre_learned";
        }

        // The readers paint from the word-state store, and this is the same
        // row they read — adopt the server's copy so a word graduated here is
        // already right when the user opens a document.
        ingestUserWordsRow(queryClient, user.id, language, updated);

        // Update all rows that share this base word
        setRows((prev) =>
          prev.map((r) => (r.word === word ? { ...r, status: newStatus } : r))
        );
        // Also reflect the change in the in-scope word list that powers the
        // coverage bars. If the word isn't already in scope (rare — e.g. user
        // added a status to a word from a different code path), insert it with
        // no occurrences: it contributes nothing to the running text of this
        // range, and an absent count would drop the comprehension bar entirely.
        setInScopeWords((prev) => {
          let found = false;
          const next = prev.map((w) => {
            if (w.word === word) { found = true; return { ...w, status: newStatus }; }
            return w;
          });
          if (!found) next.push({ word, status: newStatus, occurrences: 0 });
          return next;
        });
      } catch (err: any) {
        toast({
          title: "Failed to update status",
          description: err?.message || "Unknown error",
          variant: "destructive",
        });
      } finally {
        setTogglingWords((s) => { const n = new Set(s); n.delete(word); return n; });
      }
    },
    [user, meta, toast, queryClient],
  );

  // ── Refresh single row ─────────────────────────────────────────────────────
  const handleRefresh = useCallback(
    async (row: MutableRow) => {
      if (!user || !meta) return;
      setRows((prev) =>
        prev.map((r) => (r._id === row._id ? { ...r, refreshing: true } : r))
      );
      try {
        const res = await apiRequest("POST", "/api/pre-learn/refresh-word", {
          userId: user.id,
          language: meta.language,
          word: row.word,
          contextSentence: row.contextSentence,
          examplesPerWord: 1,
        });
        const data = await res.json();
        const newEx = (data.examples || [])[0];
        if (newEx) {
          setRows((prev) =>
            prev.map((r) =>
              r._id === row._id
                ? {
                    ...r,
                    contextDefinition: data.contextDefinition || r.contextDefinition,
                    exampleSentence: newEx.sentence || r.exampleSentence,
                    translatedExampleSentence: newEx.translation || r.translatedExampleSentence,
                    refreshing: false,
                  }
                : r
            )
          );
        } else {
          setRows((prev) =>
            prev.map((r) => (r._id === row._id ? { ...r, refreshing: false } : r))
          );
        }
      } catch (err: any) {
        toast({ title: "Refresh failed", description: err?.message || "Unknown error", variant: "destructive" });
        setRows((prev) =>
          prev.map((r) => (r._id === row._id ? { ...r, refreshing: false } : r))
        );
      }
    },
    [user, meta, toast],
  );

  // ── Generate example sentences for the (filtered) word list ────────────────
  // Step 2 of the new pre-learn flow. /classify gave us rows without examples;
  // here we call the Gemini-backed endpoint with just the words the user has
  // chosen to keep so we don't pay for filtered-out generations.
  const handleGenerate = useCallback(async () => {
    if (!user || !meta || generating) return;
    // The ceiling the slider is held to from here on: generation fills only the
    // words selected right now, and it is one-shot.
    const generatedWordCount = new Set(selectedRows.map((r) => r.word)).size;
    const targets = selectedRows.filter((r) => !r.exampleSentence);
    if (targets.length === 0) {
      setLockedLimit(generatedWordCount);
      setGenerated(true);
      return;
    }
    setGenerating(true);
    setGenProgress(null);
    try {
      // Generation runs as a queued background job (one Gemini call per chunk
      // of 100 words) so big word lists don't hold an HTTP request past the
      // edge timeout. The endpoint returns results directly only for the
      // degenerate empty-list case.
      const res = await apiRequest("POST", "/api/pre-learn/generate-examples", {
        userId: user.id,
        language: meta.language,
        words: targets.map((r) => ({ word: r.word, contextSentence: r.contextSentence })),
        examplesPerWord: examplesPerWordSetting,
      });
      const submitData = await res.json();
      const data = submitData.jobId
        ? await pollPreLearnJob<{ results?: unknown[] }>(submitData.jobId, user.id, {
            onProgress: (p) => setGenProgress(p),
          })
        : submitData;
      const results: Array<{ word: string; contextDefinition?: string; examples?: Array<{ sentence?: string; translation?: string }> }> = data.results || [];
      const byWord = new Map(results.map((r) => [r.word, r]));
      // For each target row, expand into N sub-rows (one per generated example)
      // so the user can refresh/remove each example independently. Rows that
      // weren't part of this generation pass (already had an example) pass
      // through unchanged.
      setRows((prev) =>
        prev.flatMap((r) => {
          const entry = byWord.get(r.word);
          if (!entry) return [r];
          const examples = (entry.examples || []).slice(0, examplesPerWordSetting);
          if (examples.length === 0) {
            return [{
              ...r,
              contextDefinition: entry.contextDefinition || r.contextDefinition,
            }];
          }
          return examples.map((ex, i) => ({
            ...r,
            _id: i === 0 ? r._id : _nextId++,
            contextDefinition: entry.contextDefinition || r.contextDefinition,
            exampleSentence: ex.sentence || "",
            translatedExampleSentence: ex.translation || "",
          }));
        }),
      );
      setLockedLimit(generatedWordCount);
      setGenerated(true);
    } catch (err: any) {
      toast({
        title: "Generation failed",
        description: err?.message || "Unknown error",
        variant: "destructive",
      });
    } finally {
      setGenerating(false);
      setGenProgress(null);
    }
  }, [user, meta, selectedRows, generating, examplesPerWordSetting, toast]);

  // ── Inline field edits ─────────────────────────────────────────────────────
  // A row IS a card on the sentence step, so editing one of its cells is the
  // cheapest possible correction — no Gemini call, and it lands in the export
  // because the export writes these same rows out. Per row rather than per
  // word: two cards for one word carry their own gloss copies (see
  // `handleApplyExamplesPerWord`), and fixing the wording on one of them should
  // not rewrite the other.
  const handleEditField = useCallback(
    (
      id: number,
      field: "contextDefinition" | "exampleSentence" | "translatedExampleSentence",
      value: string,
    ) => {
      setRows((prev) => prev.map((r) => (r._id === id ? { ...r, [field]: value } : r)));
    },
    [],
  );

  // The dictionary cell is the exception to that: it is one word's entry, shown
  // again on each of its cards, so the edit goes to every row of the word.
  // An empty value is stored as "" rather than dropped, which reads the same
  // way everywhere downstream — the cell falls back to the looked-up entry and
  // the export writes nothing.
  const handleEditDictionary = useCallback((word: string, value: string) => {
    const next = value.trim() === "" ? "" : value;
    setRows((prev) =>
      prev.map((r) => (r.word === word ? { ...r, dictionaryDefinition: next } : r)),
    );
  }, []);

  // ── Examples per word, on the sentence step ────────────────────────────────
  // Generation is no longer one-shot in this one respect: the WORD list is
  // settled once Generate Sentences has run, but how many cards each of those
  // words gets is not, and changing it can only add or drop cards for words
  // already paid for. Trimming is local and free; adding asks for the shortfall
  // only, one request per distinct shortfall, so a deck where every word is one
  // card short costs exactly one call.
  const [adjustingExamples, setAdjustingExamples] = useState(false);

  const exampleCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of selectedRows) m.set(r.word, (m.get(r.word) ?? 0) + 1);
    return m;
  }, [selectedRows]);

  const examplesNeedApply = useMemo(() => {
    for (const n of Array.from(exampleCounts.values())) {
      if (n !== examplesPerWordSetting) return true;
    }
    return false;
  }, [exampleCounts, examplesPerWordSetting]);

  const handleApplyExamplesPerWord = useCallback(async () => {
    if (!user || !meta || adjustingExamples || generating) return;
    const target = examplesPerWordSetting;

    const byWord = new Map<string, MutableRow[]>();
    for (const r of selectedRows) {
      const g = byWord.get(r.word);
      if (g) g.push(r);
      else byWord.set(r.word, [r]);
    }

    // Trim first — it is local, and it is what makes lowering the number
    // instant instead of a round-trip.
    const overflow = new Set<number>();
    const shortfall = new Map<number, MutableRow[]>();
    for (const wordRows of Array.from(byWord.values())) {
      if (wordRows.length > target) {
        for (const r of wordRows.slice(target)) overflow.add(r._id);
      } else if (wordRows.length < target) {
        const need = target - wordRows.length;
        const g = shortfall.get(need);
        if (g) g.push(wordRows[0]);
        else shortfall.set(need, [wordRows[0]]);
      }
    }
    if (overflow.size > 0) {
      setRows((prev) => prev.filter((r) => !overflow.has(r._id)));
    }
    if (shortfall.size === 0) return;

    setAdjustingExamples(true);
    try {
      for (const [need, reps] of Array.from(shortfall.entries())) {
        const res = await apiRequest("POST", "/api/pre-learn/generate-examples", {
          userId: user.id,
          language: meta.language,
          words: reps.map((r) => ({ word: r.word, contextSentence: r.contextSentence })),
          examplesPerWord: need,
        });
        const submitData = await res.json();
        const data = submitData.jobId
          ? await pollPreLearnJob<{ results?: unknown[] }>(submitData.jobId, user.id)
          : submitData;
        const results: Array<{
          word: string;
          contextDefinition?: string;
          examples?: Array<{ sentence?: string; translation?: string }>;
        }> = data.results || [];
        const byWordResult = new Map(results.map((r) => [r.word, r]));

        setRows((prev) => {
          // Keyed by word rather than collected into one flat list, because a
          // new card has to land NEXT TO the word's existing ones — see
          // `insertRowsByWord`.
          const additions = new Map<string, MutableRow[]>();
          for (const rep of reps) {
            const entry = byWordResult.get(rep.word);
            if (!entry) continue;
            const base = prev.find((r) => r.word === rep.word) ?? rep;
            for (const ex of (entry.examples || []).slice(0, need)) {
              const row: MutableRow = {
                ...base,
                _id: _nextId++,
                // The gloss and the dictionary entry belong to the word, not to
                // the example, so an extra card copies the gloss the word
                // already has and shows the same dictionary entry (the table
                // repeats that cell on every card). Only the sentence is new.
                contextDefinition: base.contextDefinition || entry.contextDefinition || "",
                exampleSentence: ex.sentence || "",
                translatedExampleSentence: ex.translation || "",
                refreshing: false,
              };
              const g = additions.get(rep.word);
              if (g) g.push(row);
              else additions.set(rep.word, [row]);
            }
          }
          return additions.size ? insertRowsByWord(prev, additions) : prev;
        });
      }
    } catch (err: any) {
      toast({
        title: "Could not add examples",
        description: err?.message || "Unknown error",
        variant: "destructive",
      });
    } finally {
      setAdjustingExamples(false);
    }
  }, [user, meta, selectedRows, examplesPerWordSetting, adjustingExamples, generating, toast]);

  // ── Render ─────────────────────────────────────────────────────────────────
  if (missing) {
    return (
      <div className="fixed inset-0 bg-background z-40 flex flex-col items-center justify-center p-6 text-center space-y-4">
        <Pickaxe className="h-10 w-10 text-muted-foreground" />
        <h1 className="text-xl font-semibold">No Pre-Learn results to display</h1>
        <p className="text-sm text-muted-foreground max-w-md">
          Your session expired or was opened in a new tab. Go back to your library and run Pre-Learn again.
        </p>
        <Button onClick={() => navigate("/r")}>Back to Library</Button>
      </div>
    );
  }

  if (!meta) {
    return (
      <div className="fixed inset-0 bg-background z-40 flex items-center justify-center">
        <p className="text-sm text-muted-foreground">Loading Pre-Learn results…</p>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 bg-background z-40 overflow-auto">
      <div className="max-w-7xl mx-auto p-4 sm:p-6 space-y-4">
        {/* Header bar: left = back arrow + title + stats, right = the two
            coverage bars. The action buttons that used to stack down the
            right-hand side now live where they are used — Back is the arrow
            above the title, and Generate Sentences / Export are in the corner
            of the panel below — which is what gives the bars the width they
            need. Mark All Pre-Learned sits under Export there. */}
        <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_auto] gap-4 items-center pb-2">
          {/* Left column */}
          <div className="space-y-1">
            <Button
              size="icon"
              variant="ghost"
              onClick={() => navigate("/r")}
              title="Back to Library"
              aria-label="Back to Library"
              className="h-8 w-8 -ml-1"
            >
              <ArrowLeft className="h-4 w-4" />
            </Button>
            <h1 className="text-2xl font-semibold flex items-center gap-2">
              <Pickaxe className="h-6 w-6" />
              Pre-Learn Results
            </h1>
            {((meta as any).documentTitle || meta.title) && (
              <p className="text-sm font-medium text-muted-foreground">
                {(meta as any).documentTitle || meta.title}
              </p>
            )}
            {/* Every word classify returned, i.e. every distinct word in the
                range — NOT the learn list. `skipStatuses` is no longer sent, so
                `wordCount` counts words the user already knows too; the live
                count of what they are actually taking on is the headline of
                the panel below, where the filters that move it are. */}
            <p className="text-sm text-muted-foreground">
              {meta.wordCount} word{meta.wordCount === 1 ? "" : "s"} in range
            </p>
            <p className="text-sm text-muted-foreground">
              {meta.sentencesAnalyzed} sentence{meta.sentencesAnalyzed === 1 ? "" : "s"} analyzed
            </p>
          </div>

          {/* Right column: coverage bars */}
          <div className="flex justify-center md:justify-end">
            {inScopeWords.length > 0 && (
              <PreLearnCoverage
                unique={coverage.unique}
                comprehension={coverage.comprehension}
                ignored={coverage.ignored}
                ignoredTokens={coverage.ignoredTokens}
              />
            )}
          </div>
        </div>

        {/* ── The step's panel ──────────────────────────────────────────────
            Word choice: the controls that decide which words are in the list,
            headed by the count they move and ended by Generate Sentences.
            Sentence choice: what is left of them once that count is settled,
            and Export. */}
        <div className="soft-panel p-3 sm:p-4 space-y-3">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            {/* The headline count, sitting with the controls that move it: the
                expected use of this panel is to nudge a filter and watch this
                number, so it is here rather than up in the header bar — and it
                is the panel's own title, which is why there is no "Settings"
                label above it. */}
            <div>
              <div className="text-lg font-semibold leading-tight">
                {wordsToLearn} word{wordsToLearn === 1 ? "" : "s"} to learn
                {wordsToLearn > 0 && generated && selectedRows.length !== wordsToLearn && (
                  // Post-generation a row IS a card — one per generated example
                  // — and rows can be removed individually, so count the rows
                  // rather than multiplying by the examples-per-word setting.
                  <span className="text-sm font-normal text-muted-foreground">
                    {" "}({selectedRows.length} cards)
                  </span>
                )}
              </div>
              {filteredOutCount > 0 && (
                <div className="text-xs text-muted-foreground">
                  {filteredOutCount} word{filteredOutCount === 1 ? "" : "s"} left out
                  {beyondLimitCount > 0 && filteredOutCount > beyondLimitCount && (
                    <> ({filteredOutCount - beyondLimitCount} by filters, {beyondLimitCount} beyond the slider)</>
                  )}
                  {beyondLimitCount > 0 && filteredOutCount === beyondLimitCount && (
                    <> beyond the slider</>
                  )}
                  {beyondLimitCount === 0 && <> by filters</>}
                </div>
              )}
            </div>

            {/* The step's one forward action. Word choice ends in Generate
                Sentences and sentence choice ends in Export, so the same
                corner carries whichever one this step is for rather than a
                permanently disabled pair. */}
            {generated ? (
              // Export, and under it Mark All Pre-Learned — the only place
              // that control lives. Marking the deck off is a decision about
              // the words on screen, and a user who exports by another route
              // (or exports twice) should not have to reach it through a
              // dialog, so the export-complete dialog no longer carries a
              // second copy. It runs over the words still selected, i.e.
              // exactly what Export would write out.
              <div className="flex flex-col items-stretch gap-2">
                <Button
                  size="sm"
                  className="rounded-xl"
                  onClick={() => setExportOpen(true)}
                  disabled={selectedRows.length === 0}
                >
                  <Download className="h-4 w-4" />
                  Export
                </Button>
                <MarkAllPreLearnedButton
                  onClick={handleMarkAllPreLearned}
                  marking={markingAllPreLearned}
                  disabled={markAllPreLearnedDisabled}
                />
              </div>
            ) : (
              // Generate Sentences, and directly under it the progress of the
              // run it starts. The bar used to sit at the foot of the table,
              // far enough from the press that starts it that the first
              // "waiting for the worker" beat read as nothing having happened;
              // it belongs with the control it reports on.
              <div className="flex flex-col items-stretch gap-1.5 w-56">
                <Button
                  size="sm"
                  className="rounded-xl"
                  onClick={handleGenerate}
                  disabled={generating || selectedRows.length === 0}
                >
                  {generating ? (
                    <><Loader2 className="h-4 w-4 animate-spin" />Generating…</>
                  ) : (
                    <><Wand2 className="h-4 w-4" />Generate Sentences</>
                  )}
                </Button>
                {generating && (
                  <div className="space-y-1.5">
                    <Progress
                      value={genProgress && genProgress.total > 0
                        ? Math.round((genProgress.done / genProgress.total) * 100)
                        : 0}
                      className="h-2"
                    />
                    <p className="text-2xs text-muted-foreground text-center">
                      {genProgress && genProgress.total > 0
                        ? `${genProgress.done} of ${genProgress.total} words (${Math.round((genProgress.done / genProgress.total) * 100)}%)`
                        : "Waiting for the background worker to start..."}
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* The three selection controls: the frequency cap, the status
              inclusions and the slider. All three decide WHICH words are in
              the list, so all three belong to the word-choice step only — once
              Generate Sentences has been paid for, the selection is settled
              and a control that could still move it would either reveal rows
              with permanently empty cells or hide rows already generated for.
              The sentence step drops them entirely rather than showing them
              disabled. */}
          {!generated && (
            <>
              <label className="flex items-center gap-2 text-sm flex-wrap">
                <Checkbox
                  checked={frequencyFilterEnabled}
                  disabled={generating}
                  onCheckedChange={(c) => setFrequencyFilterEnabled(c === true)}
                />
                <span>Only include words that are</span>
                <Select value={frequencyTier} onValueChange={setFrequencyTier}>
                  <SelectTrigger
                    className={`h-8 w-[220px] ${softSelectTrigger}`}
                    disabled={!frequencyFilterEnabled || generating}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className={softSelectContent}>
                    {FREQUENCY_TIERS.map((t) => (
                      <SelectItem key={t.value} value={t.value}>{t.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <span>or less in global frequency</span>
              </label>

              {/* Bring back words the user has already placed. Labels and
                  order come from STATUS_CONFIG so they read the same as the
                  row action icons. All four are off by default: Pre-Learn is
                  for the words you have not met, and re-adding one you have is
                  the deliberate press. */}
              <div className="flex items-center gap-x-4 gap-y-2 text-sm flex-wrap">
                <span>Include words that are already:</span>
                {(["ignored", "learning", "known", "pre_learned"] as const).map((status) => (
                  <label
                    key={status}
                    className={[
                      "flex items-center gap-2",
                      generating ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                    ].join(" ")}
                  >
                    <Checkbox
                      checked={includeStatus[status]}
                      disabled={generating}
                      onCheckedChange={(c) =>
                        setIncludeStatus((f) => ({ ...f, [status]: c === true }))
                      }
                    />
                    <span>{STATUS_CONFIG[status].label}</span>
                  </label>
                ))}
              </div>
            </>
          )}

          {/* The two orderings, one per step, and they are different questions.
              On word choice the dropdown is the SELECTION: the slider keeps the
              first N words of this order, so changing it changes which words
              are in a shortened list - which is why it is worded as making the
              cut, and why it locks the moment generation has been paid for.
              On the sentence step the dropdown is the DECK: it decides the
              sequence the generated cards are shown and exported in, moves no
              word in or out, and therefore stays editable. It starts on
              whatever the cut was made by, and the two are free to differ -
              select the thousand most common words, hand them over in the order
              they appear in the book. */}
          {!generated ? (
            <label className="flex items-center gap-2 text-sm flex-wrap">
              <span>Select words in order of:</span>
              <Select
                value={orderBy}
                onValueChange={(v) => {
                  // The deck ordering trails the selection ordering until the
                  // sentence step opens, so a user who never touches the second
                  // dropdown gets the order they picked here.
                  setOrderBy(v as OrderKey);
                  setDeckOrderBy(v as OrderKey);
                }}
                disabled={generating}
              >
                <SelectTrigger className={`h-8 w-[240px] ${softSelectTrigger}`} disabled={generating}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className={softSelectContent}>
                  {ORDER_OPTIONS.map((o) => (
                    <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {docCountsLoading && (
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  Counting the whole document...
                </span>
              )}
              {orderBy === "selection" && !hasOccurrences && (
                // The LLM route dedupes per sentence and never counts, so there
                // is nothing behind this ordering there. Say so rather than
                // presenting an arbitrary order as a frequency one.
                <span className="text-xs text-muted-foreground">
                  This run has no occurrence counts - words are in the order the
                  analysis produced them.
                </span>
              )}
            </label>
          ) : (
            <label className="flex items-center gap-2 text-sm flex-wrap">
              <span>Order generated words by</span>
              <Select
                value={deckOrderBy}
                onValueChange={(v) => setDeckOrderBy(v as OrderKey)}
              >
                <SelectTrigger className={`h-8 w-[240px] ${softSelectTrigger}`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className={softSelectContent}>
                  {ORDER_OPTIONS.map((o) => (
                    <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {docCountsLoading && (
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  Counting the whole document...
                </span>
              )}
              {deckOrderBy === "selection" && !hasOccurrences && (
                <span className="text-xs text-muted-foreground">
                  This run has no occurrence counts - words are in the order the
                  analysis produced them.
                </span>
              )}
            </label>
          )}

          {/* Words to learn. The slider is the selection: it takes the first N
              words of the order above, and the coverage bars recompute
              from that same set - so dragging it is a live "if I learn these N
              words, how much of the text can I read?" */}
          {!generated && (
            <div className="flex items-center gap-3 text-sm flex-wrap">
              <span className="whitespace-nowrap">Words to learn</span>
              <Slider
                min={0}
                max={sliderMax}
                value={wordsLimitEffective}
                disabled={sliderMax === 0}
                onChange={(e) => setWordsLimit(Number(e.target.value))}
                className="max-w-[320px] flex-1 min-w-[160px]"
                aria-label="Words to learn"
              />
              <Input
                type="number"
                min={0}
                max={sliderMax}
                value={wordsLimitEffective}
                disabled={sliderMax === 0}
                onChange={(e) => {
                  const n = parseInt(e.target.value, 10);
                  setWordsLimit(Number.isNaN(n) ? 0 : Math.max(0, Math.min(sliderMax, n)));
                }}
                className="h-8 w-24 text-center border-ui-border-soft"
              />
              <span className="text-xs text-muted-foreground whitespace-nowrap">
                of {sliderMax}
              </span>
              {wordsLimit !== null && wordsLimitEffective < sliderMax && (
                <button
                  type="button"
                  onClick={() => setWordsLimit(null)}
                  className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                >
                  all
                </button>
              )}
            </div>
          )}

          {/* Examples-per-word. Shown in the sentence step only, and live: the
              word list is what generation settled, not the number of cards each
              of those words gets. Lowering it drops cards locally and costs
              nothing; raising it asks only for the shortfall, for words already
              paid for, so it can never pull an ungenerated word into the deck.
              It is off the word-choice step because a control that spends per
              word belongs next to the sentences it produced. */}
          {generated && (
            <label className="flex items-center gap-2 text-sm flex-wrap">
              <span>Generate</span>
              <Input
                type="number"
                min={1}
                max={5}
                value={examplesPerWordInput}
                disabled={adjustingExamples}
                onChange={(e) => setExamplesPerWordInput(e.target.value)}
                className="h-8 w-16 text-center border-ui-border-soft"
              />
              <span>example{examplesPerWordSetting === 1 ? "" : "s"} per word</span>
              {/* Explicit rather than on-change: typing "3" over a "1" passes
                  through the empty field and every digit on the way, and each
                  of those would otherwise be a generation. */}
              {(examplesNeedApply || adjustingExamples) && (
                <Button
                  size="sm"
                  variant="soft"
                  className="h-8"
                  onClick={handleApplyExamplesPerWord}
                  disabled={adjustingExamples}
                >
                  {adjustingExamples ? (
                    <><Loader2 className="h-4 w-4 animate-spin" />Updating…</>
                  ) : (
                    <><Wand2 className="h-4 w-4" />Apply</>
                  )}
                </Button>
              )}
            </label>
          )}
        </div>

        {selectedRows.length === 0 ? (
          <div className="text-center py-16 text-muted-foreground">
            {rows.length === 0 ? "No rows remaining." : "No words match the current filters."}
          </div>
        ) : (
          <div className="space-y-4">
            {/* Two tables, one per step, and the columns are what separate
                them. Word choice shows only what the analysis already knows -
                counts, the community frequency rank and the dictionary the
                user already has installed - so nothing on it is gated and
                nothing on it costs anything. Sentence choice replaces the two
                number columns with what the generation bought: the contextual
                gloss and the example sentence. */}
            {/* table-fixed, and the percentages below sum to 100 on each
                step. Auto layout could not hold this table inside the page:
                the dictionary cell truncates, which means `white-space:
                nowrap`, and an auto-layout column sized to nowrap content
                grows to the longest sense it holds however narrow the header
                asks to be - so the table overflowed its own `overflow-auto`
                wrapper and the user had to scroll sideways to reach the status
                buttons. Fixed layout takes the header widths literally, and
                the slack goes to whichever column is widest here on purpose:
                Word on the word-choice step, Example Sentence once sentences
                exist. */}
            <div className="overflow-hidden rounded-xl border border-ui-border-soft [&_tr]:border-ui-border-soft [.color-scheme-contrast_&_tr]:border-ui-border">
              <Table className="table-fixed">
                <TableHeader>
                  <TableRow>
                    {generated ? (
                      <>
                        <TableHead className="w-[15%]">Word</TableHead>
                        <TableHead className="w-[15%]">Gloss</TableHead>
                        <TableHead className="w-[45%]">Example Sentence</TableHead>
                        <TableHead className="w-[17%]">Dictionary Definition</TableHead>
                      </>
                    ) : (
                      <>
                        <TableHead className="w-[42%]">Word</TableHead>
                        <TableHead className="w-[14%] text-right">Occurrences</TableHead>
                        <TableHead className="w-[19%] text-right">Global Frequency</TableHead>
                        <TableHead className="w-[17%]">Dictionary Definition</TableHead>
                      </>
                    )}
                    <TableHead className="w-[8%] text-right" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {displayRows.map((row) => {
                    const isToggling = togglingWords.has(row.word);
                    const entry = glosses.get(row.word);
                    return (
                      <TableRow key={row._id}>
                        {/* Word + status icons. A row IS a card here, so every
                            row of a multi-example word repeats the word and
                            its status buttons rather than sharing one cell
                            spanned over the group. The rowSpan version read as
                            one tall row whose later examples had no visible
                            word beside them, and a card the user is about to
                            export should say what it is on its own line. The
                            buttons are per-word wherever they are pressed —
                            `handleToggleStatus` writes the new status onto
                            every row sharing the base form — so the repeated
                            copies cannot disagree. */}
                        <TableCell className="align-top">
                          <span className="font-medium break-words">{row.word}</span>
                          <div className="flex items-center gap-1 mt-1.5">
                            {(Object.entries(STATUS_CONFIG) as [Exclude<WordStatus,"unknown">, typeof STATUS_CONFIG[keyof typeof STATUS_CONFIG]][]).map(
                              ([statusKey, cfg]) => {
                                const Icon = cfg.icon;
                                const isActive = row.status === statusKey;
                                return (
                                  <button
                                    key={statusKey}
                                    title={cfg.label}
                                    disabled={isToggling}
                                    onClick={() => handleToggleStatus(row.word, cfg.listType, row.status as WordStatus)}
                                    className={[
                                      "rounded p-0.5 transition-opacity",
                                      cfg.color,
                                      isActive ? "opacity-100" : "opacity-25 hover:opacity-60",
                                      isToggling ? "cursor-not-allowed" : "cursor-pointer",
                                    ].join(" ")}
                                  >
                                    <Icon className="h-3.5 w-3.5" />
                                  </button>
                                );
                              }
                            )}
                          </div>
                        </TableCell>

                        {generated ? (
                          <>
                            {/* Contextual gloss. Per card, not per word: two
                                cards for one word each carry their own copy of
                                it (see `handleApplyExamplesPerWord`), so an
                                edit here corrects this card only. */}
                            <TableCell className="align-top">
                              <EditableField
                                value={row.contextDefinition || ""}
                                onSave={(v) => handleEditField(row._id, "contextDefinition", v)}
                              >
                                {row.contextDefinition}
                              </EditableField>
                            </TableCell>

                            {/* Example, with its translation under it. The
                                widest column on this step: it is the only
                                cell holding two full sentences, so it takes
                                whatever the fixed-width columns leave. */}
                            <TableCell className="align-top">
                              <EditableField
                                value={row.exampleSentence || ""}
                                onSave={(v) => handleEditField(row._id, "exampleSentence", v)}
                              >
                                {renderWithBold(row.exampleSentence)}
                              </EditableField>
                              <div className="mt-1 text-muted-foreground">
                                <EditableField
                                  value={row.translatedExampleSentence || ""}
                                  onSave={(v) =>
                                    handleEditField(row._id, "translatedExampleSentence", v)
                                  }
                                >
                                  {renderWithBold(row.translatedExampleSentence)}
                                </EditableField>
                              </div>
                            </TableCell>

                            {/* Dictionary: the highest-priority dictionary
                                that actually defines this word, the same pair
                                the reader pop-up would open on, and editable
                                over like the cells beside it. Repeated on
                                every card of a word, like the Word cell above
                                and for the same reason - it belongs to the
                                word, but each row is a card that has to be
                                readable by itself. The entry does not vary per
                                example, so an edit here is written to every one
                                of the word's rows and the copies stay in
                                step. */}
                            <TableCell className="align-top">
                              <DictionaryDefinitionCell
                                word={row.word}
                                entry={entry}
                                override={row.dictionaryDefinition}
                                onSave={(v) => handleEditDictionary(row.word, v)}
                              />
                            </TableCell>
                          </>
                        ) : (
                          <>
                            {/* How often the word occurs in THIS text. Only
                                the cheap route counts it, so the cell is
                                simply empty on an LLM run. */}
                            <TableCell className="align-top text-right tabular-nums">
                              {typeof row.occurrences === "number" ? row.occurrences : "-"}
                            </TableCell>

                            {/* The community-dictionary frequency RANK,
                                rounded to the nearest thousand: the exact
                                rank is false precision at this scale, and the
                                thousand is the unit the tiers above are set
                                in. */}
                            <TableCell className="align-top text-right tabular-nums">
                              {formatGlobalFrequency(row.frequencyCommunityDictionary)}
                            </TableCell>

                            <TableCell className="align-top">
                              <DictionaryCell word={row.word} entry={entry} />
                            </TableCell>
                          </>
                        )}

                        {/* Actions: refresh (sentence step only) + remove.
                            Remove is on BOTH steps: on word choice it takes the
                            word off the learn list before anything is spent on
                            it, which is the cheapest place to drop one. What a
                            row is differs between the steps, so the label does
                            too — a word there, one of its cards here.
                            Centred rather than top-aligned: every other cell
                            in the row is text that reads from the top, but a
                            control has no first line to line up with, and on a
                            row two dictionary senses tall an X pinned to the
                            top reads as belonging to the sense above it. */}
                        <TableCell className="align-middle text-right">
                          <div className="flex items-center justify-end gap-1">
                            {generated && (
                              <button
                                title="Regenerate example"
                                disabled={row.refreshing}
                                onClick={() => handleRefresh(row)}
                                className="rounded p-1 text-muted-foreground hover:text-foreground transition-colors disabled:cursor-not-allowed disabled:opacity-40"
                              >
                                {row.refreshing
                                  ? <Loader2 className="h-4 w-4 animate-spin" />
                                  : <RefreshCw className="h-4 w-4" />
                                }
                              </button>
                            )}
                            <button
                              title={generated ? "Remove card" : "Remove word"}
                              onClick={() => handleRemove(row._id)}
                              className="rounded p-1 text-muted-foreground hover:text-destructive transition-colors"
                            >
                              <X className="h-4 w-4" />
                            </button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </div>
        )}
      </div>
      <PreLearnExportDialog
        open={exportOpen}
        onOpenChange={setExportOpen}
        rows={displayRows}
        language={meta.language}
        title={(meta as any).documentTitle || meta.title || "pre-learn"}
        userId={user?.id}
        documentId={userDocumentId}
        highestMinedSentence={meta.highestMinedSentence}
      />
    </div>
  );
}
