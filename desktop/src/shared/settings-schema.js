'use strict';

/* Defaults and validation for the companion's settings.
 *
 * Electron-free so `test/settings-schema.test.js` can cover it, and because one
 * of these fields can take the app down on launch: `globalShortcut.register`
 * throws on a malformed accelerator, and a settings file is a plain JSON file a
 * user can hand-edit. Everything read off disk goes through `normalizeSettings`
 * first, which keeps a bad value from ever reaching Electron — an unusable
 * hotkey falls back to the default rather than preventing the app from
 * starting.
 */

const DEFAULT_SETTINGS = Object.freeze({
  /* Where the embedded Quick Reader is loaded from. Overridable so a developer
   * can point the window at `npm run dev`'s Vite server. */
  siteUrl: 'https://kazura.io',

  /* Where the OCR Reader's browse view opens, and what its address bar
   * writes back. Unlike `siteUrl` this one IS writable from the page, and the
   * distinction is the point: `siteUrl` decides where the TRUSTED view points
   * — the one with the site bridge on it — while this only decides which
   * third-party page opens in a view that has no bridge at all and is treated
   * as hostile either way. Normalized by `asUrl` like any other, so a nonsense
   * value falls back to this default rather than loading. */
  browseUrl: 'https://www.webtoons.com/',

  /* Grab a region and read it. Alt+Shift is deliberately unusual: a game has
   * the keyboard, and Ctrl+Shift+<letter> collides with far more. */
  captureHotkey: 'Alt+Shift+Q',
  /* Grab a region and look its words up in the installed dictionaries — the
   * bar's Word Lookup. */
  lookupHotkey: 'Alt+Shift+W',
  /* Show/hide the floating window without reaching for the mouse. H for hide;
   * it was Alt+Shift+W until Word Lookup took that. */
  toggleWindowHotkey: 'Alt+Shift+H',

  /* The whole point of the window — it has to sit over the game. */
  alwaysOnTop: true,
  /* Take the floating window off screen for the length of the grab, so it is
   * not in its own screenshot. */
  hideWindowDuringCapture: true,
  /* Parse as soon as the text lands, rather than waiting for a press. */
  autoParse: true,
  /* Also leave the recognised text on the clipboard. */
  copyToClipboard: false,
  /* Window opacity, for reading over a game without losing it entirely. */
  opacity: 1,

  /* OCR engine ids from `src/main/ocr/index.js`. `fallbackEngine: null` means
   * a failure is reported rather than retried elsewhere. */
  ocrEngine: 'google-lens',
  fallbackEngine: null,
  /* BCP-47 hint for engines that need to be told which language to expect.
   * Google Lens detects the script itself and ignores this. */
  ocrLanguage: '',

  /* Write every OCR request and response into <userData>/debug/. Off by
   * default: the responses hold a screenshot of whatever was on screen. */
  debugDumpResponses: false,

  /* Bulk Align Subtitles: the folders last chosen in the OS picker (null
   * `subsDir` is "with the videos") and its Advanced options. Written by src/main/aligner.js alone and
   * never sent to the page. */
  aligner: Object.freeze({
    videoDir: null,
    subsDir: null,
    method: 'ALL',
    saveSubtitles: false,
    condensedAudio: false,
    condensedPadding: 0.5,
    useGpu: false,
    copyVideos: false,
  }),

  /* Remembered across restarts. null until the window has been placed once. */
  windowBounds: null,
});

/* Electron's accelerator grammar, narrowed to what a global hotkey can
 * sensibly be. Validated rather than trusted because an accelerator Electron
 * rejects throws out of `globalShortcut.register`. */
const MODIFIERS = new Set([
  'command', 'cmd', 'control', 'ctrl', 'commandorcontrol', 'cmdorctrl',
  'alt', 'option', 'altgr', 'shift', 'super', 'meta',
]);

const KEY_NAMES = new Set([
  'plus', 'space', 'tab', 'capslock', 'numlock', 'scrolllock', 'backspace',
  'delete', 'insert', 'return', 'enter', 'up', 'down', 'left', 'right',
  'home', 'end', 'pageup', 'pagedown', 'escape', 'esc', 'printscreen',
  'volumeup', 'volumedown', 'volumemute', 'medianexttrack', 'mediaprevioustrack',
  'mediastop', 'mediaplaypause',
]);

