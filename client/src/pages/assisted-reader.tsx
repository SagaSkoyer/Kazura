import { useState, useRef, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Progress } from "@/components/ui/progress";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Upload, BookOpen, Trash2, FileText, Loader2, Plus } from "lucide-react";
import { apiRequest, transformSentenceData } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { useAuth } from "@/contexts/AuthContext";
import { LibraryComics } from "@/components/library-comics";
import { LibraryEmpty, LibrarySection } from "@/components/library-section";
import { LibraryWebtoons } from "@/components/library-webtoons";
import { NewContentDialog, type ContentKind } from "@/components/new-content-dialog";
import { comicOcrAvailable } from "@/lib/comic-ocr";
import { ocrReaderAvailable } from "@/lib/ocr-reader";

/* The server lists an upload under Text rather than Books by this name
   (`library_content.py`), so do not change it on one side alone. */
const PASTED_TEXT_FILENAME = 'pasted-text.txt';

interface SentenceData {
  id: number;
  content_hash: string;
  sentence_display: string;
  sentence_language: string;
  translation_language: string;
  sentence_translation: string;
  surface_forms: string[];
  base_forms: string[];
  word_translation: string[];
  created_at: string;
  updated_at: string;
}

interface Document {
  id: number;
  title: string;
  filename: string;
  content_type?: 'book' | 'text';
  sentences: SentenceData[];
  uploadedAt: string;
  currentSentence: number;
  prelearnedSentence: number | null;
  progress: number;
}

// The library's rows while they load: the site's wiping shimmer
// (`.reader-skeleton` in client/src/index.css, shared with the reader and the
// extension) laid out in the shape of a document row, so the card does not
// jump when the documents arrive.
function LibrarySkeleton() {
  return (
    <div className="divide-y divide-border" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <div key={i} className="py-5">
          <div
            className="reader-skeleton h-6"
            style={{ width: `${[58, 42, 66][i]}%` }}
          />
          <div className="flex h-9 items-center gap-4">
            <div className="reader-skeleton h-4 w-36 shrink-0 sm:w-56" />
            <div className="min-w-0 flex-1 md:px-6">
              <div className="reader-skeleton h-2 w-full rounded-full" />
            </div>
            <div className="reader-skeleton h-9 w-8 shrink-0" />
          </div>
        </div>
      ))}
    </div>
  );
}

