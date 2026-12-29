import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Checkbox } from "@/components/ui/checkbox";
import { Search, Trash2, GraduationCap, Check, EyeOff, HelpCircle, Download } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/contexts/AuthContext";
import { ingestUserWordsRow } from "@/lib/word-states";
import { SavedSentencesExportDialog } from "@/components/saved-sentences-export-dialog";

interface SavedSentence {
  saved_id: number;
  sentence_id: number;
  language: string;
  target_base_word: string;
  target_surface_form: string;
  created_at: string;
  sentence_display: string;
  sentence_translation: string;
  saved_sentence_target: string | null;
  target_translation: string | null;
  dictionary_definition: string | null;
  // Snapshotted at save time. The reading has no live fallback: word_readings
  // is indexed by token position and a re-parse can move this word, so a row
  // saved before the column existed simply has none.
  target_reading: string | null;
  word_status: "known" | "learning" | "ignored" | "unknown";
  // Present on rows saved by mining a video; `surface` names which one
  // (youtube / bilibili / netflix / local-video). Reader saves have `{}`.
  mined_media?: { surface?: string } | null;
}

// Mined cards deliberately have no view here. The mining queue is an
// extension-only concept — half of it lives in chrome.storage and IndexedDB,
// and it is drained over AnkiConnect on localhost — so it is owned by the
// extension's own mined-cards window (extension/mined.js), not by this page.

const STATUS_CONFIG = {
  learning: { icon: GraduationCap, label: "Learning", color: "text-blue-600" },
  known: { icon: Check, label: "Known", color: "text-green-600" },
  ignored: { icon: EyeOff, label: "Ignored", color: "text-gray-500" },
  unknown: { icon: HelpCircle, label: "Unknown", color: "text-orange-500" },
} as const;

