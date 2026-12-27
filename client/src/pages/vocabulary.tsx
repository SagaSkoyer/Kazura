import { useMemo, useState, useRef } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Link } from "wouter";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Plus, Search, Trash2, Upload, ClipboardList, FileInput, BookOpen, RefreshCw, Link2, Check, X } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/contexts/AuthContext";
import { nativeLanguageOf } from "@/lib/languages";
import { usePreLearnGlosses } from "@/hooks/use-pre-learn-glosses";
import { DictionaryCell } from "@/components/dictionary-cell";
import { wordUrl } from "@/lib/word-url";
import {
  ankiInvoke,
  ankiSetupSteps,
  checkAnkiConnection,
  type AnkiConnectionResult,
} from "@/lib/anki-connect";

interface ParsedFileData {
  sessionId: string;
  columns: string[];
  preview: string[][];
  totalRows: number;
}

/* Both lists' tables: the soft outline of the search boxes above them, on the
 * rows too. eReader - Contrast keeps its light dividers between rows. */
const SOFT_TABLE =
  "overflow-hidden rounded-xl border border-ui-border-soft [&_tr]:border-ui-border-soft [.color-scheme-contrast_&_tr]:border-ui-border";

type FileImportStep = 'idle' | 'parsing' | 'selecting' | 'importing';
type ImportTab = 'paste' | 'file' | 'anki';

interface AnkiNoteField {
  value: string;
  order: number;
}

interface ImportResult {
  total: number;
  added: number;
  alreadyKnown: number;
  failed: number;
}

const addWordSchema = z.object({
  word: z.string().min(1, "Word is required"),
  reading: z.string().optional(),
  meaning: z.string().min(1, "Meaning is required"),
  frequency: z.number().min(0).optional(),
});

type AddWordForm = z.infer<typeof addWordSchema>;

/* A listed word opens its own page (`/dict/<code>/<word>`), in this tab: the
 * list is a place to browse from, not something being read. */
function WordPageLink({ word, language }: { word: string; language: string }) {
  const href = wordUrl(word, language);
  if (!href) return <>{word}</>;
  return (
    <Link href={href} className="underline-offset-4 hover:underline" title="Open this word's page">
      {word}
    </Link>
  );
}

