import { useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { useMutation } from "@tanstack/react-query";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { AlertCircle, Copy, Pickaxe } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { pollPreLearnJob } from "@/lib/pre-learn-job";
import { ensureLemmaTable, lemmatizeSurfaces } from "@/lib/lemma-index";
import { useToast } from "@/hooks/use-toast";

export type PreLearnRow = {
  word: string;
  status: string;
  contextDefinition: string;
  exampleSentence: string;
  translatedExampleSentence: string;
  contextSentence: string;
  /** The user's own text for the Dictionary Definition cell, typed over the
   *  looked-up entry on the results page's sentence step (one sense per line).
   *  Absent or empty means "show whatever the dictionary says", which is also
   *  what the export writes as blank: an untouched pre-learn row carries no
   *  Dictionary Definition onto the card, and typing here is what gives it one
   *  (`docs/anki-note-types.md`). */
  dictionaryDefinition?: string;
  frequencyCommunityDictionary?: number | null;
  /** How often this word occurs in the analyzed range. Cheap route only —
   *  the LLM route dedupes per sentence and never counted. */
  occurrences?: number | null;
  /** Span-relative index of the sentence this word first appears in. Both
   *  routes carry it; it is what the results page's "order appearing in text"
   *  sorts on. */
  firstIndex?: number | null;
};

export type InScopeWord = {
  word: string;
  status: string;
  /** How often this lemma occurs in the analyzed range. Both routes report it
   *  (the cheap route from its frequency map, the LLM route by counting the
   *  repeats its per-sentence dedupe used to throw away), and it is what the
   *  results page's Comprehension bar weights by. Absent only on a result
   *  restored from a `sessionStorage` copy written before it existed. */
  occurrences?: number | null;
};

export type PreLearnResponse = {
  language: string;
  title: string;
  rows: PreLearnRow[];
  wordCount: number;
  examplesPerWord: number;
  sentencesAnalyzed: number;
  inScopeWords?: InScopeWord[];
  highestMinedSentence?: number;
  tokenization?: "local" | "llm";
  analysisSource?: string;
  /** Whether the analyzed range was the whole work. When it was, the rows'
   *  `occurrences` ARE the document-wide counts, and the results page's
   *  "most common in document" ordering needs no second analysis. */
  spanIsWholeDocument?: boolean;
};

/** `POST /api/pre-learn/local/prepare`. */
type LocalPrepare = {
  language: string;
  contentHash: string;
  sentenceCount: number;
  route: "server" | "browser";
  cached: boolean;
  needsLemmas: string[];
  health: { ready: boolean; detail: string };
  /** Every sentence in the work, and every sentence from here to its end. The
   *  count field defaults to the latter. */
  documentSentenceCount?: number;
  remainingSentenceCount?: number;
  /** Read-only parse-cache status for the same range. The server does NOT
   *  enqueue the missing sentences to answer this. */
  parsedSentences?: { complete: boolean; done: number; total: number };
  /** Which route the server picked. The user does not choose — see the Mode
   *  comment below. `null` means neither route is available and Pre-Learn must
   *  not run; `blockedReason` says why. Absent on an older server, where
   *  "local" is the answer. */
  recommendedTokenization?: Mode | null;
  blockedReason?: string | null;
};

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  userId: number;
  /** user_documents.id for library docs. Omit for ephemeral pre-learn. */
  documentId?: number;
  /** documents.id for ephemeral pre-learn (no user_documents row). */
  baseDocumentId?: number;
  documentTitle: string;
  /** "dialog" (default) renders as a modal, used by the per-document Pre-Learn
   *  action in the library. "page" renders the same content inline, with no
   *  Dialog/overlay, for the /pre-learn page — `onOpenChange(false)` is still
   *  how it reports "go back to the picker", it just isn't closing a modal. */
  variant?: "dialog" | "page";
}

