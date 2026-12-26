/* Reading a comic page: prepare the image, have the app send it to Google
 * Lens, parse what comes back, and remember the answer.
 *
 * The parse is `comic-lens.ts` (a port of Fushi's manga OCR). This file is
 * the part that needs a browser and a host:
 *
 *   - **Only the two apps can read a page.** Lens's endpoint is Chromium's own,
 *     not a public API, so the request goes out from the user's machine through
 *     the app — the desktop companion (`desktopLensRequest`) or the Android app
 *     (`androidLensRequest`) — and never through kazura.io. On the plain
 *     website `comicOcrAvailable()` is false and the sidebar does not offer
 *     the page at all.
 *   - **There are two engines and the user picks one** (Settings, "Comics and
 *     OCR Reader"): Lens, and the host machine's own — Windows.Media.Ocr on the
 *     desktop, ML Kit on Android. Lens is markedly better on vertical Japanese
 *     and on text over art, which is what `desktop/src/main/ocr/index.js` says
 *     too; the local engines answer in tens of milliseconds instead of a round
 *     trip, which is what makes a region drawn in the OCR Reader land in the
 *     reader pane as the finger lifts. The trade is real in both directions, so it is a setting and
 *     not a default we picked.
 *
 *     A local engine recognises natively, so it cannot hand back bytes for the
 *     site to parse the way the Lens relay does. It hands back a NEUTRAL SHAPE
 *     instead — lines of cells, each cell a recognized string and its box — and
 *     `blocksFromCells` below assembles the text and the UTF-16 offsets from
 *     it here. That keeps the one thing that must not be duplicated, the Lens
 *     protobuf parse, in `comic-lens.ts` alone, and it keeps every offset in
 *     the one place that knows the text is NFKC.
 *   - **The image is cut to 1500px on its long side and sent as JPEG**, Fushi's
 *     and Chromium's choice. Lens answers in coordinates normalized to the
 *     image it saw, so the overlay maps onto the full-size page unchanged.
 *   - **A page is read once.** The parsed page is kept in IndexedDB under the
 *     SHA-256 of the image's own bytes, the language and the parser version —
 *     reopening a volume, or the same file under another name, costs nothing.
 *     A new parser version re-reads rather than trusting a shape it no longer
 *     produces.
 */

import {
  COMIC_PARSER_VERSION,
  LENS_LANGUAGE,
  LENS_MAX_IMAGE_DIMENSION,
  buildLensRequest,
  needsWordGap,
  normalizeLine,
  parseLensResponse,
  type ComicBlock,
  type ComicChar,
  type ComicPage,
} from "@/lib/comic-lens";
import { desktopLensRequest, desktopOcrRequest, isDesktopCompanion } from "@/lib/desktop-companion";
import { androidBridgeAvailable, androidLensRequest, androidOcrRequest } from "@/lib/android-app";

export type { ComicPage, ComicBlock, ComicChar } from "@/lib/comic-lens";

/** Whether this page is running inside an app that can reach Lens. */
export function comicOcrAvailable(): boolean {
  return isDesktopCompanion() || androidBridgeAvailable();
}

function lensRequest(base64: string): Promise<string> {
  if (androidBridgeAvailable()) return androidLensRequest(base64);
  if (isDesktopCompanion()) return desktopLensRequest(base64);
  return Promise.reject(new Error("no-relay"));
}

/* ------------------------------------------------------------------ *
 * Which engine
 * ------------------------------------------------------------------ */

export type ComicOcrEngine = "local" | "lens";

/* The user's choice, per device rather than per account: the engines available
 * are the host's, and the same account read on a phone and on a PC is reading
 * through two different local engines. Same storage as the reader's other
 * preferences (reading direction, fit width, tap zones). */
export const OCR_ENGINE_KEY = "kazura_comics_ocr_engine";

/** Lens unless the user chose otherwise — the better reader, and the one every
 *  existing page was cached under. */
export function readOcrEngine(): ComicOcrEngine {
  try {
    return localStorage.getItem(OCR_ENGINE_KEY) === "local" ? "local" : "lens";
  } catch {
    return "lens";
  }
}

export function writeOcrEngine(engine: ComicOcrEngine): void {
  try {
    localStorage.setItem(OCR_ENGINE_KEY, engine);
  } catch {
    /* a preference, not state */
  }
}

function localOcrRequest(base64: string, language: string): Promise<Record<string, any>> {
  if (androidBridgeAvailable()) return androidOcrRequest(base64, language);
  if (isDesktopCompanion()) return desktopOcrRequest(base64, language);
  return Promise.reject(new Error("no-relay"));
}

