/* The OCR Reader: a site in a browse pane, a box dragged round its text, and
 * the words in the Quick Reader underneath.
 *
 * Some text is pixels. A webtoon is a strip on somebody's website, a scanned
 * page is a picture, a game is a game — there is no file to add to the Comics
 * library and nothing to select with a cursor. So the app opens the site in a
 * pane of its own, above the reader, and this is the wire between them:
 *
 *   1. The host injects a region selector into the browse pane (one script,
 *      both platforms — `desktop/src/shared/ocr-select.js`). Every gesture
 *      there is the SITE'S — a click, a drag and a scroll alike — so a menu, a
 *      login, the next-episode button and a strip that has to be scrolled all
 *      work with no mode to toggle. A box is drawn only after the chrome row's
 *      camera button has armed one, which is one-shot.
 *   2. The host grabs the browse pane, crops it to that box and posts the crop
 *      here — OCR_READER_REGION.
 *   3. This side recognises it (Lens, or the host's own engine — see
 *      `comic-ocr.ts`) and hands the text to the reader pane, which is the
 *      Quick Reader or the Dictionary. `@/pages/ocr-reader` is the surface.
 *
 * The crop goes from the device to the chosen OCR engine and nowhere else —
 * never through kazura.io, the same promise the desktop's screen captures
 * and the Comics page's pages keep. Nothing here writes to the database and
 * nothing reaches the model; what the reader pane then does with the text is
 * the Quick Reader's own ladder of costs, unchanged.
 *
 * WHAT THIS REPLACED, so it is not re-derived: the first version of this
 * surface swallowed every single tap on the browse pane and answered it with a
 * word pop-up, which meant hashing each screenful, caching its parse under
 * that hash and reading the screen speculatively when scrolling stopped. All
 * of that is gone. A region is asked for by hand and read once, and
 * `readComicPage` already keeps its answer in IndexedDB under the image's own
 * digest — so re-reading the same crop is free without any of it.
 *
 * THIS FILE IS HOST-NEUTRAL. The two bridges are `@/lib/desktop-companion` and
 * `@/lib/android-app`, and the message names are declared in their twins —
 * `desktop/src/shared/messages.js` and `AppBridge.kt`. Change each pair
 * together.
 */

import {
  desktopOcrNavigate,
  isDesktopCompanion,
  setDesktopOcrReaderMode,
  setDesktopOcrSelect,
  setDesktopOcrSplit,
  subscribeDesktopOcrRegion,
  subscribeDesktopOcrState,
  type OcrReaderRegion,
  type OcrReaderState,
  type OcrSplitPayload,
} from "@/lib/desktop-companion";
import { androidBridgeAvailable, androidPost, subscribeAndroidMessage } from "@/lib/android-app";

export type { OcrReaderRegion, OcrReaderState, OcrSplitPayload } from "@/lib/desktop-companion";

const ANDROID_MODE = "ocr-reader-mode";
const ANDROID_SPLIT = "ocr-reader-split";
const ANDROID_NAV = "ocr-reader-nav";
const ANDROID_SELECT = "ocr-reader-select";
const ANDROID_REGION = "ocr-reader-region";
const ANDROID_STATE = "ocr-reader-state";

/** Whether this build can open a browse pane at all — the two apps only, for
 *  the same reason `comicOcrAvailable()` gates the Comics page. */
export function ocrReaderAvailable(): boolean {
  return androidBridgeAvailable() || isDesktopCompanion();
}

function pickRegion(data: Record<string, any>): OcrReaderRegion | null {
  if (typeof data.image !== "string" || !data.image) return null;
  return { image: data.image, mime: typeof data.mime === "string" ? data.mime : "image/jpeg" };
}

function pickState(data: Record<string, any>): OcrReaderState | null {
  return {
    url: typeof data.url === "string" ? data.url : "",
    canGoBack: data.canGoBack === true,
    canGoForward: data.canGoForward === true,
    loading: data.loading === true,
    fraction: Number.isFinite(Number(data.fraction)) ? Number(data.fraction) : 0,
    selecting: data.selecting === true,
  };
}