export default function Vocabulary() {
  const [search, setSearch] = useState("");
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [wordsPerPage] = useState(50);
  const [blockedSearch, setBlockedSearch] = useState("");
  const [blockedCurrentPage, setBlockedCurrentPage] = useState(1);
  const [isImportDialogOpen, setIsImportDialogOpen] = useState(false);
  const [importTab, setImportTab] = useState<ImportTab>('paste');
  const [pasteText, setPasteText] = useState("");
  const [fileImportStep, setFileImportStep] = useState<FileImportStep>('idle');
  const [parsedFile, setParsedFile] = useState<ParsedFileData | null>(null);
  const [selectedColumnIndex, setSelectedColumnIndex] = useState(0);
  const [importResult, setImportResult] = useState<ImportResult | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // AnkiConnect import — connect to the Anki running on this computer, the
  // same probe/status pattern pre-learn-export-dialog.tsx uses for exporting.
  const [ankiConnection, setAnkiConnection] = useState<AnkiConnectionResult | null>(null);
  const [ankiProbing, setAnkiProbing] = useState(false);
  const [ankiDeck, setAnkiDeck] = useState<string | null>(null);
  const [ankiLoadingNotes, setAnkiLoadingNotes] = useState(false);
  const [ankiNotes, setAnkiNotes] = useState<Array<Record<string, AnkiNoteField>> | null>(null);
  const [ankiFieldNames, setAnkiFieldNames] = useState<string[]>([]);
  const [ankiSelectedField, setAnkiSelectedField] = useState<string | null>(null);
  const { toast } = useToast();
  const { user } = useAuth();

  const selectedLanguage = (user as any)?.lastLanguage || 'Japanese';
  // The language the meanings are written in, which is not necessarily
  // English any more — see users.native_language.
  const meaningLanguage = nativeLanguageOf(user);

  if (!user) {
    return <div>Please log in to access your vocabulary.</div>;
  }

  const vocabQueryKey = `/api/users/${user.id}/vocabulary?language=${encodeURIComponent(selectedLanguage)}`;
  const blockedQueryKey = `/api/users/${user.id}/vocabulary/blocked?language=${encodeURIComponent(selectedLanguage)}`;

  const { data: vocabularyData, isLoading } = useQuery({
    queryKey: [vocabQueryKey],
  });

  const { data: blockedData, isLoading: isBlockedLoading } = useQuery({
    queryKey: [blockedQueryKey],
  });


  const addWordMutation = useMutation({
    mutationFn: async (data: AddWordForm) => {
      return apiRequest("POST", `/api/users/${user.id}/vocabulary?language=${encodeURIComponent(selectedLanguage)}`, data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [vocabQueryKey] });
      queryClient.invalidateQueries({ queryKey: [`/api/user/${user.id}/dashboard`] });
      setIsAddDialogOpen(false);
      form.reset();
      toast({
        title: "Success",
        description: "Word added to vocabulary",
      });
    },
    onError: (error) => {
      toast({
        title: "Error",
        description: "Failed to add word",
        variant: "destructive",
      });
    },
  });

  const deleteWordMutation = useMutation({
    mutationFn: async (word: string) => {
      return apiRequest("DELETE", `/api/users/${user.id}/vocabulary/word/${encodeURIComponent(word)}?language=${encodeURIComponent(selectedLanguage)}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [vocabQueryKey] });
      queryClient.invalidateQueries({ queryKey: [`/api/user/${user.id}/dashboard`] });
      toast({
        title: "Success",
        description: "Word removed from vocabulary",
      });
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to remove word",
        variant: "destructive",
      });
    },
  });

  const unblockWordMutation = useMutation({
    mutationFn: async (word: string) => {
      // The lemma is the identity — `user_words.blocked_words` is text[] of
      // base forms, and the route takes `<path:base_form>`. Encoded for the
      // same reason the known-word delete above is.
      return apiRequest("DELETE", `/api/users/${user.id}/vocabulary/blocked/${encodeURIComponent(word)}?language=${encodeURIComponent(selectedLanguage)}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [blockedQueryKey] });
      toast({
        title: "Success",
        description: "Word unblocked",
      });
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to unblock word",
        variant: "destructive",
      });
    },
  });

  // Clear all vocabulary mutation
  const clearVocabularyMutation = useMutation({
    mutationFn: async () => {
      const response = await fetch(`/api/users/${user.id}/vocabulary/clear?language=${encodeURIComponent(selectedLanguage)}`, {
        method: 'DELETE',
      });
      if (!response.ok) throw new Error("Failed to clear vocabulary");
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [vocabQueryKey] });
      queryClient.invalidateQueries({ queryKey: [`/api/user/${user.id}/dashboard`] });
      toast({
        title: "Success",
        description: "All vocabulary cleared successfully",
      });
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to clear vocabulary",
        variant: "destructive",
      });
    }
  });

  // Step 1: upload file → parse columns
  const uploadFileMutation = useMutation({
    mutationFn: async (file: File) => {
      setFileImportStep('parsing');
      const formData = new FormData();
      formData.append('file', file);
      formData.append('language', selectedLanguage);
      const response = await fetch(`/api/users/${user.id}/vocabulary/import/upload`, {
        method: 'POST',
        body: formData,
      });
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.message || "Failed to parse file");
      }
      return response.json() as Promise<ParsedFileData>;
    },
    onSuccess: (data) => {
      setParsedFile(data);
      setSelectedColumnIndex(0);
      setFileImportStep('selecting');
    },
    onError: (err: Error) => {
      setFileImportStep('idle');
      toast({ title: "Parse Error", description: err.message, variant: "destructive" });
    },
  });

  // Step 2: commit selected column
  const commitImportMutation = useMutation({
    mutationFn: async ({ sessionId, columnIndex }: { sessionId: string; columnIndex: number }) => {
      setFileImportStep('importing');
      const response = await fetch(`/api/users/${user.id}/vocabulary/import/commit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, columnIndex }),
      });
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.message || "Failed to import");
      }
      return response.json();
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: [vocabQueryKey] });
      queryClient.invalidateQueries({ queryKey: [`/api/user/${user.id}/dashboard`] });
      setImportResult({
        total: data.total ?? 0,
        added: data.added ?? 0,
        alreadyKnown: data.alreadyKnown ?? 0,
        failed: data.failed ?? 0,
      });
    },
    onError: (err: Error) => {
      setFileImportStep('selecting');
      toast({ title: "Import Error", description: err.message, variant: "destructive" });
    },
  });

  // Paste known words mutation (synchronous)
  const pasteImportMutation = useMutation({
    mutationFn: async (text: string) => {
      const words = text
        .split('\n')
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#'));
      const response = await fetch(`/api/users/${user.id}/vocabulary/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ words, language: selectedLanguage }),
      });
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.message || "Failed to import");
      }
      return response.json();
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: [vocabQueryKey] });
      queryClient.invalidateQueries({ queryKey: [`/api/user/${user.id}/dashboard`] });
      setPasteText("");
      setImportResult({
        total: data.total ?? 0,
        added: data.added ?? 0,
        alreadyKnown: data.alreadyKnown ?? 0,
        failed: data.failed ?? 0,
      });
    },
    onError: (err: Error) => {
      toast({
        title: "Import Error",
        description: err.message,
        variant: "destructive",
      });
    }
  });

  const closeImportDialog = () => {
    setIsImportDialogOpen(false);
    setPasteText("");
    setFileImportStep('idle');
    setParsedFile(null);
    setSelectedColumnIndex(0);
    setImportResult(null);
    setAnkiConnection(null);
    setAnkiDeck(null);
    setAnkiNotes(null);
    setAnkiFieldNames([]);
    setAnkiSelectedField(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const probeAnki = async () => {
    setAnkiProbing(true);
    try {
      setAnkiConnection(await checkAnkiConnection());
    } finally {
      setAnkiProbing(false);
    }
  };

  // Probe only once the Anki tab is actually opened — a paste or file import
  // must not reach for 127.0.0.1 at all.
  const handleAnkiTabSelected = () => {
    setImportTab('anki');
    if (ankiConnection === null && !ankiProbing) void probeAnki();
  };

  const handleAnkiDeckSelected = async (deckName: string) => {
    setAnkiDeck(deckName);
    setAnkiNotes(null);
    setAnkiFieldNames([]);
    setAnkiSelectedField(null);
    setAnkiLoadingNotes(true);
    try {
      const noteIds = await ankiInvoke<number[]>("findNotes", {
        query: `deck:"${deckName}"`,
      });
      const notes = noteIds.length
        ? await ankiInvoke<Array<{ fields: Record<string, AnkiNoteField> }>>("notesInfo", {
            notes: noteIds,
          })
        : [];
      const fields = notes.map((n) => n.fields);
      // Field order comes from the note type, not object key order — Anki's
      // own "front" field is whichever one has order 0.
      const names = Array.from(
        new Set(fields.flatMap((f) => Object.keys(f))),
      ).sort((a, b) => (fields.find((f) => f[a])?.[a].order ?? 0) - (fields.find((f) => f[b])?.[b].order ?? 0));
      setAnkiNotes(fields);
      setAnkiFieldNames(names);
      setAnkiSelectedField(names[0] ?? null);
    } catch (e: any) {
      toast({
        title: "Anki Error",
        description: e?.message || "Failed to read notes from that deck",
        variant: "destructive",
      });
    } finally {
      setAnkiLoadingNotes(false);
    }
  };

  // Anki fields carry HTML (furigana ruby markup, styling spans, &nbsp;), so
  // the word is whatever text is left once tags and entities are resolved.
  const stripAnkiFieldHtml = (value: string): string => {
    const div = document.createElement("div");
    div.innerHTML = value;
    return (div.textContent || "").trim();
  };

  const ankiWords = useMemo(() => {
    if (!ankiNotes || !ankiSelectedField) return [];
    return ankiNotes
      .map((fields) => stripAnkiFieldHtml(fields[ankiSelectedField]?.value ?? ""))
      .filter(Boolean);
  }, [ankiNotes, ankiSelectedField]);

  const handleFilePicked = (file: File | undefined) => {
    if (!file) return;
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    if (!['csv', 'txt', 'apkg', 'anki2'].includes(ext)) {
      toast({
        title: "Unsupported file",
        description: "Please select a .csv, .txt, or .apkg file",
        variant: "destructive",
      });
      return;
    }
    uploadFileMutation.mutate(file);
  };

  const form = useForm<AddWordForm>({
    resolver: zodResolver(addWordSchema),
    defaultValues: {
      word: "",
      reading: "",
      meaning: "",
      frequency: undefined,
    },
  });

  const vocabulary = (vocabularyData as any)?.vocabulary || [];
  const filteredVocabulary = vocabulary.filter((word: any) =>
    word.word.toLowerCase().includes(search.toLowerCase()) ||
    word.meaning?.toLowerCase().includes(search.toLowerCase()) ||
    word.reading?.toLowerCase().includes(search.toLowerCase())
  );

  // Pagination calculations
  const totalPages = Math.ceil(filteredVocabulary.length / wordsPerPage);
  const startIndex = (currentPage - 1) * wordsPerPage;
  const endIndex = startIndex + wordsPerPage;
  const currentWords = filteredVocabulary.slice(startIndex, endIndex);

  // Dictionary definitions for the words on the current page only — the same
  // client-local lookup the Pre-Learn results word-choice step uses
  // (components/dictionary-cell.tsx), kept scoped to what's rendered so a
  // large vocabulary doesn't burst-lookup its entire list on load.
  const glosses = usePreLearnGlosses(
    useMemo(() => currentWords.map((w: any) => w.word), [currentWords]),
  );

  // Reset to page 1 when search changes
  const handleSearchChange = (value: string) => {
    setSearch(value);
    setCurrentPage(1);
  };

  // Reset to page 1 when blocked search changes
  const handleBlockedSearchChange = (value: string) => {
    setBlockedSearch(value);
    setBlockedCurrentPage(1);
  };

  // Blocked words data and pagination
  const blockedWords = (blockedData as any)?.blockedWords || [];
  const filteredBlockedWords = blockedWords.filter((word: any) =>
    word.word?.toLowerCase().includes(blockedSearch.toLowerCase()) ||
    word.meaning?.toLowerCase().includes(blockedSearch.toLowerCase()) ||
    word.reading?.toLowerCase().includes(blockedSearch.toLowerCase())
  );

  // Blocked words pagination calculations
  const blockedTotalPages = Math.ceil(filteredBlockedWords.length / wordsPerPage);
  const blockedStartIndex = (blockedCurrentPage - 1) * wordsPerPage;
  const blockedEndIndex = blockedStartIndex + wordsPerPage;
  const currentBlockedWords = filteredBlockedWords.slice(blockedStartIndex, blockedEndIndex);

  const onSubmit = (data: AddWordForm) => {
    addWordMutation.mutate(data);
  };

  const handleClearVocabulary = () => {
    if (confirm("Are you sure you want to clear all vocabulary? This action cannot be undone.")) {
      clearVocabularyMutation.mutate();
    }
  };

  const handleFileInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    handleFilePicked(event.target.files?.[0]);
  };

  if (isLoading) {
    return (
      <div className="space-y-6">
        <Card>
          <CardContent className="p-6">
            <div className="animate-pulse space-y-4">
              <div className="h-8 bg-muted rounded w-1/3"></div>
              <div className="h-64 bg-muted rounded"></div>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  const pasteWordCount = pasteText
    .split('\n')
    .filter(line => line.trim() && !line.trim().startsWith('#'))
    .length;

  return (
    <div className="space-y-6">
      {/* Unified Import Vocabulary Dialog */}
      <Dialog open={isImportDialogOpen} onOpenChange={(open) => { if (!open) closeImportDialog(); }}>
        <DialogContent className="sm:max-w-2xl overflow-hidden">
          <DialogHeader>
            <DialogTitle>{importResult ? 'Import Complete' : 'Import Vocabulary'}</DialogTitle>
          </DialogHeader>

          {importResult ? (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                {importResult.total} word{importResult.total === 1 ? '' : 's'} processed:
              </p>
              <ul className="space-y-2 text-sm">
                <li className="flex items-center justify-between rounded-md bg-primary/10 px-4 py-2">
                  <span className="text-primary">Imported successfully</span>
                  <span className="font-semibold text-primary">{importResult.added}</span>
                </li>
                <li className="flex items-center justify-between rounded-md bg-secondary px-4 py-2">
                  <span className="text-secondary-foreground">Already known (skipped)</span>
                  <span className="font-semibold text-secondary-foreground">{importResult.alreadyKnown}</span>
                </li>
                {importResult.failed > 0 && (
                  <li className="flex items-center justify-between rounded-md bg-destructive/10 px-4 py-2">
                    <span className="text-destructive">Failed to import</span>
                    <span className="font-semibold text-destructive">{importResult.failed}</span>
                  </li>
                )}
              </ul>
              <div className="flex justify-end pt-2">
                <Button onClick={closeImportDialog}>Done</Button>
              </div>
            </div>
          ) : (
          <>
          {/* Tab toggle */}
          <div className="flex rounded-lg border border-border p-1 gap-1">
            <button
              onClick={() => setImportTab('paste')}
              className={`flex-1 flex items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-colors ${importTab === 'paste' ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground hover:bg-muted'}`}
            >
              <ClipboardList className="h-4 w-4" />
              Paste
            </button>
            <button
              onClick={() => { setImportTab('file'); setFileImportStep('idle'); }}
              className={`flex-1 flex items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-colors ${importTab === 'file' ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground hover:bg-muted'}`}
            >
              <Upload className="h-4 w-4" />
              File
            </button>
            <button
              onClick={handleAnkiTabSelected}
              className={`flex-1 flex items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-colors ${importTab === 'anki' ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground hover:bg-muted'}`}
            >
              <Link2 className="h-4 w-4" />
              Anki
            </button>
          </div>

          {/* Paste tab */}
          {importTab === 'paste' && (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Paste your known {selectedLanguage} words below, one per line. Lines starting with # are ignored.
              </p>
              <Textarea
                placeholder={`単語\n言葉\n日本語\n...`}
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
                className="japanese-text min-h-[200px] font-mono text-sm"
                autoFocus
              />
              <p className="text-xs text-muted-foreground">
                {pasteWordCount} word{pasteWordCount === 1 ? '' : 's'} detected
              </p>
              <div className="flex justify-end gap-2">
                <Button
                  variant="outline"
                  onClick={closeImportDialog}
                  disabled={pasteImportMutation.isPending}
                >
                  Cancel
                </Button>
                <Button
                  onClick={() => pasteImportMutation.mutate(pasteText)}
                  disabled={pasteWordCount === 0 || pasteImportMutation.isPending}
                >
                  {pasteImportMutation.isPending
                    ? "Importing..."
                    : `Mark ${pasteWordCount} as Known`}
                </Button>
              </div>
            </div>
          )}

          {/* File tab */}
          {importTab === 'file' && (
            <div className="min-w-0">
              {/* Step: idle — drop zone */}
              {fileImportStep === 'idle' && (
                <div className="space-y-4">
                  <p className="text-sm text-muted-foreground">
                    Supports <strong>.csv</strong>, <strong>.txt</strong> (tab-delimited), and <strong>.apkg</strong> (Anki) files.
                  </p>
                  <div
                    className="border-2 border-dashed border-border rounded-lg p-10 text-center cursor-pointer hover:border-primary hover:bg-muted transition-colors"
                    onClick={() => fileInputRef.current?.click()}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => { e.preventDefault(); handleFilePicked(e.dataTransfer.files?.[0]); }}
                  >
                    <Upload className="mx-auto h-8 w-8 text-muted-foreground mb-3" />
                    <p className="text-sm font-medium text-foreground">Drop a file here or click to browse</p>
                    <p className="text-xs text-muted-foreground mt-1">.csv · .txt (tab-delimited) · .apkg (Anki deck)</p>
                  </div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".csv,.txt,.apkg,.anki2"
                    onChange={handleFileInputChange}
                    className="hidden"
                  />
                </div>
              )}

              {/* Step: parsing — spinner */}
              {fileImportStep === 'parsing' && (
                <div className="flex flex-col items-center justify-center gap-3 py-12">
                  <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
                  <p className="text-sm text-muted-foreground">Parsing file…</p>
                </div>
              )}

              {/* Step: selecting — column picker + preview */}
              {fileImportStep === 'selecting' && parsedFile && (
                <div className="space-y-4">
                  <p className="text-sm text-muted-foreground">
                    Found <strong>{parsedFile.totalRows}</strong> rows. Choose which column contains the words to mark as known:
                  </p>

                  <Select
                    value={String(selectedColumnIndex)}
                    onValueChange={(v) => setSelectedColumnIndex(Number(v))}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder="Select column…" />
                    </SelectTrigger>
                    <SelectContent>
                      {parsedFile.columns.map((col, i) => (
                        <SelectItem key={i} value={String(i)}>
                          <span className="font-medium">{col}</span>
                          <span className="text-muted-foreground ml-2 text-xs">
                            (e.g. {parsedFile.preview.find(r => r[i]?.trim())?.[i]?.slice(0, 30) ?? '—'})
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  {/* Preview table */}
                  <div className="border rounded-md overflow-auto max-h-52">
                    <Table
                      className="table-fixed"
                      style={{ width: `${parsedFile.columns.length * 10}rem` }}
                    >
                      <TableHeader>
                        <TableRow>
                          {parsedFile.columns.map((col, i) => (
                            <TableHead
                              key={i}
                              className={`w-40 whitespace-nowrap overflow-hidden text-ellipsis ${i === selectedColumnIndex ? 'bg-primary/10 text-primary font-semibold' : ''}`}
                            >
                              {col}
                            </TableHead>
                          ))}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {parsedFile.preview.map((row, ri) => (
                          <TableRow key={ri}>
                            {parsedFile.columns.map((_, ci) => (
                              <TableCell
                                key={ci}
                                className={`w-40 whitespace-nowrap overflow-hidden text-ellipsis japanese-text text-sm ${ci === selectedColumnIndex ? 'bg-primary/5 font-medium' : 'text-muted-foreground'}`}
                              >
                                {row[ci] || '—'}
                              </TableCell>
                            ))}
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                  {parsedFile.totalRows > 5 && (
                    <p className="text-xs text-muted-foreground text-right">
                      Showing 5 of {parsedFile.totalRows} rows
                    </p>
                  )}

                  <div className="flex justify-end gap-2 pt-2">
                    <Button variant="outline" onClick={closeImportDialog}>
                      Cancel
                    </Button>
                    <Button
                      onClick={() => commitImportMutation.mutate({
                        sessionId: parsedFile.sessionId,
                        columnIndex: selectedColumnIndex,
                      })}
                    >
                      Import {parsedFile.totalRows} words
                    </Button>
                  </div>
                </div>
              )}

              {/* Step: importing — spinner */}
              {fileImportStep === 'importing' && (
                <div className="flex flex-col items-center justify-center gap-3 py-12">
                  <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
                  <p className="text-sm text-muted-foreground">Importing words…</p>
                </div>
              )}
            </div>
          )}

          {/* Anki tab */}
          {importTab === 'anki' && (
            <div className="space-y-4">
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
                    {ankiProbing || !ankiConnection ? null : ankiConnection.ok ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      <X className="h-3.5 w-3.5" />
                    )}
                  </span>
                  <span className="truncate text-muted-foreground">
                    {ankiProbing
                      ? "Checking Anki…"
                      : ankiConnection?.ok
                        ? `Anki connected (AnkiConnect v${ankiConnection.version})`
                        : ankiConnection
                          ? ankiConnection.error
                          : "Not checked yet"}
                  </span>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void probeAnki()}
                  disabled={ankiProbing}
                  aria-label="Check Anki again"
                >
                  <RefreshCw className={"h-4 w-4" + (ankiProbing ? " animate-spin" : "")} />
                </Button>
              </div>

              {ankiConnection && !ankiConnection.ok && (
                <ol className="list-decimal pl-5 space-y-1 text-xs text-muted-foreground">
                  {ankiSetupSteps().map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
              )}

              {ankiConnection?.ok && (
                <div className="space-y-4">
                  <div className="space-y-1">
                    <p className="text-sm text-muted-foreground">Deck to import from:</p>
                    <Select value={ankiDeck ?? undefined} onValueChange={handleAnkiDeckSelected}>
                      <SelectTrigger>
                        <SelectValue placeholder="Select a deck…" />
                      </SelectTrigger>
                      <SelectContent>
                        {ankiConnection.decks.map((name) => (
                          <SelectItem key={name} value={name}>
                            {name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  {ankiLoadingNotes && (
                    <div className="flex flex-col items-center justify-center gap-3 py-8">
                      <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
                      <p className="text-sm text-muted-foreground">Reading notes…</p>
                    </div>
                  )}

                  {!ankiLoadingNotes && ankiNotes && (
                    <>
                      {ankiFieldNames.length === 0 ? (
                        <p className="text-sm text-muted-foreground">
                          That deck has no notes.
                        </p>
                      ) : (
                        <>
                          <div className="space-y-1">
                            <p className="text-sm text-muted-foreground">Field with the word:</p>
                            <Select
                              value={ankiSelectedField ?? undefined}
                              onValueChange={setAnkiSelectedField}
                            >
                              <SelectTrigger>
                                <SelectValue placeholder="Select a field…" />
                              </SelectTrigger>
                              <SelectContent>
                                {ankiFieldNames.map((name) => (
                                  <SelectItem key={name} value={name}>
                                    {name}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          <p className="text-xs text-muted-foreground">
                            {ankiWords.length} word{ankiWords.length === 1 ? '' : 's'} found
                            {ankiWords.length > 0 && (
                              <> — e.g. <span className="japanese-text">{ankiWords.slice(0, 5).join(', ')}</span></>
                            )}
                          </p>
                        </>
                      )}
                      <div className="flex justify-end gap-2">
                        <Button variant="outline" onClick={closeImportDialog}>
                          Cancel
                        </Button>
                        <Button
                          onClick={() => pasteImportMutation.mutate(ankiWords.join('\n'))}
                          disabled={ankiWords.length === 0 || pasteImportMutation.isPending}
                        >
                          {pasteImportMutation.isPending
                            ? "Importing..."
                            : `Mark ${ankiWords.length} as Known`}
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
          </>
          )}
        </DialogContent>
      </Dialog>

      <div className="flex items-center gap-2">
        <BookOpen className="h-5 w-5 text-primary" />
        <h1 className="text-2xl font-semibold leading-none tracking-tight">Your Vocabulary</h1>
      </div>

      {/* No card around either list: the soft controls are the card's own tone
          and would vanish on one. */}
      <section className="space-y-4">
        <div>
          {/* The search field sits on this row rather than above the table:
              it acts on the same list the buttons beside it do, so it belongs
              in the same line of controls. The magnifying glass is inside the
              field - absolutely positioned, with matching left padding on the
              input - rather than floating beside it, and the input is dropped
              to h-9 to match the buttons' height. */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="relative w-full sm:w-auto sm:min-w-[18rem]">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                placeholder="Search vocabulary..."
                value={search}
                onChange={(e) => handleSearchChange(e.target.value)}
                className="h-9 pl-9 border-ui-border-soft"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="soft"
                size="sm"
                onClick={() => setIsImportDialogOpen(true)}
                className="rounded-xl"
              >
                <FileInput className="h-4 w-4" />
                Import Vocabulary
              </Button>
              <Button
                variant="soft"
                size="sm"
                onClick={handleClearVocabulary}
                disabled={clearVocabularyMutation.isPending}
                className="rounded-xl"
              >
                {clearVocabularyMutation.isPending ? (
                  <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-current"></div>
                ) : (
                  <Trash2 className="h-4 w-4" />
                )}
                Clear All
              </Button>
              <Dialog open={isAddDialogOpen} onOpenChange={setIsAddDialogOpen}>
                <DialogTrigger asChild>
                  <Button variant="soft" size="sm" className="rounded-xl">
                    <Plus className="h-4 w-4" />
                    Add Word
                  </Button>
                </DialogTrigger>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>Add New Word</DialogTitle>
                  </DialogHeader>
                <Form {...form}>
                  <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                    <FormField
                      control={form.control}
                      name="word"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>{selectedLanguage} Word</FormLabel>
                          <FormControl>
                            <Input {...field} placeholder="単語" className="japanese-text" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="reading"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Reading (Optional)</FormLabel>
                          <FormControl>
                            <Input {...field} placeholder="たんご" className="japanese-text" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="meaning"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>{meaningLanguage} Meaning</FormLabel>
                          <FormControl>
                            <Textarea {...field} placeholder="word, vocabulary" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="frequency"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Frequency Rank (Optional)</FormLabel>
                          <FormControl>
                            <Input 
                              type="number" 
                              {...field} 
                              onChange={(e) => field.onChange(e.target.value ? parseInt(e.target.value) : undefined)}
                              placeholder="1000" 
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <div className="flex justify-end space-x-2">
                      <Button type="button" variant="outline" onClick={() => setIsAddDialogOpen(false)}>
                        Cancel
                      </Button>
                      <Button type="submit" disabled={addWordMutation.isPending}>
                        {addWordMutation.isPending ? "Adding..." : "Add Word"}
                      </Button>
                    </div>
                  </form>
                  </Form>
                </DialogContent>
              </Dialog>
            </div>
          </div>
        </div>
        <div>
          <div className="space-y-4">
            {/* table-fixed, for the same reason the Pre-Learn results table is
                (see the comment above its <Table> in pre-learn-results.tsx):
                DictionaryCell truncates, which means `white-space: nowrap`,
                and an auto-layout column sized to nowrap content grows to the
                longest sense it holds however narrow the header asks to be -
                so the table overflowed its own `overflow-auto` wrapper and
                the word and definition columns had to be scrolled sideways to
                reach. Fixed layout takes these header widths literally and
                the truncation in the cell bites instead. Do not take the fixed
                layout off without giving those cells a width some other way. */}
            <div className={SOFT_TABLE}>
              <Table className="table-fixed">
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-[30%]">Word</TableHead>
                    <TableHead>Definition</TableHead>
                    <TableHead className="w-24 text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {currentWords.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={3} className="text-center text-muted-foreground py-8">
                        {search ? "No words found matching your search." : "No vocabulary words yet. Add some words to get started!"}
                      </TableCell>
                    </TableRow>
                  ) : (
                    currentWords.map((word: any, index: number) => (
                      <TableRow key={`${word.id}-${word.word}-${index}`}>
                        <TableCell className="font-medium japanese-text truncate" title={word.word}>
                          <WordPageLink word={word.word} language={selectedLanguage} />
                        </TableCell>
                        <TableCell>
                          <DictionaryCell word={word.word} entry={glosses.get(word.word)} />
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => deleteWordMutation.mutate(word.word)}
                            disabled={deleteWordMutation.isPending}
                            className="text-destructive hover:text-destructive/80"
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>

            {/* Pagination Controls */}
            {filteredVocabulary.length > wordsPerPage && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm text-muted-foreground">
                  Showing {startIndex + 1}-{Math.min(endIndex, filteredVocabulary.length)} of {filteredVocabulary.length} words
                </div>
                <div className="flex items-center space-x-2">
                  <Button
                    variant="soft"
                    size="sm"
                    className="rounded-xl"
                    onClick={() => setCurrentPage(currentPage - 1)}
                    disabled={currentPage === 1}
                  >
                    Previous
                  </Button>
                  <div className="flex items-center space-x-1">
                    {Array.from({ length: Math.min(5, totalPages) }, (_, i) => {
                      let pageNumber;
                      if (totalPages <= 5) {
                        pageNumber = i + 1;
                      } else if (currentPage <= 3) {
                        pageNumber = i + 1;
                      } else if (currentPage >= totalPages - 2) {
                        pageNumber = totalPages - 4 + i;
                      } else {
                        pageNumber = currentPage - 2 + i;
                      }
                      
                      return (
                        <Button
                          key={pageNumber}
                          variant={currentPage === pageNumber ? "default" : "soft"}
                          size="sm"
                          onClick={() => setCurrentPage(pageNumber)}
                          className="w-10 rounded-xl"
                        >
                          {pageNumber}
                        </Button>
                      );
                    })}
                  </div>
                  <Button
                    variant="soft"
                    size="sm"
                    className="rounded-xl"
                    onClick={() => setCurrentPage(currentPage + 1)}
                    disabled={currentPage === totalPages}
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}

            <div className="text-sm text-muted-foreground">
              Total vocabulary: {vocabulary.length} words
            </div>
          </div>
        </div>
      </section>

      {/* Blocked Words Section */}
      <section className="space-y-4 pt-6">
        <div className="space-y-1.5">
          <h2 className="text-xl font-semibold leading-none tracking-tight">Blocked Words</h2>
          <p className="text-sm text-muted-foreground">Words you've blocked from appearing in recommendations</p>
        </div>
        <div>
          {isBlockedLoading ? (
            <div className="animate-pulse space-y-4">
              <div className="h-8 bg-muted rounded w-1/3"></div>
              <div className="h-64 bg-muted rounded"></div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="relative w-full sm:w-[18rem]">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  placeholder="Search blocked words..."
                  value={blockedSearch}
                  onChange={(e) => handleBlockedSearchChange(e.target.value)}
                  className="h-9 pl-9 border-ui-border-soft"
                />
              </div>

              <div className={SOFT_TABLE}>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Word</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {currentBlockedWords.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={2} className="text-center text-muted-foreground py-8">
                          {blockedSearch ? "No blocked words found matching your search." : "No blocked words yet."}
                        </TableCell>
                      </TableRow>
                    ) : (
                      currentBlockedWords.map((word: any, index: number) => (
                        <TableRow key={`${word.word}-${index}`}>
                          <TableCell className="font-medium japanese-text">
                            <WordPageLink word={word.word} language={selectedLanguage} />
                          </TableCell>
                          <TableCell className="text-right">
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => unblockWordMutation.mutate(word.word)}
                              disabled={unblockWordMutation.isPending}
                              className="text-destructive hover:text-destructive/80"
                              title="Unblock word"
                              aria-label="Unblock word"
                            >
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>

              {/* Blocked Words Pagination Controls */}
              {filteredBlockedWords.length > wordsPerPage && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-sm text-muted-foreground">
                    Showing {blockedStartIndex + 1}-{Math.min(blockedEndIndex, filteredBlockedWords.length)} of {filteredBlockedWords.length} blocked words
                  </div>
                  <div className="flex items-center space-x-2">
                    <Button
                      variant="soft"
                      size="sm"
                      className="rounded-xl"
                      onClick={() => setBlockedCurrentPage(blockedCurrentPage - 1)}
                      disabled={blockedCurrentPage === 1}
                    >
                      Previous
                    </Button>
                    <div className="flex items-center space-x-1">
                      {Array.from({ length: Math.min(5, blockedTotalPages) }, (_, i) => {
                        let pageNumber;
                        if (blockedTotalPages <= 5) {
                          pageNumber = i + 1;
                        } else if (blockedCurrentPage <= 3) {
                          pageNumber = i + 1;
                        } else if (blockedCurrentPage >= blockedTotalPages - 2) {
                          pageNumber = blockedTotalPages - 4 + i;
                        } else {
                          pageNumber = blockedCurrentPage - 2 + i;
                        }
                        
                        return (
                          <Button
                            key={pageNumber}
                            variant={blockedCurrentPage === pageNumber ? "default" : "soft"}
                            size="sm"
                            onClick={() => setBlockedCurrentPage(pageNumber)}
                            className="w-10 rounded-xl"
                          >
                            {pageNumber}
                          </Button>
                        );
                      })}
                    </div>
                    <Button
                      variant="soft"
                      size="sm"
                      className="rounded-xl"
                      onClick={() => setBlockedCurrentPage(blockedCurrentPage + 1)}
                      disabled={blockedCurrentPage === blockedTotalPages}
                    >
                      Next
                    </Button>
                  </div>
                </div>
              )}

              <div className="text-sm text-muted-foreground">
                Total blocked words: {blockedWords.length}
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
