/* Comics — the library of volumes on this device, at /comics.
 *
 * The Read library's shape (`pages/assisted-reader.tsx`), for comics: a list
 * of volumes, each with its progress, and Add Comic for a new one. Clicking
 * a row opens `/comics/read/:id` (`pages/comic-reader.tsx`) at
 * the page last read.
 *
 * Unlike the Read library this one is client-side (`@/lib/comic-library`):
 * Comics only runs inside the desktop companion and the Android app, and a
 * comic is a file on the user's device. Add Comic opens the app's own picker
 * and the library remembers where the file is (`@/lib/comic-files`) — nothing
 * is copied, nothing is uploaded, and nothing about the library touches the
 * server.
 */

import { useCallback, useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { BookImage, FolderOpen, ImagePlus, Loader2, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { comicOcrAvailable } from "@/lib/comic-ocr";
import { ComicArchiveError } from "@/lib/comic-archive";
import { pickComicFiles, type HostFile } from "@/lib/comic-files";
import {
  addArchive,
  addImages,
  getCover,
  isArchiveName,
  isImageName,
  listVolumes,
  progressOf,
  removeVolume,
  volumeFileExists,
  type ComicVolume,
} from "@/lib/comic-library";

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Shown on both Comics pages when the site is not inside one of the apps. */
export function ComicsUnavailable() {
  return (
    <div className="space-y-3 max-w-2xl mx-auto">
      <h2 className="flex items-center gap-2 text-2xl font-semibold leading-none tracking-tight">
        <BookImage className="h-5 w-5" />
        Comics
      </h2>
      <p className="text-sm text-muted-foreground">
        Comics reads the text on a page with Google Lens, which only the Kazura desktop app and
        the Android app can reach. Open Comics from the sidebar in either app.
      </p>
    </div>
  );
}

/* The volume's first page, as the thumbnail the library stored when it was
   added — the list never opens an archive to paint itself. */
function Cover({ volume }: { volume: ComicVolume }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let made: string | null = null;
    let cancelled = false;
    void getCover(volume.id).then((blob) => {
      if (cancelled || !blob) return;
      made = URL.createObjectURL(blob);
      setUrl(made);
    });
    return () => {
      cancelled = true;
      if (made) URL.revokeObjectURL(made);
    };
  }, [volume.id]);
  return (
    <div className="comic-cover h-20 w-14 shrink-0 overflow-hidden rounded border border-border bg-muted">
      {url ? (
        <img src={url} alt="" className="h-full w-full object-cover" draggable={false} />
      ) : (
        <BookImage className="m-auto mt-7 h-5 w-5 text-muted-foreground" />
      )}
    </div>
  );
}

// The rows while the library loads — the Read library's skeleton, with a cover.
function LibrarySkeleton() {
  return (
    <div className="divide-y divide-border" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <div key={i} className="flex items-center gap-4 py-5">
          <div className="reader-skeleton h-20 w-14 rounded" />
          <div className="flex-1 space-y-2">
            <div className="reader-skeleton h-4 w-1/2 rounded" />
            <div className="reader-skeleton h-3 w-1/3 rounded" />
          </div>
        </div>
      ))}
    </div>
  );
}