/** What a relay's error code means, for the page's status line. */
export function describeComicOcrError(error: unknown): string {
  const code = error instanceof Error ? error.message : String(error);
  if (code === "no-relay") return "This version of the app cannot read comics yet — update it.";
  if (code === "busy") return "Still reading other pages — try again in a moment.";
  if (code === "network" || code === "timeout") return "Could not reach Google Lens. Check the connection.";
  if (code === "http-429") return "Google Lens is rate-limiting — wait a minute and try again.";
  if (code.startsWith("http-")) return `Google Lens answered ${code.slice(5)}.`;
  if (code === "too-large") return "That page is too large to read.";
  if (code === "bad-image") return "That file could not be opened as an image.";
  /* The local engines: a missing language model is the one failure a user can
     actually do something about, so it says what to install rather than that
     something went wrong. */
  if (code === "no-language") return "This device has no local OCR for that language — switch to Google Lens in Settings.";
  if (code === "no-engine") return "This device has no local OCR engine — switch to Google Lens in Settings.";
  if (code === "ocr-failed") return "The local OCR engine could not read that.";
  return "This page could not be read.";
}

/* ------------------------------------------------------------------ *
 * Bytes
 * ------------------------------------------------------------------ */

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function sha256(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

type PreparedImage = { data: Uint8Array; width: number; height: number };

async function prepareImage(file: Blob): Promise<PreparedImage> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error("bad-image");
  }
  const longest = Math.max(bitmap.width, bitmap.height);
  const scale = longest > LENS_MAX_IMAGE_DIMENSION ? LENS_MAX_IMAGE_DIMENSION / longest : 1;
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("bad-image");
  /* JPEG has no alpha; a transparent PNG page would otherwise come out black. */
  context.fillStyle = "#FFFFFF";
  context.fillRect(0, 0, width, height);
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
  if (!blob) throw new Error("bad-image");
  return { data: new Uint8Array(await blob.arrayBuffer()), width, height };
}

/* ------------------------------------------------------------------ *
 * A local engine's answer, assembled into a page
 * ------------------------------------------------------------------ */

/* What a host hands back. One cell is one recognized run with a box — a single
 * character for the CJK models, which is what makes a tap land on a character.
 * Boxes are normalized to the image the host was given, exactly as Lens's are,
 * so everything downstream is unaware which engine produced them. */
type OcrCell = { t: string; x: number; y: number; w: number; h: number };
type OcrLine = { cells: OcrCell[] };
type OcrBlockIn = { lines: OcrLine[]; vertical?: boolean };

const WHITESPACE_ONLY = /^\s+$/;

function finiteBox(cell: any): OcrCell | null {
  const t = typeof cell?.t === "string" ? cell.t : null;
  if (t === null || !t) return null;
  const [x, y, w, h] = [cell.x, cell.y, cell.w, cell.h].map(Number);
  if (![x, y, w, h].every((n) => Number.isFinite(n)) || w <= 0 || h <= 0) return null;
  return { t, x, y, w, h };
}

/* Which way a line runs, when the host did not say. Taken from how the cells
 * advance rather than from the line box's aspect: a single tall column of one
 * character per cell has a narrow box either way, while two cells are enough to
 * show which axis the reading moves along. */
function looksVertical(lines: OcrLine[]): boolean {
  let dx = 0;
  let dy = 0;
  for (const line of lines) {
    const cells = line.cells;
    if (cells.length < 2) continue;
    const first = cells[0];
    const last = cells[cells.length - 1];
    dx += Math.abs(last.x + last.w / 2 - (first.x + first.w / 2));
    dy += Math.abs(last.y + last.h / 2 - (first.y + first.h / 2));
  }
  return dy > dx;
}

/**
 * Build the blocks of a page from a local engine's cells.
 *
 * The text is assembled FROM the cells rather than alongside them, so a UTF-16
 * offset can never disagree with a box: each cell is normalized on its own and
 * appended, and `start`/`end` are read off the string as it grows. A cell whose
 * NFKC form is longer than one character (㌔ → キロ) simply has a box covering
 * all of it, which is true, instead of putting the line's offsets out by one.
 *
 * `lang` is the Lens-style code, because the line rule is `normalizeLine`'s:
 * Japanese and Chinese join seamlessly, Korean and the Latin scripts keep the
 * spaces that are their word boundaries.
 */
