/* The Library's Webtoons section and its Add dialog. A row opens the OCR
 * Reader (`/ocr-reader?webtoon=<id>`) on the page last read; the entries are
 * addresses kept on the account (`@/lib/webtoon-library`). Rendered only where
 * the OCR Reader exists, in the two apps. */

import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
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
import { useToast } from "@/hooks/use-toast";
import { LibraryEmpty, LibrarySection } from "@/components/library-section";
import { addWebtoon, listWebtoons, removeWebtoon, webtoonAddress, type Webtoon } from "@/lib/webtoon-library";

const WEBTOONS_KEY = "/api/webtoons";
const readerPath = (id: number) => `/ocr-reader?webtoon=${id}`;

export function LibraryWebtoons({
  language,
  adding,
  onAddingChange,
}: {
  language: string;
  adding: boolean;
  onAddingChange: (open: boolean) => void;
}) {
    const [, navigate] = useLocation();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  /* Refetched on every visit: another device, or the OCR Reader just left, may
     have moved an entry. */
  const { data: webtoons, isError } = useQuery({
    queryKey: [WEBTOONS_KEY, language],
    queryFn: () => listWebtoons(language),
    staleTime: 0,
    refetchOnMount: "always",
  });
  const [busy, setBusy] = useState(false);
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

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const url = webtoonAddress(address);
    if (!url) {
      setError("Enter a web address, such as comic.naver.com.");
      return;
    }
    setBusy(true);
    try {
      const { id } = await addWebtoon(url, title, language);
      setOpen(false);
      navigate(readerPath(id));
    } catch {
      setError("The webtoon could not be added. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  };

  const confirmRemove = async () => {
    if (!pendingRemove) return;
    const { id } = pendingRemove;
    setPendingRemove(null);
    try {
      await removeWebtoon(id);
    } catch {
      toast({ title: "Could not remove the webtoon", variant: "destructive" });
    }
    void queryClient.invalidateQueries({ queryKey: [WEBTOONS_KEY] });
  };

  return (
    <>
      <LibrarySection title="Webtoons">
        {!webtoons ? (
          <LibraryEmpty>{isError ? "Your webtoons could not be loaded." : "Loading…"}</LibraryEmpty>
        ) : webtoons.length === 0 ? (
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
                    title="Remove from your library"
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
            <Button type="submit" variant="soft" disabled={busy || !address.trim()}>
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
            <Button variant="destructive" className="rounded-xl" onClick={() => void confirmRemove()}>
              Remove
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
