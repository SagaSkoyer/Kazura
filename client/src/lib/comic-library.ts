/* The Comics library: the volumes a user has pointed the app at, and where
 * they stopped reading each one.
 *
 * The Read library lives on the server, because a document is text the server
 * parses. A comic is not: it is a file on the user's device that never leaves
 * it (Lens is reached from the app, `@/lib/comic-ocr`), and Comics only runs
 * inside the desktop companion and the Android app. So the library is
 * client-side, per device, and costs the server nothing:
 *
 *   - **A volume is a reference to the user's own file, not a copy.** The app
 *     picks the file in its own picker and remembers it under an opaque token
 *     (`@/lib/comic-files`); the library stores the token, the name and the
 *     size, and reads the file where it lies each time it is opened. A .cbz is
 *     read a range at a time — its directory, then each page as it is shown.
 *   - **A moved or deleted file is reported, not lost.** Opening checks the
 *     file is still there (`comic-stat`); if not, the reader offers to locate
 *     it again, keeping the place.
 *   - **The position is the page index**, saved on every turn, with when it
 *     was last read. "Continue" opens at that page.
 *   - **The cover is the one thing kept**: page 1 as a 240px JPEG, so the list
 *     paints without opening a file per row.
 *
 * Removing a volume forgets its tokens (on Android that releases the read
 * grant) and its cover; the file itself is never touched. The OCR cache
 * (`kazura-comic-ocr`, keyed by image hash) is left alone — it is small,
 * and the same pages added again read for free.
 */

import { comparePageNames, imageTypeFor, openComicArchive, type PageSource } from "@/lib/comic-archive";
import {
  forgetHostFile,
  hostByteSource,
  readHostBlob,
  statHostFile,
  type HostFile,
} from "@/lib/comic-files";

export type ComicVolume = {
  id: string;
  title: string;
  /** "archive": one .cbz/.zip. "images": one file per page, in reading order. */
  kind: "archive" | "images";
  /** The archive, for kind "archive". */
  file?: HostFile;
  /** The pages, for kind "images". */
  pages?: HostFile[];
  pageCount: number;
  /** 0-based page the reader last showed. */
  lastPage: number;
  addedAt: number;
  /** null until the volume has been opened once ("New!"). */
  lastReadAt: number | null;
  sizeBytes: number;
};

export class MissingFileError extends Error {
  constructor() {
    super("This comic's file was moved, renamed or deleted.");
    this.name = "MissingFileError";
  }
}

const DB_NAME = "kazura-comic-library";
/* Version 2 dropped the copied-in bytes of version 1 (a store named "blobs"):
   volumes are references now, and a v1 volume has nothing to refer to. */
const DB_VERSION = 2;
const VOLUMES = "volumes";
const COVERS = "covers";

let dbPromise: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = (event) => {
        const database = request.result;
        if (event.oldVersion < 2 && database.objectStoreNames.contains("blobs")) {
          database.deleteObjectStore("blobs");
          if (database.objectStoreNames.contains(VOLUMES)) database.deleteObjectStore(VOLUMES);
          if (database.objectStoreNames.contains(COVERS)) database.deleteObjectStore(COVERS);
        }
        if (!database.objectStoreNames.contains(VOLUMES)) database.createObjectStore(VOLUMES, { keyPath: "id" });
        if (!database.objectStoreNames.contains(COVERS)) database.createObjectStore(COVERS);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        dbPromise = null;
        reject(request.error);
      };
    });
  }
  return dbPromise;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("The library could not be saved."));
  });
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Every volume, most recently read (or added) first. */
export async function listVolumes(): Promise<ComicVolume[]> {
  const database = await db();
  const volumes = await request(database.transaction(VOLUMES).objectStore(VOLUMES).getAll() as IDBRequest<ComicVolume[]>);
  return volumes.sort((a, b) => (b.lastReadAt ?? b.addedAt) - (a.lastReadAt ?? a.addedAt));
}

export async function getVolume(id: string): Promise<ComicVolume | null> {
  const database = await db();
  return (await request(database.transaction(VOLUMES).objectStore(VOLUMES).get(id))) ?? null;
}

export async function getCover(id: string): Promise<Blob | null> {
  const database = await db();
  return (await request(database.transaction(COVERS).objectStore(COVERS).get(id))) ?? null;
}

function filesOf(volume: ComicVolume): HostFile[] {
  return volume.kind === "archive" ? (volume.file ? [volume.file] : []) : volume.pages || [];
}

/** Whether the volume's file (for loose pages, the first page) is still there. */
export async function volumeFileExists(volume: ComicVolume): Promise<boolean> {
  const first = filesOf(volume)[0];
  if (!first) return false;
  return (await statHostFile(first.token)).exists;
}

function pageSourceFor(file: HostFile): PageSource {
  let cached: Promise<Blob> | null = null;
  return {
    name: file.name,
    blob() {
      if (!cached) {
        cached = readHostBlob(file, imageTypeFor(file.name) || "application/octet-stream");
        cached.catch(() => {
          cached = null;
        });
      }
      return cached;
    },
  };
}

/** The pages of a volume, each read from the user's file when it is wanted.
 *  Throws `MissingFileError` when the file is no longer where it was. */
export async function openVolume(volume: ComicVolume): Promise<PageSource[]> {
  const files = filesOf(volume);
  if (!files.length) throw new MissingFileError();
  const stat = await statHostFile(files[0].token);
  if (!stat.exists) throw new MissingFileError();
  if (volume.kind === "archive") {
    /* The size the file has now: a volume replaced by a newer copy of itself
       still opens, and its directory decides the page count. */
    return openComicArchive(hostByteSource({ ...files[0], size: stat.size || files[0].size }));
  }
  return files.map(pageSourceFor);
}

