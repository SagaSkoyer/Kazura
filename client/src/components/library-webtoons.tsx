/* The Library's Webtoons section and its Add dialog. A row opens the OCR
 * Reader (`/ocr-reader?webtoon=<id>`) on the page last read; the entries are
 * addresses kept on this device (`@/lib/webtoon-library`). Rendered only where
 * the OCR Reader exists, in the two apps. */

import { useState, type FormEvent } from "react";
import { Link, useLocation } from "wouter";
import { ScanLine, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { LibraryEmpty, LibrarySection } from "@/components/library-section";
import { addWebtoon, listWebtoons, removeWebtoon, webtoonAddress, type Webtoon } from "@/lib/webtoon-library";

const readerPath = (id: string) => `/ocr-reader?webtoon=${encodeURIComponent(id)}`;

export function LibraryWebtoons({ adding, onAddingChange }: { adding: boolean; onAddingChange: (open: boolean) => void }) {
  const [, navigate] = useLocation();
  const [webtoons, setWebtoons] = useState<Webtoon[]>(listWebtoons);
  const [address, setAddress] = useState("");
  const [title, setTitle] = useState("");
  const [error, setError] = useState("");
  const [pendingRemove, setPendingRemove] = useState<Webtoon | null>(null);

  const setOpen = (open: boolean) => {
    if (!open) {
      setAddress("");
      setTitle("");
      setError("");
    }
    onAddingChange(open);
  };

  const add = (event: FormEvent) => {
    event.preventDefault();
    const url = webtoonAddress(address);
    if (!url) {
      setError("Enter a web address, such as comic.naver.com.");
      return;
    }
    try {
      const { id } = addWebtoon(url, title);
      setOpen(false);
      navigate(readerPath(id));
    } catch {
      setError("The library on this device could not be saved.");
    }
  };

  const confirmRemove = () => {
    if (!pendingRemove) return;
    removeWebtoon(pendingRemove.id);
    setPendingRemove(null);
    setWebtoons(listWebtoons());
  };

  return (
    <>
      <LibrarySection title="Webtoons">
        {webtoons.length === 0 ? (
          <LibraryEmpty>No webtoons yet.</LibraryEmpty>
        ) : (
          <div className="divide-y divide-border">
            {webtoons.map((webtoon) => (
              <div key={webtoon.id} className="py-2">
                <div className="group relative -mx-3 flex items-center gap-4 rounded-md px-3 py-3 transition-colors hover:bg-ui-surface-hover">
                  <div className="min-w-0 flex-1">
                    <h4 className="truncate font-medium text-foreground" title={webtoon.title}>
                      <Link
                        href={readerPath(webtoon.id)}
                        className="outline-none after:absolute after:inset-0 after:rounded-md after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
                      >
                        {webtoon.title}
                      </Link>
                    </h4>
                    <p className="truncate text-sm text-muted-foreground">
                      {webtoon.site} •{" "}
                      {webtoon.lastReadAt ? `Last read ${new Date(webtoon.lastReadAt).toLocaleDateString()}` : "New!"}
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setPendingRemove(webtoon)}
                    className="relative z-10 shrink-0 p-2 text-destructive hover:bg-ui-button-secondary-hover hover:text-destructive"
                    aria-label={`Remove ${webtoon.title}`}
                    title="Remove from this device"
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </LibrarySection>

      <Dialog open={adding} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ScanLine className="h-5 w-5" />
              Add Webtoon
            </DialogTitle>
            <DialogDescription>
              Opens the site above the reader. Press the camera and draw a box around any text to
              read it. Your library remembers the last page you were on.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={add} className="space-y-4" noValidate>
            <div className="space-y-2">
              <label htmlFor="webtoon-address" className="text-sm font-medium">
                Web address
              </label>
              <Input
                id="webtoon-address"
                inputMode="url"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                placeholder="The series, or the site to browse"
                className="border-ui-border-soft"
                value={address}
                onChange={(event) => {
                  setAddress(event.target.value);
                  setError("");
                }}
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="webtoon-title" className="text-sm font-medium">
                Title
              </label>
              <Input
                id="webtoon-title"
                placeholder="The site's name if left empty"
                className="border-ui-border-soft"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
            {error && <p className="text-sm text-muted-foreground" role="alert">{error}</p>}
            <Button type="submit" variant="soft" disabled={!address.trim()}>
              Start reading
            </Button>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!pendingRemove} onOpenChange={(open) => { if (!open) setPendingRemove(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove this webtoon?</DialogTitle>
            <DialogDescription>
              <strong>{pendingRemove?.title}</strong> and your place in it will be removed from the
              library.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-2">
            <Button variant="soft" onClick={() => setPendingRemove(null)}>
              Cancel
            </Button>
            <Button variant="destructive" className="rounded-xl" onClick={confirmRemove}>
              Remove
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