/* The four status checkboxes that used to live here ("Skip words that are in
 * status") are now on the results page, next to the frequency filter — see
 * `statusFilter` in `client/src/pages/pre-learn-results.tsx`.
 *
 * They were never a pre-flight decision. Skipping a status bought nothing:
 * `run_pre_learn` batches its metadata lookup over every lemma before the skip
 * check, no model is called at classify time, and the paid step (Generate
 * Sentences) runs off the results page's own filtered list. All they did was
 * shorten the table — the same job the frequency filter does, one screen later
 * and reversibly. Asked here they were irreversible: changing your mind meant
 * re-running the dialog, which on a cache miss re-tokenizes and re-lemmatizes
 * the whole span.
 *
 * So classify is now asked for EVERY in-scope word (`skipStatuses` is simply
 * not sent) and the results page hides by status client-side, pre-checked to
 * the same four defaults so the visible list is unchanged. Do not add a skip
 * control back here: a filter belongs where the thing it filters is on screen.
 */

/* Which pipeline produces the word list. THE USER DOES NOT PICK THIS — the
 * server does, in `local_analysis_status`, and this is only what the dialog
 * was told.
 *
 * "local" is the cheap route (`python-server/pre_learn_local.py`): the same
 * algorithmic tokenization the video surfaces paint with, no Gemini call, no
 * `sentences` row, and a real occurrence count per word. It is what makes a
 * whole book a reasonable thing to Pre-Learn, and it is the answer unless the
 * range is already fully parsed.
 *
 * "llm" is the original route. It reads `sentences` rows — glosses, readings,
 * a translation — and is chosen only when every sentence in range already HAS
 * one, so reading them costs nothing. A partially parsed range stays on the
 * cheap route rather than buying the remainder a Gemini call at a time.
 *
 * NEITHER ROUTE MAY EVER SPEND. When the cheap route is gated off (an
 * unavailable analyzer) and the range is not already parsed, the answer is not
 * "parse it with the LLM then" — it is that Pre-Learn does not run. The server
 * returns a null route with a `blockedReason`, the classify job refuses to buy
 * a parse it does not have (`_ensure_sentences_parsed`), and Begin is disabled
 * here.
 */
type Mode = "local" | "llm";

type Phase = "analyzing" | "lemmatizing" | "classifying";

function makeStages(sentenceCount: number | null) {
  // Null is the "All" default, before the first prepare has said how long the
  // text is. Naming the count is nicer when we have it and must not block the
  // labels when we do not.
  const n = sentenceCount === null ? "all" : String(sentenceCount);
  const plural = sentenceCount === 1 ? "" : "s";
  return {
    analyzing: {
      label: `Reading ${n} upcoming sentence${plural}…`,
      sub: "Splitting the text and checking whether this passage has already been analyzed.",
    },
    lemmatizing: {
      label: "Looking up dictionary forms…",
      sub: "Folding every inflected form onto its base word, in your browser.",
    },
    classifying: {
      label: "Classifying upcoming words…",
      sub: "Matching against your vocabulary and pulling frequency data so you can decide what's worth generating.",
    },
  } as const;
}

// Both routes open with the same "analyzing" step — the prepare call that
// splits the range and decides which route this is. The LLM route has no
// parsing step because it is only ever taken for a range that is already
// parsed; there is nothing left to do but read the rows.
const MODE_STEPS: Record<Mode, readonly Phase[]> = {
  local: ["analyzing", "lemmatizing", "classifying"],
  llm: ["analyzing", "classifying"],
};

/** The route a prepare answer implies, or null when Pre-Learn cannot run at
 *  all. The server sends its own decision in `recommendedTokenization`; this
 *  re-derives it so an older server (which sends neither that nor
 *  `parsedSentences`) behaves the same. Note the check is on the KEY, not on
 *  truthiness: a deliberate null decision must not be mistaken for an older
 *  server that never answered. */
function routeFor(prep: LocalPrepare): Mode | null {
  if ("recommendedTokenization" in prep) return prep.recommendedTokenization ?? null;
  if (prep.parsedSentences?.complete && prep.parsedSentences.total > 0) return "llm";
  return prep.health.ready ? "local" : null;
}