/** A crop to recognise. @returns an unsubscribe function */
export function subscribeOcrRegion(handler: (region: OcrReaderRegion) => void): () => void {
  if (androidBridgeAvailable()) return subscribeAndroidMessage(ANDROID_REGION, pickRegion, handler);
  if (isDesktopCompanion()) return subscribeDesktopOcrRegion(handler);
  return () => {};
}

/** Everything the chrome row draws. @returns an unsubscribe function */
export function subscribeOcrState(handler: (state: OcrReaderState) => void): () => void {
  if (androidBridgeAvailable()) return subscribeAndroidMessage(ANDROID_STATE, pickState, handler);
  if (isDesktopCompanion()) return subscribeDesktopOcrState(handler);
  return () => {};
}

/** Open or close the host's browse pane, above this one. */
export function setOcrReaderMode(on: boolean): void {
  if (androidBridgeAvailable()) androidPost(ANDROID_MODE, { on });
  else if (isDesktopCompanion()) setDesktopOcrReaderMode(on);
}

/**
 * Move the divider.
 *
 * `{ fraction }` is absolute — the reader pane's share of the window, which is
 * what the chevron sends. `{ fy }` is one event of a DRAG: the pointer as a
 * fraction of THIS page's own viewport, because only the host can resolve that
 * against its own measured view height, and it does so from two measured
 * numbers rather than a device ratio.
 *
 * The drag is absolute: every event says where the divider belongs NOW, not
 * how far the pointer moved. That is what keeps it steady while the pane
 * resizes under the pointer — each event is measured against the viewport as
 * it is at that moment, so nothing accumulates and a dropped event costs
 * nothing. `fy` may be negative or over 1, which is the pointer having left
 * this pane; the host clamps, and that is deliberately the only clamp.
 *
 * `{ dragging }` says the gesture is live, so the host can ask the pane above
 * to report the part of it that crosses its own rectangle — the divider is
 * this pane's top edge, so a drag upwards walks the pointer off it.
 *
 * Either way the host answers with the fraction it actually applied — the
 * clamp is its own, since the reader pane may not shrink past its chrome row.
 *
 * `{ overlay }` leaves the divider where it is and stretches THIS view over the
 * browse pane as well, transparent there, for as long as a word pop-up is
 * open — the one thing on this page that needs more room than the pane has.
 * The divider, the chrome row and the passage do not move: the page pads the
 * stretched area with a see-through spacer (`@/pages/ocr-reader`). A host that
 * does not know the field ignores it, and the pop-up stays inside the pane.
 */
export function setOcrSplit(payload: OcrSplitPayload): void {
  if (androidBridgeAvailable()) androidPost(ANDROID_SPLIT, payload as unknown as Record<string, unknown>);
  else if (isDesktopCompanion()) setDesktopOcrSplit(payload);
}

/** The chrome row's back button and address bar. */
export function ocrNavigate(action: "back" | "forward" | "reload" | "go", url?: string): void {
  if (androidBridgeAvailable()) {
    androidPost(ANDROID_NAV, url === undefined ? { action } : { action, url });
  } else if (isDesktopCompanion()) {
    desktopOcrNavigate(action, url);
  }
}

/** Arm (or cancel) a region drag in the browse pane. This is the only way a
 *  crop is ever taken — unarmed, the pane is an ordinary browser. One-shot:
 *  the host disarms itself the moment a box has been drawn. */
export function setOcrSelect(on: boolean): void {
  if (androidBridgeAvailable()) androidPost(ANDROID_SELECT, { on });
  else if (isDesktopCompanion()) setDesktopOcrSelect(on);
}

/* ------------------------------------------------------------------ *
 * The crop, as text
 * ------------------------------------------------------------------ */

/** A crop's base64 JPEG as a Blob, for `readComicPage`. */
export function blobFromRegion(region: OcrReaderRegion): Blob {
  const binary = atob(region.image || "");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: region.mime });
}

/* The class `@/pages/ocr-reader` keeps on <html> while it is mounted. Read by
   the stylesheet to leave the document's own background transparent so the
   overlay above shows the browse pane through. */
export const OCR_READER_ROOT_CLASS = "ocr-reader";
