import { softSelectContent, softSelectTrigger } from "@/components/ui/select";
import { useEffect, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Check, CheckCircle2, Copy, Download, Pickaxe, RefreshCw, X } from "lucide-react";
import type { PreLearnRow } from "@/components/pre-learn-dialog";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useMiningTranslationTts } from "@/hooks/use-mining-translation-tts";
import { useAuth } from "@/contexts/AuthContext";
import { nativeLanguageOf } from "@/lib/languages";
import {
  ankiSetupSteps,
  checkAnkiConnection,
  sendNotesToAnki,
  type AnkiConnectionResult,
  type AnkiNotePayload,
} from "@/lib/anki-connect";

// "anki" is the .apkg the user downloads and imports; "ankiconnect" is the same
// deck pushed straight into a running Anki over the AnkiConnect add-on. Both
// build the same cards from the same rows on the server (pre_learn_export) and
// both need the same audio prepared first — only the container differs.
type ExportFormat = "csv" | "anki" | "ankiconnect";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rows: PreLearnRow[];
  language: string;
  title: string;
  userId?: number;
  documentId?: number;
  highestMinedSentence?: number;
}

function csvEscape(value: string): string {
  if (value == null) return "";
  const needsQuoting = /[",\n\r]/.test(value);
  const escaped = value.replace(/"/g, '""');
  return needsQuoting ? `"${escaped}"` : escaped;
}

function buildCsv(rows: PreLearnRow[]): string {
  const header = ["Word", "Status", "Contextual Definition", "Example Sentence",
                  "Translated Example Sentence", "Source Sentence"];
  const lines = [header.map(csvEscape).join(",")];
  for (const r of rows) {
    lines.push(
      [r.word, r.status, r.contextDefinition, r.exampleSentence,
       r.translatedExampleSentence, r.contextSentence]
        .map((v) => csvEscape(v ?? "")).join(","),
    );
  }
  return lines.join("\n");
}

// Mirrors pre_learn_export._safe_deck_name: the deck the .apkg would have
// created, so choosing "send to Anki" instead of "download" files the cards in
// the same place. Anki reads "::" as a deck separator, which is a feature here
// rather than something to strip — a title with one nests the deck.
function safeDeckName(title: string): string {
  return (title || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 80) || "Kazura Pre-Learn";
}

function safeFileBase(title: string): string {
  return (title || "pre-learn").replace(/[^a-z0-9-_]+/gi, "_").slice(0, 60);
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function PreLearnExportDialog({
  open,
  onOpenChange,
  rows,
  language,
  title,
  userId,
  documentId,
  highestMinedSentence,
}: Props) {
  const { toast } = useToast();
  const { user } = useAuth();
  // The language the spoken gloss and sentence translation come out in — the
  // user's native language, not the one they are studying.
  const nativeLanguage = nativeLanguageOf(user);
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [includeSentenceAudio, setIncludeSentenceAudio] = useState(true);
  const [includeWordAudio, setIncludeWordAudio] = useState(true);
  // Inherited, not asked for: the spoken gloss and the spoken sentence meaning
  // are one decision, made in the extension popup's SRS - Vocabulary Mining
  // settings, and every export honours the same answer.
  const translationTts = useMiningTranslationTts(open, language, userId);
  const includeSentenceTranslationTts = translationTts;
  const includeVocabDefinitionTts = translationTts;
  const anyAudio =
    includeSentenceAudio ||
    includeWordAudio ||
    translationTts;
  const [editedTitle, setEditedTitle] = useState(title);
  const [exporting, setExporting] = useState(false);
  const [audioProgress, setAudioProgress] = useState<{ done: number; total: number } | null>(null);
  const [sendProgress, setSendProgress] = useState<{ done: number; total: number } | null>(null);
  const [completedFilename, setCompletedFilename] = useState<string | null>(null);
  const [completedSummary, setCompletedSummary] = useState<string | null>(null);
  // Anki's own state: what the last probe said, and which deck the cards go to.
  const [anki, setAnki] = useState<AnkiConnectionResult | null>(null);
  const [probingAnki, setProbingAnki] = useState(false);
  // Null means "follow the title", which is what the .apkg route does — the
  // deck it creates is the title. It only stops following once the user picks
  // a deck themselves, so editing the title still renames the target deck for
  // everyone who never touched the dropdown.
  const [chosenDeck, setChosenDeck] = useState<string | null>(null);
  const titleDeck = safeDeckName(editedTitle);
  const deckName = chosenDeck ?? titleDeck;
  const [errorDetails, setErrorDetails] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Reset transient state every time the dialog opens, so reopening after a
  // successful export shows the form again with the parent's current title.
  useEffect(() => {
    if (open) {
      setEditedTitle(title);
      setCompletedFilename(null);
      setCompletedSummary(null);
      // Anki may have been closed since the last time this was open, so the
      // previous verdict is not evidence of anything. Nulling it re-arms the
      // probe below rather than probing here — a CSV export must not reach for
      // 127.0.0.1 at all.
      setAnki(null);
    }
  }, [open, title]);

  // Probe Anki when the user picks the AnkiConnect route, and only then: the
  // request goes to 127.0.0.1 and fails loudly in the console when Anki is
  // closed, which is not something to do to everyone who opened this dialog to
  // download a CSV. The refresh button calls the same thing directly: the user
  // has just started Anki (or fixed the origin whitelist) and is telling us so,
  // which makes the answer from a moment ago exactly the wrong one to keep.
  // A ref rather than the `probingAnki` flag below: that one exists to spin the
  // refresh icon and lands a render late, which is long enough for the effect
  // to fire a second probe (React's development double-invoke does exactly
  // that).
  const probeInFlight = useRef(false);
  const probeAnki = async () => {
    if (probeInFlight.current) return;
    probeInFlight.current = true;
    setProbingAnki(true);
    try {
      setAnki(await checkAnkiConnection());
    } finally {
      probeInFlight.current = false;
      setProbingAnki(false);
    }
  };

  useEffect(() => {
    if (!open || format !== "ankiconnect" || anki !== null) return;
    void probeAnki();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, format, anki]);

  // Pace the cache-status polls. The server now returns immediately after
  // enqueueing missing TTS jobs on the background worker, so without a delay
  // we'd hammer the endpoint hundreds of times a second.
  const POLL_INTERVAL_MS = 1500;
  // Bail if we make no progress for this long — guards against a stuck
  // upstream (Google TTS quota, S3, etc.) rather than spinning forever.
  const STALL_TIMEOUT_MS = 45_000;

  const recordMined = async () => {
    if (!userId || !documentId || highestMinedSentence == null) return;
    try {
      await apiRequest("POST", "/api/pre-learn/mark-mined", {
        userId,
        documentId,
        highestMinedSentence,
      });
    } catch (err) {
      console.warn("Failed to record pre-learn watermark", err);
    }
  };

  const handleExport = async () => {
    if (rows.length === 0) return;
    const base = safeFileBase(editedTitle);

    if (format === "csv") {
      await recordMined();
      const filename = `${base}_pre-learn.csv`;
      const csv = buildCsv(rows);
      triggerDownload(
        new Blob([csv], { type: "text/csv;charset=utf-8;" }),
        filename,
      );
      setCompletedFilename(filename);
      return;
    }

    setExporting(true);
    setAudioProgress(null);
    setSendProgress(null);
    try {
      await recordMined();

      if (anyAudio) {
        let lastDone = -1;
        let lastProgressAt = Date.now();
        while (true) {
          const prepRes = await apiRequest("POST", "/api/pre-learn/prepare-audio", {
            rows,
            language,
            includeSentenceAudio,
            includeWordAudio,
            includeSentenceTranslationTts,
            includeVocabDefinitionTts,
          });
          const prep = (await prepRes.json()) as { complete: boolean; done: number; total: number };
          setAudioProgress({ done: prep.done, total: prep.total });
          if (prep.complete) break;
          if (prep.done > lastDone) {
            lastDone = prep.done;
            lastProgressAt = Date.now();
          } else if (Date.now() - lastProgressAt > STALL_TIMEOUT_MS) {
            throw new Error(
              `Audio preparation stalled at ${prep.done}/${prep.total}. The TTS service may be unavailable.`,
            );
          }
          await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        }
      }

      const body = {
        rows,
        language,
        title: editedTitle,
        includeSentenceAudio,
        includeWordAudio,
        includeSentenceTranslationTts,
        includeVocabDefinitionTts,
      };

      if (format === "ankiconnect") {
        // The same deck /export-anki builds, as JSON. The server reads the
        // audio cache and maps the rows onto the note type; the browser only
        // hands the result to AnkiConnect.
        const res = await apiRequest("POST", "/api/pre-learn/anki-notes", body);
        const payload = (await res.json()) as AnkiNotePayload;
        setAudioProgress(null);
        setSendProgress({ done: 0, total: payload.media.length + payload.notes.length });
        const result = await sendNotesToAnki(payload, deckName, (done, total) =>
          setSendProgress({ done, total }),
        );
        // A duplicate is not a failure — the card is already in that deck —
        // so it is reported alongside the additions rather than as an error.
        const parts = [`${result.added} card${result.added === 1 ? "" : "s"} added to ${deckName}`];
        if (result.duplicates) parts.push(`${result.duplicates} already there`);
        if (result.failed) parts.push(`${result.failed} refused by Anki`);
        if (result.mediaFailed) parts.push(`${result.mediaFailed} audio clips could not be stored`);
        if (result.notice) parts.push(result.notice);
        setCompletedSummary(parts.join(" · "));
        // The deck picker is stale the moment a deck is created, and the user
        // may well export again into it.
        void probeAnki();
        return;
      }

      const res = await apiRequest("POST", "/api/pre-learn/export-anki", body);
      const blob = await res.blob();
      const filename = `${base}_pre-learn.apkg`;
      triggerDownload(blob, filename);
      setCompletedFilename(filename);
    } catch (err: any) {
      const raw = err?.message || String(err) || "Unknown error";
      const match = raw.match(/^(\d{3}):\s*([\s\S]*)$/);
      const status = match?.[1];
      const bodyText = match?.[2] ?? raw;

      let formatted = raw;
      try {
        const parsed = JSON.parse(bodyText);
        const lines: string[] = [];
        if (status) lines.push(`HTTP ${status}`);
        if (parsed.errorType || parsed.errorMessage) {
          lines.push(`${parsed.errorType ?? "Error"}: ${parsed.errorMessage ?? ""}`);
        } else if (parsed.message) {
          lines.push(parsed.message);
        }
        if (parsed.context) {
          lines.push("");
          lines.push("Context:");
          lines.push(JSON.stringify(parsed.context, null, 2));
        }
        if (parsed.traceback) {
          lines.push("");
          lines.push("Traceback:");
          lines.push(parsed.traceback);
        }
        formatted = lines.join("\n").trim() || raw;
      } catch {
        // body wasn't JSON — use raw text
      }

      const report = [
        `Kazura — Anki export failed`,
        `Route: ${format === "ankiconnect" ? `AnkiConnect (deck "${deckName}")` : ".apkg download"}`,
        `Time: ${new Date().toISOString()}`,
        `User agent: ${typeof navigator !== "undefined" ? navigator.userAgent : "n/a"}`,
        `Language: ${language}`,
        `Title: ${title}`,
        `Rows: ${rows.length}`,
        `Include sentence audio: ${includeSentenceAudio}`,
        `Include word audio: ${includeWordAudio}`,
        `Include sentence translation TTS: ${includeSentenceTranslationTts}`,
        `Include vocab definition TTS: ${includeVocabDefinitionTts}`,
        ``,
        formatted,
      ].join("\n");

      console.error("[pre-learn export] failed:", err);
      setErrorDetails(report);
    } finally {
      setExporting(false);
      setAudioProgress(null);
      setSendProgress(null);
    }
  };

  const copyError = async () => {
    if (!errorDetails) return;
    try {
      await navigator.clipboard.writeText(errorDetails);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast({
        title: "Copy failed",
        description: "Select the text manually and copy with Ctrl/Cmd+C.",
        variant: "destructive",
      });
    }
  };

  return (
    <>
    <Dialog open={open} onOpenChange={(o) => !exporting && onOpenChange(o)}>
      <DialogContent className="sm:max-w-md">
        {completedFilename || completedSummary ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <CheckCircle2 className="h-5 w-5 text-emerald-500" />
                Export complete
              </DialogTitle>
              <DialogDescription>
                {completedFilename ? (
                  <>
                    <code className="font-mono text-foreground break-all">{completedFilename}</code> downloaded.
                  </>
                ) : (
                  completedSummary
                )}
              </DialogDescription>
            </DialogHeader>
            <div className="flex justify-end gap-2 pt-2">
              <Button className="rounded-xl" onClick={() => onOpenChange(false)}>Done</Button>
            </div>
          </>
        ) : (
        <>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Download className="h-5 w-5" />
            Export Pre-Learn Results
          </DialogTitle>
          <DialogDescription>
            {rows.length} sentence{rows.length === 1 ? "" : "s"} will be exported.
          </DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4">
          <div className="space-y-2">
            <Label htmlFor="export-title">Title</Label>
            <Input
              id="export-title"
              value={editedTitle}
              onChange={(e) => setEditedTitle(e.target.value)}
              placeholder={title || "pre-learn"}
              disabled={exporting}
              className="border-ui-border-soft"
            />
            <p className="text-xs text-muted-foreground">
              Used as the Anki deck name and as the basis for the downloaded filename.
            </p>
          </div>

          <div className="space-y-2">
            <Label>Format</Label>
            <RadioGroup
              value={format}
              onValueChange={(v: string) => setFormat(v as ExportFormat)}
              className="space-y-2"
            >
              <label className="flex items-center gap-2 cursor-pointer text-sm">
                <RadioGroupItem value="csv" id="export-csv" />
                <span>CSV (spreadsheet)</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer text-sm">
                <RadioGroupItem value="anki" id="export-anki" />
                <span>Anki deck (.apkg)</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer text-sm">
                <RadioGroupItem value="ankiconnect" id="export-ankiconnect" />
                <span>Send to Anki (AnkiConnect)</span>
              </label>
            </RadioGroup>
          </div>

          {format === "ankiconnect" && (
            <div className="space-y-2 soft-panel p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0 text-sm">
                  {/* A checkmark for connected and an X for not connected. The two
                      used to be a green and a red dot, which stopped carrying the
                      state once the palette went greyscale — Monochrome renders
                      them as two greys and eReader - Contrast puts both on the
                      same black. Nothing is drawn while the probe is in flight or
                      before it has run; the text says which. The extension's
                      three Anki status lines (mined.js, player.js, mining.js)
                      hold the same pair. */}
                  <span className="grid h-3.5 w-3.5 shrink-0 place-items-center text-foreground">
                    {probingAnki || !anki ? null : anki.ok ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      <X className="h-3.5 w-3.5" />
                    )}
                  </span>
                  <span className="truncate text-muted-foreground">
                    {probingAnki
                      ? "Checking Anki…"
                      : anki?.ok
                        ? `Anki connected (AnkiConnect v${anki.version})`
                        : anki
                          ? anki.error
                          : "Not checked yet"}
                  </span>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void probeAnki()}
                  disabled={probingAnki || exporting}
                  aria-label="Check Anki again"
                >
                  <RefreshCw className={"h-4 w-4" + (probingAnki ? " animate-spin" : "")} />
                </Button>
              </div>

              {anki && !anki.ok && (
                <ol className="list-decimal pl-5 space-y-1 text-xs text-muted-foreground">
                  {ankiSetupSteps().map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
              )}

              <div className="space-y-1">
                <Label htmlFor="anki-deck">Deck</Label>
                <Select
                  value={deckName}
                  onValueChange={setChosenDeck}
                  disabled={exporting}
                >
                  <SelectTrigger id="anki-deck" className={softSelectTrigger}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className={softSelectContent}>
                    {/* The deck the .apkg route would have created always
                        appears, whether or not the collection has it yet —
                        it is created on send, and it is the default. */}
                    {!(anki?.ok ? anki.decks : []).includes(titleDeck) && (
                      <SelectItem value={titleDeck}>{titleDeck} (new deck)</SelectItem>
                    )}
                    {(anki?.ok ? anki.decks : []).map((name) => (
                      <SelectItem key={name} value={name}>
                        {name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  Cards are added to this deck in the Anki that is open on this
                  computer. Nothing is downloaded.
                </p>
              </div>
            </div>
          )}

          {/* Audio is a property of the cards, not of how they get to Anki, so
              both Anki routes take it and only CSV greys it out. */}
          <div className={format !== "csv" ? "space-y-2" : "space-y-2 opacity-50 pointer-events-none"}>
            <Label>Add audio</Label>
            <div className="pl-4 space-y-2">
              <label className="flex items-center gap-2 cursor-pointer text-sm">
                <Checkbox
                  checked={includeSentenceAudio}
                  onCheckedChange={(c) => setIncludeSentenceAudio(c === true)}
                  disabled={format === "csv"}
                />
                <span>Add Sentence Audio</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer text-sm">
                <Checkbox
                  checked={includeWordAudio}
                  onCheckedChange={(c) => setIncludeWordAudio(c === true)}
                  disabled={format === "csv"}
                />
                <span>Add Word Audio</span>
              </label>
              {translationTts && (
                <p className="text-xs text-muted-foreground">
                  {nativeLanguage} Translation TTS (spoken gloss and spoken sentence
                  translation) is{" "}
                  <span className="font-medium text-foreground">enabled</span> in user
                  settings
                </p>
              )}
            </div>
          </div>

          {exporting && sendProgress && (
            <div className="space-y-2 pt-1">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Sending to Anki…</span>
                <span className="tabular-nums">
                  {sendProgress.done}/{sendProgress.total}
                </span>
              </div>
              <Progress
                value={
                  sendProgress.total > 0
                    ? Math.round((sendProgress.done / sendProgress.total) * 100)
                    : 0
                }
                className="h-2"
              />
            </div>
          )}

          {exporting && audioProgress && (
            <div className="space-y-2 pt-1">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>
                  {audioProgress.done < audioProgress.total
                    ? "Generating audio…"
                    : "Assembling deck…"}
                </span>
                <span className="tabular-nums">
                  {audioProgress.done}/{audioProgress.total}
                </span>
              </div>
              <Progress
                value={
                  audioProgress.total > 0
                    ? Math.round((audioProgress.done / audioProgress.total) * 100)
                    : 0
                }
                className="h-2"
              />
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button
              variant="soft"
              onClick={() => onOpenChange(false)}
              disabled={exporting}
            >
              Cancel
            </Button>
            <Button
              className="rounded-xl"
              onClick={handleExport}
              // AnkiConnect needs a reachable Anki: without one the send has
              // nowhere to go, and the checklist above is what to do about it.
              disabled={
                exporting ||
                rows.length === 0 ||
                (format === "ankiconnect" && !anki?.ok)
              }
            >
              {exporting ? (
                <>
                  <Pickaxe className="h-4 w-4 animate-pickaxe-swing" />
                  {format === "ankiconnect" ? "Sending…" : "Exporting…"}
                </>
              ) : format === "ankiconnect" ? (
                <>
                  <Download className="h-4 w-4 rotate-180" />
                  Send to Anki
                </>
              ) : (
                <>
                  <Download className="h-4 w-4" />
                  Export
                </>
              )}
            </Button>
          </div>
        </div>
        </>
        )}
      </DialogContent>
    </Dialog>

    <Dialog open={errorDetails !== null} onOpenChange={(o) => !o && setErrorDetails(null)}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="text-destructive">Anki export failed</DialogTitle>
          <DialogDescription>
            Copy the details below and share them when reporting this issue.
          </DialogDescription>
        </DialogHeader>
        <textarea
          readOnly
          value={errorDetails ?? ""}
          onFocus={(e) => e.currentTarget.select()}
          className="w-full h-64 font-mono text-xs p-3 rounded-xl border border-ui-border-soft bg-transparent text-foreground resize-y whitespace-pre overflow-auto"
        />
        <div className="flex justify-end gap-2">
          <Button variant="soft" onClick={() => setErrorDetails(null)}>
            Close
          </Button>
          <Button className="rounded-xl" onClick={copyError}>
            <Copy className="h-4 w-4" />
            {copied ? "Copied" : "Copy details"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
    </>
  );
}
