/* Comic archives (.cbz / .zip) for the Comics page: the page images inside,
 * in reading order, each read only when it is shown.
 *
 * A CBZ is an ordinary ZIP of page images. Fushi imports them (and .zip after
 * checking the archive really holds pages — a .zip is also how Yomitan
 * dictionaries travel); so does this, with no dependency:
 *
 *   - **Only the central directory is read up front.** It is at the end of the
 *     file and lists every entry with its size and offset, so opening a 300 MB
 *     volume reads a few kilobytes, not 300 MB.
 *   - **A page is fetched when it is shown.** A stored entry — the usual case,
 *     because JPEG and PNG do not compress further — is a zero-copy
 *     `Blob.slice` of the file the user picked. A deflated one goes through the
 *     browser's own `DecompressionStream("deflate-raw")`.
 *   - **ZIP64 is read**, because archivers write it for large volumes and some
 *     write it always.
 *
 * Not supported, and reported rather than skipped silently: encrypted entries,
 * and compression other than stored and deflate (bzip2, LZMA). CBR and CB7 are
 * RAR and 7z, which no browser can open without a WebAssembly extractor.
 *
 * Browser APIs only (Blob, DecompressionStream, TextDecoder), all of which Node
 * also has, so `comic-archive.test.ts` runs it under `node --test`.
 */

/* Random access to an archive's bytes. A `Blob` is one (`blobSource`); the
 * other is a file the desktop or Android app is pointing at, which the page
 * reads a range at a time over the app's bridge (`@/lib/comic-files`) — so a
 * volume can be read where it lies on disk, never copied in. */
export type ByteSource = {
  size: number;
  read(start: number, end: number): Promise<Uint8Array<ArrayBuffer>>;
};

export function blobSource(blob: Blob): ByteSource {
  return {
    size: blob.size,
    read: async (start, end) => new Uint8Array(await blob.slice(start, end).arrayBuffer()),
  };
}

export type PageSource = {
  /** Path inside the archive, or the file's own name. Sorting key. */
  name: string;
  blob(): Promise<Blob>;
};

export type ComicArchiveErrorCode = "not-zip" | "no-pages" | "encrypted" | "unsupported";

export class ComicArchiveError extends Error {
  /* Declared, not a parameter property: `node --test` strips types and
     cannot run that shorthand. */
  code: ComicArchiveErrorCode;

  constructor(code: ComicArchiveErrorCode, message: string) {
    super(message);
    this.name = "ComicArchiveError";
    this.code = code;
  }
}

const IMAGE_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  avif: "image/avif",
};

const ARCHIVE_EXTENSION = /\.(cbz|zip)$/i;
const ARCHIVE_TYPES = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/x-cbz",
  "application/vnd.comicbook+zip",
]);

export function isComicArchive(file: File): boolean {
  return ARCHIVE_EXTENSION.test(file.name) || ARCHIVE_TYPES.has(file.type);
}

