/* "What will you be reading?" — the Library's New Document button.
 *
 * One box per kind of content, and each kind's own dialog takes over from
 * here. Comics and webtoons need a host the browser cannot be (Lens, a native
 * browse pane), so on the website their boxes say where they work instead of
 * disappearing. */

import { BookImage, BookOpen, FileText, ScanLine, type LucideIcon } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { comicOcrAvailable } from "@/lib/comic-ocr";
import { ocrReaderAvailable } from "@/lib/ocr-reader";

export type ContentKind = "book" | "comic" | "webtoon" | "text";

const KINDS: { kind: ContentKind; label: string; detail: string; icon: LucideIcon; available?: () => boolean }[] = [
  { kind: "book", label: "Book", detail: "PDF, EPUB", icon: BookOpen },
  { kind: "comic", label: "Comic", detail: "CBZ", icon: BookImage, available: comicOcrAvailable },
  { kind: "webtoon", label: "Webtoon", detail: "OCR web reader", icon: ScanLine, available: ocrReaderAvailable },
  { kind: "text", label: "Text", detail: "Copy/paste", icon: FileText },
];

export function NewContentDialog({
  open,
  onOpenChange,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (kind: ContentKind) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>What will you be reading?</DialogTitle>
          <DialogDescription className="sr-only">Choose a kind of content to add to your library.</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-3">
          {KINDS.map(({ kind, label, detail, icon: Icon, available }) => {
            const usable = available ? available() : true;
            return (
              <button
                key={kind}
                type="button"
                disabled={!usable}
                onClick={() => onPick(kind)}
                className="flex flex-col items-start gap-3 rounded-xl border border-transparent bg-ui-button-soft p-4 text-left transition-colors hover:bg-ui-button-soft-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [.color-scheme-contrast_&]:border-border"
              >
                <Icon className="h-5 w-5 text-primary" />
                <span>
                  <span className="block text-base font-semibold text-foreground">{label}</span>
                  <span className="block text-xs text-muted-foreground">
                    {usable ? detail : "Desktop and Android apps only"}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