export function blocksFromCells(blocks: OcrBlockIn[], lang: string): ComicBlock[] {
  const stripSpaces = lang === "ja" || lang === "zh";
  const out: ComicBlock[] = [];

  for (const incoming of blocks) {
    const lines: OcrLine[] = [];
    for (const line of incoming?.lines || []) {
      const cells = (line?.cells || []).map(finiteBox).filter((cell): cell is OcrCell => cell !== null);
      if (cells.length) lines.push({ cells });
    }
    if (!lines.length) continue;

    let text = "";
    const chars: ComicChar[] = [];
    let left = 1;
    let top = 1;
    let right = 0;
    let bottom = 0;

    for (let i = 0; i < lines.length; i++) {
      const cells = lines[i].cells;
      /* Between lines of one block: a space only where a Latin-script word
         would otherwise be glued to the next one. */
      if (i > 0 && needsWordGap(text, cells[0].t.normalize("NFKC"))) text += " ";
      for (const cell of cells) {
        const t = cell.t.normalize("NFKC");
        if (WHITESPACE_ONLY.test(t)) {
          /* Korean's spaces are its word boundaries and must survive; the two
             space-free scripts drop them, as `normalizeLine` does. Either way
             a space gets no box: nothing is drawn on it and nothing is tapped. */
          if (!stripSpaces && !text.endsWith(" ")) text += " ";
          continue;
        }
        const start = text.length;
        text += t;
        chars.push({ x: cell.x, y: cell.y, w: cell.w, h: cell.h, start, end: text.length });
        left = Math.min(left, cell.x);
        top = Math.min(top, cell.y);
        right = Math.max(right, cell.x + cell.w);
        bottom = Math.max(bottom, cell.y + cell.h);
      }
    }

    /* `normalizeLine` is applied to the assembled text only to trim and to
       collapse runs — the per-cell work above already did the rest — and the
       offsets must survive it, so a block whose length it changes keeps the
       text it was built with. */
    const tidied = normalizeLine(text, lang);
    const finalText = tidied.length === text.length ? tidied : text;
    if (!finalText.trim() || !chars.length) continue;

    out.push({
      text: finalText,
      vertical: typeof incoming.vertical === "boolean" ? incoming.vertical : looksVertical(lines),
      x: left,
      y: top,
      w: Math.max(0, right - left),
      h: Math.max(0, bottom - top),
      chars,
    });
  }

  return out;
}

async function recognizeLocally(prepared: PreparedImage, language: string, lang: string): Promise<ComicPage> {
  const answer = await localOcrRequest(toBase64(prepared.data), language);
  if (!Array.isArray(answer.blocks)) throw new Error("ocr-failed");
  return { blocks: blocksFromCells(answer.blocks as OcrBlockIn[], lang) };
}

/* ------------------------------------------------------------------ *
 * The page cache
 * ------------------------------------------------------------------ */

const DB_NAME = "kazura-comic-ocr";
const STORE = "pages";

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE);
        request.onsuccess = () => resolve(request.result);
        /* No cache is a slower page, never a broken one. */
        request.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbPromise;
}

async function cacheGet(key: string): Promise<ComicPage | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const request = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
      request.onsuccess = () => resolve((request.result as ComicPage | undefined) ?? null);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function cachePut(key: string, page: ComicPage): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    db.transaction(STORE, "readwrite").objectStore(STORE).put(page, key);
  } catch {
    /* Quota or a closed database: the page is still shown, just not kept. */
  }
}

/* ------------------------------------------------------------------ *
 * The one entry point
 * ------------------------------------------------------------------ */

/* Concurrent asks for one page share one read. */
const inFlight = new Map<string, Promise<ComicPage>>();

/**
 * Read one page image in `language` (Kazura's name, e.g. "Japanese").
 *
 * `engine` defaults to the user's setting. It is part of the cache key as well
 * as the parser version, because the two engines disagree about where the text
 * is — a page read by one is not an answer for the other, and switching engines
 * to see whether it reads better has to actually re-read.
 */
export async function readComicPage(
  file: Blob,
  language: string,
  engine: ComicOcrEngine = readOcrEngine(),
): Promise<ComicPage> {
  const lang = LENS_LANGUAGE[language] || "";
  const digest = await sha256(await file.arrayBuffer());
  const key = `${digest}:${lang}:${engine}:v${COMIC_PARSER_VERSION}`;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const work = (async () => {
    const cached = await cacheGet(key);
    if (cached) return cached;
    const prepared = await prepareImage(file);
    if (engine === "local") {
      const local = await recognizeLocally(prepared, language, lang);
      await cachePut(key, local);
      return local;
    }
    const request = buildLensRequest({
      image: prepared.data,
      width: prepared.width,
      height: prepared.height,
      language: lang,
    });
    const response = fromBase64(await lensRequest(toBase64(request)));
    const page = parseLensResponse(response, {
      language: lang,
      imageWidth: prepared.width,
      imageHeight: prepared.height,
    });
    await cachePut(key, page);
    return page;
  })();
  inFlight.set(key, work);
  try {
    return await work;
  } finally {
    inFlight.delete(key);
  }
}
