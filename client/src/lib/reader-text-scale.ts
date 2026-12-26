// Reader text size (50%-200%) is applied as a CSS custom property on the
// document root rather than piped through props. The word pop-up (WordSegment)
// is portalled to <body> on open, which escapes any ancestor's local scope but
// not :root, so this is the one place that reliably reaches both the in-page
// reader text and the pop-up at once.
//
// It is stored PER DEVICE, in localStorage, and not in `user_preferences` —
// text size is a function of the screen it is read on, so syncing a phone's
// 200% onto a 27" monitor is a misfeature rather than a feature. It is also
// not per-language, for the same reason: the screen does not change when the
// language does. Reasoning in the traps section of docs/project-overview.md.
export const READER_TEXT_SCALE_CSS_VAR = "--reader-text-scale";
export const READER_TEXT_SIZE_STORAGE_KEY = "kazura-reader-text-size";

export const DEFAULT_READER_TEXT_SIZE = 100;
export const MIN_READER_TEXT_SIZE = 50;
export const MAX_READER_TEXT_SIZE = 200;

export function clampReaderTextSize(percent: number): number {
  if (!Number.isFinite(percent)) return DEFAULT_READER_TEXT_SIZE;
  return Math.min(MAX_READER_TEXT_SIZE, Math.max(MIN_READER_TEXT_SIZE, Math.round(percent)));
}

// A browser with storage blocked (private mode, a locked-down profile) throws
// on access rather than answering null, and a size the user cannot read is a
// worse failure than a size that does not persist — so both sides swallow.
export function loadReaderTextSize(): number {
  try {
    const stored = localStorage.getItem(READER_TEXT_SIZE_STORAGE_KEY);
    if (stored === null) return DEFAULT_READER_TEXT_SIZE;
    return clampReaderTextSize(Number(stored));
  } catch {
    return DEFAULT_READER_TEXT_SIZE;
  }
}

export function saveReaderTextSize(percent: number) {
  try {
    localStorage.setItem(READER_TEXT_SIZE_STORAGE_KEY, String(clampReaderTextSize(percent)));
  } catch {
    /* no-op: the scale is already applied, it just will not outlive the tab */
  }
}

export function applyReaderTextScale(percent: number) {
  const clamped = clampReaderTextSize(percent);
  document.documentElement.style.setProperty(READER_TEXT_SCALE_CSS_VAR, String(clamped / 100));
}