export default function AssistedReader() {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [pastedText, setPastedText] = useState('');
  const [documentTitle, setDocumentTitle] = useState('');
  const [isUploading, setIsUploading] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  /* Which dialog is up: the picker, or the one for the kind it was answered
     with. */
  const [adding, setAdding] = useState<'pick' | ContentKind | null>(null);
  const openFor = (kind: ContentKind) => (open: boolean) => setAdding(open ? kind : null);
  const [pendingDelete, setPendingDelete] = useState<Document | null>(null);
  type PendingMismatch =
    | { kind: 'specific'; formData: FormData; detected: string; requested: string }
    | { kind: 'latin'; formData: FormData; requested: string };
  const [pendingMismatch, setPendingMismatch] = useState<PendingMismatch | null>(null);
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { user } = useAuth();

  // Defensive helper to prevent rendering sentence objects directly
  const safeRender = (value: any): string => {
    if (typeof value === 'string' || typeof value === 'number') {
      return String(value);
    }
    return ''; // Never render objects directly
  };

  const selectedLanguage = user?.lastLanguage || 'Japanese';

  // Re-fetch documents when language changes via the header toggle
  useEffect(() => {
    const handleLanguageChange = () => {
      // Invalidate all document queries so they refetch with new language
      queryClient.invalidateQueries({ predicate: (query) => {
        const key = query.queryKey[0] as string;
        return typeof key === 'string' && key.includes('/api/documents/user/');
      }});
    };
    window.addEventListener('languageChanged', handleLanguageChange);
    return () => window.removeEventListener('languageChanged', handleLanguageChange);
  }, [user?.id, queryClient]);

  if (!user) {
    return <div>Please log in to access the assisted reader.</div>;
  }

  // Fetch user's document library filtered by selected language
  const { data: documentsData, isLoading, error } = useQuery({
    queryKey: [`/api/documents/user/${user.id}?language=${selectedLanguage}`],
    staleTime: 0,
    refetchOnMount: true,
  });

  // Documents are already transformed by global queryClient transformation
  const documents = (documentsData as any)?.documents || [];
  const loadFailed = !!error && !documentsData;
  const texts = documents.filter((doc: Document) => doc.content_type === 'text');
  const books = documents.filter((doc: Document) => doc.content_type !== 'text');

  // Upload document mutation
  const uploadMutation = useMutation({
    mutationFn: async (formData: FormData) => {
      const response = await fetch('/api/documents/upload', {
        method: 'POST',
        body: formData,
      });

      if (response.status === 409) {
        const data = await response.json();
        if (data?.code === 'LANGUAGE_MISMATCH' || data?.code === 'LANGUAGE_MISMATCH_LATIN') {
          return { _languageMismatch: true, ...data };
        }
      }

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.message || 'Upload failed');
      }

      return response.json();
    },
    onSuccess: (data, variables) => {
      if (data?._languageMismatch) {
        if (data.code === 'LANGUAGE_MISMATCH_LATIN') {
          setPendingMismatch({
            kind: 'latin',
            formData: variables,
            requested: data.requested_language,
          });
        } else {
          setPendingMismatch({
            kind: 'specific',
            formData: variables,
            detected: data.detected_language,
            requested: data.requested_language,
          });
        }
        setIsUploading(false);
        return;
      }
      queryClient.invalidateQueries({ queryKey: [`/api/documents/user/${user.id}?language=${selectedLanguage}`] });
      setSelectedFile(null);
      setPastedText('');
      setDocumentTitle('');
      setIsUploading(false);
      setAdding(null);
      toast({
        title: "Document uploaded successfully",
        description: "Your document is ready for reading",
      });
    },
    onError: (error: Error) => {
      setIsUploading(false);
      toast({
        title: "Upload failed",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const confirmLanguageMismatch = (chosenLanguage: string) => {
    if (!pendingMismatch) return;
    const fd = pendingMismatch.formData;
    fd.set('language', chosenLanguage);
    fd.set('override_language_check', 'true');
    setPendingMismatch(null);
    setIsUploading(true);
    uploadMutation.mutate(fd);
  };

  // Delete document mutation - using apiRequest for consistency
  const deleteMutation = useMutation({
    mutationFn: async (documentId: number) => {
      return await apiRequest('DELETE', `/api/documents/${documentId}?userId=${user.id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/documents/user/${user.id}?language=${selectedLanguage}`] });
      toast({
        title: "Document deleted",
        description: "Document removed from your library",
      });
    },
    onError: () => {
      toast({
        title: "Delete failed",
        description: "Could not delete document",
        variant: "destructive",
      });
    },
  });

  const handleFileSelect = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) {
      setSelectedFile(file);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    
    const files = e.dataTransfer.files;
    if (files.length > 0) {
      const file = files[0];
      const allowedTypes = ['text/plain', 'application/pdf', 'application/epub+zip'];
      
      if (allowedTypes.includes(file.type)) {
        setSelectedFile(file);
      } else {
        toast({
          title: "Invalid file type",
          description: "Please upload a TXT, PDF, or EPUB file",
          variant: "destructive",
        });
      }
    }
  };

  const handleBrowseClick = () => {
    fileInputRef.current?.click();
  };

  const handleUpload = async () => {
    if (!selectedFile) return;

    setIsUploading(true);
    const formData = new FormData();
    formData.append('document', selectedFile);
    formData.append('userId', user.id.toString());
    formData.append('language', user.lastLanguage || 'Japanese');
    if (documentTitle.trim()) {
      formData.append('title', documentTitle.trim());
    }

    uploadMutation.mutate(formData);
  };

  const handleTextUpload = async () => {
    if (!pastedText.trim()) {
      toast({
        title: "No text provided",
        description: "Please paste some text to upload",
        variant: "destructive",
      });
      return;
    }

    setIsUploading(true);

    // Create a text file from the pasted content
    const textBlob = new Blob([pastedText], { type: 'text/plain' });
    const textFile = new File([textBlob], PASTED_TEXT_FILENAME, { type: 'text/plain' });

    const formData = new FormData();
    formData.append('document', textFile);
    formData.append('userId', user.id.toString());
    formData.append('language', user.lastLanguage || 'Japanese');
    if (documentTitle.trim()) {
      formData.append('title', documentTitle.trim());
    }

    uploadMutation.mutate(formData);
  };

  const handleConfirmDelete = () => {
    if (!pendingDelete) return;
    deleteMutation.mutate(pendingDelete.id);
    setPendingDelete(null);
  };

  const documentRows = (docs: Document[]) => (
          <div className="divide-y divide-border">
            {docs.map((doc: Document) => (
              /* The whole row opens the document: the title's link is stretched
                 over it (`after:inset-0`), and the trash button sits above that.
                 Hover takes the same tone as the progress track and a ghost
                 button's own hover, so both step up one inside the row. */
              <div key={doc.id} className="py-2">
                <div
                  className="group relative -mx-3 rounded-md px-3 py-3 transition-colors hover:bg-ui-surface-hover"
                >
                  <h4 className="break-words font-medium text-foreground">
                    <a
                      href={`/r/read/${doc.id}`}
                      className="outline-none after:absolute after:inset-0 after:rounded-md after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
                    >
                      {doc.title}
                    </a>
                  </h4>
                  {/* Counts, bar and trash share one centre line. The counts
                      hold a fixed width from `sm` up so every bar starts and
                      ends at the same place down the list. */}
                  <div className="flex items-center gap-4">
                    <p className="shrink-0 text-sm tabular-nums text-muted-foreground sm:w-56">
                      {doc.sentences.length} sentences • {doc.currentSentence === 1 ? "New!" : <>{Math.round(doc.progress)}%<span className="hidden sm:inline"> complete</span></>}
                    </p>
                    <div className="min-w-0 flex-1 md:px-6">
                      {doc.currentSentence > 1 && (
                        <Progress
                          value={doc.progress}
                          className="h-2 transition-colors group-hover:bg-ui-button-secondary-hover"
                        />
                      )}
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setPendingDelete(doc)}
                      className="relative z-10 shrink-0 p-2 text-destructive hover:bg-ui-button-secondary-hover hover:text-destructive"
                      aria-label={`Delete ${doc.title}`}
                      title="Delete document"
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
  );

  const titleField = (
      <div className="space-y-2">
        <label htmlFor="document-title" className="text-sm font-medium">
          Title
        </label>
        <Input
          id="document-title"
          type="text"
          placeholder="Optional"
          value={documentTitle}
          onChange={(e) => setDocumentTitle(e.target.value)}
          className="w-full border-ui-border-soft"
        />
      </div>
  );

  return (
    <div className="space-y-8">
      <div className="space-y-3">
        <h2 className="flex items-center gap-2 text-2xl font-semibold leading-none tracking-tight">
          <BookOpen className="h-5 w-5" />
          Your Library
        </h2>
        <Button variant="soft" size="sm" onClick={() => setAdding('pick')}>
          <Plus className="h-4 w-4" />
          New Document
        </Button>
      </div>

      {/* One section per kind of content. Books, text
          and webtoons are the account's; comics live on this device. Comics and
          webtoons only open in the two apps, so the website draws neither. */}
      <LibrarySection title="Books">
        {isLoading ? (
          <LibrarySkeleton />
        ) : loadFailed ? (
          <LibraryEmpty>Your documents could not be loaded.</LibraryEmpty>
        ) : books.length === 0 ? (
          <LibraryEmpty>No books yet.</LibraryEmpty>
        ) : (
          documentRows(books)
        )}
      </LibrarySection>
      {comicOcrAvailable() && (
        <LibraryComics adding={adding === 'comic'} onAddingChange={openFor('comic')} />
      )}
      {ocrReaderAvailable() && (
        <LibraryWebtoons language={selectedLanguage} adding={adding === 'webtoon'} onAddingChange={openFor('webtoon')} />
      )}
      {!isLoading && !loadFailed && (
        <LibrarySection title="Text">
          {texts.length === 0 ? <LibraryEmpty>No text yet.</LibraryEmpty> : documentRows(texts)}
        </LibrarySection>
      )}

      <NewContentDialog
        open={adding === 'pick'}
        onOpenChange={(open) => setAdding(open ? 'pick' : null)}
        onPick={setAdding}
      />

      {/* Books and text are both documents: one upload route, two ways in. */}
      <Dialog
        open={adding === 'book'}
        onOpenChange={(open) => { if (!isUploading) openFor('book')(open); }}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <BookOpen className="h-5 w-5" />
              Add Book
            </DialogTitle>
            <DialogDescription>Upload a file to add it to your library.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {titleField}
          {/* Hidden file input */}
          <Input
            ref={fileInputRef}
            type="file"
            accept=".txt,.pdf,.epub"
            onChange={handleFileSelect}
            className="hidden"
          />
          
          {/* Drag and drop area */}
          <div
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            onClick={handleBrowseClick}
            className={cn(
              "border-2 border-dashed rounded-xl p-6 text-center cursor-pointer transition-colors",
              "hover:border-primary/50 hover:bg-muted/50",
              isDragOver 
                ? "border-primary bg-primary/10" 
                : selectedFile 
                ? "border-green-500 bg-green-50 dark:bg-green-950/20" 
                : "border-muted-foreground/25"
            )}
          >
            {selectedFile ? (
              <div className="space-y-2">
                <FileText className="h-6 w-6 mx-auto text-green-600" />
                <div>
                  <p className="font-medium text-green-700 dark:text-green-400 text-sm">{selectedFile.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {(selectedFile.size / 1024 / 1024).toFixed(2)} MB
                  </p>
                </div>
                <Button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleUpload();
                  }}
                  disabled={isUploading}
                  size="sm"
                  className="mt-2 rounded-xl"
                >
                  {isUploading ? (
                    <>
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                      Uploading...
                    </>
                  ) : (
                    'Add Book'
                  )}
                </Button>
              </div>
            ) : (
              <div className="space-y-2">
                <Upload className="h-6 w-6 mx-auto text-muted-foreground" />
                <div>
                  <p className="font-medium text-sm">Drop file here</p>
                  <p className="text-xs text-muted-foreground">
                    or click to browse
                  </p>
                </div>
                <p className="text-xs text-muted-foreground">EPUB, PDF or TXT</p>
              </div>
            )}
          </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={adding === 'text'}
        onOpenChange={(open) => { if (!isUploading) openFor('text')(open); }}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FileText className="h-5 w-5" />
              Add Text
            </DialogTitle>
            <DialogDescription>Paste text to add it to your library.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {titleField}
            <Textarea
              placeholder="Paste text here"
              aria-label="Text"
              value={pastedText}
              onChange={(e) => setPastedText(e.target.value)}
              className="min-h-[200px] resize-none border-ui-border-soft"
            />
            <Button
              onClick={handleTextUpload}
              disabled={isUploading || !pastedText.trim()}
              size="sm"
              className="w-full rounded-xl"
            >
              {isUploading ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  Processing...
                </>
              ) : (
                'Add Text'
              )}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!pendingDelete}
        onOpenChange={(open) => { if (!open) setPendingDelete(null); }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete this document?</DialogTitle>
            <DialogDescription>
              <strong>{pendingDelete?.title}</strong> and your place in it will be removed from
              your library. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-2">
            <Button variant="soft" onClick={() => setPendingDelete(null)}>
              Cancel
            </Button>
            <Button variant="destructive" className="rounded-xl" onClick={handleConfirmDelete}>
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!pendingMismatch}
        onOpenChange={(open) => { if (!open) setPendingMismatch(null); }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Language mismatch</DialogTitle>
            <DialogDescription>
              {pendingMismatch?.kind === 'specific' && (
                <>
                  This document appears to have a lot of <strong>{pendingMismatch.detected}</strong> text,
                  but you're uploading it as a <strong>{pendingMismatch.requested}</strong> document.
                </>
              )}
              {pendingMismatch?.kind === 'latin' && (
                <>
                  This document appears to have a lot of <strong>Latin-script</strong> text,
                  but you're uploading it as a <strong>{pendingMismatch.requested}</strong> document.
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-2">
            {pendingMismatch?.kind === 'specific' && (
              <>
                <Button
                  variant="soft"
                  onClick={() => confirmLanguageMismatch(pendingMismatch.requested)}
                >
                  Upload as {pendingMismatch.requested}
                </Button>
                <Button
                  className="rounded-xl"
                  onClick={() => confirmLanguageMismatch(pendingMismatch.detected)}
                >
                  Upload as {pendingMismatch.detected}
                </Button>
              </>
            )}
            {pendingMismatch?.kind === 'latin' && (
              <>
                <Button variant="soft" onClick={() => setPendingMismatch(null)}>
                  Back
                </Button>
                <Button className="rounded-xl" onClick={() => confirmLanguageMismatch(pendingMismatch.requested)}>
                  Continue Uploading
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