function useElapsedSeconds(isRunning: boolean) {
  const [elapsed, setElapsed] = useState(0);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (isRunning) {
      setElapsed(0);
      intervalRef.current = setInterval(() => setElapsed((s) => s + 1), 1000);
    } else {
      if (intervalRef.current) clearInterval(intervalRef.current);
      setElapsed(0);
    }
    return () => { if (intervalRef.current) clearInterval(intervalRef.current); };
  }, [isRunning]);

  return elapsed;
}

/** Try to extract a human-readable message from an API error string like
 *  "500: {"message":"Pre-Learn failed: ..."}"  */
function parseErrorMessage(raw: string): string {
  const status = raw.match(/^(\d+):\s*/)?.[1];
  const body = raw.replace(/^\d+:\s*/, "");
  // Edge/proxy error pages (e.g. Cloudflare 524) are full HTML documents —
  // summarize them instead of dumping markup at the user.
  if (/^\s*</.test(body)) {
    if (status === "524") {
      return "The server took too long to respond and the request timed out at the edge (error 524). Please try again.";
    }
    return `The server returned an error page (HTTP ${status ?? "unknown"}). Please try again in a moment.`;
  }
  try {
    const parsed = JSON.parse(body);
    return parsed.message || raw;
  } catch {
    return raw;
  }
}

