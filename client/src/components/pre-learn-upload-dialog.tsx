import { useRef, useState } from "react";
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
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { FileText, Loader2, Upload } from "lucide-react";
import { cn } from "@/lib/utils";
import { useToast } from "@/hooks/use-toast";
import { PreLearnDialog } from "@/components/pre-learn-dialog";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  userId: number;
  language: string;
}

type UploadedDoc = { baseDocumentId: number; title: string };

export function PreLearnUploadDialog({ open, onOpenChange, userId, language }: Props) {
  const { toast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [pastedText, setPastedText] = useState("");
  const [isDragOver, setIsDragOver] = useState(false);
  const [uploadedDoc, setUploadedDoc] = useState<UploadedDoc | null>(null);

  const reset = () => {
    setTitle("");
    setSelectedFile(null);
    setPastedText("");
    setIsDragOver(false);
  };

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

  const submit = (source: "file" | "text") => {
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

  const isUploading = uploadMutation.isPending;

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

  const handleDialogChange = (next: boolean) => {
    if (isUploading) return;
    if (!next) {
      reset();
      uploadMutation.reset();
    }
    onOpenChange(next);
  };

  // Once upload succeeds, hand off to the existing PreLearnDialog. When that
  // dialog closes we close this whole flow too.
  if (uploadedDoc) {
    return (
      <PreLearnDialog
        open={open}
        onOpenChange={(o) => {
          if (!o) {
            setUploadedDoc(null);
            reset();
            uploadMutation.reset();
            onOpenChange(false);
          }
        }}
        userId={userId}
        baseDocumentId={uploadedDoc.baseDocumentId}
        documentTitle={uploadedDoc.title}
      />
    );
  }

  return (
    <Dialog open={open} onOpenChange={handleDialogChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Pre-Learn a new document</DialogTitle>
          <DialogDescription>
            Upload a file or paste text to pre-learn without saving it to your library.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="pre-learn-upload-title">Title (optional)</Label>
            <Input
              id="pre-learn-upload-title"
              type="text"
              placeholder="Enter document title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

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
              "border-2 border-dashed rounded-lg p-5 text-center cursor-pointer transition-colors",
              "hover:border-primary/50 hover:bg-muted/50",
              isDragOver
                ? "border-primary bg-primary/10"
                : selectedFile
                ? "border-green-500 bg-green-50 dark:bg-green-950/20"
                : "border-muted-foreground/25",
            )}
          >
            {selectedFile ? (
              <div className="space-y-2">
                <FileText className="h-6 w-6 mx-auto text-green-600" />
                <p className="font-medium text-green-700 dark:text-green-400 text-sm">{selectedFile.name}</p>
                <p className="text-xs text-muted-foreground">{(selectedFile.size / 1024 / 1024).toFixed(2)} MB</p>
                <Button
                  size="sm"
                  className="mt-2"
                  disabled={isUploading}
                  onClick={(e) => { e.stopPropagation(); submit("file"); }}
                >
                  {isUploading ? (<><Loader2 className="h-4 w-4 mr-2 animate-spin" />Uploading...</>) : "Use this file"}
                </Button>
              </div>
            ) : (
              <div className="space-y-2">
                <Upload className="h-6 w-6 mx-auto text-muted-foreground" />
                <p className="font-medium text-sm">Drop file here</p>
                <p className="text-xs text-muted-foreground">or click to browse — TXT, EPUB, SRT, ASS</p>
              </div>
            )}
          </div>

          <div className="space-y-2">
            <Label htmlFor="pre-learn-upload-text">Or paste text</Label>
            <Textarea
              id="pre-learn-upload-text"
              placeholder="Paste text here"
              value={pastedText}
              onChange={(e) => setPastedText(e.target.value)}
              className="min-h-[120px] resize-none"
            />
            <Button
              onClick={() => submit("text")}
              disabled={isUploading || !pastedText.trim()}
              size="sm"
              className="w-full"
            >
              {isUploading ? (<><Loader2 className="h-4 w-4 mr-2 animate-spin" />Processing...</>) : "Use this text"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