export function imageTypeFor(name: string): string | null {
  const extension = name.toLowerCase().split(".").pop() || "";
  return IMAGE_TYPES[extension] ?? null;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Natural order — page2 before page10 — which is how volumes are numbered. */
export function comparePageNames(a: string, b: string): number {
  return collator.compare(a, b);
}

/* ------------------------------------------------------------------ *
 * ZIP structures
 * ------------------------------------------------------------------ */

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_COMMENT = 0xffff;

async function bytesOf(source: ByteSource, start: number, end: number): Promise<DataView> {
  const bytes = await source.read(start, Math.min(end, source.size));
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function u64(view: DataView, at: number): number {
  /* Exact up to 2^53, which is 9 PB of archive. */
  return view.getUint32(at, true) + view.getUint32(at + 4, true) * 0x100000000;
}

type Entry = {
  name: string;
  method: number;
  encrypted: boolean;
  compressedSize: number;
  localOffset: number;
};

async function readDirectory(file: ByteSource): Promise<Entry[]> {
  /* The end-of-central-directory record is the last 22 bytes, unless a comment
     follows it; scan back over the longest comment a ZIP allows. */
  const tailStart = Math.max(0, file.size - (22 + MAX_COMMENT));
  const tail = await bytesOf(file, tailStart, file.size);
  let eocd = -1;
  for (let at = tail.byteLength - 22; at >= 0; at--) {
    if (tail.getUint32(at, true) === EOCD) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new ComicArchiveError("not-zip", "That file is not a ZIP archive.");

  let count = tail.getUint16(eocd + 10, true);
  let size = tail.getUint32(eocd + 12, true);
  let offset = tail.getUint32(eocd + 16, true);

  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    const locatorAt = eocd - 20;
    if (locatorAt >= 0 && tail.getUint32(locatorAt, true) === ZIP64_LOCATOR) {
      const recordOffset = u64(tail, locatorAt + 8);
      const record = await bytesOf(file, recordOffset, recordOffset + 56);
      if (record.getUint32(0, true) !== ZIP64_EOCD) {
        throw new ComicArchiveError("not-zip", "That archive's ZIP64 directory is damaged.");
      }
      count = u64(record, 32);
      size = u64(record, 40);
      offset = u64(record, 48);
    }
  }

  const directory = await bytesOf(file, offset, offset + size);
  const decoder = new TextDecoder("utf-8");
  const entries: Entry[] = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > directory.byteLength || directory.getUint32(at, true) !== CENTRAL) {
      throw new ComicArchiveError("not-zip", "That archive's directory is damaged.");
    }
    const flags = directory.getUint16(at + 8, true);
    const method = directory.getUint16(at + 10, true);
    let compressedSize = directory.getUint32(at + 20, true);
    let uncompressedSize = directory.getUint32(at + 24, true);
    const nameLength = directory.getUint16(at + 28, true);
    const extraLength = directory.getUint16(at + 30, true);
    const commentLength = directory.getUint16(at + 32, true);
    let localOffset = directory.getUint32(at + 42, true);
    const nameStart = directory.byteOffset + at + 46;
    /* Names are UTF-8 when bit 11 says so and CP437 otherwise; read as UTF-8
       either way — they only sort pages, and ASCII is the same in both. */
    const name = decoder.decode(new Uint8Array(directory.buffer, nameStart, nameLength));

    /* ZIP64 extra field: the 0xFFFFFFFF fields, in this order, present only
       where the fixed field overflowed. */
    let extra = at + 46 + nameLength;
    const extraEnd = extra + extraLength;
    while (extra + 4 <= extraEnd) {
      const id = directory.getUint16(extra, true);
      const length = directory.getUint16(extra + 2, true);
      if (id === 0x0001) {
        let field = extra + 4;
        if (uncompressedSize === 0xffffffff) {
          uncompressedSize = u64(directory, field);
          field += 8;
        }
        if (compressedSize === 0xffffffff) {
          compressedSize = u64(directory, field);
          field += 8;
        }
        if (localOffset === 0xffffffff) localOffset = u64(directory, field);
      }
      extra += 4 + length;
    }

    entries.push({ name, method, encrypted: (flags & 1) === 1, compressedSize, localOffset });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function isPageEntry(name: string): boolean {
  if (name.endsWith("/")) return false;
  const parts = name.split("/");
  /* macOS's resource forks and hidden files are not pages. */
  if (parts.some((part) => part === "__MACOSX" || part.startsWith("."))) return false;
  return imageTypeFor(name) !== null;
}

async function inflate(data: Blob, type: string): Promise<Blob> {
  const stream = data.stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const bytes = await new Response(stream).arrayBuffer();
  return new Blob([bytes], { type });
}

/**
 * The page images in a .cbz / .zip, in natural order by path.
 *
 * Throws `ComicArchiveError` when the file is not a ZIP, holds no images (a
 * dictionary .zip, say), or every image in it is encrypted or compressed with
 * something other than deflate.
 */
export async function openComicArchive(input: Blob | ByteSource): Promise<PageSource[]> {
  /* A Blob keeps its zero-copy slice for stored pages; any other source reads
     the page's bytes when the page is wanted. */
  const blob = input instanceof Blob ? input : null;
  const file = blob ? blobSource(blob) : (input as ByteSource);
  const entries = (await readDirectory(file)).filter((entry) => isPageEntry(entry.name));
  if (!entries.length) {
    throw new ComicArchiveError("no-pages", "That archive has no page images in it.");
  }
  const readable = entries.filter((entry) => !entry.encrypted && (entry.method === 0 || entry.method === 8));
  if (!readable.length) {
    throw entries.some((entry) => entry.encrypted)
      ? new ComicArchiveError("encrypted", "That archive is password-protected.")
      : new ComicArchiveError("unsupported", "That archive uses a compression this page cannot open.");
  }
  readable.sort((a, b) => comparePageNames(a.name, b.name));

  return readable.map((entry) => {
    const type = imageTypeFor(entry.name) || "application/octet-stream";
    let cached: Promise<Blob> | null = null;
    return {
      name: entry.name,
      blob() {
        if (!cached) {
          cached = (async () => {
            /* The local header's name and extra lengths can differ from the
               central directory's, so the data's start is read from it. */
            const header = await bytesOf(file, entry.localOffset, entry.localOffset + 30);
            if (header.getUint32(0, true) !== LOCAL) {
              throw new ComicArchiveError("not-zip", "That archive is damaged.");
            }
            const start = entry.localOffset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
            const data = blob
              ? blob.slice(start, start + entry.compressedSize, type)
              : new Blob([await file.read(start, start + entry.compressedSize)], { type });
            return entry.method === 0 ? data : inflate(data, type);
          })();
          /* A failed read may be retried rather than remembered. */
          cached.catch(() => {
            cached = null;
          });
        }
        return cached;
      },
    };
  });
}