function isKeyToken(token) {
  const key = token.toLowerCase();
  if (KEY_NAMES.has(key)) return true;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(key)) return true;      // F1-F24
  if (/^num[0-9]$/.test(key)) return true;                     // numpad digits
  if (/^numdec|numadd|numsub|nummult|numdiv$/.test(key)) return true;
  if (key.length === 1 && /[a-z0-9`~!@#$%^&*()_\-=+[\]{}\\|;:'",.<>/?]/.test(key)) return true;
  return false;
}

/* A global hotkey needs at least one modifier and exactly one key. Without a
 * modifier the app would swallow that key from every other program on the
 * machine — `globalShortcut` is a system-wide grab, not a window binding. */
function isValidAccelerator(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  const tokens = value.split('+').map((token) => token.trim());
  if (tokens.length < 2 || tokens.some((token) => !token)) return false;
  const keys = tokens.filter((token) => !MODIFIERS.has(token.toLowerCase()));
  const mods = tokens.filter((token) => MODIFIERS.has(token.toLowerCase()));
  return mods.length >= 1 && keys.length === 1 && isKeyToken(keys[0]);
}

function asBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function asAccelerator(value, fallback) {
  return isValidAccelerator(value) ? value.trim() : fallback;
}

/* An empty hotkey is meaningful — it means "no global binding" — so it is
 * accepted where a malformed one is not. */
function asOptionalAccelerator(value, fallback) {
  if (value === '' || value === null) return '';
  return asAccelerator(value, fallback);
}

function asUrl(value, fallback) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return fallback;
    /* Stored without a trailing slash so `${siteUrl}/quick-reader` never
     * produces a double slash, which wouter would route to NotFound. */
    return url.origin + url.pathname.replace(/\/+$/, '') + url.search;
  } catch {
    return fallback;
  }
}

function asBounds(value) {
  if (!value || typeof value !== 'object') return null;
  const { x, y, width, height } = value;
  if (![x, y, width, height].every((n) => Number.isFinite(n))) return null;
  /* Clamped rather than rejected: a window remembered at 120x40 from a
   * mis-drag is recoverable, and a user should not have to delete a JSON file
   * to get their app back. Screen-bounds checking happens later, in
   * floating-window.js, where the display list is known. */
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(320, Math.round(width)),
    height: Math.max(240, Math.round(height)),
  };
}

/* Show/hide used to default to Alt+Shift+W, which is now Word Lookup's. A
 * settings file written before that change still carries the old value, and
 * two global hotkeys on one combination means one of them silently does
 * nothing. So when show/hide collides with a capture hotkey it moves to its
 * new default — or to unbound, if that collides too. */
function distinctToggleHotkey(input, d) {
  const toggle = asOptionalAccelerator(input.toggleWindowHotkey, d.toggleWindowHotkey);
  const taken = [
    asOptionalAccelerator(input.captureHotkey, d.captureHotkey),
    asOptionalAccelerator(input.lookupHotkey, d.lookupHotkey),
  ].filter(Boolean).map((value) => value.toLowerCase());
  if (!toggle || !taken.includes(toggle.toLowerCase())) return toggle;
  return taken.includes(d.toggleWindowHotkey.toLowerCase()) ? '' : d.toggleWindowHotkey;
}

const ALIGN_METHODS = ['ALL', 'FFSUBSYNC', 'ALASS', 'AUTOSUBSYNC'];

function asAligner(value) {
  const input = value && typeof value === 'object' ? value : {};
  const d = DEFAULT_SETTINGS.aligner;
  const folder = (dir) => (typeof dir === 'string' && dir ? dir : null);
  return {
    videoDir: folder(input.videoDir),
    subsDir: folder(input.subsDir),
    /* `otherMethods` was a switch beside a method that was always set. On, which
     * was the default, it is today's ALL. */
    method: ALIGN_METHODS.includes(input.method) && input.otherMethods !== true
      ? input.method : d.method,
    saveSubtitles: asBoolean(input.saveSubtitles, d.saveSubtitles),
    condensedAudio: asBoolean(input.condensedAudio, d.condensedAudio),
    condensedPadding: Number.isFinite(input.condensedPadding)
      ? Math.min(10, Math.max(0, input.condensedPadding))
      : d.condensedPadding,
    useGpu: asBoolean(input.useGpu, d.useGpu),
    copyVideos: asBoolean(input.copyVideos, d.copyVideos),
  };
}

/** Fold anything read off disk into a complete, safe settings object. */
function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULT_SETTINGS;
  return {
    siteUrl: asUrl(input.siteUrl, d.siteUrl),
    /* `webtoonUrl` is what this was called while the surface was "webtoon
       mode"; read so an existing settings.json keeps the address its owner
       last browsed to. */
    browseUrl: asUrl(input.browseUrl ?? input.webtoonUrl, d.browseUrl),
    captureHotkey: asOptionalAccelerator(input.captureHotkey, d.captureHotkey),
    lookupHotkey: asOptionalAccelerator(input.lookupHotkey, d.lookupHotkey),
    toggleWindowHotkey: distinctToggleHotkey(input, d),
    alwaysOnTop: asBoolean(input.alwaysOnTop, d.alwaysOnTop),
    hideWindowDuringCapture: asBoolean(input.hideWindowDuringCapture, d.hideWindowDuringCapture),
    autoParse: asBoolean(input.autoParse, d.autoParse),
    copyToClipboard: asBoolean(input.copyToClipboard, d.copyToClipboard),
    /* Below 0.2 the window is effectively invisible and the user has no way to
     * find the control that would bring it back. */
    opacity: Number.isFinite(input.opacity) ? Math.min(1, Math.max(0.2, input.opacity)) : d.opacity,
    ocrEngine: typeof input.ocrEngine === 'string' && input.ocrEngine ? input.ocrEngine : d.ocrEngine,
    fallbackEngine: typeof input.fallbackEngine === 'string' && input.fallbackEngine ? input.fallbackEngine : null,
    ocrLanguage: typeof input.ocrLanguage === 'string' ? input.ocrLanguage.trim().slice(0, 16) : d.ocrLanguage,
    debugDumpResponses: asBoolean(input.debugDumpResponses, d.debugDumpResponses),
    aligner: asAligner(input.aligner),
    windowBounds: asBounds(input.windowBounds),
  };
}

module.exports = {
  DEFAULT_SETTINGS,
  isValidAccelerator,
  normalizeSettings,
};
