/* The Comics library's files, read where they are.
 *
 * A comic is a file the user already has — a .cbz on their disk, a folder of
 * pages on their phone. The library points at it rather than keeping a copy:
 * the app (desktop companion or Android) shows its own file picker, remembers
 * the file under an opaque **token**, and reads byte ranges of it when the page
 * asks. The page never sees a path, and can only read files the user picked in
 * the app's own picker — the same rule the desktop's aligner keeps ("the OS
 * picker is the only thing that mints a path"), and the reason this is a bridge
 * and not an <input type=file>: a File from an input dies with the page, so a
 * library built on one could not resume anything.
 *
 * The messages, the same on both hosts:
 *
 *   comic-pick   {mode: "files" | "folder"} -> {files: [{token, name, size}]}
 *                (an empty list is a cancelled picker)
 *   comic-read   {token, start, end}       -> {body: base64}
 *   comic-stat   {token}                   -> {exists, size}
 *   comic-forget {token}                   (no answer; the app drops it)
 *
 * all answered by `comic-result` carrying the request's `id`. Hosts:
 * `desktop/src/main/comic-files.js` (dialog + a token file in userData) and
 * `Android/.../ComicFiles.kt` (Storage Access Framework, persisted read
 * grants). The constants are declared in `desktop/src/shared/messages.js` and
 * `@/lib/desktop-companion`, and in `AppBridge.kt` and `@/lib/android-app`.
 */

import type { ByteSource } from "@/lib/comic-archive";
import { androidBridgeAvailable, androidComicRequest } from "@/lib/android-app";
import {
  PAGE_COMIC_FORGET,
  PAGE_COMIC_PICK,
  PAGE_COMIC_READ,
  PAGE_COMIC_STAT,
  desktopComicRequest,
  isDesktopCompanion,
} from "@/lib/desktop-companion";

export type HostFile = {
  token: string;
  /** For a file picked inside a folder, "Folder/sub/page.png". */
  name: string;
  size: number;
};

/* Bigger reads are split, so one bridge message stays a few MB of base64. */
const MAX_READ = 4 * 1024 * 1024;
/* The picker waits on the user; everything else on the disk. */
const PICK_TIMEOUT = 30 * 60 * 1000;
const IO_TIMEOUT = 60 * 1000;

function request(type: string, payload: Record<string, unknown>, timeoutMs: number) {
  if (androidBridgeAvailable()) return androidComicRequest(type, payload, timeoutMs);
  if (isDesktopCompanion()) return desktopComicRequest(type, payload, timeoutMs);
  return Promise.reject(new Error("no-relay"));
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Show the app's picker. An empty list means the user cancelled. */
export async function pickComicFiles(mode: "files" | "folder"): Promise<HostFile[]> {
  const result = await request(PAGE_COMIC_PICK, { mode }, PICK_TIMEOUT);
  const files = Array.isArray(result.files) ? result.files : [];
  return files
    .filter((f: any) => typeof f?.token === "string" && typeof f?.name === "string")
    .map((f: any) => ({ token: f.token, name: f.name, size: Number(f.size) || 0 }));
}

export async function readHostFile(token: string, start: number, end: number): Promise<Uint8Array<ArrayBuffer>> {
  if (end <= start) return new Uint8Array(0);
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let at = start; at < end; at += MAX_READ) {
    const result = await request(PAGE_COMIC_READ, { token, start: at, end: Math.min(end, at + MAX_READ) }, IO_TIMEOUT);
    parts.push(fromBase64(String(result.body || "")));
  }
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Whether the file is still where it was picked from, and its size now. */
export async function statHostFile(token: string): Promise<{ exists: boolean; size: number }> {
  try {
    const result = await request(PAGE_COMIC_STAT, { token }, IO_TIMEOUT);
    return { exists: result.exists === true, size: Number(result.size) || 0 };
  } catch {
    return { exists: false, size: 0 };
  }
}

/** Tell the app it may drop the token (and, on Android, its read grant). */
export function forgetHostFile(token: string): void {
  void request(PAGE_COMIC_FORGET, { token }, IO_TIMEOUT).catch(() => {});
}

/** An archive the app is pointing at, as `comic-archive`'s random access. */
export function hostByteSource(file: HostFile): ByteSource {
  return { size: file.size, read: (start, end) => readHostFile(file.token, start, end) };
}

/** A whole page image the app is pointing at. */
export async function readHostBlob(file: HostFile, type: string): Promise<Blob> {
  return new Blob([await readHostFile(file.token, 0, file.size)], { type });
}