export default function SavedSentences() {
  const [search, setSearch] = useState("");
  const [currentPage, setCurrentPage] = useState(1);
  const [itemsPerPage] = useState(20);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [exportOpen, setExportOpen] = useState(false);
  const { toast } = useToast();
  const { user } = useAuth();
  const queryClient = useQueryClient();

  const language = user?.lastLanguage || "Japanese";

  if (!user) {
    return <div>Please log in to access saved sentences.</div>;
  }

  const queryKey = [`/api/user-sentences/${user.id}/${language}`];

  const { data, isLoading } = useQuery({
    queryKey,
    queryFn: async () => {
      const response = await fetch(`/api/user-sentences/${user.id}/${language}`);
      if (!response.ok) throw new Error("Failed to fetch saved sentences");
      return response.json();
    },
  });

  const toggleWordMutation = useMutation({
    mutationFn: async ({ baseForm, listType }: { baseForm: string; listType: "known" | "blocked" | "learning" }) => {
      const response = await fetch("/api/user-words/toggle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: user.id,
          language,
          baseForm,
          listType,
        }),
      });
      if (!response.ok) throw new Error("Failed to toggle word");
      return response.json();
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey });
      // Keep the readers' word-state store honest — they paint from it, and a
      // word graduated here is the same row they read.
      ingestUserWordsRow(queryClient, user.id, language, data?.user_words);
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (savedId: number) => {
      const response = await fetch(`/api/user-sentences/${savedId}?userId=${user.id}`, {
        method: "DELETE",
      });
      if (!response.ok) throw new Error("Failed to delete");
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey });
      toast({ title: "Removed", description: "Sentence removed from saved list" });
    },
  });

  const bulkDeleteMutation = useMutation({
    mutationFn: async (savedIds: number[]) => {
      const response = await fetch("/api/user-sentences/delete-bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: user.id, savedIds }),
      });
      if (!response.ok) throw new Error("Failed to delete");
      return response.json();
    },
    onSuccess: (_, savedIds) => {
      setSelectedIds(new Set());
      queryClient.invalidateQueries({ queryKey });
      toast({ title: "Removed", description: `Removed ${savedIds.length} sentences` });
    },
  });

  const sentences: SavedSentence[] = data?.sentences || [];

  const filtered = sentences.filter(
    (s) =>
      s.target_base_word.toLowerCase().includes(search.toLowerCase()) ||
      s.target_surface_form.toLowerCase().includes(search.toLowerCase()) ||
      s.sentence_display.toLowerCase().includes(search.toLowerCase()) ||
      s.sentence_translation.toLowerCase().includes(search.toLowerCase())
  );

  const totalPages = Math.ceil(filtered.length / itemsPerPage);
  const startIndex = (currentPage - 1) * itemsPerPage;
  const currentItems = filtered.slice(startIndex, startIndex + itemsPerPage);

  const handleSearchChange = (value: string) => {
    setSearch(value);
    setCurrentPage(1);
  };

  const toggleSelect = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === currentItems.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(currentItems.map((s) => s.saved_id)));
    }
  };

  const handleBulkStatusChange = (listType: "known" | "blocked" | "learning") => {
    const selected = sentences.filter((s) => selectedIds.has(s.saved_id));
    selected.forEach((s) => {
      toggleWordMutation.mutate({ baseForm: s.target_base_word, listType });
    });
  };

  const handleBulkDelete = () => {
    if (selectedIds.size === 0) return;
    bulkDeleteMutation.mutate(Array.from(selectedIds));
  };

  // Anki export rows: prefer selection if any, otherwise everything matching
  // the current search filter.
  const exportSource = selectedIds.size > 0
    ? sentences.filter((s) => selectedIds.has(s.saved_id))
    : filtered;
  const exportRows = exportSource.map((s) => ({
    sentenceId: s.sentence_id,
    targetBaseWord: s.target_base_word,
    targetSurfaceForm: s.target_surface_form,
    sentenceDisplay: s.sentence_display,
    sentenceTranslation: s.sentence_translation,
    savedSentenceTarget: s.saved_sentence_target,
    targetTranslation: s.target_translation,
    // Kana / pinyin for the note type's Reading field, snapshotted at save
    // time. Sent from the row rather than looked up server-side: word_readings
    // is indexed by token position, so a re-parse of the shared sentence can
    // move this word and the join would return someone else's reading.
    targetReading: s.target_reading,
    dictionaryDefinition: s.dictionary_definition,
    // Only the surface, not the whole mined_media blob: it is all the export
    // needs (it becomes the note's `kazura-<surface>` tag), and the media
    // itself would have to be fetched from S3 to be worth sending.
    minedSource: s.mined_media?.surface ?? null,
  }));

  const getStatusIcon = (status: SavedSentence["word_status"]) => {
    const config = STATUS_CONFIG[status];
    const Icon = config.icon;
    return <Icon className={`w-4 h-4 ${config.color}`} />;
  };

  if (isLoading) {
    return (
      <div className="space-y-6">
        <div>
          <div>
            <div className="animate-pulse space-y-4">
              <div className="h-8 bg-ui-button-soft rounded-xl w-1/3"></div>
              <div className="h-64 bg-ui-button-soft rounded-xl"></div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="text-2xl font-semibold leading-none tracking-tight">Saved Sentences</h1>
            <div className="flex items-center gap-3">
              <div className="text-sm text-slate-600">
                {sentences.length} saved {sentences.length === 1 ? "entry" : "entries"}
              </div>
              <Button
                variant="soft"
                size="sm"
                onClick={() => setExportOpen(true)}
                disabled={exportRows.length === 0}
                title={
                  selectedIds.size > 0
                    ? `Export ${selectedIds.size} selected`
                    : `Export ${filtered.length} ${filtered.length === 1 ? "entry" : "entries"}`
                }
              >
                <Download className="h-4 w-4" />
                Export
              </Button>
            </div>
          </div>
        </div>
        <div>
          <div className="space-y-4">
            {/* Search */}
            <div className="flex items-center space-x-2">
              <Search className="h-4 w-4 text-slate-600" />
              <Input
                placeholder="Search saved sentences..."
                value={search}
                onChange={(e) => handleSearchChange(e.target.value)}
                className="max-w-sm border-ui-border-soft"
              />
            </div>

            {/* Bulk Actions Toolbar */}
            {selectedIds.size > 0 && (
              <div className="flex items-center gap-2 soft-panel p-3">
                <span className="text-sm font-medium mr-2">
                  {selectedIds.size} selected:
                </span>
                <Button
                  variant="soft"
                  size="sm"
                  onClick={() => handleBulkStatusChange("learning")}
                  disabled={toggleWordMutation.isPending}
                >
                  <GraduationCap className="h-4 w-4" />
                  Learning
                </Button>
                <Button
                  variant="soft"
                  size="sm"
                  onClick={() => handleBulkStatusChange("known")}
                  disabled={toggleWordMutation.isPending}
                >
                  <Check className="h-4 w-4" />
                  Known
                </Button>
                <Button
                  variant="soft"
                  size="sm"
                  onClick={() => handleBulkStatusChange("blocked")}
                  disabled={toggleWordMutation.isPending}
                >
                  <EyeOff className="h-4 w-4" />
                  Ignored
                </Button>
                <div className="flex-1" />
                <Button
                  variant="destructive"
                  size="sm"
                  className="rounded-xl"
                  onClick={handleBulkDelete}
                  disabled={bulkDeleteMutation.isPending}
                >
                  <Trash2 className="h-4 w-4" />
                  Remove
                </Button>
              </div>
            )}

            {/* Table */}
            <div className="overflow-hidden rounded-xl border border-ui-border-soft [&_tr]:border-ui-border-soft [.color-scheme-contrast_&_tr]:border-ui-border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-10">
                      <Checkbox
                        checked={currentItems.length > 0 && selectedIds.size === currentItems.length}
                        onCheckedChange={toggleSelectAll}
                      />
                    </TableHead>
                    <TableHead>Word</TableHead>
                    <TableHead>Surface Form</TableHead>
                    <TableHead>Sentence</TableHead>
                    <TableHead>Translation</TableHead>
                    <TableHead className="w-24">Status</TableHead>
                    <TableHead className="text-right w-24">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {currentItems.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={7} className="text-center text-slate-500 py-8">
                        {search
                          ? "No saved sentences match your search."
                          : "No saved sentences yet. Save words from the reader to see them here!"}
                      </TableCell>
                    </TableRow>
                  ) : (
                    currentItems.map((entry) => (
                      <TableRow key={entry.saved_id}>
                        <TableCell>
                          <Checkbox
                            checked={selectedIds.has(entry.saved_id)}
                            onCheckedChange={() => toggleSelect(entry.saved_id)}
                          />
                        </TableCell>
                        <TableCell className="font-medium">{entry.target_base_word}</TableCell>
                        <TableCell>{entry.target_surface_form}</TableCell>
                        <TableCell className="max-w-xs">
                          <div className="text-sm truncate" title={entry.sentence_display}>
                            {entry.sentence_display}
                          </div>
                        </TableCell>
                        <TableCell className="max-w-xs">
                          <div className="text-sm truncate" title={entry.sentence_translation}>
                            {entry.sentence_translation}
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-1">
                            {getStatusIcon(entry.word_status)}
                            <div className="flex gap-0.5 ml-1">
                              <button
                                onClick={() =>
                                  toggleWordMutation.mutate({
                                    baseForm: entry.target_base_word,
                                    listType: "learning",
                                  })
                                }
                                className="p-1 hover:bg-muted rounded transition-colors"
                                title="Mark as Learning"
                              >
                                <GraduationCap
                                  className="w-3.5 h-3.5"
                                  style={{ opacity: entry.word_status === "learning" ? 1 : 0.3 }}
                                />
                              </button>
                              <button
                                onClick={() =>
                                  toggleWordMutation.mutate({
                                    baseForm: entry.target_base_word,
                                    listType: "known",
                                  })
                                }
                                className="p-1 hover:bg-muted rounded transition-colors"
                                title="Mark as Known"
                              >
                                <Check
                                  className="w-3.5 h-3.5"
                                  style={{ opacity: entry.word_status === "known" ? 1 : 0.3 }}
                                />
                              </button>
                              <button
                                onClick={() =>
                                  toggleWordMutation.mutate({
                                    baseForm: entry.target_base_word,
                                    listType: "blocked",
                                  })
                                }
                                className="p-1 hover:bg-muted rounded transition-colors"
                                title="Mark as Ignored"
                              >
                                <EyeOff
                                  className="w-3.5 h-3.5"
                                  style={{ opacity: entry.word_status === "ignored" ? 1 : 0.3 }}
                                />
                              </button>
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => deleteMutation.mutate(entry.saved_id)}
                            disabled={deleteMutation.isPending}
                            className="text-red-600 hover:text-red-800"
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

            {/* Pagination */}
            {filtered.length > itemsPerPage && (
              <div className="flex items-center justify-between">
                <div className="text-sm text-slate-600">
                  Showing {startIndex + 1}-{Math.min(startIndex + itemsPerPage, filtered.length)} of{" "}
                  {filtered.length}
                </div>
                <div className="flex items-center space-x-2">
                  <Button
                    variant="soft"
                    size="sm"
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
                    onClick={() => setCurrentPage(currentPage + 1)}
                    disabled={currentPage === totalPages}
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <SavedSentencesExportDialog
        open={exportOpen}
        onOpenChange={setExportOpen}
        rows={exportRows}
        language={language}
      />
    </div>
  );
}