export default function ComicsLibrary() {
  const [, navigate] = useLocation();
  const available = comicOcrAvailable();
  const [volumes, setVolumes] = useState<ComicVolume[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [title, setTitle] = useState("");
  const [adding, setAdding] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<ComicVolume | null>(null);
  const [addError, setAddError] = useState("");
  /* Volumes whose file is no longer where it was picked from. */
  const [missing, setMissing] = useState<Set<string>>(new Set());

  const refresh = useCallback(async () => {
    try {
      const list = await listVolumes();
      setVolumes(list);
      /* One stat per row, so a moved file says so here rather than only
         when it is opened. */
      const absent = await Promise.all(list.map(async (v) => ((await volumeFileExists(v)) ? null : v.id)));
      setMissing(new Set(absent.filter((id): id is string => id !== null)));
    } catch {
      setVolumes([]);
      setLoadError("The library on this device could not be read.");
    }
  }, []);

  useEffect(() => {
    if (available) void refresh();
  }, [available, refresh]);

  /* The app's own picker. Every archive picked becomes its own volume; loose
     images picked together (or a folder of them) become one. A single new
     volume opens straight away. */
  const addFrom = async (mode: "files" | "folder") => {
    setAddError("");
    let picked: HostFile[];
    try {
      picked = await pickComicFiles(mode);
    } catch {
      setAddError("The file picker could not be opened. Update the app and try again.");
      return;
    }
    if (!picked.length) return;
    const archives = picked.filter((file) => isArchiveName(file.name));
    const images = picked.filter((file) => !isArchiveName(file.name) && isImageName(file.name));
    if (!archives.length && !images.length) {
      setAddError("Pick page images, or a volume as a .cbz or .zip.");
      return;
    }
    setAdding(true);
    const added: ComicVolume[] = [];
    const problems: string[] = [];
    const single = archives.length + (images.length ? 1 : 0) === 1;
    for (const archive of archives) {
      try {
        added.push(await addArchive(archive, single ? title : undefined));
      } catch (error) {
        problems.push(
          `${archive.name}: ${error instanceof ComicArchiveError || error instanceof Error ? error.message : "it could not be added."}`,
        );
      }
    }
    if (images.length) {
      try {
        added.push(await addImages(images, single ? title : undefined));
      } catch (error) {
        problems.push(error instanceof Error ? error.message : "Those pages could not be added.");
      }
    }
    setAdding(false);
    await refresh();
    if (problems.length) {
      setAddError(problems.join(" "));
      return;
    }
    setShowAdd(false);
    setTitle("");
    if (added.length === 1) navigate(`/comics/read/${added[0].id}`);
  };

  const handleConfirmRemove = async () => {
    if (!pendingRemove) return;
    const { id } = pendingRemove;
    setPendingRemove(null);
    await removeVolume(id);
    await refresh();
  };

  if (!available) return <ComicsUnavailable />;

  return (
    <div className="space-y-6">
      <section className="space-y-4">
        <div className="space-y-3">
          <h2 className="flex items-center gap-2 text-2xl font-semibold leading-none tracking-tight">
            <BookImage className="h-5 w-5" />
            Comics
          </h2>
          <Button
            variant="soft"
            size="sm"
            disabled={adding}
            onClick={() => {
              setAddError("");
              setShowAdd(true);
            }}
          >
            {adding ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
            Add Comic
          </Button>
        </div>

        {loadError && <p className="text-sm text-muted-foreground">{loadError}</p>}

        {volumes === null ? (
          <LibrarySkeleton />
        ) : volumes.length === 0 ? (
          <div className="py-8 text-center text-muted-foreground">
            No comics yet. Add a volume — a .cbz, a .zip or a set of page images — to start reading.
          </div>
        ) : (
          <div className="divide-y divide-border">
            {volumes.map((volume) => {
              const started = volume.lastReadAt !== null;
              const percent = progressOf(volume);
              return (
                /* The Read library's row: the title's link is stretched over
                   it, and the trash button sits above that. */
                <div key={volume.id} className="py-2">
                  <div className="group relative -mx-3 flex items-center gap-4 rounded-md px-3 py-3 transition-colors hover:bg-ui-surface-hover">
                    <Cover volume={volume} />
                    <div className="min-w-0 flex-1 space-y-2">
                      <h3 className="truncate font-medium text-foreground" title={volume.title}>
                        <Link
                          href={`/comics/read/${volume.id}`}
                          className="outline-none after:absolute after:inset-0 after:rounded-md after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
                        >
                          {volume.title}
                        </Link>
                      </h3>
                      <p className="text-sm text-muted-foreground">
                        {volume.pageCount} pages • {formatSize(volume.sizeBytes)} •{" "}
                        {missing.has(volume.id)
                          ? "File not found — open it to locate the file"
                          : started
                            ? `Page ${volume.lastPage + 1} · ${percent}% complete`
                            : "New!"}
                      </p>
                      {started && (
                        <Progress
                          value={percent}
                          className="h-2 transition-colors group-hover:bg-ui-button-secondary-hover"
                        />
                      )}
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setPendingRemove(volume)}
                      className="relative z-10 shrink-0 p-2 text-destructive hover:bg-ui-button-secondary-hover hover:text-destructive"
                      aria-label={`Remove ${volume.title}`}
                      title="Remove from this device"
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <Dialog open={!!pendingRemove} onOpenChange={(open) => { if (!open) setPendingRemove(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove this comic?</DialogTitle>
            <DialogDescription>
              <strong>{pendingRemove?.title}</strong> and your place in it will be removed from
              the library. The file itself is not touched.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-2">
            <Button variant="soft" onClick={() => setPendingRemove(null)}>
              Cancel
            </Button>
            <Button variant="destructive" className="rounded-xl" onClick={() => void handleConfirmRemove()}>
              Remove
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Add Comic: the New Document dialog's shape — an optional title, then
          the files. */}
      <Dialog open={showAdd} onOpenChange={(open) => { if (!adding) setShowAdd(open); }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <BookImage className="h-5 w-5" />
              Add Comic
            </DialogTitle>
            <DialogDescription>
              A volume as a .cbz or .zip, or a folder of its pages. Kazura remembers where
              the file is and reads it from there — nothing is copied or uploaded.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <label htmlFor="comic-title" className="text-sm font-medium">
                Title
              </label>
              <Input
                id="comic-title"
                placeholder="Taken from the file or folder name if left empty"
                className="border-ui-border-soft"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                disabled={adding}
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="soft" disabled={adding} onClick={() => void addFrom("files")}>
                {adding ? <Loader2 className="h-4 w-4 animate-spin" /> : <ImagePlus className="h-4 w-4" />}
                {adding ? "Adding…" : ".zip/.cbz file"}
              </Button>
              <Button variant="soft" disabled={adding} onClick={() => void addFrom("folder")}>
                <FolderOpen className="h-4 w-4" />
                Folder of images
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              Several .cbz files at once become one volume each. A moved or renamed file can be
              located again from the reader, and your place is kept.
            </p>
            {addError && <p className="text-sm text-muted-foreground">{addError}</p>}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