/* The cover: page 1, 240px wide, as a small JPEG — so the library paints
   without opening a single file. */
async function makeCover(page: Blob): Promise<Blob | null> {
  try {
    const bitmap = await createImageBitmap(page);
    const width = 240;
    const height = Math.max(1, Math.round((bitmap.height / bitmap.width) * width));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.fillStyle = "#FFFFFF";
    context.fillRect(0, 0, width, height);
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
  } catch {
    return null;
  }
}

function newId(): string {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function baseName(name: string): string {
  return name.split("/").pop() || name;
}

function titleFromName(name: string): string {
  return baseName(name).replace(/\.(cbz|zip)$/i, "").replace(/[_]+/g, " ").trim() || "Untitled";
}

export function isArchiveName(name: string): boolean {
  return /\.(cbz|zip)$/i.test(name);
}

export function isImageName(name: string): boolean {
  return imageTypeFor(name) !== null;
}

/* Loose pages in reading order, and the title a set of them has: the folder's
   name when they came from one, the file's when there is only one, else
   "Untitled comic". */
function orderPages(files: HostFile[]): { pages: HostFile[]; title: string } {
  const pages = files.filter((file) => isImageName(file.name)).sort((a, b) => comparePageNames(a.name, b.name));
  const folder = pages[0]?.name.includes("/") ? pages[0].name.split("/")[0] : "";
  const title = folder || (pages.length === 1 ? titleFromName(pages[0].name.replace(/\.[^.]+$/, "")) : "Untitled comic");
  return { pages, title };
}

async function store(volume: ComicVolume, cover: Blob | null): Promise<void> {
  const database = await db();
  const tx = database.transaction([VOLUMES, COVERS], "readwrite");
  if (cover) tx.objectStore(COVERS).put(cover, volume.id);
  tx.objectStore(VOLUMES).put(volume);
  await done(tx);
}

/** Add one .cbz / .zip the app picked. Throws `ComicArchiveError` for a zip
 *  with no pages. */
export async function addArchive(file: HostFile, title?: string): Promise<ComicVolume> {
  const pages = await openComicArchive(hostByteSource(file));
  const cover = await makeCover(await pages[0].blob());
  const volume: ComicVolume = {
    id: newId(),
    title: title?.trim() || titleFromName(file.name),
    kind: "archive",
    file,
    pageCount: pages.length,
    lastPage: 0,
    addedAt: Date.now(),
    lastReadAt: null,
    sizeBytes: file.size,
  };
  await store(volume, cover);
  return volume;
}

/** Add a set of page images the app picked as one volume, in natural order. */
export async function addImages(files: HostFile[], title?: string): Promise<ComicVolume> {
  const { pages, title: derived } = orderPages(files);
  if (!pages.length) throw new Error("Pick page images, or a volume as a .cbz or .zip.");
  const cover = await makeCover(await pageSourceFor(pages[0]).blob());
  const volume: ComicVolume = {
    id: newId(),
    title: title?.trim() || derived,
    kind: "images",
    pages,
    pageCount: pages.length,
    lastPage: 0,
    addedAt: Date.now(),
    lastReadAt: null,
    sizeBytes: pages.reduce((sum, page) => sum + page.size, 0),
  };
  await store(volume, cover);
  return volume;
}

/** Point a volume at its file again after it moved, keeping its place.
 *  `files` is what the app's picker returned. */
export async function relinkVolume(id: string, files: HostFile[]): Promise<ComicVolume> {
  const volume = await getVolume(id);
  if (!volume) throw new Error("This volume is not in the library on this device.");
  let next: ComicVolume;
  if (volume.kind === "archive") {
    const archive = files.find((file) => isArchiveName(file.name)) || files[0];
    if (!archive) throw new Error("Pick the volume's .cbz or .zip.");
    const pages = await openComicArchive(hostByteSource(archive));
    next = { ...volume, file: archive, pageCount: pages.length, sizeBytes: archive.size };
  } else {
    const { pages } = orderPages(files);
    if (!pages.length) throw new Error("Pick the volume's page images, or their folder.");
    next = {
      ...volume,
      pages,
      pageCount: pages.length,
      sizeBytes: pages.reduce((sum, page) => sum + page.size, 0),
    };
  }
  next.lastPage = Math.min(next.lastPage, Math.max(0, next.pageCount - 1));
  for (const old of filesOf(volume)) forgetHostFile(old.token);
  await store(next, null);
  return next;
}

/** Where the reader is, saved on every page turn. */
export async function saveProgress(id: string, page: number): Promise<void> {
  const database = await db();
  const tx = database.transaction(VOLUMES, "readwrite");
  const objects = tx.objectStore(VOLUMES);
  const volume = (await request(objects.get(id))) as ComicVolume | undefined;
  if (!volume) return;
  objects.put({ ...volume, lastPage: Math.max(0, Math.min(page, volume.pageCount - 1)), lastReadAt: Date.now() });
  await done(tx);
}

/** Take a volume out of the library. The file itself is not touched. */
export async function removeVolume(id: string): Promise<void> {
  const volume = await getVolume(id);
  const database = await db();
  const tx = database.transaction([VOLUMES, COVERS], "readwrite");
  tx.objectStore(VOLUMES).delete(id);
  tx.objectStore(COVERS).delete(id);
  await done(tx);
  if (volume) for (const file of filesOf(volume)) forgetHostFile(file.token);
}

/** How far through a volume the reader is, in percent. */
export function progressOf(volume: ComicVolume): number {
  if (!volume.pageCount) return 0;
  return Math.round(((volume.lastPage + 1) / volume.pageCount) * 100);
}
