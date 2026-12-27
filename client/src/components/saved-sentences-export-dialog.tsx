import { useEffect, useState } from "react";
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
import { CheckCircle2, Copy, Download, Pickaxe } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useMiningTranslationTts } from "@/hooks/use-mining-translation-tts";

export type SavedSentenceExportFormat = "csv" | "anki";

export interface SavedSentenceExportRow {
  sentenceId: number;
  targetBaseWord: string;
  targetSurfaceForm: string;
  sentenceDisplay: string;
  sentenceTranslation: string;
  savedSentenceTarget?: string | null;
  targetTranslation?: string | null;
  dictionaryDefinition?: string | null;
  // The mining surface this sentence was saved from, when it was mined rather
  // than saved in the reader. Becomes the note's `kazura-<surface>` tag.
  minedSource?: string | null;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rows: SavedSentenceExportRow[];
  language: string;
  defaultTitle?: string;
  initialFormat?: SavedSentenceExportFormat;
}

function csvEscape(value: string): string {
  if (value == null) return "";
  const needsQuoting = /[",\n\r]/.test(value);
  const escaped = value.replace(/"/g, '""');
  return needsQuoting ? `"${escaped}"` : escaped;
}

function buildCsv(rows: SavedSentenceExportRow[]): string {
  const header = ["Word", "Surface Form", "Word Translation",
                  "Dictionary Definition", "Sentence", "Sentence (Highlighted)", "Sentence Translation"];
  const lines = [header.map(csvEscape).join(",")];
  for (const r of rows) {
    lines.push(
      [r.targetBaseWord, r.targetSurfaceForm, r.targetTranslation ?? "",
       r.dictionaryDefinition ?? "",
       r.sentenceDisplay, r.savedSentenceTarget ?? r.sentenceDisplay,
       r.sentenceTranslation]
        .map((v) => csvEscape(v ?? "")).join(","),
    );
  }
  return lines.join("\n");
}

function safeFileBase(title: string): string {
  return (title || "saved-sentences").replace(/[^a-z0-9-_]+/gi, "_").slice(0, 60);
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

export function SavedSentencesExportDialog({
  open,
  onOpenChange,
  rows,
  language,
  defaultTitle,
  initialFormat = "csv",
}: Props) {
  const { toast } = useToast();
  const initialTitle = defaultTitle || `Kazura Saved (${language})`;
  const [format, setFormat] = useState<SavedSentenceExportFormat>(initialFormat);
  const [includeSentenceAudio, setIncludeSentenceAudio] = useState(true);
  const [includeWordAudio, setIncludeWordAudio] = useState(true);
  // Both translation-side TTS tracks are one decision, and it is no longer made
  // here: `mining_translation_tts` (SRS - Vocabulary Mining, in the extension's
  // settings) says whether a card should carry spoken translation audio at all, and every
  // surface that builds a card honours it. Two checkboxes on this dialog would
  // just be a second, contradicting answer to the same question.
  const translationTts = useMiningTranslationTts(open, language);
  const includeSentenceTranslationTts = translationTts;
  const includeVocabDefinitionTts = translationTts;
  const anyAudio =
    includeSentenceAudio ||
    includeWordAudio ||
    translationTts;
  const [editedTitle, setEditedTitle] = useState(initialTitle);
  const [exporting, setExporting] = useState(false);
  const [audioProgress, setAudioProgress] = useState<{ done: number; total: number } | null>(null);
  const [completedFilename, setCompletedFilename] = useState<string | null>(null);
  const [errorDetails, setErrorDetails] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (open) {
      setEditedTitle(initialTitle);
      setFormat(initialFormat);
      setCompletedFilename(null);
    }
  }, [open, initialFormat, initialTitle]);

  // Matches pre-learn: 1.5s polling, 45s stall timeout.
  const POLL_INTERVAL_MS = 1500;
  const STALL_TIMEOUT_MS = 45_000;

  const handleExport = async () => {
    if (rows.length === 0) return;
    const base = safeFileBase(editedTitle);

    if (format === "csv") {
      const filename = `${base}_saved-sentences.csv`;
      triggerDownload(
        new Blob([buildCsv(rows)], { type: "text/csv;charset=utf-8;" }),
        filename,
      );
      setCompletedFilename(filename);
      return;
    }

    setExporting(true);
    setAudioProgress(null);
    try {
      if (anyAudio) {
        let lastDone = -1;
        let lastProgressAt = Date.now();
        while (true) {
          const prepRes = await apiRequest("POST", "/api/saved-sentences/prepare-audio", {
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

      const res = await apiRequest("POST", "/api/saved-sentences/export-anki", {
        rows,
        language,
        title: editedTitle,
        includeSentenceAudio,
        includeWordAudio,
        includeSentenceTranslationTts,
        includeVocabDefinitionTts,
      });
      const blob = await res.blob();
      const filename = `${base}_saved-sentences.apkg`;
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
        `Kazura — Saved-sentences Anki export failed`,
        `Time: ${new Date().toISOString()}`,
        `User agent: ${typeof navigator !== "undefined" ? navigator.userAgent : "n/a"}`,
        `Language: ${language}`,
        `Title: ${editedTitle}`,
        `Rows: ${rows.length}`,
        `Include sentence audio: ${includeSentenceAudio}`,
        `Include word audio: ${includeWordAudio}`,
        `Include sentence translation TTS: ${includeSentenceTranslationTts}`,
        `Include vocab definition TTS: ${includeVocabDefinitionTts}`,
        ``,
        formatted,
      ].join("\n");

      console.error("[saved-sentences export] failed:", err);
      setErrorDetails(report);
    } finally {
      setExporting(false);
      setAudioProgress(null);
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
        {completedFilename ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <CheckCircle2 className="h-5 w-5 text-emerald-500" />
                Export complete
              </DialogTitle>
              <DialogDescription>
                <code className="font-mono text-foreground break-all">{completedFilename}</code> downloaded.
              </DialogDescription>
            </DialogHeader>
            <div className="flex justify-end pt-2">
              <Button className="rounded-xl" onClick={() => onOpenChange(false)}>Done</Button>
            </div>
          </>
        ) : (
        <>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Download className="h-5 w-5" />
            Export Saved Sentences
          </DialogTitle>
          <DialogDescription>
            {rows.length} sentence{rows.length === 1 ? "" : "s"} will be exported.
          </DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4">
          <div className="space-y-2">
            <Label htmlFor="saved-export-title">Title</Label>
            <Input
              id="saved-export-title"
              value={editedTitle}
              onChange={(e) => setEditedTitle(e.target.value)}
              placeholder={initialTitle}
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
              onValueChange={(v: string) => setFormat(v as SavedSentenceExportFormat)}
              className="space-y-2"
            >
              <label className="flex items-center gap-2 cursor-pointer text-sm">
                <RadioGroupItem value="csv" id="saved-export-csv" />
                <span>CSV (spreadsheet)</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer text-sm">
                <RadioGroupItem value="anki" id="saved-export-anki" />
                <span>Anki deck (.apkg)</span>
              </label>
            </RadioGroup>
          </div>

          <div className={format === "anki" ? "space-y-2" : "space-y-2 opacity-50 pointer-events-none"}>
            <Label>Add audio</Label>
            <div className="pl-4 space-y-2">
              <label className="flex items-center gap-2 cursor-pointer text-sm">
                <Checkbox
                  checked={includeSentenceAudio}
                  onCheckedChange={(c) => setIncludeSentenceAudio(c === true)}
                  disabled={format !== "anki"}
                />
                <span>Add Sentence Audio</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer text-sm">
                <Checkbox
                  checked={includeWordAudio}
                  onCheckedChange={(c) => setIncludeWordAudio(c === true)}
                  disabled={format !== "anki"}
                />
                <span>Add Word Audio</span>
              </label>
              <p className="text-xs text-muted-foreground">
                Translation TTS (spoken gloss and sentence meaning) is{" "}
                <span className="font-medium text-foreground">{translationTts ? "on" : "off"}</span> —
                set by “Generate TTS audio” under SRS - Vocabulary Mining in the extension settings.
              </p>
              <p className="text-xs text-muted-foreground">
                Generate high-quality TTS, and native pronunciation for words where available. Generating audio may take some time, file will be downloaded when complete.
              </p>
            </div>
          </div>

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
            <Button className="rounded-xl" onClick={handleExport} disabled={exporting || rows.length === 0}>
              {exporting ? (
                <>
                  <Pickaxe className="h-4 w-4 animate-pickaxe-swing" />
                  Exporting…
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
