import { useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  ArrowRight,
  FilePlus2,
  FileText,
  Loader2,
  Pickaxe,
  Upload,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/contexts/AuthContext";
import { PreLearnDialog } from "@/components/pre-learn-dialog";

type LibraryDoc = {
  id: number;
  title: string;
  sentences: unknown[];
  currentSentence: number;
  prelearnedSentence: number | null;
};

// Two-segment progress bar: filled portion = sentences already read,
// lighter portion = pre-learned ahead of the read position. Mirrors how the
// Pre-Learn workflow conceptually layers ahead-of-time prep on top of
// reading progress.
function PreLearnedBar({
  currentSentence,
  prelearnedSentence,
  totalSentences,
}: {
  currentSentence: number;
  prelearnedSentence: number | null;
  totalSentences: number;
}) {
  if (totalSentences <= 0) {
    return <div className="h-1.5 w-full rounded-full bg-muted" />;
  }
  const read = Math.max(0, Math.min(currentSentence, totalSentences));
  const ahead = Math.max(
    0,
    Math.min(prelearnedSentence ?? 0, totalSentences) - read,
  );
  const readPct = (read / totalSentences) * 100;
  const aheadPct = (ahead / totalSentences) * 100;
  return (
    <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <div
        className="absolute inset-y-0 left-0 bg-primary"
        style={{ width: `${readPct}%` }}
      />
      <div
        className="absolute inset-y-0 bg-primary/30"
        style={{ left: `${readPct}%`, width: `${aheadPct}%` }}
      />
    </div>
  );
}

// While the library loads, hold the space each document row is about to
// occupy with the site's wiping shimmer (`.reader-skeleton` in
// client/src/index.css — the reader and the extension use the same
// treatment), rather than a spinner that says nothing about what is coming.
function DocumentListSkeleton() {
  return (
    <ul className="space-y-1.5" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <li key={i}>
          <div className="w-full rounded-md px-3 py-2.5">
            <div className="flex items-start gap-2">
              <div className="flex-1 min-w-0">
                <div
                  className="reader-skeleton h-[15px]"
                  style={{ width: `${[72, 54, 63][i]}%` }}
                />
                <div className="mt-1.5">
                  <div className="reader-skeleton h-1.5 w-full rounded-full" />
                </div>
                <div className="mt-1 flex items-center justify-between gap-3">
                  <div className="reader-skeleton h-[11px] w-28" />
                  <div className="reader-skeleton h-[11px] w-12" />
                </div>
              </div>
              <div className="reader-skeleton h-4 w-4 mt-0.5 shrink-0" />
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

function MiniHeader({
  icon,
  title,
  subtitle,
}: {
  icon: React.ReactNode;
  title: string;
  subtitle: string;
}) {
  return (
    <div className="px-4 pt-4 pb-3 border-b border-ui-border-soft min-h-[78px]">
      <div className="flex items-center gap-2">
        <div className="grid h-7 w-7 place-items-center rounded-md bg-primary/10 text-primary shrink-0">
          {icon}
        </div>
        <h3 className="text-sm font-semibold leading-tight">{title}</h3>
      </div>
      <p className="mt-1.5 text-xs text-muted-foreground leading-snug">{subtitle}</p>
    </div>
  );
}

export default function PreLearn() {
  const { user } = useAuth();
  const { toast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const language = user?.lastLanguage || "Japanese";
  const userId = user?.id;

  // Once a library doc is picked OR an inline upload succeeds, the page swaps
  // to the prepare step in place of the picker.
  const [selectedDoc, setSelectedDoc] = useState<{ id: number; title: string } | null>(null);
  const [uploadedDoc, setUploadedDoc] = useState<{ baseDocumentId: number; title: string } | null>(null);

  // Inline upload form state.
  const [title, setTitle] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [pastedText, setPastedText] = useState("");
  const [isDragOver, setIsDragOver] = useState(false);

  const { data, isLoading: docsLoading } = useQuery<{ documents: LibraryDoc[] }>({
    queryKey: [`/api/documents/user/${userId}?language=${language}`],
    enabled: !!userId,
    staleTime: 30_000,
  });
  const documents: LibraryDoc[] = (data?.documents ?? []) as LibraryDoc[];

  const uploadMutation = useMutation({
    mutationFn: async (formData: FormData) => {
      const response = await fetch("/api/documents/upload", {
        method: "POST",
        body: formData,
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.message || "Upload failed");
      }
      return response.json();
    },
    onSuccess: (data) => {
      // Ephemeral uploads have id=null and only a base document_id; that's
      // what Pre-Learn needs since there's no user_documents row.
      const doc = data?.document;
      const baseId = doc?.document_id;
      if (!baseId) {
        toast({ title: "Upload failed", description: "Server did not return a document.", variant: "destructive" });
        return;
      }
      setUploadedDoc({ baseDocumentId: baseId, title: doc.title || title.trim() || "Untitled" });
    },
    onError: (error: Error) => {
      toast({ title: "Upload failed", description: error.message, variant: "destructive" });
    },
  });

  const isUploading = uploadMutation.isPending;

  const resetUploadForm = () => {
    setTitle("");
    setSelectedFile(null);
    setPastedText("");
    setIsDragOver(false);
  };

  const backToPicker = () => {
    setSelectedDoc(null);
    setUploadedDoc(null);
    resetUploadForm();
    uploadMutation.reset();
  };

  const submit = (source: "file" | "text") => {
    if (!userId) return;
    const formData = new FormData();
    if (source === "file") {
      if (!selectedFile) return;
      formData.append("document", selectedFile);
    } else {
      if (!pastedText.trim()) {
        toast({ title: "No text provided", description: "Paste some text to pre-learn.", variant: "destructive" });
        return;
      }
      const textBlob = new Blob([pastedText], { type: "text/plain" });
      formData.append("document", new File([textBlob], "pasted-text.txt", { type: "text/plain" }));
    }
    formData.append("userId", userId.toString());
    formData.append("language", language);
    formData.append("inLibrary", "false");
    if (title.trim()) formData.append("title", title.trim());
    uploadMutation.mutate(formData);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    // Browsers report subtitle files with inconsistent (often empty) MIME
    // types, so validate by extension instead.
    const allowedExts = ["txt", "pdf", "epub", "srt", "vtt", "ass", "ssa"];
    const fileExt = file.name.split(".").pop()?.toLowerCase() ?? "";
    if (!allowedExts.includes(fileExt)) {
      toast({ title: "Invalid file type", description: "Please upload a TXT, PDF, EPUB, SRT, VTT, or ASS file.", variant: "destructive" });
      return;
    }
    setSelectedFile(file);
  };

  if (!userId) {
    return <p className="text-sm text-muted-foreground">Please log in to use Pre-Learn.</p>;
  }

  // Hand off to the prepare step (either a chosen library doc or a freshly
  // uploaded ephemeral one), rendered inline instead of as a modal.
  if (selectedDoc) {
    return (
      <PreLearnDialog
        variant="page"
        open
        onOpenChange={(o) => { if (!o) backToPicker(); }}
        userId={userId}
        documentId={selectedDoc.id}
        documentTitle={selectedDoc.title}
      />
    );
  }
  if (uploadedDoc) {
    return (
      <PreLearnDialog
        variant="page"
        open
        onOpenChange={(o) => { if (!o) backToPicker(); }}
        userId={userId}
        baseDocumentId={uploadedDoc.baseDocumentId}
        documentTitle={uploadedDoc.title}
      />
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Pickaxe className="h-5 w-5 text-primary" />
        <h1 className="text-2xl font-semibold leading-none tracking-tight">Pre-Learn</h1>
      </div>
      <p className="text-sm text-muted-foreground">
        Front-load vocabulary so reading flows better. Extend pre-learning on
        an ongoing document, or pre-learn a brand-new one.
      </p>

      <div className="grid grid-cols-1 md:grid-cols-[1fr_auto_1fr] gap-3 md:gap-4 items-stretch pt-1">
        {/* ── Left: existing document ──────────────────────────────────── */}
        <div className="soft-panel flex flex-col min-h-[420px]">
          <MiniHeader
            icon={<Pickaxe className="h-4 w-4" />}
            title="Pre-Learn ahead in an existing document"
            subtitle="Continue building a buffer of pre-learned sentences for one of your library docs."
          />

          <div className="flex-1 overflow-y-auto p-2 max-h-[360px]">
            {docsLoading ? (
              <DocumentListSkeleton />
            ) : documents.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-full text-center text-sm text-muted-foreground px-4 py-8">
                <p>No documents in your {language} library yet.</p>
                <p className="mt-1 text-xs">Upload one on the right to get started.</p>
              </div>
            ) : (
              <ul className="space-y-1.5">
                {documents.map((doc) => {
                  const total = Array.isArray(doc.sentences) ? doc.sentences.length : 0;
                  const ahead = Math.max(
                    0,
                    (doc.prelearnedSentence ?? 0) - (doc.currentSentence || 1) + 1,
                  );
                  const aheadLabel =
                    doc.prelearnedSentence == null
                      ? "Not pre-learned yet"
                      : ahead === 0
                      ? "Caught up to pre-learning"
                      : `${ahead} pre-learned ahead`;
                  return (
                    <li key={doc.id}>
                      <button
                        onClick={() => setSelectedDoc({ id: doc.id, title: doc.title })}
                        className="group w-full text-left rounded-xl px-3 py-2.5 hover:bg-ui-surface focus:bg-ui-surface focus:outline-none transition-colors"
                      >
                        <div className="flex items-start gap-2">
                          <div className="flex-1 min-w-0">
                            <div className="text-sm font-medium truncate">{doc.title}</div>
                            <div className="mt-1.5">
                              <PreLearnedBar
                                currentSentence={doc.currentSentence || 1}
                                prelearnedSentence={doc.prelearnedSentence}
                                totalSentences={total}
                              />
                            </div>
                            <div className="mt-1 flex items-center justify-between text-2xs text-muted-foreground">
                              <span>{aheadLabel}</span>
                              <span>
                                {Math.min(doc.currentSentence || 1, total)} / {total}
                              </span>
                            </div>
                          </div>
                          <ArrowRight className="h-4 w-4 mt-0.5 text-muted-foreground/40 group-hover:text-muted-foreground transition-colors" />
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        {/* ── OR divider ───────────────────────────────────────────────── */}
        <div className="hidden md:flex flex-col items-center justify-center">
          <div className="px-2.5 py-1 text-2xs font-semibold tracking-wider text-muted-foreground rounded-full bg-ui-button-soft">
            OR
          </div>
        </div>
        <div className="flex md:hidden items-center justify-center my-1">
          <div className="px-2.5 py-1 text-2xs font-semibold tracking-wider text-muted-foreground rounded-full bg-ui-button-soft">
            OR
          </div>
        </div>

        {/* ── Right: new document (inline upload) ──────────────────────── */}
        <div className="soft-panel flex flex-col min-h-[420px]">
          <MiniHeader
            icon={<FilePlus2 className="h-4 w-4" />}
            title="Pre-Learn a new document"
            subtitle="Upload a file or paste text to pre-learn without saving it to your library."
          />

          <div className="flex-1 p-4 space-y-3 flex flex-col">
            <Input
              id="pre-learn-page-title"
              type="text"
              placeholder="Title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              disabled={isUploading}
              className="h-9 border-ui-border-soft"
            />

            <Input
              ref={fileInputRef}
              type="file"
              accept=".txt,.pdf,.epub,.srt,.vtt,.ass,.ssa"
              onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
              className="hidden"
            />
            <div
              onDragOver={(e) => { e.preventDefault(); setIsDragOver(true); }}
              onDragLeave={(e) => { e.preventDefault(); setIsDragOver(false); }}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
              className={cn(
                "border-2 border-dashed rounded-xl p-3 text-center cursor-pointer transition-colors",
                "hover:border-primary/50 hover:bg-muted/50",
                isDragOver
                  ? "border-primary bg-primary/10"
                  : selectedFile
                  ? "border-green-500 bg-green-50 dark:bg-green-950/20"
                  : "border-muted-foreground/25",
              )}
            >
              {selectedFile ? (
                <div className="space-y-1.5">
                  <FileText className="h-5 w-5 mx-auto text-green-600" />
                  <p className="font-medium text-green-700 dark:text-green-400 text-xs truncate">{selectedFile.name}</p>
                  <p className="text-2xs text-muted-foreground">{(selectedFile.size / 1024 / 1024).toFixed(2)} MB</p>
                </div>
              ) : (
                <div className="space-y-1">
                  <Upload className="h-5 w-5 mx-auto text-muted-foreground" />
                  <p className="text-2xs text-muted-foreground">TXT, EPUB, SRT, ASS</p>
                </div>
              )}
            </div>

            <Textarea
              id="pre-learn-page-text"
              placeholder="-or paste text here-"
              value={pastedText}
              onChange={(e) => setPastedText(e.target.value)}
              disabled={isUploading}
              className="min-h-[80px] resize-none text-sm text-center placeholder:text-center border-ui-border-soft"
            />

            <div className="flex justify-end mt-auto">
              <Button
                onClick={() => submit(selectedFile ? "file" : "text")}
                disabled={isUploading || (!selectedFile && !pastedText.trim())}
                size="sm"
                className="rounded-xl"
              >
                {isUploading ? (<><Loader2 className="h-3.5 w-3.5 animate-spin" />Uploading…</>) : "Upload"}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