export function PreLearnDialog({
  open,
  onOpenChange,
  userId,
  documentId,
  baseDocumentId,
  documentTitle,
  variant = "dialog",
}: Props) {
  // Either documentId (library) or baseDocumentId (ephemeral) is sent through;
  // the server resolves the doc accordingly. Used as a sessionStorage key /
  // route param too — ephemeral docs get an "eph-" prefix to avoid colliding
  // with user_document ids.
  const docPayload = documentId
    ? { documentId }
    : { baseDocumentId };
  const routeKey = documentId ? String(documentId) : `eph-${baseDocumentId}`;
  const [, navigate] = useLocation();
  const { toast } = useToast();
  // Null until the first prepare answers: the default is "the rest of this
  // text", and the dialog cannot know how long that is before it asks. The
  // count field renders as "All" meanwhile and the prepare call omits
  // sentenceCount, which the server reads as the whole document.
  const [sentenceCount, setSentenceCount] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);
  // Which route the server picked, or null for "neither is available" — a stop,
  // never a reason to fall back onto something that spends.
  const [mode, setMode] = useState<Mode | null>("local");
  // The pre-flight health answer for the cheap route, or null while it is
  // being fetched. Null is "unknown", not "fine".
  const [preflight, setPreflight] = useState<LocalPrepare | null>(null);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const [tableNote, setTableNote] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>("analyzing");
  const [classifyProgress, setClassifyProgress] = useState<{ done: number; total: number } | null>(null);
  // Lets the user close the dialog mid-run. The polling loops below check the
  // signal between ticks and unwind; the server-side parse/classify work is
  // cached, so a later run resumes rather than starting over.
  const abortRef = useRef<AbortController | null>(null);

  /* Ask the server which route this range gets, and health-check the cheap one.
   *
   * Japanese, Korean and Mandarin are analyzed by fugashi/Kiwi/jieba on the
   * server, and without them the tokenization does not fail — it silently
   * degrades to fragments that look like words. A bulk Pre-Learn would write
   * thousands of those into `user_words`, where the base-form array IS the
   * vocabulary identity and there is no cheap undo. So the check runs when the
   * dialog opens, not when the run starts, and a failure STOPS Pre-Learn.
   * Parsing the range with the LLM would work and is exactly what must not
   * happen: the user is no longer asked to authorize a per-sentence Gemini
   * bill, so nothing may incur one on their behalf.
   *
   * The answer is also what picks the route: the same call reports whether the
   * range is already fully parsed, which is the only condition under which the
   * LLM route is free to read. See `routeFor`.
   *
   * It is asked with NO sentenceCount, so the server answers for the whole
   * remaining text — which is both the default run and where the count field
   * gets its initial value.
   */
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setPreflight(null);
    setPreflightError(null);
    setSentenceCount(null);
    apiRequest("POST", "/api/pre-learn/local/prepare", {
      userId,
      ...docPayload,
    })
      .then((res) => res.json())
      .then((data: LocalPrepare) => {
        if (cancelled) return;
        setPreflight(data);
        setMode(routeFor(data));
        // Only seed the field; never overwrite a number the user typed. The
        // effect re-runs on a document change, where a stale count would be
        // meaningless anyway.
        setSentenceCount((current) => current ?? data.remainingSentenceCount ?? null);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setPreflightError(parseErrorMessage((e as Error)?.message ?? "Unknown error"));
        // Not knowing is not permission to spend.
        setMode(null);
      });
    return () => { cancelled = true; };
    // sentenceCount is deliberately neither sent nor a dependency: the health
    // answer is per language, and re-running a split on every keystroke in the
    // count field would be a request per digit. The run re-asks with the real
    // count before it starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, userId, documentId, baseDocumentId]);

  const mutation = useMutation({
    mutationFn: async (): Promise<PreLearnResponse | null> => {
      const controller = new AbortController();
      abortRef.current = controller;
      const { signal } = controller;
      const throwIfAborted = () => {
        if (signal.aborted) {
          const err = new Error("Pre-Learn cancelled");
          err.name = "AbortError";
          throw err;
        }
      };

      try {
        // Stage 0: the server splits the range, hashes it, checks the analyzer
        // and reports whether the range is already parsed — and from that it
        // picks the route. Nothing here is metered and nothing is written to
        // `sentences`. Re-asked at run time rather than reusing the answer the
        // dialog opened with, because the sentence count may have changed since
        // and the parse cache may have moved under it.
        throwIfAborted();
        setPhase("analyzing");
        setTableNote(null);
        const prepRes = await apiRequest("POST", "/api/pre-learn/local/prepare", {
          userId,
          ...docPayload,
          sentenceCount,
        });
        const prep = (await prepRes.json()) as LocalPrepare;
        setPreflight(prep);
        const route = routeFor(prep);
        setMode(route);

        // Neither route is available. Parsing the range would work and is the
        // one thing that must not happen — see the Mode comment. Begin is
        // already disabled in this state; this is the backstop for a range that
        // changed between opening the dialog and pressing it.
        if (route === null) {
          throw new Error(
            prep.blockedReason || prep.health.detail ||
            "Pre-Learn is unavailable for this text right now.",
          );
        }

        if (route === "local") {

          // Stage 2: the browser's half. Only the whitespace languages get
          // here — Japanese, Korean and Mandarin were lemmatized by the
          // analyzer that tokenized them — and only when nobody has analyzed
          // this passage before, since the frequency row is shared by content
          // hash.
          if (!prep.cached && prep.route === "browser") {
            throwIfAborted();
            setPhase("lemmatizing");
            const table = await ensureLemmaTable(prep.language);
            if (!table.ready) setTableNote(table.detail);
            let lemmas: Record<string, string> = {};
            if (table.ready) {
              // The user's own vocabulary decides between a table's competing
              // analyses, so a word they already know keeps the spelling they
              // know it under. See `lemmatizeSurfaces`.
              const known = new Set<string>();
              try {
                const wordsRes = await apiRequest(
                  "GET", `/api/user-words/${userId}/${encodeURIComponent(prep.language)}`,
                );
                const lists = (await wordsRes.json()) as Record<string, string[]>;
                for (const key of ["known", "learning", "preLearned", "blocked"]) {
                  for (const word of lists[key] || []) known.add(word);
                }
              } catch (e) {
                // Not fatal: without the vocabulary the table's first analysis
                // wins, which is the same answer for every unambiguous word.
                console.warn("Pre-Learn: could not read word states", e);
              }
              lemmas = lemmatizeSurfaces(
                prep.needsLemmas, prep.language, (candidate) => known.has(candidate),
              );
            }
            // A cancelled run stores NOTHING. The row this would write is
            // shared by every user who analyzes the same passage, and a run
            // the user walked away from is not a result anyone agreed to
            // publish — so the abort is checked immediately before the write
            // and the signal is passed so a request already leaving is
            // dropped too. The analysis is simply redone next time; it costs
            // a regex pass and a table lookup.
            throwIfAborted();
            await apiRequest("POST", "/api/pre-learn/local/lemmas", {
              userId,
              ...docPayload,
              sentenceCount,
              contentHash: prep.contentHash,
              lemmas,
              tableAvailable: table.ready,
            }, signal);
          }

          // Stage 3: the same classification job the LLM route ends with,
          // told to read the frequency map instead of parsed rows.
          throwIfAborted();
          setPhase("classifying");
          setClassifyProgress(null);
          const res = await apiRequest("POST", "/api/pre-learn/classify", {
            userId,
            ...docPayload,
            sentenceCount,
            tokenization: "local",
          });
          const { jobId } = (await res.json()) as { jobId: number };
          return await pollPreLearnJob<PreLearnResponse>(jobId, userId, {
            onProgress: (p) => setClassifyProgress(p),
            signal,
          });
        }


        // The LLM route, reached only for a range that is ALREADY fully parsed.
        // There is deliberately no /api/pre-learn/prepare-sentences poll here
        // any more: that endpoint enqueues the missing parses, i.e. it is the
        // thing that spends, and after the decision above there is by
        // construction nothing for it to enqueue. Removing the call is what
        // makes "the dialog cannot spend" true of the code rather than of the
        // arithmetic. If a row did vanish between the decision and here, the
        // classify job refuses to buy it back and fails loudly instead
        // (`_ensure_sentences_parsed(parse_missing=False)`).

        // Classify words and pull frequency. No LLM call here — example
        // sentences are deferred to the results page so the user can filter the
        // word list first. Runs as a queued background job so large sentence
        // ranges don't hold an HTTP request past the edge timeout; we poll the
        // job endpoint until the row list is ready.
        setPhase("classifying");
        setClassifyProgress(null);
        const res = await apiRequest("POST", "/api/pre-learn/classify", {
          userId,
          ...docPayload,
          sentenceCount,
        });
        const { jobId } = (await res.json()) as { jobId: number };
        return await pollPreLearnJob<PreLearnResponse>(jobId, userId, {
          onProgress: (p) => setClassifyProgress(p),
          signal,
        });
      } catch (e) {
        // A cancelled run resolves with null rather than throwing, so the
        // dialog lands back on its form instead of the error panel.
        if (e instanceof Error && e.name === "AbortError") return null;
        throw e;
      }
    },
    onSuccess: (data) => {
      // Cancelled run (the user closed the dialog): the loops unwind one poll
      // tick later, so clear the mutation's pending state on the way out.
      if (!data) {
        mutation.reset();
        return;
      }
      try {
        sessionStorage.setItem(
          `pre-learn-result:${routeKey}`,
          JSON.stringify({ ...data, documentTitle }),
        );
      } catch (e) {
        console.warn("Could not cache pre-learn results", e);
      }
      onOpenChange(false);
      navigate(`/pre-learn/${routeKey}`);
    },
  });

  // How much text is actually left from the reader's position. Drives the count
  // field's default, its cap and its helper line.
  const remainingSentences = preflight?.remainingSentenceCount ?? null;
  const stages = makeStages(sentenceCount);
  const elapsed = useElapsedSeconds(mutation.isPending);
  const stage = stages[phase];
  // Progress for whichever stage is active, as sentences done/total. Drives
  // the bar under the step checklist so long runs visibly move over time.
  const activeProgress = phase === "classifying" ? classifyProgress : null;
  const progressPct =
    activeProgress && activeProgress.total > 0
      ? Math.round((activeProgress.done / activeProgress.total) * 100)
      : 0;
  const isLoading = mutation.isPending;
  const isError = mutation.isError;
  const rawError = (mutation.error as Error)?.message ?? "Unknown error";
  const friendlyError = parseErrorMessage(rawError);

  const handleCopyError = () => {
    navigator.clipboard.writeText(rawError).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const handleRetry = () => {
    mutation.reset();
    mutation.mutate();
  };

  // The X, Esc and an outside click all land here. Closing mid-run cancels the
  // polling loops (see abortRef) rather than being ignored — the background
  // parse keeps going server-side and its results are cached, so re-opening
  // and pressing Begin! resumes instead of redoing the work.
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      abortRef.current?.abort();
      abortRef.current = null;
      mutation.reset();
    }
    onOpenChange(nextOpen);
  };

  const titleBlock = (
    <>
      <Pickaxe className={`h-5 w-5 ${isLoading ? "animate-pickaxe-swing text-primary" : ""}`} />
      Pre-Learn
    </>
  );
  const descriptionBlock = !isLoading && !isError && (
    <>
      Generate beginner example sentences for upcoming words in
      <span className="font-medium"> {documentTitle}</span>.
    </>
  );

  const body = (
    <>
        {/* ── Loading state ── */}
        {isLoading && (
          <div className="space-y-4 py-6">
            <div>
              <p className="text-sm font-medium">{stage.label}</p>
              <p className="text-xs text-muted-foreground mt-0.5">{stage.sub}</p>
            </div>
            <div className="space-y-1">
              {MODE_STEPS[mode ?? "local"].map((p, stepIndex) => {
                const isActive = phase === p;
                const isDone = MODE_STEPS[mode ?? "local"].indexOf(phase) > stepIndex;
                const label = stages[p].label;
                const suffix =
                  p === "classifying" && classifyProgress && classifyProgress.total > 0
                    ? ` (${classifyProgress.done}/${classifyProgress.total})`
                    : "";
                return (
                  <div
                    key={p}
                    className={[
                      "text-xs flex items-center gap-2",
                      isActive ? "text-foreground font-medium" : isDone ? "text-muted-foreground line-through" : "text-muted-foreground/40",
                    ].join(" ")}
                  >
                    <span className={["w-1.5 h-1.5 rounded-full shrink-0", isActive ? "bg-primary" : isDone ? "bg-muted-foreground" : "bg-muted-foreground/20"].join(" ")} />
                    <span>{label}{suffix}</span>
                  </div>
                );
              })}
            </div>
            <div className="space-y-1.5">
              <Progress value={progressPct} className="h-2" />
              <p className="text-2xs text-muted-foreground">
                {activeProgress && activeProgress.total > 0
                  ? `${activeProgress.done} of ${activeProgress.total} sentences (${progressPct}%)`
                  : "Waiting for the background worker to start…"}
              </p>
            </div>
            <p className="text-2xs text-muted-foreground/50">{elapsed}s elapsed</p>
            {variant === "page" && (
              <div className="flex justify-end pt-1">
                <Button variant="soft" size="sm" onClick={() => handleOpenChange(false)}>
                  Cancel
                </Button>
              </div>
            )}
          </div>
        )}

        {/* ── Error state ── */}
        {isError && !isLoading && (
          <div className="space-y-4 py-2">
            <div className="flex items-start gap-3 text-destructive">
              <AlertCircle className="h-5 w-5 shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-medium">Pre-Learn failed</p>
                <p className="text-xs mt-0.5 text-muted-foreground">{friendlyError}</p>
              </div>
            </div>

            <div className="rounded-xl bg-muted p-3 space-y-2">
              <p className="text-2xs text-muted-foreground font-medium uppercase tracking-wide">Full error detail</p>
              <pre className="text-xs text-foreground whitespace-pre-wrap break-all max-h-40 overflow-y-auto">
                {rawError}
              </pre>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={handleCopyError}
              >
                <Copy className="h-3 w-3 mr-1" />
                {copied ? "Copied!" : "Copy error"}
              </Button>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <Button variant="soft" onClick={() => handleOpenChange(false)}>
                Close
              </Button>
              <Button className="rounded-xl" onClick={handleRetry}>
                Try Again
              </Button>
            </div>
          </div>
        )}

        {/* ── Normal form state ── */}
        {!isLoading && !isError && (
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="pre-learn-sentence-count">Sentences to Pre-Learn ahead</Label>
              <Input
                id="pre-learn-sentence-count"
                className="border-ui-border-soft"
                type="number"
                min={1}
                max={remainingSentences ?? undefined}
                // Empty means "all of it", which is also the default the first
                // prepare seeds — so clearing the field is a valid state and
                // must not snap back to 1.
                value={sentenceCount ?? ""}
                placeholder={remainingSentences ? `All (${remainingSentences})` : "All"}
                onChange={(e) => {
                  const raw = e.target.value.trim();
                  setSentenceCount(raw === "" ? null : Math.max(1, Number(raw) || 1));
                }}
              />
              <p className="text-xs text-muted-foreground">
                {remainingSentences
                  ? sentenceCount === null || sentenceCount >= remainingSentences
                    ? `All ${remainingSentences} remaining sentence${remainingSentences === 1 ? "" : "s"} in ${documentTitle}.`
                    : `${remainingSentences} sentence${remainingSentences === 1 ? "" : "s"} remain in ${documentTitle}. Clear the field for all of them.`
                  : "Leave empty for the whole text."}
              </p>
            </div>

            <div className="space-y-2">
              {/* Not a choice, and no heading: the server picks the route (see
                  `routeFor` and the Mode comment) and the cheap route says
                  nothing at all, because "we counted words for free" is not
                  news to the user. What survives here is only what they have
                  to act on — a route that reads existing parses, a passage
                  Pre-Learn refuses, or a note about the lemma table. */}
              {!preflight && !preflightError && (
                <p className="text-xs text-muted-foreground">Checking this passage…</p>
              )}
              {preflight && mode === "llm" && preflight.health.ready && (
                <p className="text-xs text-muted-foreground">
                  These sentences have already been parsed, so their existing
                  translations and annotations are used. No AI request is made.
                </p>
              )}
              {preflight && mode === null && (
                <p className="text-xs text-destructive">
                  Pre-Learn can't run on this text yet:{" "}
                  {preflight.blockedReason || preflight.health.detail} Parsing it
                  with AI would cost a request per sentence, so Pre-Learn stops
                  here rather than spending on your behalf.
                </p>
              )}
              {preflightError && (
                <p className="text-xs text-destructive">
                  Could not check this passage ({preflightError}), so Pre-Learn
                  won't start — the only remaining route costs an AI request per
                  sentence, and it will not spend that without knowing.
                </p>
              )}
              {tableNote && <p className="text-xs text-muted-foreground">{tableNote}</p>}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              {variant === "page" && (
                <Button variant="soft" onClick={() => handleOpenChange(false)}>
                  Back
                </Button>
              )}
              <Button
                className="rounded-xl"
                onClick={() => mutation.mutate()}
                disabled={isLoading || mode === null || (!preflight && !preflightError)}
              >
                Begin!
              </Button>
            </div>
          </div>
        )}
    </>
  );

  if (variant === "page") {
    return (
      <div className="soft-panel p-6 max-w-md mx-auto space-y-4">
        <div className="flex flex-col space-y-1.5">
          <h2 className="flex items-center gap-2 text-lg font-semibold leading-none tracking-tight">
            {titleBlock}
          </h2>
          {descriptionBlock && (
            <p className="text-sm text-muted-foreground">{descriptionBlock}</p>
          )}
        </div>
        {body}
      </div>
    );
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">{titleBlock}</DialogTitle>
          {descriptionBlock && <DialogDescription>{descriptionBlock}</DialogDescription>}
        </DialogHeader>
        {body}
      </DialogContent>
    </Dialog>
  );
}
