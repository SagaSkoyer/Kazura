// Kazura Local Player — standalone extension page.
// ---------------------------------------------------------------------------
// Done here:
//   - Piece 1: drag videos/subtitles in, pair a video with its subtitle
//     file(s), and load + play it in a <video> element.
//   - Piece 2: remember where the user left off (resume position).
//   - Piece 3: Primary/secondary subtitle overlay on the video.
//   - Piece 4: run each cue through Kazura's own PARSE_SENTENCE processing
//     and render word-level styling + the shared word popup in the overlay.
//
// Still to come:
//   - Piece 6: draggable subtitle box + adjustable black background opacity.
//   - Piece 7: Noto Sans for the overlay text (finalize hosting).
//   - Piece 8: mine the active cue into Anki (screenshot + audio clip).
//
// Cues are normalized to { start, end, text } (seconds) and stashed on
// `state.subTracks`. Each subtitle event is treated as one discrete sentence
// (piece 5), which is what makes a cue a valid unit to send to
// PARSE_SENTENCE and, later, to mine as a single card.
"use strict";

const ROOT = document.getElementById("player-root");

// Supported input formats for the local player.
const VIDEO_EXTS = ["mp4", "webm", "m4v", "mov", "mkv", "avi"];
const SUB_EXTS = ["srt", "vtt", "ass", "ssa"];
// Containers Chrome cannot reliably play natively via <video> (no built-in
// demuxer). We still accept them so the user can pick them, but if playback
// fails we show a clear message. Piece <later> can add an ffmpeg remux step.
const RISKY_VIDEO_EXTS = ["mkv", "avi"];

const state = {
  videoFile: null,
  videoUrl: null,
  videoName: "",
  // Everything picked or dropped together, so the bar can switch between the
  // videos of a folder: `videos` sorted by name, `subs` unpaired.
  library: { videos: [], subs: [] },
  // Every subtitle source the user can choose between, whatever its origin:
  //   { id, label, kind: "file" | "embedded" | "generated" | "aligned" |
  //     "translated" | "shifted" | "kazura",
  //     lang, cues:[{start,end,text}], parsed:[], inFlight:Set }
  // `parsed` is index-aligned with `cues` and filled in lazily by piece 4.
  // The "kazura" entry is a pseudo-track with no cues of its own — it
  // renders the backend's translation of whatever the primary cue is, so
  // "show Kazura's translation" is just another secondary-track choice.
  subTracks: [],
  primaryId: "",
  secondaryId: "",
  // The track a slot points at whose cues are still being extracted. The slot
  // itself has ALREADY moved — `primaryId`/`secondaryId` are committed on the
  // click, because demuxing an embedded track out of a container is tens of
  // seconds and a dropdown that waits on it reads as an ignored click. So this
  // is not "switching to", it is "switched, still filling": it drives the
  // dropdown's "— loading…" suffix and the overlay's pending shimmer, and it is
  // what tells the extraction whether the slot is still its to write to when it
  // finally lands. Empty when nothing is being filled.
  pendingPrimaryId: "",
  pendingSecondaryId: "",
  // The pending secondary track to retime with the primary once its cues are
  // in, because the align button landed first. See shiftSecondaryWithPrimary.
  shiftSecondaryOnLoad: "",
  // Audio tracks, from an ffmpeg.wasm probe of the file (see probeWithFfmpeg)
  // rather than from the media element: Chrome keeps HTMLMediaElement.audioTracks
  // behind a flag, and lists only what it can decode where the flag is on. `audioTypeIndex` is ffmpeg's per-kind ordinal, i.e.
  // the N in `-map 0:a:N`.
  audioTracks: [],
  audioTypeIndex: 0,
  // The element's own tracks as ffmpeg ordinals, when the browser can switch
  // them itself (see nativeAudioTrackMap). Null: switching means a remux.
  nativeAudioMap: null,
  // Picked while paused, applied by the next `play` (see tryNativeAudioSwitch).
  nativeAudioPending: null,
  // A remux for another audio track is running.
  audioSwitching: false,
  // The original file would not play, so it cannot be switched back to.
  originalUnplayable: false,
  // What the probe found, kept so remux planning doesn't have to re-probe.
  probe: null,
  probeState: "idle", // idle | running | done | failed | unsupported
  probeError: "",
  // Set when we've swapped the <video> over to a remuxed blob (audio-track
  // change, or an mkv/avi Chrome can't decode). Revoked on unload.
  remuxUrl: "",
  // Piece 2: resume. videoKey identifies a file across sessions so we can
  // seek back to where the user left off when the SAME file is re-opened.
  videoKey: "",
  resumeTime: 0,
  // Piece 4b: content fingerprint of the loaded file (see hashLocalVideoFile),
  // used to scope sentence-parse caching to this exact video and to look up /
  // store a Whisper transcript for it. Computed async after load; "" until ready.
  localVideoHash: "",
  creatingLocalCaptions: false,
  captionGenerationStatus: "",
  // The host's subtitle aligner has yet to produce its first track, and what it
  // last said it was doing. See alignPrimarySubtitles.
  aligning: false,
  alignStatus: "",
  subtitleError: "",
  // Piece 4: the signed-in Kazura user (needed for PARSE_SENTENCE, which is
  // per-user — known/learning status comes from their vocabulary) and the
  // language to parse the primary track as.
  user: null,
  language: "",
  translatingSubtitles: false,
  subtitleTranslationStatus: "",
};

// The <video> currently on screen, so unload/back handlers can save its time.
let currentVideo = null;
// Counts seconds of actual playback into daily_stats.local_player_seconds, the
// same way the streaming card counts its own site's column. One tracker for the whole page rather than one
// per video: it reads `currentVideo` live, so it spans the splash screen and
// every file opened afterwards without being torn down and rebuilt.
// See extension/watch-time.js.
let watchTime = null;
let replayStopAt = null;
let autoPauseCueIndex = -1;
// requestAnimationFrame id of the loop that watches for those two stop points
// while the video plays — see watchStopPoints().
let stopWatchFrame = null;

// "Pause after each subtitle line" and the replay button both stop this far
// BEFORE the cue's own end, so the line is still on screen when playback stops.
// Stopping on `end` exactly leaves you looking at an empty subtitle box, which
// is useless for reading back the line you just heard: the words are what the
// pause is for (clicking them, mining them), and a replay pressed from there
// would step onto the NEXT line rather than repeating this one, since
// activePrimaryIdx has already moved on. Shared with the streaming card
// (extension/content.js) — the two surfaces stop in the same place.
const AUTO_PAUSE_LEAD_S = 0.1;
// Never push the stop point back past the start of a very short cue.
const cuePauseTime = (cue) => Math.max(cue.start, cue.end - AUTO_PAUSE_LEAD_S);
// How far past a stop point the playhead may sit before it is nudged back onto
// it. Small enough that the correction is inaudible, large enough that an
// on-time stop is left alone rather than seeking over a rounding error.
const STOP_SNAP_TOLERANCE_S = 0.02;

// "Pause on subtitle hover" resumes this long after the pointer leaves the
// box, not immediately, so a pointer that crosses a gap between the lines (or
// a repaint under the cursor) doesn't read as the video stuttering. Shared
// with extension/content.js.
const HOVER_RESUME_GRACE_MS = 150;

// ---------- account reading preferences ----------
//
// Distinct from `opts` below: `opts` is this player's own configuration and is
// local to the browser, while these are account settings shared with the
// website's reader and the YouTube card ("Hide Text Underline", i.e.
// `user_preferences.hide_underline`). background.js owns the round-trip and
// mirrors the row into `kazura_prefs`, so this paints from the mirror and
// then confirms.
const PREFS_CACHE_KEY = "kazura_prefs";
const USER_CACHE_KEY = "kazura_user";
// hideReading is display-only: the reading is still fetched and still lands on
// a mined card, it just does not paint in the word pop-up. See background.js.
const DEFAULT_PREFS = { hideUnderline: false, hideReading: false, videoPauseAfterLine: false, videoPauseOnHover: true };
let prefs = { ...DEFAULT_PREFS };

// Stamped on <html> rather than on ROOT, because ROOT is re-rendered wholesale
// (renderSplash / renderPlayer) and would drop the attribute each time.
function stampPrefs() {
  document.documentElement.dataset.hideUnderlines = String(!!prefs.hideUnderline);
}

async function loadPrefs() {
  try {
    const cached = (await chrome.storage.local.get(PREFS_CACHE_KEY))[PREFS_CACHE_KEY];
    if (cached && typeof cached === "object") prefs = { ...DEFAULT_PREFS, ...cached };
  } catch (_) {}
  stampPrefs();
}

// `user_preferences` rows are keyed per user AND language, so every surface
// that shares a setting has to agree on which language it means. The extension
// popup's Settings uses the account's own language, so this does too — keying
// them by the primary track's language instead (which `state.language` carries,
// and which is right for parsing) meant watching an English-subtitled film read
// and wrote a different row from the one the popup's switches were writing, and
// the two silently disagreed.
function prefsLanguage() {
  return state.user?.lastLanguage || state.language || resolveLanguage();
}

// Confirm the cached copy against the account. Needs the signed-in user, so it
// runs once that is known.
async function refreshPrefs() {
  if (!state.user?.id) return;
  const r = await bg({
    type: "GET_USER_PREFS",
    payload: { userId: state.user.id, language: prefsLanguage() },
  });
  if (r?.ok && r.prefs) {
    prefs = { ...DEFAULT_PREFS, ...r.prefs };
    stampPrefs();
  }
}

// A change made on the website or in the YouTube card lands in the mirror; pick
// it up live rather than only on the next page load.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || changes[PREFS_CACHE_KEY]?.newValue === undefined) return;
  prefs = { ...DEFAULT_PREFS, ...changes[PREFS_CACHE_KEY].newValue };
  stampPrefs();
});

// Signing in happens in the toolbar popup. Reflect its stored account here so
// the player becomes authenticated without needing to be reloaded.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[USER_CACHE_KEY]) return;
  state.user = changes[USER_CACHE_KEY].newValue || null;
  state.language = resolveLanguage();
  refreshPrefs();
  refreshWordStates();
  if (currentVideo) {
    refreshBar();
    if (overlayRefresh) overlayRefresh(true);
  } else {
    renderSplash();
  }
});

// ---------- the user's vocabulary lists ----------
//
// Loaded for the language the CUES are parsed in (`state.language`), because
// a parse's `base_forms` are lemmas of that language — deliberately not
// `prefsLanguage()` above, which is the account's language and the right key
// for the settings the extension popup writes. See word-states.js.
async function refreshWordStates() {
  if (!state.user?.id) return;
  // Already holding this row: it is kept current by the storage mirror, so
  // asking again would only cost a request.
  if (KazuraWordStates.isLoaded(state.language)) return;
  await KazuraWordStates.load({ userId: state.user.id, language: state.language });
  recutForWordStates();
  if (overlayRefresh) overlayRefresh(true);
}

// A word graduated on the YouTube card (or marked known on the website) restyles
// the cue on screen here without a reload — the parse stays, only its status
// arrays are re-derived, which renderCueInto does on every repaint.
KazuraWordStates.onChange(() => { if (overlayRefresh) overlayRefresh(true); });

// ---------- player options (piece 4 + piece 6) ----------
const OPTS_KEY = "kazura_player_opts";
const DEFAULT_OPTS = {
  // How the secondary (translation) line is shown:
  //   "on"   — plainly readable
  //   "blur" — blurred until you hover it, so
  //            you try the target language first and only peek if you need to
  //   "off"  — hidden entirely
  //
  // Two of them, chosen per line: `translationModeNoUnknown` takes over on a
  // cue whose words the user has already marked known or ignored, which is a
  // different reading situation from a line carrying something new. Existing
  // users are migrated by copying `translationMode` into it, so the split
  // changes nothing until it is set.
  translationMode: "blur",
  translationModeNoUnknown: "blur",
  // Sticky language for the primary track when its filename carries no tag.
  language: "",
  // Anki deck mined cards are added to over AnkiConnect.
  ankiDeck: "Kazura Mining",
  // Note type. Empty means "follow the card's language" — the same
  // "Kazura <Language> v<version>" note types pre-learn .apkg exports use,
  // one per supported language. Set it to pin one note type for everything.
  ankiModel: "",
  ankiEnabled: true,
  // Where the subtitle box sits. Only the VERTICAL offset is user-controlled —
  // horizontally the box stays centred, which is what subtitles always want and
  // removes a whole axis of fiddling. Stored as a percentage of the stage, not
  // pixels, so it survives resizes and fullscreen. null == vertically centred.
  subPos: null,
  // Background plate opacity, shared by both lines.
  subBgOpacity: 0.8,
  // Independent text scale per line: the target language usually wants to be
  // large, while the translation is a glance-at-it aid and can be smaller.
  subScale: 1.1,
  subScaleSecondary: 0.9,
  // Toolbar pinned open. Off by default: it collapses out of the way and
  // reveals on hover near the top, or via the chevron.
  barPinned: false,
  // Manual subtitle/audio sync correction, in milliseconds. Positive delays
  // the subtitles (they appear later relative to the video); negative
  // advances them. Alt+Left/Alt+Right nudge this by 100ms during playback
  // (see onCueHotkey), and the cog's Shift subtitles row also edits it
  // directly. Local-only and NOT one of the keys the streaming card shares
  // through `kazura_player_opts` (see the storage.onChanged listener
  // below) — a mistimed .srt is a property of the file the user dropped into
  // THIS player, not something the YouTube/Bilibili card, which has no such
  // concept, needs to hear about.
  subOffsetMs: 0,
};
let opts = { ...DEFAULT_OPTS };

async function loadOpts() {
  try {
    const got = (await chrome.storage.local.get(OPTS_KEY))[OPTS_KEY];
    if (got && typeof got === "object") opts = { ...DEFAULT_OPTS, ...got };
    // Mining briefly used its own note type before being folded into the shared
    // "Kazura" one. Clear the retired name so those users aren't pinned to a
    // note type nothing creates any more.
    if (opts.ankiModel === "Kazura Video Mining") opts.ankiModel = "";
    // The translation control used to be a plain on/off toggle.
    if (typeof got?.showTranslation === "boolean" && !got.translationMode) {
      opts.translationMode = got.showTranslation ? "on" : "off";
    }
    delete opts.showTranslation;
    if (!["on", "blur", "off"].includes(opts.translationMode)) opts.translationMode = DEFAULT_OPTS.translationMode;
    // The Translated subtitle control used to be a single mode for every cue.
    if (!["on", "blur", "off"].includes(got?.translationModeNoUnknown)) {
      opts.translationModeNoUnknown = opts.translationMode;
    }
    // The box used to be freely draggable in both axes; it is vertical-only now,
    // so drop any saved horizontal offset rather than half-honouring it.
    if (opts.subPos && !isFinite(opts.subPos.topPct)) opts.subPos = null;
    if (opts.subPos) opts.subPos = { topPct: opts.subPos.topPct };
    opts.subOffsetMs = Number.isFinite(opts.subOffsetMs)
      ? clampSubOffsetMs(Math.round(opts.subOffsetMs)) : 0;
  } catch (_) {}
}
function saveOpts() {
  try { chrome.storage.local.set({ [OPTS_KEY]: opts }); } catch (_) {}
}

// Generous but bounded — a real desync is at most a few seconds, and a wide
// cap keeps a stray typed value in the cog from doing something silly like
// hiding every cue off the end of the video.
const SUB_OFFSET_STEP_MS = 100;
const SUB_OFFSET_MIN_MS = -60000;
const SUB_OFFSET_MAX_MS = 60000;
function clampSubOffsetMs(ms) {
  return Math.min(SUB_OFFSET_MAX_MS, Math.max(SUB_OFFSET_MIN_MS, ms));
}
function subOffsetSeconds() {
  return (opts.subOffsetMs || 0) / 1000;
}
// Nudge the offset and persist. Shared by the Alt+Arrow hotkeys and the cog's
// stepper buttons, so the two can never disagree about the step size or the
// bounds.
function adjustSubOffset(deltaMs) {
  setSubOffsetMs(clampSubOffsetMs((opts.subOffsetMs || 0) + deltaMs));
}
function setSubOffsetMs(ms) {
  opts.subOffsetMs = clampSubOffsetMs(Math.round(ms) || 0);
  saveOpts();
  if (overlayRefresh) overlayRefresh(true);
  const stage = document.querySelector(".player__stage");
  // The open Settings panel already shows the number.
  if (stage && !KazuraVideoSettings.isOpen()) {
    const sign = opts.subOffsetMs > 0 ? "+" : "";
    showPlayerToast(stage, `Subtitle timing: ${sign}${opts.subOffsetMs / 1000} s`);
  }
  return opts.subOffsetMs;
}

// How the translation line should be shown for one parsed cue. A line the user
// can already read gets its own mode; anything undecidable — the cue is not
// tokenized yet, or the word-state store has not loaded — takes the more
// CONCEALING of the two modes rather than the plain default.
//
// That direction is the whole point: revealing a line late is invisible, while
// concealing one late means the user has already read the translation the mode
// existed to withhold. A cue resolves within a frame or two of being painted,
// and "unblurred for a split second" was long enough to read a short line.
// `TRANSLATION_CONCEALMENT` ranks the three: off hides the line entirely, blur
// keeps it unreadable, on shows it. Shared with extension/content.js.
const TRANSLATION_CONCEALMENT = { on: 0, blur: 1, off: 2 };

function normalizeTranslationMode(mode) {
  return ["on", "blur", "off"].includes(mode) ? mode : "blur";
}

function translationModeFor(parsed) {
  const withUnknown = normalizeTranslationMode(opts.translationMode);
  const noUnknown = normalizeTranslationMode(opts.translationModeNoUnknown);
  // null = undecidable, and distinct from true here.
  const unknown = KazuraWordStates.hasUnknownWords(parsed);
  if (unknown === null) {
    return TRANSLATION_CONCEALMENT[noUnknown] > TRANSLATION_CONCEALMENT[withUnknown]
      ? noUnknown : withUnknown;
  }
  return unknown ? withUnknown : noUnknown;
}

// The two translation modes are the entries in `kazura_player_opts` the
// streaming card also writes, so a flip made in its cog has to land here
// without a reload. Only those keys are taken: the rest of the object is this
// player's own state, and adopting it wholesale would stomp a slider mid-drag.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || changes[OPTS_KEY]?.newValue === undefined) return;
  const next = changes[OPTS_KEY].newValue;
  let changed = false;
  for (const key of ["translationMode", "translationModeNoUnknown"]) {
    const mode = next[key];
    if (!["on", "blur", "off"].includes(mode) || mode === opts[key]) continue;
    opts[key] = mode;
    changed = true;
  }
  if (changed && overlayRefresh) overlayRefresh(true);
});

// ---------- background bridge (same contract as content.js `bg`) ----------
let extensionInvalidated = false;
function isExtensionAlive() { try { return !!chrome.runtime?.id; } catch (_) { return false; } }
function bg(msg) {
  return new Promise((resolve) => {
    if (extensionInvalidated || !isExtensionAlive()) {
      extensionInvalidated = true;
      resolve({ ok: false, error: "Extension reloaded — reload this player tab." });
      return;
    }
    try {
      chrome.runtime.sendMessage(msg, (response) => {
        const err = chrome.runtime.lastError;
        if (err) {
          if (/context invalidated|message port closed/i.test(err.message)) extensionInvalidated = true;
          resolve({ ok: false, error: err.message });
          return;
        }
        resolve(response);
      });
    } catch (e) {
      extensionInvalidated = true;
      resolve({ ok: false, error: e?.message || "Extension context invalidated" });
    }
  });
}

// ---------- progress persistence (piece 2) ----------
// Local files give no persistable handle, so we can't re-open them
// automatically — but we CAN remember the playback position keyed by
// (filename + size) and resume when the user re-opens that same file.
const PROGRESS_KEY = "kazura_player_progress"; // { [videoKey]: {videoName,time,duration,updatedAt} }
const LAST_KEY = "kazura_player_last";         // { videoName, videoKey, time, updatedAt }
// Ignore near-start/near-end positions so we don't nag on fresh or finished videos.
const RESUME_MIN = 5;
const RESUME_END_PAD = 15;

function videoKeyFor(file) { return `${file.name}::${file.size}`; }

async function readProgress(videoKey) {
  try {
    const store = (await chrome.storage.local.get(PROGRESS_KEY))[PROGRESS_KEY] || {};
    return store[videoKey] || null;
  } catch (_) { return null; }
}

async function readLastPlayed() {
  try { return (await chrome.storage.local.get(LAST_KEY))[LAST_KEY] || null; }
  catch (_) { return null; }
}

async function writeProgress(videoKey, videoName, time, duration) {
  if (!videoKey || !isFinite(time)) return;
  try {
    const got = await chrome.storage.local.get([PROGRESS_KEY]);
    const store = got[PROGRESS_KEY] || {};
    const entry = { videoName, time, duration: duration || 0, updatedAt: Date.now() };
    store[videoKey] = entry;
    await chrome.storage.local.set({
      [PROGRESS_KEY]: store,
      [LAST_KEY]: { videoName, videoKey, time, duration: entry.duration, updatedAt: entry.updatedAt },
    });
  } catch (_) {}
}

// ---------- tiny DOM helper (same shape as content.js `el`) ----------
function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "style") Object.assign(node.style, v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "html") node.innerHTML = v;
    else if (v != null) node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) {
    if (c == null) continue;
    node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return node;
}

const ext = (name) => (name.split(".").pop() || "").toLowerCase();
const baseName = (name) => name.replace(/\.[^.]+$/, "");
function fmtTime(t) {
  if (!isFinite(t)) return "0:00";
  const total = Math.floor(t);
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

// ---------- subtitle parsing ----------
// All parsers return an array of { start, end, text } with times in seconds
// and text as a single-line string (one cue == one sentence, piece 5).

function tcToSeconds(h, m, s, ms) {
  return (+h) * 3600 + (+m) * 60 + (+s) + (+ms) / (String(ms).length === 2 ? 100 : 1000);
}

// Bracket pairs whose contents mark non-speech information (sound effects,
// music cues, speaker names). CJK quote brackets 「」『』 are kept — they
// quote actual speech. Keep in sync with python-server/text_processor.py
// and content.js stripNonSpeech.
const NON_SPEECH_BRACKETS_RE = /\([^()]*\)|\[[^\][]*\]|（[^（）]*）|［[^［］]*］|【[^【】]*】|〔[^〔〕]*〕/g;
const MUSIC_NOTES_RE = /[♪♫♬♩🎵🎶]/g;
// ALL-CAPS speaker labels ("JOHN:", "- MAN 2:") common in SDH subtitles.
const SPEAKER_LABEL_RE = /^\s*(?:-\s*)?[A-ZÀ-ÖØ-Þ][A-ZÀ-ÖØ-Þ0-9 .'\-]{0,28}[:：]\s+/;

// Cues that carried no actual speech (e.g. "(dramatic music)", "[door
// slams]", "♪〜") come back as "" and are dropped by the callers'
// `if (text …)` checks — never shown, never sent for parsing.
function cleanCueText(raw) {
  let text = raw
    .replace(/\\N|\\n/gi, " ")        // ASS explicit line breaks -> space
    .replace(/[\r\n]+/g, " ")         // manual line wraps -> single sentence
    .replace(/\s+/g, " ")
    .trim();
  // Off-screen / background-voice markers: ASCII <<...>> (teletext style),
  // Japanese broadcast ≪...≫ (often just an unpaired leading ≪), full-width
  // ＜...＞. These wrap actual speech, so strip the markers and keep the
  // speech. Must run before tag stripping, otherwise the tag regex half-eats
  // "<<Hello>>" leaving ">". «» and 《》 are NOT touched — they're ordinary
  // quotation marks in Russian/French and Chinese.
  text = text
    .replace(/<<|>>|[≪≫＜＞]/g, " ")
    .replace(/<[^>]+>/g, "")          // strip HTML/VTT inline tags
    .replace(/\{[^}]*\}/g, "");       // strip ASS overrides {\...} + {curly} annotations
  // Remove bracketed annotations, looping so nesting like ((laughs)) or
  // 【（音楽）】 fully disappears. Replaced with "" (not " ") so inline
  // furigana readings don't split CJK words: 元気(げんき)に -> 元気に.
  let prev;
  do { prev = text; text = text.replace(NON_SPEECH_BRACKETS_RE, ""); } while (text !== prev);
  text = text.replace(/\s+/g, " ").trim();
  text = text.replace(SPEAKER_LABEL_RE, "").trim();
  // A line wrapped in music notes marks background music / sung lyrics.
  // UK teletext-style subs wrap music in hashes ("# lyrics #") instead.
  if (/^[♪♫♬♩🎵🎶]/.test(text) && /[♪♫♬♩🎵🎶]$/.test(text)) return "";
  if (text.length > 1 && text.startsWith("#") && text.endsWith("#")) return "";
  text = text.replace(MUSIC_NOTES_RE, " ").replace(/\s+/g, " ").trim();
  // Nothing word-like left -> pure metadata cue.
  if (!/[\p{L}\p{N}]/u.test(text)) return "";
  // The server stores and returns NFKC-normalized sentence_display text.
  // Normalize the initial plain cue too so an async parse landing cannot make
  // one compatibility glyph visibly swap beneath the viewer.
  return text.normalize("NFKC");
}

function parseSrtOrVtt(content) {
  // Handles both SRT (00:00:01,000) and WebVTT (00:00:01.000), with or
  // without hours. VTT header / NOTE / STYLE blocks are ignored.
  const cues = [];
  const timeRe = /(\d{1,2}):(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[.,](\d{3})|(\d{1,2}):(\d{2})[.,](\d{3})\s*-->\s*(\d{1,2}):(\d{2})[.,](\d{3})/;
  const blocks = content.replace(/^﻿/, "").replace(/\r\n/g, "\n").split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split("\n");
    let ti = lines.findIndex((l) => timeRe.test(l));
    if (ti === -1) continue;
    const m = lines[ti].match(timeRe);
    let start, end;
    if (m[1] != null) {
      start = tcToSeconds(m[1], m[2], m[3], m[4]);
      end = tcToSeconds(m[5], m[6], m[7], m[8]);
    } else {
      start = tcToSeconds(0, m[9], m[10], m[11]);
      end = tcToSeconds(0, m[12], m[13], m[14]);
    }
    // Malformed files missing blank lines between cues leak the next cue's
    // index number and timing line into this block's text region — filter
    // both so metadata is never shown or parsed.
    const rest = lines.slice(ti + 1);
    const textLines = rest.filter((l, j) =>
      !timeRe.test(l) && !(/^\s*\d+\s*$/.test(l) && timeRe.test(rest[j + 1] || "")));
    const text = cleanCueText(textLines.join("\n"));
    if (text && end > start) cues.push({ start, end, text });
  }
  return cues;
}

function parseAss(content) {
  // ASS/SSA: read the [Events] section, map Format columns, pull Dialogue rows.
  const cues = [];
  const lines = content.replace(/^﻿/, "").replace(/\r/g, "").split("\n");
  let format = null;
  let inEvents = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[.*\]$/.test(trimmed)) { inEvents = /^\[events\]$/i.test(trimmed); continue; }
    if (!inEvents) continue;
    if (/^Format:/i.test(trimmed)) {
      format = trimmed.slice(7).split(",").map((s) => s.trim().toLowerCase());
      continue;
    }
    if (/^Dialogue:/i.test(trimmed) && format) {
      const cols = trimmed.slice(9).split(",");
      const startIdx = format.indexOf("start");
      const endIdx = format.indexOf("end");
      const textIdx = format.indexOf("text");
      if (startIdx === -1 || endIdx === -1 || textIdx === -1) continue;
      // Text is the last field; it may itself contain commas, so re-join.
      const text = cleanCueText(cols.slice(textIdx).join(","));
      const start = assTime(cols[startIdx]);
      const end = assTime(cols[endIdx]);
      if (text && end > start) cues.push({ start, end, text });
    }
  }
  return cues;
}

function assTime(tc) {
  // H:MM:SS.cs
  const m = (tc || "").trim().match(/(\d+):(\d{2}):(\d{2})[.,](\d{2})/);
  if (!m) return 0;
  return tcToSeconds(m[1], m[2], m[3], m[4]);
}

function parseSubtitle(format, content) {
  if (format === "ass" || format === "ssa") return parseAss(content);
  return parseSrtOrVtt(content); // srt + vtt
}

// Rightmost cue whose start <= t, returned only if t is still within its end.
// Cues are sorted by start (see ingestFiles), so a binary search is exact.
function findActiveCueIndex(cues, t) {
  let lo = 0, hi = cues.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= t) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans >= 0 && t <= cues[ans].end ? ans : -1;
}

// First cue starting at or after t — the line the viewer is about to reach.
// Used as the prefetch anchor in the gaps where no cue is active, so piece 4
// keeps working ahead through silence instead of waiting for the next line.
function upcomingCueIndex(cues, t) {
  let lo = 0, hi = cues.length - 1, ans = cues.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start >= t) { ans = mid; hi = mid - 1; }
    else lo = mid + 1;
  }
  return Math.max(0, ans);
}

// Guess a language tag from a filename like "Movie.ja.srt" or "Movie.en.vtt".
function guessLang(name) {
  const m = baseName(name).match(/[.\-_]([a-z]{2,3})(?:[.\-_][A-Za-z]{2,4})?$/i);
  return m ? m[1].toLowerCase() : "";
}
// Strip a trailing language token so subs pair with the right video by stem.
function stem(name) {
  return baseName(name).replace(/[.\-_][a-z]{2,3}(?:[.\-_][A-Za-z]{2,4})?$/i, "").toLowerCase();
}

// ---------- content fingerprint (local Whisper caching, piece 4b) ----------
//
// Two users who each downloaded "the same" video won't have identical
// filenames (videoKeyFor is name+size, deliberately NOT this), but they do
// have identical bytes. Hashing the whole file would be slow and memory-heavy
// for a multi-GB movie, so this fingerprints a bounded sample instead — the
// first and last few MB plus the total size. Renaming a file never changes
// this (the name isn't part of the bytes); it only misses a match if the two
// copies were muxed/packaged differently even though the audio/video content
// is the same, which is an accepted tradeoff for a best-effort cache key.
const VIDEO_HASH_SAMPLE_BYTES = 4 * 1024 * 1024;

async function hashLocalVideoFile(file) {
  const size = file.size;
  const sampleSize = Math.min(VIDEO_HASH_SAMPLE_BYTES, size);
  const head = await file.slice(0, sampleSize).arrayBuffer();
  const tail = size > sampleSize
    ? await file.slice(size - sampleSize, size).arrayBuffer()
    : new ArrayBuffer(0);
  const sizeTag = new TextEncoder().encode(`::${size}`);
  const combined = new Uint8Array(head.byteLength + tail.byteLength + sizeTag.byteLength);
  combined.set(new Uint8Array(head), 0);
  combined.set(new Uint8Array(tail), head.byteLength);
  combined.set(sizeTag, head.byteLength + tail.byteLength);
  const digest = await crypto.subtle.digest("SHA-256", combined);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- language helpers (piece 4) ----------
// The backend takes a language NAME, not a code. Keep this list and the
// mapping in sync with content.js codeToLanguageName / languageNameToCode.
const LANGUAGES = ["Japanese", "Mandarin", "Korean", "Spanish", "French", "German", "Italian", "Portuguese", "Russian", "English"];
const LANG_DATA = [
  { name: "Japanese",   svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="2" fill="white"/><circle cx="1.5" cy="1" r="0.6" fill="#bc002d"/></svg>' },
  { name: "English",    svg: '<svg viewBox="0 0 60 30" xmlns="http://www.w3.org/2000/svg"><rect width="60" height="30" fill="#012169"/><path d="M0,0 L60,30 M60,0 L0,30" stroke="white" stroke-width="6"/><path d="M0,0 L60,30 M60,0 L0,30" stroke="#C8102E" stroke-width="4"/><path d="M30,0 V30 M0,15 H60" stroke="white" stroke-width="10"/><path d="M30,0 V30 M0,15 H60" stroke="#C8102E" stroke-width="6"/></svg>' },
  { name: "Spanish",    svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="0.5" fill="#aa151b"/><rect y="0.5" width="3" height="1" fill="#f1bf00"/><rect y="1.5" width="3" height="0.5" fill="#aa151b"/></svg>' },
  { name: "French",     svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="1" height="2" fill="#0055a4"/><rect x="1" width="1" height="2" fill="white"/><rect x="2" width="1" height="2" fill="#ef4135"/></svg>' },
  { name: "German",     svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="0.67" fill="#000"/><rect y="0.67" width="3" height="0.67" fill="#dd0000"/><rect y="1.34" width="3" height="0.66" fill="#ffce00"/></svg>' },
  { name: "Italian",    svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="1" height="2" fill="#009246"/><rect x="1" width="1" height="2" fill="white"/><rect x="2" width="1" height="2" fill="#ce2b37"/></svg>' },
  { name: "Portuguese", svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="2" fill="#f00"/><rect width="1.2" height="2" fill="#060"/><circle cx="1.2" cy="1" r="0.4" fill="none" stroke="#ffe900" stroke-width="0.1"/><ellipse cx="1.2" cy="1" rx="0.4" ry="0.14" fill="none" stroke="#ffe900" stroke-width="0.07"/><path d="M1.05,0.82h0.3v0.22a0.15,0.15 0 0,1 -0.3,0z" fill="#fff" stroke="#d00" stroke-width="0.07"/><circle cx="1.2" cy="0.99" r="0.05" fill="#039"/></svg>' },
  { name: "Korean",     svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="2" fill="#fff"/><circle cx="1.5" cy="1" r="0.5" fill="#0047a0"/><path d="M1.084,1.2774A0.5,0.5 0 0,1 1.916,0.7226A0.25,0.25 0 0,1 1.5,1A0.25,0.25 0 0,0 1.084,1.2774Z" fill="#cd2e3a"/><g fill="#000"><g transform="translate(0.768,0.512) rotate(-56.31)"><rect x="-0.4" y="-0.24" width="0.8" height="0.12"/><rect x="-0.4" y="-0.06" width="0.8" height="0.12"/><rect x="-0.4" y="0.12" width="0.8" height="0.12"/></g><g transform="translate(2.232,0.512) rotate(56.31)"><rect x="-0.4" y="-0.24" width="0.33" height="0.12"/><rect x="0.07" y="-0.24" width="0.33" height="0.12"/><rect x="-0.4" y="-0.06" width="0.8" height="0.12"/><rect x="-0.4" y="0.12" width="0.33" height="0.12"/><rect x="0.07" y="0.12" width="0.33" height="0.12"/></g><g transform="translate(0.768,1.488) rotate(56.31)"><rect x="-0.4" y="-0.24" width="0.8" height="0.12"/><rect x="-0.4" y="-0.06" width="0.33" height="0.12"/><rect x="0.07" y="-0.06" width="0.33" height="0.12"/><rect x="-0.4" y="0.12" width="0.8" height="0.12"/></g><g transform="translate(2.232,1.488) rotate(-56.31)"><rect x="-0.4" y="-0.24" width="0.33" height="0.12"/><rect x="0.07" y="-0.24" width="0.33" height="0.12"/><rect x="-0.4" y="-0.06" width="0.33" height="0.12"/><rect x="0.07" y="-0.06" width="0.33" height="0.12"/><rect x="-0.4" y="0.12" width="0.33" height="0.12"/><rect x="0.07" y="0.12" width="0.33" height="0.12"/></g></g></svg>' },
  { name: "Mandarin",   svg: '<svg viewBox="0 0 30 20" xmlns="http://www.w3.org/2000/svg"><rect width="30" height="20" fill="#de2910"/><polygon points="5,1.6 6.2,5.2 2.3,3.2 7.7,3.2 3.8,5.2" fill="#ffde00"/></svg>' },
  { name: "Russian",    svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="0.67" fill="#fff"/><rect y="0.67" height="0.67" width="3" fill="#0039A6"/><rect y="1.34" width="3" height="0.66" fill="#D52B1E"/></svg>' },
];

function languageByName(name) {
  return LANG_DATA.find((l) => l.name === name) || LANG_DATA[0];
}

function codeToLanguageName(code) {
  const c = (code || "").toLowerCase();
  if (!c) return "";
  if (c.startsWith("ja")) return "Japanese";   if (c.startsWith("jp")) return "Japanese";
  if (c.startsWith("en")) return "English";    if (c.startsWith("es")) return "Spanish";
  if (c.startsWith("fr")) return "French";     if (c.startsWith("de")) return "German";
  if (c.startsWith("it")) return "Italian";    if (c.startsWith("pt")) return "Portuguese";
  if (c.startsWith("ko")) return "Korean";     if (c.startsWith("kr")) return "Korean";
  if (c.startsWith("zh")) return "Mandarin";   if (c.startsWith("ru")) return "Russian";
  return "";
}

function languageNameToCode(name) {
  const n = (name || "").toLowerCase();
  if (n === "japanese") return "ja";
  if (n === "english") return "en";
  if (n === "spanish") return "es";
  if (n === "french") return "fr";
  if (n === "german") return "de";
  if (n === "italian") return "it";
  if (n === "portuguese") return "pt";
  if (n === "korean") return "ko";
  if (n === "mandarin") return "zh";
  if (n === "russian") return "ru";
  return "";
}

function readingLanguageTag(language) {
  const value = (language || "").toLowerCase();
  if (value.startsWith("zh") || value.startsWith("mand") || value.startsWith("chin")) return "zh-Hans";
  if (value.startsWith("ja") || value.startsWith("jp") || value.startsWith("japan")) return "ja";
  if (value.startsWith("ko") || value.startsWith("kr") || value.startsWith("korean")) return "ko";
  return languageNameToCode(language);
}

// Pick the language to parse the primary track as: its filename tag wins,
// then the user's sticky choice, then their last language on the website.
function resolveLanguage() {
  const p = primaryTrack();
  return codeToLanguageName(p?.lang) || opts.language || state.user?.lastLanguage || "Japanese";
}

// The account's `native_language`, the language translations are produced in.
// See the note on the twin in content.js for why this is one field and not a
// chain of four.
function subtitleTargetLanguage() {
  return state.user?.nativeLanguage || "English";
}

// ---------- Kazura processing (piece 4) ----------
// Only the PRIMARY track is processed — the secondary track is the translation
// the user reads, not the language they're learning.
//
// The whole track is tokenized in the browser, with no network request at all
// (extension/tokenize-local.js), so it becomes clickable, underlined and
// dictionary-searchable as soon as its cues are in hand and nothing is written
// to our database. The annotated parse — real lemmas, readings, contextual
// glosses — is fetched for ONE cue, and only when the user presses the
// toolbar's robot. A word click buys a single contextual gloss instead, which
// is cached in the service worker and stored nowhere.
//
// These three describe the *server* parse window that used to do the job for
// every cue near the playhead, and are kept for the commented-out pipeline
// below, which is now their only remaining reference. A feature film has
// 1000-2000 cues, so that pipeline could not parse the whole track up front and
// followed the playhead instead.
const PARSE_CONCURRENCY = 3;
const PARSE_AHEAD = 24;   // cues ahead of the playhead to pre-parse
const PARSE_BEHIND = 3;   // and a few behind, for small seeks backwards

// Scheduling state for that pipeline, kept alongside the commented-out block
// further down, which is now their only reader. Local tokenization needs
// neither: it costs no request, so there is no queue to prioritize and no
// concurrency to cap.
const parseWanted = new Set();  // primary-track cue indices still to parse
let parseWorkers = 0;
// Bumped whenever the video or primary track changes, so in-flight work from
// the previous file can't write its results onto the new one.
let parseGen = 0;
// Index of the cue currently on screen, so a parse result can repaint it
// immediately. -1 in the gaps between cues.
let activePrimaryIdx = -1;
// The parse the primary line is currently painted from — see the sync pass in
// renderPlayer, and bindSubSelection, which looks a dragged span up in it.
let activePrimaryParse = null;
// Where to parse outwards from. Unlike activePrimaryIdx this never goes to -1:
// in a gap between cues it points at the cue coming up, so prefetching keeps
// running through silent stretches instead of stalling.
let parseAnchorIdx = 0;
// Set by renderPlayer so parse results can repaint the live overlay.
let overlayRefresh = null;

// ---------- subtitle track model ----------
// One id space for every source, so the pickers don't care where a track came
// from: a dropped .srt, an in-band track the browser exposed, or Kazura's
// own translation.
const KAZURA_TRACK_ID = "kazura";
const NO_TRACK_ID = "";

function trackById(id) {
  return id ? state.subTracks.find((t) => t.id === id) || null : null;
}

// The target-language track: the one that gets word-level processing. The
// Kazura pseudo-track can never be primary — it IS a translation.
function primaryTrack() {
  const t = trackById(state.primaryId);
  return t && !["kazura", "translated", "shifted"].includes(t.kind) ? t : null;
}

// A real cue-bearing secondary track, or null when the secondary slot is empty
// or set to Kazura's translation (which has no cues of its own).
function secondaryTrack() {
  const t = trackById(state.secondaryId);
  return t && t.kind !== "kazura" ? t : null;
}

function secondaryIsKazura() { return state.secondaryId === KAZURA_TRACK_ID; }

function kazuraTranslationExists(track = primaryTrack()) {
  return !!track?.parsed?.some((parsed) =>
    typeof parsed?.sentence_translation === "string" && parsed.sentence_translation.trim()
  );
}

// The secondary track's own line for one primary cue, for the word miner's
// "sentence translation" field — a real, cue-bearing translation the user
// loaded on purpose beats the LLM's guess as a default (see mining.js
// createMinedCardRecord/mineCard). "" when the secondary slot is empty or is
// Kazura's own generated translation (secondaryTrack() already excludes
// that kind).
//
// A `kind: "translated"` secondary is built by mapping straight over the
// primary's own cue array (see generateSecondarySubtitles), so when it is
// still paired with THIS primary track its cues are index-aligned and the
// exact line is `s.cues[cueIdx]` — no time lookup needed, and none of the
// "off by a fraction of a second" risk a real dropped-in .srt has. Anything
// else (a second file, an embedded track) is looked up by time instead,
// using the cue's own midpoint so a slightly mistimed pair still lands on the
// right line rather than the gap before or after it.
function trackTranslationForCue(cueIdx, cue) {
  const s = secondaryTrack();
  if (!s || !cue) return "";
  if (s.kind === "translated" && s.sourceTrackId === primaryTrack()?.id && s.cues[cueIdx]) {
    return s.cues[cueIdx].text || "";
  }
  const mid = (cue.start + cue.end) / 2;
  const si = findActiveCueIndex(s.cues, mid);
  return si >= 0 ? s.cues[si].text || "" : "";
}

// Tracks listed for the primary slot. An aligned track still being generated is
// listed too, but the pickers draw it disabled. Embedded tracks are listed before their cues have
// been extracted — they start empty on purpose and are filled on first
// selection — so they qualify on being extractable rather than on having cues.
function selectablePrimaryTracks() {
  return state.subTracks.filter((t) => {
    if (t.kind === "kazura" || t.kind === "translated" || t.kind === "shifted") return false;
    if (t.kind === "embedded") return !!t.extractable;
    return t.cues.length > 0 || !!t.generating;
  });
}

function canParse() { return !!(state.user?.id && primaryTrack()); }

/* Tokenize one cue locally if it has not been done yet. No network request —
 * see extension/tokenize-local.js. Sub-millisecond, so callers need not batch
 * or defer it. */
function localParseCue(idx) {
  const track = primaryTrack();
  const cue = track?.cues[idx];
  if (!cue) return null;
  if (track.parsed[idx]) return track.parsed[idx];
  const p = KazuraLocalTokenize.parse(cue.text, state.language);
  if (!p) return null;
  /* Do not CACHE a segmented language's tokens until the lemma index is
   * loaded: for those languages the index chooses the boundaries, and a cut
   * made without it (食 / べ / ま / した rather than 食べました) would be kept for the
   * life of the track. Returning the provisional parse is still right — the cue
   * paints now — it just gets re-tokenized on the next pass. */
  if (KazuraLocalTokenize.needsLemmaIndex(state.language)
      && !KazuraLemmaIndex.isLoaded(state.language)) {
    return p;
  }
  /* The analyzer languages are the exception, and they do not get a
   * provisional paint at all.
   *
   * For everything above, ICU's cut is merely *worse* than the final one. For
   * Japanese and Korean it is not a cut at all: ICU shatters 食べました into
   * 食/べ/ま/した — four fragments, none of them a word — and leaves 한국어를
   * glued as one eojeol. Painting that costs more than it looks. Those spans
   * are clickable, and a locally tokenized parse carries the SURFACE in
   * `base_forms` as a stand-in, so a user who marks one known writes 한국어를
   * into `user_words` — and that array IS the vocabulary identity, with no id
   * behind it to correct later. The known-state painted across the rest of
   * the track is wrong for the same reason, with no click required.
   *
   * So a cue the analyzer has not answered for paints as plain, unclickable
   * text (the caller's fallback branch) rather than as fragments. Nothing is
   * lost by waiting: `analyzeTrack` does the whole track when it is adopted,
   * and the toolbar/toast carries the download's progress meanwhile. */
  if (KazuraAnalyzer.supports(state.language)
      && !KazuraAnalyzer.analyzed(state.language, cue.text)) {
    return null;
  }
  track.parsed[idx] = p;
  return track.parsed[idx];
}

/* Tokenize the primary track. The cue on screen is done synchronously so it
 * paints on this frame; the rest follows during idle time.
 *
 * The split is only about jank — a 2000-cue film is ~70ms of segmentation. It
 * costs no request and no quota, so unlike the window this replaced there is
 * no reason to be clever about WHICH cues get done, only about when.
 */
async function tokenizeTrackLocally() {
  if (!canParse()) return;
  // The tokenizer route and the word lists both follow the parse language,
  // which can change without going through setLanguage() — a new file, a new
  // track, generated captions all re-resolve it. Free when already loaded.
  //
  // AWAITED: for the segmented languages the lemma index is not just what
  // paints the tokens, it is what *chooses* them (segmentTokensWithLemmas).
  // Tokenizing first would cut every cue with bare ICU. Independent, so they
  // load together rather than one after the other.
  // And the morphological analyzer, for the two languages a table cannot
  // serve. Like the index it is not merely lemmatizing: it *chooses* the
  // tokens, so tokenizing before it lands would cut every cue with bare ICU
  // and shatter Japanese into single characters. The whole track goes in one
  // message; per-cue reads afterwards are cache hits.
  //
  // Not awaited — it only decides whether to SAY anything about the wait. The
  // await below is what waits, and on every session after the first it returns
  // immediately because the dictionary is already stored.
  watchAnalyzerSetup(state.language);
  const lines = (primaryTrack()?.cues || []).map((c) => c.text);
  // NOT awaited, unlike the two above. It is a request to kazura.io, and
  // the track does not need it to be CUT — only to be coloured, which
  // `KazuraWordStates.onChange` repaints for free when the lists land. It
  // used to sit in this Promise.all, which put a server round trip in front of
  // the first painted cue for no gain. See the note on its re-tokenize below.
  refreshWordStates();
  await Promise.all([
    KazuraLemmaIndex.load(
      state.language,
      KazuraLocalTokenize.lemmaProbeRequest(lines, state.language)),
    KazuraAnalyzer.analyzeTrack(state.language, lines),
  ]);
  if (!canParse()) return;   // track swapped while we waited
  localParseCue(parseAnchorIdx >= 0 ? parseAnchorIdx : 0);
  if (overlayRefresh) overlayRefresh(true);
  pumpLocalTokenize();
}

/* Re-cut the track once the user's vocabulary lands.
 *
 * The vocabulary is the segmenter's SECOND authority: for Mandarin and Korean,
 * `segmentTokensWithLemmas` accepts a span the lemma table does not know if the
 * user has marked it known. So a track cut before the lists arrived can differ
 * from one cut after, and since `localParseCue` caches, that difference would
 * be kept for the life of the track.
 *
 * Dropping the cache and re-pumping settles it. It is cheap — segmentation is
 * ~70 ms for a feature-length track, no request and no quota — and it is what
 * lets `refreshWordStates()` come out of the gate above without changing what
 * anything is cut into. Whitespace languages have no such dependency and skip it.
 */
function recutForWordStates() {
  const track = primaryTrack();
  if (!track || !KazuraLocalTokenize.needsLemmaIndex(state.language)) return;
  track.parsed = [];
  localTokenizeCursor = 0;
  pumpLocalTokenize();
}

/* Make sure the track on screen has been through `tokenizeTrackLocally` once.
 *
 * That function is what AWAITS the three things the tokenizer needs — the word
 * lists, the lemma table and the morphological analyzer — and for the segmented
 * languages those do not merely annotate the tokens, they *choose* them. Until
 * it has run, `localParseCue` refuses to cache what it produces (ICU's cut for
 * Mandarin, nothing at all for Japanese and Korean), so `track.parsed[]` stays
 * empty, every repaint re-segments from scratch and the cue is not glossable:
 * the word pop-up falls back to "No translation available" because the parse
 * behind the clicked word was never adopted.
 *
 * Called from the overlay's own sync pass rather than from each of the six
 * places that can change the primary track (a dropped .srt, the Primary
 * dropdown, an in-band track appearing after metadata, generated captions, a
 * new video, a language change). Those all reset the parse state, and the key
 * below is what turns that reset into a re-run, so a new entrance cannot forget
 * to start the tokenizer.
 */
let localTokenizeStartedFor = null;

function ensureLocalTokenization() {
  const track = primaryTrack();
  if (!track) return;
  // An embedded track is selected before ffmpeg has demuxed its cues out of the
  // container, and the picker commits the slot immediately rather than waiting
  // (see setPrimaryTrack), so the track on screen can legitimately be empty for
  // tens of seconds. Bail without recording the key: the run would await the
  // analyzer, tokenize nothing, and MEMOIZE that — and since the cues arriving
  // change neither the id nor the language, the key would never be regenerated
  // and the track would stay permanently unparsed, painting fine while every
  // cue reported itself unglossable.
  if (!track.cues.length) return;
  // parseGen is bumped by resetParseState, so every track/language/video swap
  // produces a key this has not seen.
  const key = `${parseGen}:${track.id}:${state.language}`;
  if (localTokenizeStartedFor === key) return;
  localTokenizeStartedFor = key;
  tokenizeTrackLocally();
}

let localTokenizeCursor = 0;
// A canceller for the outstanding idle callback, or null when there is none.
let localTokenizeIdle = null;

function pumpLocalTokenize() {
  if (localTokenizeIdle) return;
  const gen = parseGen;
  const step = (deadline) => {
    localTokenizeIdle = null;
    if (gen !== parseGen) return;   // track or video swapped under us
    const track = primaryTrack();
    if (!track) return;
    // `timeRemaining` is unavailable on the setTimeout fallback, so cap the
    // slice by count as well as by time.
    let budget = 200;
    while (localTokenizeCursor < track.cues.length && budget-- > 0) {
      if (deadline?.timeRemaining && deadline.timeRemaining() <= 1) break;
      localParseCue(localTokenizeCursor++);
    }
    if (localTokenizeCursor < track.cues.length) pumpLocalTokenize();
  };
  // Hold the CANCELLER rather than the raw handle: requestIdleCallback and
  // setTimeout draw from separate id pools, so passing a timeout id to
  // cancelIdleCallback would cancel whichever idle callback shares that number.
  if (typeof requestIdleCallback === "function") {
    const handle = requestIdleCallback(step, { timeout: 500 });
    localTokenizeIdle = () => cancelIdleCallback(handle);
  } else {
    const handle = setTimeout(step, 0);
    localTokenizeIdle = () => clearTimeout(handle);
  }
}

/* ---------- The full parse, for one cue, on demand ----------
 *
 * `/api/video/parse-cue` is cache-first: it answers from `sentences` +
 * `translated_sentences` when that text has been parsed before, by anyone, and
 * only calls Gemini on a miss. It is the ONLY thing that writes a subtitle line
 * to our database, which is why nothing reaches it except the toolbar's robot,
 * pressed deliberately. It is also the only route that lets the LLM choose the
 * boundaries, which is what makes it a *re-parse*: clicking the pop-up's fuzzed
 * gloss keeps the local tokens and only annotates them — see `ensureCueGloss`.
 *
 * Returns the parse, or null. Deliberately does not adopt it: the open word
 * pop-up must remap the clicked word's index against the OLD token boundaries
 * before the object is overwritten, so it upgrades in place and the callers
 * handle the case where it did not.
 */
const fullParsePending = new Map();

function ensureFullParse(idx) {
  const track = primaryTrack();
  const cue = track?.cues[idx];
  if (!cue || !state.user?.id) return Promise.resolve(null);
  const existing = track.parsed[idx];
  // Already annotated AND already the LLM's cut — the endpoint would answer
  // from the same row. A server parse whose boundaries came from somewhere
  // else (this client's tokens, via gloss-cue, or the cheap route) still has
  // an upgrade to fetch, which is exactly what this press asked for.
  if (existing && !existing.local_tokenized && !existing.llm_reparse_available) {
    return Promise.resolve(existing);
  }
  const inFlight = fullParsePending.get(idx);
  if (inFlight) return inFlight;   // one request per cue, however many clicks

  const gen = parseGen;
  // Feed the real preceding dialogue as context, same as the document reader
  // does. Text + language + this context form the shared cache key.
  const priorContext = track.cues.slice(Math.max(0, idx - 5), idx).map((c) => c.text);
  track.inFlight.add(idx);
  const pending = bg({
    type: "PARSE_SENTENCE",
    payload: {
      sentence: cue.text,
      language: state.language,
      userId: state.user.id,
      sentenceIndex: idx + 1,
      totalSentences: track.cues.length,
      priorContext,
    },
  }).then((r) => {
    if (gen !== parseGen) return null;
    return (r?.ok && r.result) ? r.result : null;
  }).catch(() => null).finally(() => {
    track.inFlight.delete(idx);
    fullParsePending.delete(idx);
    if (overlayRefresh) overlayRefresh(true);
  });

  fullParsePending.set(idx, pending);
  if (overlayRefresh) overlayRefresh(true);
  return pending;
}

/* ---------- The gloss for a whole cue, on demand ----------
 *
 * What clicking the fuzzed gloss in the word pop-up buys. The cue is already
 * tokenized locally, so `/api/video/gloss-cue` takes those tokens as given and
 * answers what each one means in this line — a gloss and a reading per token,
 * in one call — rather than the one word under the pointer. Unlike the robot
 * it does not re-tokenize, so nothing re-cuts under the user: the boundaries
 * on screen are the boundaries that come back.
 *
 * It does write a `sentences` row (with `llm_tokenized` false, since the LLM
 * did not choose the boundaries), which is what makes it cache-first for every
 * later viewer of this line.
 *
 * Memoized per cue so the pop-up and a mine that follows it await the same
 * promise rather than asking twice. Returns the annotated parse, or null.
 * Deliberately does not adopt it — same contract as `ensureFullParse`: the
 * open pop-up upgrades in place first, and the caller handles the rest.
 */
const glossPending = new Map();

/* `parsed` is the parse the caller is actually holding — the one the pop-up was
 * opened against — and only falls back to the cached one when there is none.
 *
 * They are normally the same object, but not always: `localParseCue` returns a
 * provisional parse WITHOUT caching it while the lemma table is still loading,
 * so a word clicked in that window is painted from a parse `track.parsed[]`
 * does not have. Reading the cache alone there answers "not glossable" and the
 * panel silently degrades to "No translation available" for a line that is
 * perfectly glossable. The tokens are sent to the server anyway, so the parse
 * in hand is the right one to ask about.
 */
function cueGlossable(cueIdx, parsed = null) {
  const track = primaryTrack();
  const p = parsed || track?.parsed[cueIdx];
  return !!(track?.cues[cueIdx] && p && p.local_tokenized && state.user?.id);
}

function ensureCueGloss(cueIdx, parsed = null) {
  const track = primaryTrack();
  const cue = track?.cues[cueIdx];
  const p = parsed || track?.parsed[cueIdx];
  if (!cue || !p || !state.user?.id) return Promise.resolve(null);
  // Already annotated — by the robot, or by an earlier press of this control.
  if (!p.local_tokenized) return Promise.resolve(p);
  const inFlight = glossPending.get(cueIdx);
  if (inFlight) return inFlight;

  const gen = parseGen;
  const display = p.sentence_display || cue.text;
  const pending = bg({
    type: "GLOSS_CUE",
    payload: {
      sentence: display,
      language: state.language,
      userId: state.user.id,
      sentenceIndex: cueIdx + 1,
      totalSentences: track.cues.length,
      // The real preceding dialogue, same as `ensureFullParse` sends: text +
      // language + this context are the shared cache key, so the two routes
      // have to agree on it or they would store two rows for one line.
      priorContext: track.cues.slice(Math.max(0, cueIdx - 5), cueIdx).map((c) => c.text),
      // The boundaries already painted on screen, and the lemmas the local
      // analyzer resolved for them.
      tokens: (p.surface_forms || []).slice(),
      baseForms: (p.base_forms || []).slice(),
    },
  }).then((r) => {
    if (gen !== parseGen) return null;
    if (r?.ok && r.result) return r.result;
    // Named rather than swallowed: the pop-up can only say "that did not
    // work", and the reason (an expired session, a route the deployed server
    // does not have yet) is only visible here.
    console.warn("[Kazura] gloss-cue failed:", r?.error || "empty response");
    return null;
  }).catch((e) => {
    console.warn("[Kazura] gloss-cue failed:", e?.message || e);
    return null;
  }).finally(() => {
    glossPending.delete(cueIdx);
    if (overlayRefresh) overlayRefresh(true);
  });

  glossPending.set(cueIdx, pending);
  return pending;
}

/* The gloss a mined card's "meaning" field takes.
 *
 * A word click buys nothing now, so unless the viewer pressed the fuzzed gloss
 * (or the robot) this cue has no `word_translation` at all — and a mined card
 * with an empty meaning is a card that has to be fixed by hand later. So a
 * mine asks for the cue's glosses itself and waits for them.
 *
 * `ensureCueGloss` is memoized per cue, so when the panel is already fetching
 * this is the same promise rather than a second request. Awaited rather than
 * read off the open pop-up because a double-click quick mine can outrun it.
 */
async function contextGlossFor(cueIdx, wordIndex, parsed) {
  const existing = parsed?.word_translation?.[wordIndex];
  if (existing) return existing;
  const full = await ensureCueGloss(cueIdx, parsed);
  if (full) {
    // Same handoff as the robot's: the open pop-up has to upgrade itself
    // before the object underneath it is rewritten.
    const handled = KazuraWordPopup.applyParseToOpen(full, (live) => live.parsed === parsed);
    if (!handled) adoptParse(cueIdx, full);
  }
  return parsed?.word_translation?.[wordIndex]
    || KazuraWordPopup.currentContextGloss?.() || "";
}

/* Take an annotated parse as this cue's parse.
 *
 * Mutates the existing local parse in place rather than replacing the
 * reference, because a mining draft and the word pop-up both hold that object —
 * replacing the binding would upgrade this array and neither of them. Same
 * reasoning, and the same mechanism, as `applyParse` in word-popup.js.
 */
function adoptParse(idx, full) {
  const track = primaryTrack();
  if (!track || !full) return;
  // Handed back the object already in place — `ensureCueGloss` /
  // `ensureFullParse` resolve to it when there is nothing left to fetch. The
  // in-place rewrite below would empty it.
  if (track.parsed[idx] === full) return;
  const hadKazuraTranslation = kazuraTranslationExists(track);
  const existing = track.parsed[idx];
  // In place whenever there is something to mutate, not only for a local
  // parse: a re-parse replaces a server parse with another one, and a mining
  // draft or an open pop-up holds that same object either way.
  if (existing && typeof existing === "object") {
    for (const key of Object.keys(existing)) delete existing[key];
    Object.assign(existing, full);
  } else {
    track.parsed[idx] = full;
  }
  // The server's own status booleans are a snapshot; re-derive from the store.
  KazuraWordStates.apply(track.parsed[idx]);
  // A cue's contextual translation is what makes the Kazura pseudo-track
  // offerable, so its first appearance has to re-label the bar.
  if (!hadKazuraTranslation && kazuraTranslationExists(track)) refreshBar();
  if (overlayRefresh) overlayRefresh(true);
}

// Drop all parse state — used when the language changes (statuses and
// tokenization are language-specific, so cached results are no longer valid)
// and when a new video is loaded.
function resetParseState() {
  parseGen++;
  fullParsePending.clear();
  // Gloss promises are keyed by cue index, which means nothing once the track
  // is swapped out.
  glossPending.clear();
  localTokenizeCursor = 0;
  if (localTokenizeIdle) {
    localTokenizeIdle();
    localTokenizeIdle = null;
  }
  for (const t of state.subTracks) { t.parsed = []; t.inFlight = new Set(); }
}

/* ---------- The previous pipeline: LLM parse of a window around the playhead.
 * Kept commented out, not deleted — it may be turned back on.
 *
 * What it did: every cue within PARSE_BEHIND..PARSE_AHEAD of the playhead was
 * sent to `/api/video/parse-cue` (three concurrent workers, nearest-first),
 * which is a Gemini call behind a shared SQL cache. That is where underlines,
 * click targets and glosses came from, so nothing was clickable until its cue
 * had been round-tripped, and every cue the viewer passed was written to
 * `sentences` whether or not they ever looked at a word in it.
 *
 * To restore it: uncomment this block, call `requestParseWindow(...)` wherever
 * `tokenizeTrackLocally()` is called now, and restore `parseWanted` /
 * `parseWorkers` at the top of this section. The two can also coexist — local
 * tokenization paints first and a server parse replaces it through
 * `adoptParse`, which is exactly what a word click already does.
 *
 *   function requestParseWindow(centerIdx) {
 *     if (!canParse() || centerIdx < 0) return;
 *     refreshWordStates();
 *     const track = primaryTrack();
 *     const lo = Math.max(0, centerIdx - PARSE_BEHIND);
 *     const hi = Math.min(track.cues.length - 1, centerIdx + PARSE_AHEAD);
 *     let added = false;
 *     for (let i = lo; i <= hi; i++) {
 *       if (track.parsed[i] || track.inFlight.has(i) || parseWanted.has(i)) continue;
 *       parseWanted.add(i);
 *       added = true;
 *     }
 *     if (added) pumpParseWorkers();
 *   }
 *
 *   // Nearest wanted cue to the playhead, preferring ones the viewer hasn't
 *   // reached yet — a cue already gone by is worth less than the next one up.
 *   function takeNearestWanted() {
 *     let best = null, bestScore = Infinity;
 *     for (const idx of parseWanted) {
 *       const delta = idx - parseAnchorIdx;
 *       const score = delta >= 0 ? delta : -delta * 4;
 *       if (score < bestScore) { bestScore = score; best = idx; }
 *     }
 *     if (best != null) parseWanted.delete(best);
 *     return best;
 *   }
 *
 *   function pumpParseWorkers() {
 *     while (parseWorkers < PARSE_CONCURRENCY && parseWanted.size) {
 *       parseWorkers++;
 *       parseWorker().finally(() => { parseWorkers--; });
 *     }
 *   }
 *
 *   async function parseWorker() {
 *     const gen = parseGen;
 *     while (gen === parseGen && parseWanted.size) {
 *       const idx = takeNearestWanted();
 *       if (idx == null) return;
 *       const track = primaryTrack();
 *       const cue = track?.cues[idx];
 *       if (!cue) continue;
 *       track.inFlight.add(idx);
 *       try {
 *         const priorContext = track.cues.slice(Math.max(0, idx - 5), idx).map((c) => c.text);
 *         const r = await bg({ type: "PARSE_SENTENCE", payload: { sentence: cue.text, language: state.language, userId: state.user.id, sentenceIndex: idx + 1, totalSentences: track.cues.length, priorContext } });
 *         if (gen === parseGen && r?.ok && r.result) {
 *           const hadKazuraTranslation = kazuraTranslationExists(track);
 *           track.parsed[idx] = r.result;
 *           if (!hadKazuraTranslation && kazuraTranslationExists(track)) refreshBar();
 *           if (idx === activePrimaryIdx && overlayRefresh) overlayRefresh(true);
 *         }
 *       } catch (_) {
 *       } finally {
 *         track.inFlight.delete(idx);
 *       }
 *     }
 *   }
 */

// ---------- file intake ----------

async function ingestFiles(files) {
  const list = [...files].filter((f) => f && f.name);
  const videos = list.filter((f) => VIDEO_EXTS.includes(ext(f.name)));
  const subs = list.filter((f) => SUB_EXTS.includes(ext(f.name)));

  if (!videos.length) {
    if (subs.length) {
      alert("Add a video too — subtitle files can't play on their own yet.");
    } else {
      alert("No supported video or subtitle files found.\n\nVideos: " + VIDEO_EXTS.join(", ") + "\nSubtitles: " + SUB_EXTS.join(", "));
    }
    return;
  }

  // `numeric`, so "Episode 10" follows "Episode 9".
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })
    || (a.webkitRelativePath || "").localeCompare(b.webkitRelativePath || "", undefined, { numeric: true });
  state.library = { videos: videos.sort(byName), subs: subs.sort(byName) };
  await openLibraryVideo(state.library.videos[0]);
}

// The subtitles whose stem matches the video's. With no match, every subtitle
// that does not belong to another video of the same folder.
function subsForVideo(video) {
  const { videos, subs } = state.library;
  const vStem = stem(video.name);
  const paired = subs.filter((s) => stem(s.name) === vStem);
  if (paired.length) return paired;
  const stems = new Set(videos.map((v) => stem(v.name)));
  return subs.filter((s) => !stems.has(stem(s.name)));
}

// Reading the subtitles is async, so only the latest request may open its video.
let openVideoSeq = 0;

async function openLibraryVideo(video) {
  const seq = ++openVideoSeq;
  state.subtitleError = "";
  const tracks = await tracksFromSubFiles(subsForVideo(video));
  if (seq !== openVideoSeq) return;
  // Bank the outgoing video's position and watch time: nothing else does once
  // its element is replaced.
  watchTime?.sample();
  if (currentVideo && state.videoKey) {
    await writeProgress(state.videoKey, state.videoName, currentVideo.currentTime, currentVideo.duration);
    if (seq !== openVideoSeq) return;
  }
  // The ffmpeg worker runs one job at a time, so an extraction still running
  // for the outgoing video would hold up this one's.
  ffmpegRelease();
  await loadVideo(video, tracks);
}

// Read and parse subtitle files into tracks. Shared by the splash intake (which
// pairs subs with a video by filename) and by dropping subs onto a video that is
// already playing, so both produce identical track objects.
async function tracksFromSubFiles(files) {
  const tracks = [];
  for (const f of files) {
    try {
      const content = await f.text();
      const fmt = ext(f.name);
      const cues = parseSubtitle(fmt, content);
      if (!cues.length) {
        console.warn("[Kazura] no cues in subtitle", f.name);
        state.subtitleError = `Couldn't read any subtitle cues from ${f.name}.`;
        continue;
      }
      cues.sort((a, b) => a.start - b.start); // overlay lookup assumes sorted starts
      const lang = guessLang(f.name);
      tracks.push({
        id: `file:${f.name}`,
        kind: "file",
        label: `${f.name}${lang ? ` (${lang})` : ""}`,
        name: f.name,
        format: fmt,
        lang,
        cues,
        parsed: [],
        inFlight: new Set(),
      });
    } catch (e) {
      console.warn("[Kazura] failed to parse subtitle", f.name, e);
      state.subtitleError = `Couldn't read ${f.name}: ${e?.message || String(e)}`;
    }
  }
  return tracks;
}

// Attach subtitle files to the video that's already playing, without touching
// playback. This is the mid-film "oh, I found better subs" path: the newly
// dropped track becomes primary (that's why you dropped it), and a second one
// dropped alongside it fills the translation slot.
//
// Returns the tracks that were attached, so the caller can report what landed.
async function attachSubtitleFiles(files) {
  const subs = [...files]
    .filter((f) => f && f.name && SUB_EXTS.includes(ext(f.name)))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (!subs.length) return [];

  const added = await tracksFromSubFiles(subs);
  if (!added.length) return [];

  for (const t of added) {
    // Ids are filename-derived, so re-dropping a file (say, after editing its
    // timings) replaces its track instead of stacking a duplicate.
    const at = state.subTracks.findIndex((x) => x.id === t.id);
    if (at >= 0) state.subTracks[at] = t;
    else state.subTracks.push(t);
  }

  state.primaryId = added[0].id;
  if (added.length > 1) state.secondaryId = added[1].id;
  // Never leave both slots on the same track.
  else if (state.secondaryId === state.primaryId) state.secondaryId = NO_TRACK_ID;

  // New text, possibly a new language — every cached parse is stale.
  resetParseState();
  state.language = resolveLanguage();
  activePrimaryIdx = -1;
  activePrimaryParse = null;
  parseAnchorIdx = 0;
  refreshBar();
  if (overlayRefresh) overlayRefresh(true);
  return added;
}

// Drag/drop can carry directories. Walk them with the FileSystem API so a
// dropped folder behaves like the folder picker.
async function filesFromDataTransfer(dt) {
  const items = dt.items ? [...dt.items] : [];
  const entries = items
    .map((it) => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null))
    .filter(Boolean);
  if (!entries.length) return [...dt.files];

  const out = [];
  const walk = (entry) =>
    new Promise((resolve) => {
      if (entry.isFile) {
        entry.file((f) => { out.push(f); resolve(); }, () => resolve());
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const readBatch = () =>
          reader.readEntries(async (batch) => {
            if (!batch.length) return resolve();
            await Promise.all(batch.map(walk));
            readBatch(); // directories page results; keep reading until empty
          }, () => resolve());
        readBatch();
      } else resolve();
    });
  await Promise.all(entries.map(walk));
  return out;
}

// ---------- rendering ----------

const ICON_UPLOAD = `<svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`;
/* Sized for the site's icon chip — a ~24px glyph inside a tinted rounded square,
   the way every feature and action icon is drawn on the web app. */
const ICON_COG = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>`;

// lucide's `audio-lines`, `loader-circle` and `check`: the align button's three
// states.
const ICON_ALIGN = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2 10v3"/><path d="M6 6v11"/><path d="M10 3v18"/><path d="M14 8v7"/><path d="M18 5v13"/><path d="M22 10v3"/></svg>`;
const ICON_LOADER = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>`;
const ICON_CHECK = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`;

// lucide's `bot` — the same glyph the website reader's re-parse control uses
// (`<Bot>` in document-reader.tsx) and the streaming card draws as BOT_SVG, so
// "ask the model about this sentence" looks the same on every surface.
const ICON_BOT = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>`;
async function renderSplash() {
  // Wiping ROOT detaches these but leaves their module refs (and the dispop's
  // document listener) live, so dismiss them properly first.
  dismissFloatingUi();
  ROOT.innerHTML = "";

  const fileInput = el("input", { type: "file", multiple: "", hidden: "", accept: acceptAttr(), onchange: (e) => { ingestFiles(e.target.files); e.target.value = ""; } });
  const dirInput = el("input", { type: "file", hidden: "", webkitdirectory: "", onchange: (e) => { ingestFiles(e.target.files); e.target.value = ""; } });

  // `fileInput` has no button of its own: the Continue watching row opens it.
  const formats = [...VIDEO_EXTS, ...SUB_EXTS].join(", ").toUpperCase();
  const zone = el("div", { class: "dropzone" }, [
    el("div", { class: "dropzone__title" }, "Drag a video & subtitles"),
    el("button", { class: "dropzone__pick", type: "button", onclick: () => dirInput.click() }, "Choose folder"),
    el("div", { class: "dropzone__formats" }, [
      "Supported formats",
      // A button, so the list also opens on a tap and from the keyboard.
      el("button", {
        class: "dropzone__info", type: "button", html: ICON_INFO,
        "aria-label": "Show supported formats", "aria-describedby": "dropzone-formats",
      }),
      el("span", { class: "dropzone__tip", id: "dropzone-formats", role: "tooltip" }, formats),
    ]),
    fileInput,
    dirInput,
  ]);

  // A page of the site, laid out like its Library: a serif title, then rows. It
  // carries no brand block, as the site's sidebar carries none. This is also the
  // one place the study language is picked; the player's toolbar has no flag.
  const head = el("div", { class: "splash__head" }, [
    el("h1", {}, "Watch Video"),
    buildLanguageControl(),
  ]);

  const splash = el("div", { class: "splash" }, [head, zone]);
  // Drag state + drop handling covers the whole window, not just the column.
  const page = el("div", { class: "splashpage" }, [splash]);

  let depth = 0; // dragenter/leave fire per child; count to avoid flicker.
  page.addEventListener("dragenter", (e) => { e.preventDefault(); depth++; zone.classList.add("-dragging"); });
  page.addEventListener("dragover", (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; });
  page.addEventListener("dragleave", (e) => { e.preventDefault(); if (--depth <= 0) { depth = 0; zone.classList.remove("-dragging"); } });
  page.addEventListener("drop", async (e) => {
    e.preventDefault();
    depth = 0;
    zone.classList.remove("-dragging");
    const files = await filesFromDataTransfer(e.dataTransfer);
    ingestFiles(files);
  });

  ROOT.appendChild(page);

  // Piece 2: "continue watching" for the most recent video. Local files have no
  // persistable handle, so we can't silently re-open the file — the row opens
  // the file picker; re-selecting the same file resumes playback.
  const [last, queue] = await Promise.all([readLastPlayed(), readMineQueue()]);
  if (last && last.time > RESUME_MIN) splash.appendChild(buildLastPlayedRow(last, fileInput));

  // Drawn only while the queue holds something, which is rare: a card lands there
  // when neither Anki nor the account could take it. In the desktop and Android
  // apps this row is the only way to those cards.
  if (queue.length) {
    const waiting = queue.filter(isCardPending).length;
    splash.appendChild(el("div", { class: "splash__row" }, [
      el("span", {}, "Mined cards"),
      el("span", { class: "splash__cap" }, waiting ? `${waiting} waiting` : "All in Anki"),
      el("button", { onclick: openMinePanel }, "Open"),
    ]));
  }
  if (!state.user) {
    splash.appendChild(el("div", { class: "splash__row" }, [
      el("span", {}, "Sign in to underline the words you don't know yet"),
      el("button", { onclick: signIn }, "Sign in"),
    ]));
  }
}

function buildLastPlayedRow(last, fileInput) {
  // Entries saved before the length was stored have no bar to draw.
  const percent = last.duration > 0 ? Math.min(100, (last.time / last.duration) * 100) : null;
  return el("div", { class: "splash__section" }, [
    el("h2", { class: "splash__label" }, "Continue watching"),
    el("button", { class: "lastplayed", type: "button", title: last.videoName, onclick: () => fileInput.click() }, [
      el("div", { class: "lastplayed__name" }, baseName(last.videoName)),
      percent === null ? null : el("div", { class: "lastplayed__bar" }, [
        el("span", { style: { width: `${percent}%` } }),
      ]),
      el("div", { class: "splash__cap" },
        `Stopped at ${fmtTime(last.time)}. Choose the same file to resume.`),
    ]),
  ]);
}

function acceptAttr() {
  return [...VIDEO_EXTS, ...SUB_EXTS].map((e) => "." + e).join(",");
}

async function loadVideo(file, tracks) {
  cancelAlign();
  // Reset any previous object URL.
  if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);
  state.videoFile = file;
  state.videoName = file.name;
  state.videoUrl = URL.createObjectURL(file);
  // Keep the dynamic Kazura track in the model, but only expose it in the
  // picker after parsing has produced at least one real sentence translation.
  state.subTracks = [...tracks, {
    id: KAZURA_TRACK_ID,
    kind: "kazura",
    label: "Kazura Translation",
    lang: "",
    cues: [],
    parsed: [],
    inFlight: new Set(),
  }];
  // A new file starts with both subtitle slots on "None" — see
  // dropMissingTrackChoices. Assigned rather than pruned, because the Kazura
  // pseudo-track is in every file's list and a stale secondary pointing at it
  // would survive a prune into a video it has nothing to say about.
  state.primaryId = NO_TRACK_ID;
  state.secondaryId = NO_TRACK_ID;
  state.pendingPrimaryId = "";
  state.pendingSecondaryId = "";
  state.shiftSecondaryOnLoad = "";
  state.audioTracks = [];
  state.audioTypeIndex = 0;
  state.nativeAudioMap = null;
  state.nativeAudioPending = null;
  state.audioSwitching = false;
  state.originalUnplayable = false;
  state.probe = null;
  state.probeState = "idle";
  state.probeError = "";
  state.translatingSubtitles = false;
  state.subtitleTranslationStatus = "";
  state.localVideoHash = "";
  state.creatingLocalCaptions = false;
  state.captionGenerationStatus = "";
  if (state.remuxUrl) { URL.revokeObjectURL(state.remuxUrl); state.remuxUrl = ""; }
  state.videoKey = videoKeyFor(file);
  const saved = await readProgress(state.videoKey);
  if (state.videoFile !== file) return; // another video was picked meanwhile
  state.resumeTime = saved && saved.time > RESUME_MIN ? saved.time : 0;
  // Piece 4: pick the parse language now that we know the primary track.
  resetParseState();
  state.language = resolveLanguage();
  renderPlayer();
  // Ask ffmpeg what's inside the file. Deliberately not awaited: playback and
  // any dropped-in subtitle files work immediately, and the probe only adds
  // audio tracks and embedded subtitles to what's already there.
  probeWithFfmpeg(file);
  // Fingerprint the file for cross-user Whisper-transcript / parse-cache
  // sharing. Cheap (reads a few MB regardless of file size) but still async
  // so it never blocks first paint; PARSE_SENTENCE calls made before it
  // resolves just fall back to the per-user-only default ("").
  hashLocalVideoFile(file).then((hash) => {
    if (state.videoFile !== file) return; // user moved on before this resolved
    state.localVideoHash = hash;
    refreshBar();
  }).catch((e) => console.warn("[Kazura] local video hashing failed:", e));
}

/* Both subtitle slots default to "None" and only the user moves them off it.
 *
 * A local file's tracks arrive from three unrelated places — subtitle files
 * sitting next to the video, in-band tracks the browser exposes after
 * metadata, and the embedded streams the ffmpeg probe finds — so a default
 * pick was really "whichever source answered first", and it kept changing
 * under the user as the later two landed. Nothing is chosen for them now.
 *
 * This still runs whenever the track list changes, but all it does is let go
 * of a slot whose track has gone away, so it can never contradict a pick.
 */
function dropMissingTrackChoices() {
  if (state.primaryId && !primaryTrack()) state.primaryId = NO_TRACK_ID;
  if (state.secondaryId && !trackById(state.secondaryId)) state.secondaryId = NO_TRACK_ID;
}

/* Point the primary slot at a track and drop everything keyed to the old one.
 * Split out of setPrimaryTrack because the failure path has to hand the slot
 * back the same way it was taken. */
function commitPrimaryTrack(id, { aligned = false } = {}) {
  const previousId = state.primaryId;
  state.primaryId = id;
  // Different track means different text and possibly a different language, so
  // every cached parse is stale.
  resetParseState();
  state.language = resolveLanguage();
  activePrimaryIdx = -1;
  activePrimaryParse = null;
  parseAnchorIdx = 0;
  followPrimaryTiming(previousId, aligned);
  // Never leave both slots pointing at the same track.
  if (state.secondaryId === id) state.secondaryId = NO_TRACK_ID;
  const secondary = trackById(state.secondaryId);
  if (secondary?.kind === "translated" && secondary.sourceTrackId !== id) state.secondaryId = NO_TRACK_ID;
  refreshBar();
  if (overlayRefresh) overlayRefresh(true);
}

async function setPrimaryTrack(id) {
  // pendingPrimaryId is "" when nothing is being filled, which is also
  // NO_TRACK_ID — so it is only a guard while it actually holds a track, or
  // picking "None" would match it and return without ever committing.
  if (id === state.primaryId || (state.pendingPrimaryId && id === state.pendingPrimaryId)) return;
  const track = trackById(id);
  // An embedded track carries no cues until ffmpeg demuxes it out. With every
  // track now extracted together in one pass at probe time
  // (ensureAllEmbeddedSubtitles), this is usually already done or nearly
  // done — but while it isn't, the slot stays on "no track" rather than
  // committing to one with nothing to show yet: the picker greys out and
  // reads "Loading…" instead, and the video shows no line at all rather than
  // a shimmer standing in for one. See fillEmbeddedTrackInBackground.
  if (needsEmbeddedCues(track)) {
    await fillEmbeddedTrackInBackground(track, "primary", state.primaryId);
    return;
  }
  commitPrimaryTrack(id);
}

function buildLanguageControl() {
  const activeName = state.language || resolveLanguage();
  const active = languageByName(activeName);
  const control = el("div", { class: "playerlang" });
  const btn = el("button", {
    class: "playerlang__btn",
    title: `Language: ${activeName}`,
    type: "button",
  }, [
    el("span", { class: "playerlang__flag", html: active.svg, "aria-hidden": "true" }),
    el("span", { class: "playerlang__name" }, activeName),
    el("span", { class: "player__dd-caret", html: ICON_CARET }),
  ]);
  const menu = el("div", { class: "playerlang__menu hidden" });

  const names = LANGUAGES.includes(activeName) || !activeName
    ? LANGUAGES
    : [activeName, ...LANGUAGES];
  for (const name of names) {
    const lang = languageByName(name);
    const option = el("button", {
      class: "playerlang__option" + (name === activeName ? " -active" : ""),
      type: "button",
      onclick: async (e) => {
        e.stopPropagation();
        menu.classList.add("hidden");
        document.removeEventListener("click", close);
        await setLanguage(name);
      },
    }, [
      el("span", { class: "playerlang__flag", html: lang.svg, "aria-hidden": "true" }),
      el("span", {}, name),
    ]);
    menu.appendChild(option);
  }

  const close = (e) => {
    if (!control.contains(e.target)) menu.classList.add("hidden");
    document.removeEventListener("click", close);
  };
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = menu.classList.contains("hidden");
    menu.classList.toggle("hidden", !willOpen);
    document.removeEventListener("click", close);
    if (willOpen) setTimeout(() => document.addEventListener("click", close), 0);
  });

  control.append(btn, menu);
  return control;
}

function commitSecondaryTrack(id) {
  state.secondaryId = id;
  if (id && id === state.primaryId) state.primaryId = NO_TRACK_ID;
  refreshBar();
  if (overlayRefresh) overlayRefresh(true);
}

async function setSecondaryTrack(id) {
  // Same "" === NO_TRACK_ID trap as the primary picker — see setPrimaryTrack.
  if (id === state.secondaryId || (state.pendingSecondaryId && id === state.pendingSecondaryId)) return;
  const track = trackById(id);
  // Same "stay on no track while it loads" behavior as the primary picker,
  // for the same reason — see setPrimaryTrack.
  if (needsEmbeddedCues(track)) {
    await fillEmbeddedTrackInBackground(track, "secondary", state.secondaryId);
    return;
  }
  commitSecondaryTrack(id);
}

function subtitleTranslationTrackId(sourceTrack, targetLanguage) {
  return `translated:${sourceTrack.id}:${targetLanguage}`;
}

async function generateSecondarySubtitles() {
  if (state.translatingSubtitles) return;
  const source = primaryTrack();
  if (!source?.cues?.length) {
    state.subtitleTranslationStatus = "Load a primary subtitle track first.";
    refreshProgressUi();
    return;
  }

  const targetLanguage = subtitleTargetLanguage();
  if ((state.language || resolveLanguage()) === targetLanguage) {
    state.subtitleTranslationStatus = `These subtitles are already in ${targetLanguage}.`;
    refreshProgressUi();
    return;
  }
  // Times go on the wire because they are part of the cache identity the server
  // hashes — the YouTube card has always sent them (`_primaryTranslationCues`),
  // and a player that omitted them hashed the same track differently, so one
  // transcript occupied two `subtitle_translations` rows and each surface paid
  // for its own translation of it.
  const cues = source.cues.map((cue, i) => ({
    id: String(i),
    text: cue.text,
    startMs: Math.round((Number(cue.start) || 0) * 1000),
    endMs: Math.round((Number(cue.end) || 0) * 1000),
  }));
  const file = state.videoFile;
  state.translatingSubtitles = true;
  state.subtitleTranslationStatus = `Translating ${cues.length} cues to ${targetLanguage}...`;
  refreshProgressUi();

  try {
    const r = await bg({
      type: "TRANSLATE_SUBTITLES",
      payload: {
        cues,
        sourceLanguage: state.language || resolveLanguage(),
        targetLanguage,
        userId: state.user?.id || null,
        // Same idea as the sliding-window parse: the backend chunks this one
        // request internally to stay under Gemini's token cap, so tell it
        // which cue is nearest the playhead to prioritize that chunk over the
        // rest of a long file.
        anchorIndex: activePrimaryIdx >= 0 ? activePrimaryIdx : parseAnchorIdx,
      },
    });
    if (state.videoFile !== file) return; // another video was picked meanwhile
    if (!r?.ok) throw new Error(r?.error || "Subtitle translation failed");

    const byId = new Map((r.translations || []).map((t) => [String(t.id), String(t.text || "")]));
    const translated = {
      id: subtitleTranslationTrackId(source, targetLanguage),
      kind: "translated",
      label: `${targetLanguage} translation${r.cached ? " (cached)" : ""}`,
      lang: languageNameToCode(targetLanguage),
      cues: source.cues.map((cue, i) => ({ ...cue, text: byId.get(String(i)) || "" })),
      parsed: [],
      inFlight: new Set(),
      sourceTrackId: source.id,
      targetLanguage,
      missingCount: r.missingCount || 0,
    };

    const existing = state.subTracks.findIndex((t) => t.id === translated.id);
    if (existing >= 0) state.subTracks[existing] = translated;
    else {
      const kazuraAt = state.subTracks.findIndex((t) => t.id === KAZURA_TRACK_ID);
      state.subTracks.splice(kazuraAt >= 0 ? kazuraAt : state.subTracks.length, 0, translated);
    }

    state.secondaryId = translated.id;
    // The align button may have moved the primary on while this was translating.
    shiftSecondaryWithPrimary();
    // Same footnote the YouTube card shows: a cue the server could not align,
    // or whose translation it rejected as carrying the neighbouring cue's line,
    // arrives null and paints as a blank line. Say so rather than let it read
    // as a track that simply has nothing there.
    const baseStatus = r.cached
      ? `Loaded cached ${targetLanguage} subtitle track.`
      : `Generated ${targetLanguage} subtitle track.`;
    state.subtitleTranslationStatus = r.missingCount
      ? `${baseStatus} ${r.missingCount} cue${r.missingCount === 1 ? "" : "s"} left untranslated.`
      : baseStatus;
    refreshProgressUi();
  } catch (e) {
    if (state.videoFile !== file) return;
    state.subtitleTranslationStatus = e?.message || String(e);
    state.subtitleError = state.subtitleTranslationStatus;
    refreshProgressUi();
  } finally {
    if (state.videoFile === file) {
      state.translatingSubtitles = false;
      refreshProgressUi();
    }
  }
}

// Generate a primary subtitle track from the video's own audio via Whisper,
// for local files that shipped with no usable subtitles. Mirrors the YouTube
// card's "Create Captions": check the shared transcript cache by content
// fingerprint first (skips the ffmpeg extraction entirely on a hit — see
// hashLocalVideoFile), and only extract + upload audio on a miss.
async function generateLocalCaptions() {
  if (state.creatingLocalCaptions) return;
  if (!state.user?.id) {
    state.captionGenerationStatus = "Sign in to generate captions.";
    refreshProgressUi();
    return;
  }
  const file = state.videoFile;
  if (!file) return;

  state.creatingLocalCaptions = true;
  state.captionGenerationStatus = "Checking for a cached transcript…";
  refreshProgressUi();

  try {
    // The fingerprint is computed async on load; wait for it here rather than
    // fingerprinting twice if the user clicks before it's ready.
    if (!state.localVideoHash) state.localVideoHash = await hashLocalVideoFile(file);
    if (state.videoFile !== file) return; // user moved on while we waited

    const language = state.language || resolveLanguage();
    const check = await bg({
      type: "TRANSCRIBE_VIDEO",
      payload: { localVideoHash: state.localVideoHash, language, userId: state.user.id },
    });

    let rawCues;
    if (check?.ok && check.cached) {
      rawCues = check.cues || [];
    } else {
      if (!ffmpegSupported()) throw new Error("This browser can't run the bundled ffmpeg, which is needed to pull audio out of the file.");
      state.captionGenerationStatus = "Extracting audio…";
      refreshProgressUi();
      const audioBlob = await ffmpegExtractAudioForTranscription(
        file, state.audioTypeIndex,
        (ratio) => { state.captionGenerationStatus = `Extracting audio… ${Math.round(ratio * 100)}%`; refreshProgressUi(); },
      );
      if (state.videoFile !== file) return;
      state.captionGenerationStatus = "Transcribing audio… this can take a few minutes.";
      refreshProgressUi();
      const r = await transcribeAudioFile(audioBlob, {
        localVideoHash: state.localVideoHash, language, userId: state.user.id,
      });
      rawCues = r.cues || [];
    }

    const cues = rawCues
      .map((c) => ({ text: cleanCueText(String(c?.text || "")), start: Number(c?.start) || 0, end: Number(c?.end) || 0 }))
      .filter((c) => c.text && c.end > c.start);
    if (!cues.length) {
      state.captionGenerationStatus = "No speech detected in the audio.";
      state.subtitleError = state.captionGenerationStatus;
      refreshProgressUi();
      return;
    }
    cues.sort((a, b) => a.start - b.start);

    const generated = {
      id: "generated:whisper",
      kind: "generated",
      label: `Generated captions (Whisper)${check?.cached ? " (cached)" : ""}`,
      lang: languageNameToCode(language),
      cues,
      parsed: [],
      inFlight: new Set(),
    };
    const existing = state.subTracks.findIndex((t) => t.id === generated.id);
    if (existing >= 0) state.subTracks[existing] = generated;
    else {
      const kazuraAt = state.subTracks.findIndex((t) => t.id === KAZURA_TRACK_ID);
      state.subTracks.splice(kazuraAt >= 0 ? kazuraAt : state.subTracks.length, 0, generated);
    }
    state.primaryId = generated.id;
    resetParseState();
    state.language = resolveLanguage();
    // Paint (and start tokenizing) the new track now rather than on the next
    // timeupdate — the video is often paused while captions are generated.
    if (overlayRefresh) overlayRefresh(true);
    state.captionGenerationStatus = check?.cached
      ? "Loaded cached transcript."
      : `Generated ${cues.length} caption${cues.length === 1 ? "" : "s"} from audio.`;
    refreshProgressUi();
  } catch (e) {
    state.captionGenerationStatus = e?.message || String(e);
    state.subtitleError = state.captionGenerationStatus;
    refreshProgressUi();
  } finally {
    state.creatingLocalCaptions = false;
    refreshProgressUi();
  }
}

// ---------- aligning the primary track with the audio ----------
//
// Desktop companion only. The engines (ffsubsync, alass, autosubsync) are native
// tools, so the host runs them and this page hands over the video's File and the
// track's text; `window.KazuraDesktop` does not exist in Chrome or on Android,
// and the button is not drawn there. The three results are ordinary tracks held
// in `subTracks` for as long as the video is open. Nothing is written to it.

// The run whose answer is still wanted; anything else that lands is dropped.
let alignRun = null;

function hasAlignedTracks() {
  return state.subTracks.some((t) => t.kind === "aligned" && !t.generating);
}

// Put this run's tracks in the list in place of any earlier ones.
function placeAlignedTracks(aligned) {
  const tracks = state.subTracks.filter((t) => t.kind !== "aligned");
  const kazuraAt = tracks.findIndex((t) => t.id === KAZURA_TRACK_ID);
  tracks.splice(kazuraAt >= 0 ? kazuraAt : tracks.length, 0, ...aligned);
  state.subTracks = tracks;
  dropMissingTrackChoices();
}

// What a press aligns: the primary track, or the track it was made from when it
// is already an aligned one. Re-generating starts from the original timings
// rather than stacking one engine's guess on another's.
function alignSourceTrack() {
  const track = primaryTrack();
  if (track?.kind !== "aligned") return track;
  return trackById(track.sourceTrackId) || track;
}

function cuesToSrt(cues) {
  const pad = (n, width) => String(n).padStart(width, "0");
  const stamp = (seconds) => {
    const ms = Math.max(0, Math.round(seconds * 1000));
    return `${pad(Math.floor(ms / 3600000), 2)}:${pad(Math.floor(ms / 60000) % 60, 2)}`
      + `:${pad(Math.floor(ms / 1000) % 60, 2)},${pad(ms % 1000, 3)}`;
  };
  return cues.map((cue, i) =>
    `${i + 1}\n${stamp(cue.start)} --> ${stamp(cue.end)}\n${cue.text}\n`).join("\n");
}

/* The secondary track moves with the primary: each of its cues takes the shift
 * of the primary cue nearest to it in the old timings. Per cue rather than one
 * number for the file, because the engines also stretch a track and move its
 * parts by different amounts.
 */
const SHIFTED_TRACK_ID = "shifted";

// [{ start, end, shift }] in the old timings, one per primary cue.
function cueShifts(before, after) {
  const pair = (from, to) => ({ start: from.start, end: from.end, shift: to.start - from.start });
  if (before.length === after.length) return before.map((cue, i) => pair(cue, after[i]));
  // An engine may drop cues, usually those pushed before the start of the
  // video, so match by text from the end.
  const shifts = [];
  let i = before.length - 1;
  for (let j = after.length - 1; j >= 0; j--) {
    let k = i;
    while (k >= 0 && before[k].text !== after[j].text) k--;
    if (k < 0) continue;
    shifts.unshift(pair(before[k], after[j]));
    i = k - 1;
  }
  return shifts;
}

function shiftCues(cues, shifts) {
  const gap = (s, t) => (t < s.start ? s.start - t : Math.max(0, t - s.end));
  let at = 0;
  return cues.map((cue) => {
    const mid = (cue.start + cue.end) / 2;
    while (at + 1 < shifts.length && shifts[at + 1].start <= mid) at++;
    while (at > 0 && shifts[at].start > mid) at--;
    const next = shifts[at + 1];
    const { shift } = next && gap(next, mid) < gap(shifts[at], mid) ? next : shifts[at];
    return { ...cue, start: Math.max(0, cue.start + shift), end: cue.end + shift };
  }).filter((cue) => cue.end > cue.start).sort((a, b) => a.start - b.start);
}

// Swap the secondary track for a copy retimed as the aligned primary was. The
// original stays in the picker. Does nothing when there is nothing to shift.
function shiftSecondaryWithPrimary() {
  const primary = primaryTrack();
  const source = primary?.kind === "aligned" ? trackById(primary.sourceTrackId) : null;
  const track = secondaryTrack();
  if (!source || !track?.cues.length || track.id === source.id) return;
  if (track.kind === "aligned" || track.kind === "shifted") return;
  if (track.kind === "translated" && track.sourceTrackId !== source.id) return;
  const shifts = cueShifts(source.cues, primary.cues);
  if (!shifts.length) return;

  const tracks = state.subTracks.filter((t) => t.id !== SHIFTED_TRACK_ID);
  tracks.splice(tracks.indexOf(track) + 1, 0, {
    id: SHIFTED_TRACK_ID,
    kind: "shifted",
    label: `${trackDisplayName(track).name} - shifted with primary`,
    lang: track.lang,
    cues: shiftCues(track.cues, shifts),
    parsed: [],
    inFlight: new Set(),
    sourceTrackId: track.id,
  });
  state.subTracks = tracks;
  state.secondaryId = SHIFTED_TRACK_ID;
}

/* The primary slot has just moved. A shifted secondary belongs to the primary
 * it was shifted for, so it goes back to its original and is shifted again if
 * the new primary is an aligned track too. An unshifted one is only moved by
 * the align button (`aligned`), or by going from the original track to its
 * aligned copy: picking an original by hand is respected otherwise. */
function followPrimaryTiming(previousId, aligned) {
  const shifted = trackById(SHIFTED_TRACK_ID);
  const wasShifted = !!shifted && state.secondaryId === SHIFTED_TRACK_ID;
  if (shifted) {
    state.subTracks = state.subTracks.filter((t) => t !== shifted);
    if (wasShifted) state.secondaryId = trackById(shifted.sourceTrackId) ? shifted.sourceTrackId : NO_TRACK_ID;
  }
  const primary = primaryTrack();
  if (aligned || wasShifted || (previousId && previousId === primary?.sourceTrackId)) {
    shiftSecondaryWithPrimary();
  }
}

// Leaving the video abandons its run.
function cancelAlign() {
  if (!alignRun) return;
  alignRun = null;
  state.aligning = false;
  window.KazuraDesktop.cancelAlign().catch(() => {});
}

/* The methods run one after another and each is usable the moment it is done.
 * The first to finish becomes the primary track and ends the loading state; the
 * rest are listed as `generating`, unselectable, until theirs arrive. They never
 * move the slot, which may be somewhere else by then.
 */
async function alignPrimarySubtitles() {
  const source = alignSourceTrack();
  if (state.aligning || !state.videoFile || !source?.cues.length) return;
  if (hasAlignedTracks() && !confirm("Re-generate aligned subtitle tracks?")) return;

  // Pressed again with methods still to come: the host drops that run for this
  // one, so nothing is generating them any more.
  state.subTracks = state.subTracks.filter((t) => !t.generating);

  const run = {};
  alignRun = run;
  state.aligning = true;
  state.alignStatus = "";
  refreshBar();

  let slots = [];           // one track per method, in the host's order
  const answered = new Set();
  const failed = [];
  const slotFor = ({ engine, label }) => ({
    id: `aligned:${engine}`,
    kind: "aligned",
    label,
    lang: source.lang,
    cues: [],
    parsed: [],
    inFlight: new Set(),
    sourceTrackId: source.id,
    generating: true,
  });

  const land = (answer) => {
    if (answered.has(answer.engine)) return;
    answered.add(answer.engine);
    const id = `aligned:${answer.engine}`;
    const cues = answer.srt
      ? parseSubtitle("srt", answer.srt).sort((a, b) => a.start - b.start) : [];
    if (cues.length) {
      if (!slots.some((t) => t.id === id)) slots.push(slotFor(answer));
      Object.assign(slots.find((t) => t.id === id), { cues, generating: false });
    } else {
      slots = slots.filter((t) => t.id !== id);
      failed.push(answer.label);
    }
    // Until one has worked, the previous set (if any) stays as it is.
    if (!slots.some((t) => !t.generating)) return;
    placeAlignedTracks(slots);
    if (!state.aligning) { refreshBar(); return; }

    state.aligning = false;
    // An embedded track still loading for this slot would take it back.
    state.pendingPrimaryId = "";
    // The manual offset corrected the old timings and would now undo the new.
    if (opts.subOffsetMs) setSubOffsetMs(0);
    // Still loading: it is shifted when its cues arrive.
    state.shiftSecondaryOnLoad = state.pendingSecondaryId;
    commitPrimaryTrack(id, { aligned: true });
  };

  try {
    const result = await window.KazuraDesktop.alignSubtitles(state.videoFile, {
      srt: cuesToSrt(source.cues),
      // The track being listened to, 1-based among the file's audio tracks.
      audioTrack: state.audioTypeIndex + 1,
      subLang: source.lang,
    }, (progress) => {
      if (alignRun !== run) return;
      if (progress.event === "methods") slots = progress.methods.map(slotFor);
      else if (progress.event === "track") land(progress);
      else {
        state.alignStatus = progress.message;
        refreshAlignButton();
      }
    });
    if (alignRun !== run) return;
    (result.tracks || []).forEach(land);
    if (state.aligning) throw new Error("No alignment method produced any subtitles.");
    if (failed.length) state.subtitleError = `Couldn't generate ${failed.join(", ")}.`;
  } catch (e) {
    if (alignRun !== run) return;
    state.subtitleError = `Couldn't align the subtitles: ${e?.message || String(e)}`;
  } finally {
    if (alignRun === run) {
      alignRun = null;
      state.aligning = false;
      // A run that died part-way leaves nothing to wait for.
      state.subTracks = state.subTracks.filter((t) => !t.generating);
      refreshBar();
    }
  }
}

// ---------- what's actually inside the file (ffmpeg.wasm) ----------
// Chrome tells us nothing useful about a local file's tracks, so we ask ffmpeg.
// With WORKERFS this only reads the header, so it's cheap even for a 10 GB mkv.
//
// Runs once per loaded video, in the background: the player is already usable
// with whatever subtitle files the user dropped in, and this only adds to that.
async function probeWithFfmpeg(file) {
  // A fresh batch for this file: see ensureAllEmbeddedSubtitles. Reset before
  // anything else so a second video loaded into the same player session does
  // not reuse the previous file's extraction.
  embeddedSubtitlesPromise = null;
  if (!ffmpegSupported()) {
    state.probeState = "unsupported";
    // Repaint: the pickers were greyed out waiting on this probe
    // (subtitleTracksSettling) and nothing else will tell them it is over.
    refreshBar();
    return;
  }
  state.probeState = "running";
  refreshBar();
  try {
    const probe = await ffmpegProbe(file);
    // A different video may have been loaded while we were probing.
    if (state.videoFile !== file) return;

    state.probe = probe;
    state.audioTracks = probe.audio.map((a) => ({
      typeIndex: a.typeIndex,
      label: a.label,
      language: a.language,
      codec: a.codec,
    }));
    state.probeState = "done";
    readNativeAudioTracks();

    // Register each embedded subtitle track. All of them are pulled out
    // together in one ffmpeg pass below (ensureAllEmbeddedSubtitles) rather
    // than one at a time as each is selected — see that function for why
    // "on demand" used to mean paying the same multi-minute container scan
    // again for every track a user tried.
    let added = false;
    for (const s of probe.subtitle) {
      const id = `embedded:${s.typeIndex}`;
      if (trackById(id)) continue;
      const extractable = ffmpegSubtitleIsText(s.codec);
      state.subTracks.splice(state.subTracks.length - 1, 0, {
        id,
        kind: "embedded",
        label: `${s.label} - embedded${extractable ? "" : " (image-based, can't read)"}`,
        lang: s.language,
        cues: [],
        parsed: [],
        inFlight: new Set(),
        // Filled by ensureAllEmbeddedSubtitles.
        embeddedTypeIndex: s.typeIndex,
        extractable,
        loaded: false,
      });
      added = true;
    }
    if (added) {
      dropMissingTrackChoices();
      // Start the one shared extraction now rather than waiting for a picker
      // to ask for a single track — probe is the one entrance that knows every
      // embedded track at once, and doing it here is what makes picking one
      // from the dropdown usually instant.
      ensureAllEmbeddedSubtitles();
      ensureSelectedEmbeddedCues();
    }
    refreshBar();
  } catch (e) {
    if (state.videoFile !== file) return;
    console.warn("[Kazura] ffmpeg probe failed", e);
    state.probeState = "failed";
    state.probeError = e?.message || String(e);
    refreshBar();
  }
}

/* An embedded track ffmpeg still has to demux out of the container.
 *
 * These are registered empty by the probe, which also starts the shared
 * extraction that fills every one of them at once (ensureAllEmbeddedSubtitles)
 * — a slot pointing at one before that finishes just waits on the same
 * promise rather than triggering its own.
 *
 * Not every kind:"embedded" track is one: the browsers that do expose in-band
 * tracks (Safari) give us theirs through collectEmbeddedTextTracks with the
 * cues already in hand and no `extractable` flag, and image-based streams
 * (PGS/VobSub) can never be filled at all. Both must skip the fill path, or
 * selecting one would commit the slot and then immediately hand it back.
 */
function needsEmbeddedCues(track) {
  return !!(track && track.kind === "embedded" && track.extractable && !track.loaded);
}

/* True while the file's subtitle tracks are still being discovered or filled.
 *
 * A freshly loaded video has both slots on "None" (see dropMissingTrackChoices)
 * before ffmpeg has said what is inside the file, so an enabled picker reading
 * "None" is a claim — "this video has these tracks and you chose none of them" —
 * that is not true yet: the probe adds embedded tracks and the shared extraction
 * fills them tens of seconds later, and a user who opened the menu in that
 * window saw a short list and concluded the file had no subtitles. So both
 * pickers grey out and read "Loading…" until every track that can be processed
 * has been, exactly as they already do for a single track being demuxed.
 *
 * "Processed" means resolved either way: a track whose extraction failed
 * carries `extractError` and is done being waited on, or the pickers would
 * never come back.
 */
function subtitleTracksSettling() {
  if (!state.videoFile) return false;
  // "idle" is the gap between loadVideo's first paint and probeWithFfmpeg
  // setting "running"; both mean the probe has yet to report.
  if (state.probeState === "idle" || state.probeState === "running") return true;
  return state.subTracks.some((t) => t.loading || (needsEmbeddedCues(t) && !t.extractError));
}

async function ensureEmbeddedCues(track) {
  if (!track || track.kind !== "embedded" || track.loaded) return true;
  if (!track.extractable) return false;
  // Every extractable embedded track shares ONE ffmpeg run (see
  // ensureAllEmbeddedSubtitles) — however many tracks or pickers ask, it is
  // the same in-flight promise, and awaiting it fills every track at once.
  await ensureAllEmbeddedSubtitles();
  return !!track.loaded;
}

/* Load an embedded track's cues WITHOUT the picker slot pointing at it yet.
 *
 * `slot` is "primary" or "secondary"; `previousId` is the track to restore if
 * the extraction fails — the slot never left it in the first place, so
 * "restore" only matters on failure. While this runs the slot sits on
 * NO_TRACK_ID: the picker greys out and reads "Loading…" (buildToolbarPrimary/
 * SecondaryDropdown, keyed off pendingPrimaryId/pendingSecondaryId) and the
 * video shows no subtitle line at all, rather than committing to a track with
 * nothing to say yet and papering over that with a shimmer. Resolves once the
 * cues are in hand (slot moved to the track) or extraction failed (slot moved
 * back to previousId).
 */
async function fillEmbeddedTrackInBackground(track, slot, previousId) {
  const isPrimary = slot === "primary";
  const pendingKey = isPrimary ? "pendingPrimaryId" : "pendingSecondaryId";
  const id = track.id;
  if (state[pendingKey] === id) return;   // already running for this slot
  state[pendingKey] = id;
  // Clear the slot now rather than leave the previous track showing: the
  // dropdown already reads "Loading…" from pendingKey, and a stale line from
  // the track being replaced would contradict that.
  if (isPrimary) commitPrimaryTrack(NO_TRACK_ID);
  else commitSecondaryTrack(NO_TRACK_ID);

  let ok = false;
  try {
    ok = await ensureEmbeddedCues(track);
  } catch (_) {
    ok = false;
  }

  // The ffmpeg worker runs jobs serially and each run blocks it synchronously,
  // so this resolves in full even after the user has moved the slot elsewhere
  // (a newer click on this same slot already cleared pendingKey to something
  // else, or to ""). Touching the slot now would be writing over that newer
  // choice — this run's answer just isn't wanted any more, though
  // ensureEmbeddedCues still filled the track's cues for next time.
  if (state[pendingKey] !== id) return;
  state[pendingKey] = "";

  if (!ok || !trackById(id)) {
    // Nothing will ever paint from this track. The reason is already in
    // state.subtitleError — ensureAllEmbeddedSubtitles put it there.
    const fallback = trackById(previousId) && previousId !== id ? previousId : NO_TRACK_ID;
    if (isPrimary) commitPrimaryTrack(fallback);
    else commitSecondaryTrack(fallback);
    return;
  }

  if (isPrimary) commitPrimaryTrack(id);
  else {
    const shift = state.shiftSecondaryOnLoad === id;
    state.shiftSecondaryOnLoad = "";
    state.secondaryId = id;
    if (shift) shiftSecondaryWithPrimary();
    commitSecondaryTrack(state.secondaryId);
  }
}

/* Start the background fill for whichever slot is already pointing at an
 * embedded track with no cues, and wire up its pending-shimmer/fallback UI.
 *
 * Nothing but the pickers moves a slot onto an embedded track now that both
 * default to "None", and a picker routes through fillEmbeddedTrackInBackground
 * itself — so this is the safety net for any slot assigned directly instead.
 * Without it such a slot would paint nothing at all, with no way back: picking
 * that same track from the dropdown returns early on an id that is already
 * selected, so the user would have to select a different track and then select
 * this one again.
 */
function ensureSelectedEmbeddedCues() {
  const primary = trackById(state.primaryId);
  if (needsEmbeddedCues(primary)) fillEmbeddedTrackInBackground(primary, "primary", NO_TRACK_ID);
  const secondary = trackById(state.secondaryId);
  if (needsEmbeddedCues(secondary)) fillEmbeddedTrackInBackground(secondary, "secondary", NO_TRACK_ID);
}

/* Pull every extractable embedded track out of the container in ONE ffmpeg
 * pass, the Working Addon's own approach (its ffmpeg sandbox builds one
 * `-map` per subtitle stream into a single command) and not merely a
 * convenience: extracting even one stream from an interleaved container is a
 * full linear read of the file, so doing this per track — the previous
 * design here — paid that same multi-minute scan again for every track a
 * user tried before settling on one. One shared promise for the whole file;
 * every track's `ensureEmbeddedCues` awaits it, however many ask.
 */
let embeddedSubtitlesPromise = null;

function ensureAllEmbeddedSubtitles() {
  if (embeddedSubtitlesPromise) return embeddedSubtitlesPromise;
  const pending = state.subTracks.filter((t) => needsEmbeddedCues(t));
  if (!pending.length) return Promise.resolve();
  for (const t of pending) t.loading = true;
  refreshBar();
  embeddedSubtitlesPromise = (async () => {
    try {
      const bySrt = await ffmpegExtractAllSubtitles(state.videoFile, pending.map((t) => t.embeddedTypeIndex));
      for (const t of pending) {
        const srt = bySrt[t.embeddedTypeIndex];
        if (srt == null) {
          t.extractError = "no subtitle data extracted";
          continue;
        }
        try {
          const cues = parseSubtitle("srt", srt);
          cues.sort((a, b) => a.start - b.start);
          t.cues = cues;
          t.loaded = true;
          t.label = t.label.replace(/ - embedded.*$/, "") + ` - embedded (${cues.length} lines)`;
        } catch (e) {
          t.extractError = e?.message || String(e);
        }
      }
    } catch (e) {
      // The whole ffmpeg run failed (e.g. couldn't mount the file) rather
      // than one track's stream — every pending track shares that reason.
      console.warn("[Kazura] subtitle extraction failed", e);
      const message = e?.message || String(e);
      for (const t of pending) t.extractError = t.extractError || message;
    } finally {
      for (const t of pending) t.loading = false;
      if (pending.some((t) => t.extractError)) {
        const failed = pending.filter((t) => t.extractError);
        state.subtitleError = `Couldn't extract ${failed[0].label}: ${failed[0].extractError}`;
      }
      refreshBar();
      if (overlayRefresh) overlayRefresh(true);
    }
  })();
  return embeddedSubtitlesPromise;
}

// ---------- tracks the browser owns (legacy path) ----------
// Kept because it costs nothing and works in browsers that DO expose in-band
// tracks (Safari). On Chrome it finds nothing and ffmpeg does the work instead.

function cuesFromTextTrack(tt) {
  const cues = [];
  const list = tt.cues;
  if (!list) return cues;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    // Reuse the same cleaner as file subtitles so embedded tracks get identical
    // treatment for tags, non-speech brackets and speaker labels.
    const text = cleanCueText(c.text || "");
    if (text && c.endTime > c.startTime) cues.push({ start: c.startTime, end: c.endTime, text });
  }
  cues.sort((a, b) => a.start - b.start);
  return cues;
}

// Pull in-band subtitle tracks the element exposes. Returns true if the track
// list changed, so the caller can refresh the pickers.
function collectEmbeddedTextTracks(video) {
  const list = video.textTracks;
  if (!list || !list.length) return false;

  let changed = false;
  for (let i = 0; i < list.length; i++) {
    const tt = list[i];
    if (tt.kind && tt.kind !== "subtitles" && tt.kind !== "captions") continue;
    // Cues stay unpopulated while a track is "disabled"; "hidden" parses them
    // without letting the browser draw its own subtitles over our overlay.
    if (tt.mode === "disabled") tt.mode = "hidden";

    const id = `embedded:${i}`;
    const cues = cuesFromTextTrack(tt);
    const existing = trackById(id);
    if (existing) {
      // Cues can arrive after metadata; keep the longest set we've seen.
      if (cues.length > existing.cues.length) {
        existing.cues = cues;
        existing.parsed = [];
        existing.inFlight = new Set();
        changed = true;
      }
      continue;
    }
    const lang = tt.language || "";
    state.subTracks.splice(state.subTracks.length - 1, 0, {
      id,
      kind: "embedded",
      label: `${tt.label || `Embedded track ${i + 1}`}${lang ? ` (${lang})` : ""} - embedded`,
      lang,
      cues,
      parsed: [],
      inFlight: new Set(),
    });
    changed = true;
    // In-band cues often stream in as playback proceeds rather than all at
    // once, so keep folding in whatever turns up.
    tt.addEventListener("cuechange", () => {
      const t = trackById(id);
      if (!t) return;
      const fresh = cuesFromTextTrack(tt);
      if (fresh.length > t.cues.length) {
        t.cues = fresh;
        refreshBar();
        if (overlayRefresh) overlayRefresh(true);
      }
    });
  }
  return changed;
}

// ---------- audio tracks ----------
//
// Two ways to change track. Where the browser exposes `video.audioTracks` (the
// desktop app turns it on in extension-host.js) the element switches in place, at
// once and at any file size. Everywhere else, and for a track the browser cannot
// decode or does not list, the file is remuxed with the chosen track.

// Which ffmpeg audio stream each of the element's own tracks is, or null when
// that cannot be said for certain. The browser leaves out what it cannot decode
// and numbers the rest from one, and lists only the default track of an mp4, so
// neither position nor id identifies a track by itself.
function nativeAudioTrackMap(list, audio) {
  if (!list?.length) return null;
  const code = (language) => (!language || language === "und" ? "" : language.toLowerCase());
  const tracks = Array.from(list, (track) => code(track.language));
  const playable = audio.filter((stream) => ffmpegBrowserPlaysAudio(stream.codec));
  if (playable.length === tracks.length
      && playable.every((stream, i) => code(stream.language) === tracks[i])) {
    return playable.map((stream) => stream.typeIndex);
  }
  // Fewer than expected: a language that only one stream has still names it.
  const byLanguage = tracks.map((language) => {
    const matches = audio.filter((stream) => language && code(stream.language) === language);
    return matches.length === 1 ? matches[0].typeIndex : -1;
  });
  return !byLanguage.includes(-1) && new Set(byLanguage).size === byLanguage.length ? byLanguage : null;
}

// Needs both the probe and the element's metadata, which land in either order.
// The tracks are the original file's, so not while a remux is loaded.
function readNativeAudioTracks() {
  const list = currentVideo?.audioTracks;
  if (state.nativeAudioMap || state.remuxUrl || !state.probe || !list?.length) return;
  state.nativeAudioMap = nativeAudioTrackMap(list, state.probe.audio);
  // The file's first track is not always the one that plays.
  const playing = Array.from(list).findIndex((track) => track.enabled);
  if (state.nativeAudioMap && playing >= 0) state.audioTypeIndex = state.nativeAudioMap[playing];
  refreshBar();
}

// The seek is not optional. Chromium swaps the decoder and then stalls, picture
// and all, until something seeks.
function enableNativeAudio(video, typeIndex) {
  const wanted = state.nativeAudioMap.indexOf(typeIndex);
  Array.from(video.audioTracks).forEach((track, i) => { track.enabled = i === wanted; });
  video.currentTime = video.currentTime;
}

// True once playback has moved on, false if it is stuck. Paused or left is not
// stuck: there is nothing to wait for.
async function playbackAdvances(video, timeoutMs = 4000) {
  const from = video.currentTime;
  const until = performance.now() + timeoutMs;
  while (performance.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (video !== currentVideo || video.paused || video.ended || video.currentTime !== from) return true;
  }
  return false;
}

// Let the element switch by itself. False means it could not, and the file has to
// be remuxed.
async function tryNativeAudioSwitch(typeIndex) {
  const video = currentVideo;
  if (!video || !state.nativeAudioMap?.includes(typeIndex)) return false;
  if (state.remuxUrl) {
    if (state.originalUnplayable) return false;
    // A remux is on screen: go back to the original, which has this track.
    state.nativeAudioPending = typeIndex;
    const { remuxUrl } = state;
    state.remuxUrl = "";
    loadVideoSource(state.videoUrl, video.currentTime, !video.paused);
    URL.revokeObjectURL(remuxUrl);
  } else if (video.paused) {
    // Switched while paused, the next play stalls whatever is done here, so the
    // switch waits for it. See the `play` listener in renderPlayer.
    state.nativeAudioPending = typeIndex;
  } else {
    state.nativeAudioPending = null;
    enableNativeAudio(video, typeIndex);
    if (!(await playbackAdvances(video))) return false;
  }
  return true;
}

async function applyPendingNativeAudio(video) {
  const typeIndex = state.nativeAudioPending;
  if (typeIndex === null || video !== currentVideo) return;
  state.nativeAudioPending = null;
  enableNativeAudio(video, typeIndex);
  if (!(await playbackAdvances(video)) && state.audioTypeIndex === typeIndex) {
    await remuxToAudioTrack(typeIndex);
  }
}

async function setAudioTrack(typeIndex) {
  if (typeIndex === state.audioTypeIndex || state.audioSwitching) return;
  const file = state.videoFile;
  if (!file || !state.probe) throw new Error("No probe data for this file yet");

  const previous = state.audioTypeIndex;
  state.audioTypeIndex = typeIndex;
  refreshBar();
  if (await tryNativeAudioSwitch(typeIndex)) return;
  // Left, or picked another track, while that was being found out.
  if (state.videoFile !== file || state.audioTypeIndex !== typeIndex) return;
  state.audioTypeIndex = previous;
  await remuxToAudioTrack(typeIndex);
}

// The slow way: rebuild the file with just the chosen audio stream and point the
// element at the result. Streams are copied, not re-encoded, where the codecs
// allow it. Reads the whole file, so a pop-up reports it from start to finish.
//
// Playback carries on with the old track meanwhile and keeps its place.
async function remuxToAudioTrack(typeIndex) {
  const { videoFile: file, probe } = state;
  if (!file || !probe || state.audioSwitching) return;
  const plan = ffmpegPlanRemux(file, probe, typeIndex);
  const title = "Switching audio track…";
  const detail = plan.slow
    ? `${plan.videoCodec || "This video"} has to be re-encoded, which is slow`
    : "Rebuilding the video with the new audio";

  state.audioSwitching = true;
  refreshBar();
  paintAudioToast({ title, detail, percent: null });
  try {
    const blob = await ffmpegRemuxWithAudio(file, probe, typeIndex, (ratio) => {
      if (state.videoFile === file) paintAudioToast({ title, detail, percent: Math.round(ratio * 100) });
    });
    if (state.videoFile !== file) return; // user moved on
    state.nativeAudioPending = null;
    swapVideoSource(blob, currentVideo.currentTime, !currentVideo.paused);
    state.audioTypeIndex = typeIndex;
    paintAudioToast({ title: "Audio track switched", percent: 100, done: true });
  } catch (e) {
    if (state.videoFile !== file) return;
    console.warn("[Kazura] audio track switch failed", e);
    paintAudioToast({ title: "Couldn't switch the audio track", detail: e?.message || String(e), error: true, done: true });
  } finally {
    if (state.videoFile === file) {
      state.audioSwitching = false;
      refreshBar();
    }
  }
}

// { title, detail, percent (null: not known yet), error, done }
function paintAudioToast({ title, detail = "", percent = null, error = false, done = false }) {
  const stage = document.querySelector(".player__stage");
  if (!stage) return;
  let toast = stage.querySelector(".audio-toast");
  if (!toast) {
    toast = el("div", { class: "audio-toast", role: "status" }, [
      el("div", { class: "audio-toast__title" }, [
        el("span", { class: "audio-toast__spinner", html: ICON_LOADER }),
        el("span", { class: "audio-toast__msg" }),
        el("span", { class: "audio-toast__percent" }),
      ]),
      el("div", { class: "audio-toast__detail" }),
      el("div", { class: "audio-toast__bar" }, [el("span", {})]),
    ]);
    stage.appendChild(toast);
  }
  clearTimeout(toast.lingerTimer);
  toast.querySelector(".audio-toast__spinner").hidden = done;
  toast.querySelector(".audio-toast__msg").textContent = title;
  toast.querySelector(".audio-toast__percent").textContent = percent === null || done ? "" : `${percent}%`;
  const detailEl = toast.querySelector(".audio-toast__detail");
  detailEl.textContent = detail;
  detailEl.hidden = !detail;
  const bar = toast.querySelector(".audio-toast__bar");
  bar.hidden = error;
  bar.firstElementChild.style.width = `${percent || 0}%`;
  if (done) toast.lingerTimer = setTimeout(() => toast.remove(), error ? 12000 : 2400);
}

// Point the <video> at a remuxed blob, keeping the playback position.
function swapVideoSource(blob, seekTo, resumePlaying) {
  if (!currentVideo) return;
  if (state.remuxUrl) URL.revokeObjectURL(state.remuxUrl);
  state.remuxUrl = URL.createObjectURL(blob);
  // A previously-shown "can't play this" card no longer applies.
  const err = currentVideo.closest(".player__stage")?.querySelector(".player__error");
  if (err) err.remove();
  loadVideoSource(state.remuxUrl, seekTo, resumePlaying);
}

function loadVideoSource(url, seekTo, resumePlaying) {
  const video = currentVideo;
  // Loading a source puts the speed back to normal.
  const { playbackRate } = video;
  const onReady = () => {
    video.removeEventListener("loadedmetadata", onReady);
    video.playbackRate = playbackRate;
    if (seekTo > 0 && isFinite(video.duration) && seekTo < video.duration) {
      video.currentTime = seekTo;
    }
    if (resumePlaying) video.play().catch(() => {});
    if (overlayRefresh) overlayRefresh(true);
  };
  video.addEventListener("loadedmetadata", onReady);
  video.src = url;
  video.load();
}

// Convert an unplayable container (mkv/avi) into something Chrome can decode,
// keeping the currently selected audio track.
async function convertUnplayable(onStatus) {
  const file = state.videoFile;
  if (!file) throw new Error("No file loaded");
  const say = (t) => { if (onStatus) onStatus(t); };
  if (!state.probe) {
    say("Reading the file…");
    state.probe = await ffmpegProbe(file);
    state.audioTracks = state.probe.audio.map((a) => ({
      typeIndex: a.typeIndex, label: a.label, language: a.language, codec: a.codec,
    }));
    state.probeState = "done";
  }
  const idx = Math.min(state.audioTypeIndex, Math.max(0, state.probe.audio.length - 1));
  say("Converting…");
  const blob = await ffmpegRemuxWithAudio(file, state.probe, idx, (r) => {
    say(`Converting… ${Math.round(r * 100)}%`);
  });
  if (state.videoFile !== file) return;
  state.originalUnplayable = true;
  swapVideoSource(blob, state.resumeTime || 0, false);
  refreshBar();
}

// Switching language invalidates every cached parse (tokenization and
// known/learning status are per-language), so start over from the playhead.
async function setLanguage(name) {
  if (!name || name === state.language) return;
  state.language = name;
  opts.language = name;
  saveOpts();
  if (state.user?.id) {
    const r = await bg({ type: "UPDATE_USER_LANGUAGE", payload: { userId: state.user.id, language: name } });
    if (r?.ok && r.user) state.user = r.user;
  }
  // user_preferences is keyed by (user, language), so the account settings can
  // differ between the language just left and the one just picked.
  refreshPrefs();
  // The word-state store holds one (user, language) at a time, and the lists
  // just changed language too.
  refreshWordStates();
  resetParseState();
  if (overlayRefresh) overlayRefresh(true);
  // resetParseState bumped parseGen, so this starts a fresh run for the new
  // language rather than short-circuiting on the one already done.
  ensureLocalTokenization();
  if (currentVideo) refreshBar();
  else renderSplash();
}

function renderPlayer() {
  dismissFloatingUi();
  ROOT.innerHTML = "";
  replayStopAt = null;
  autoPauseCueIndex = -1;
  // The previous video's frame loop, if renderPlayer is re-entered while one
  // was playing.
  if (stopWatchFrame != null) { cancelAnimationFrame(stopWatchFrame); stopWatchFrame = null; }

  // Deliberately NOT `autoplay`. The primary track still has to be parsed into
  // words before the first lines mean anything.
  //
  // `nofullscreen`: the native button enlarges the <video> alone and leaves the
  // subtitles, the pop-up and the toolbar behind. toggleFullscreen is the one
  // way in.
  const video = el("video", { src: state.videoUrl, controls: "", controlslist: "nofullscreen" });
  video.addEventListener("dblclick", (e) => {
    // The bottom strip is the native controls, where two quick presses are two
    // presses.
    if (e.offsetY < video.clientHeight - NATIVE_CONTROLS_PX) toggleFullscreen();
  });
  bindFullscreenCorner(video);
  currentVideo = video;
  keepKeysOnVideo(video);

  // Subtitle overlay (piece 3): the target-language line, and one translation
  // line below it. The translation's SOURCE is whatever the secondary picker
  // points at — another subtitle track, or Kazura's own translation — so
  // there's a single slot rather than two competing lines.
  const primaryLine = el("div", { class: "subov__line subov__primary hidden" });
  const secondaryLine = el("div", { class: "subov__line subov__secondary hidden" });
  // Transcribing a film's audio and translating a whole subtitle file both take
  // long enough — often minutes — that without a sign of life they read as
  // "nothing happened". This is the same shimmer the advanced mine-card editor
  // shows while it captures (`.sntc-skel`, defined once in word-popup.css),
  // placed where the line being made will land. Deliberately an extra line
  // rather than a replacement: a translation in flight often still has a
  // Kazura contextual translation to show, and hiding real text to prove we
  // are busy is the wrong trade.
  const pendingLine = el("div", { class: "subov__line subov__pending hidden" }, [
    el("span", { class: "sntc-skel subov__pending-bar" }),
  ]);
  const overlay = el("div", { class: "subov" }, [primaryLine, secondaryLine, pendingLine]);

  // The overlay hangs in its own full-stage frame rather than straight off the
  // stage: the frame is the container the subtitle type is sized against (see
  // `.subov-frame` in player.css), and the stage cannot be that container
  // without becoming the containing block for the fixed-position word pop-up
  // mounted inside it.
  const stage = el("div", { class: "player__stage" }, [
    video,
    el("div", { class: "subov-frame" }, [overlay]),
  ]);

  // Piece 6: restore the saved box position/appearance and make it draggable.
  subOverlayEl = overlay;
  applySubStyle(overlay);
  enableSubDrag(overlay, stage);
  enableHoverPause(overlay);

  const risky = RISKY_VIDEO_EXTS.includes(ext(state.videoName));
  video.addEventListener("error", () => showPlaybackError(stage, risky));
  video.addEventListener("loadedmetadata", readNativeAudioTracks);
  video.addEventListener("play", () => applyPendingNativeAudio(video));

  // In-band subtitle tracks can show up after metadata, or mid-playback.
  if (video.textTracks) {
    video.textTracks.addEventListener("addtrack", () => {
      if (!collectEmbeddedTextTracks(video)) return;
      dropMissingTrackChoices();
      refreshBar();
      if (overlayRefresh) overlayRefresh(true);
    });
  }

  // Dismissing the word pop-up (click outside, Escape) is the shared
  // component's job — see extension/word-popup.js — so there is nothing to bind
  // here. It listens on the document, which also covers clicks off the stage.

  // Repaint only when what's on screen actually changes — `force` covers a
  // parse result landing on the current cue, and option/track changes.
  let lastPi = -2, lastSText = null, lastSMode = null;
  const syncOverlay = (force = false) => {
    const t = video.currentTime;
    // Cue times are looked up in "subtitle file" time, which is the video's
    // playhead corrected by the manual sync offset — see subOffsetSeconds.
    const subT = t - subOffsetSeconds();
    const p = primaryTrack(), s = secondaryTrack();
    const pi = p ? findActiveCueIndex(p.cues, subT) : -1;

    activePrimaryIdx = pi;
    if (p) parseAnchorIdx = pi >= 0 ? pi : upcomingCueIndex(p.cues, subT);

    if (force || pi !== lastPi) {
      // Only a genuine cue change invalidates the popup. A `force` repaint
      // (a parse result landing, or a toggle) must NOT close it — mining
      // re-parses the line it just mined, and that would yank the popup out
      // from under the user mid-action.
      const cueChanged = pi !== lastPi;
      lastPi = pi;
      if (cueChanged) closeWordPopup();
      if (pi < 0) {
        primaryLine.textContent = "";
        primaryLine.classList.add("hidden");
        activePrimaryParse = null;
      } else {
        // Tokenize on demand: the idle pass usually got here first, but a seek
        // can land on a cue it has not reached yet, and local tokenization is
        // cheap enough to do inline rather than paint the line as plain text
        // and repaint it a moment later.
        //
        // Held onto rather than re-derived, because a cue that cannot be cached
        // yet (a segmented language before its lemma table loads) hands back a
        // FRESH parse on every call — and the shift-drag lookup has to read the
        // same object the line was painted from, since that is the one the
        // pop-up upgrades in place.
        activePrimaryParse = localParseCue(pi);
        renderCueInto(primaryLine, p.cues[pi], activePrimaryParse);
        primaryLine.classList.remove("hidden");
      }
    }

    // The translation line. Compared on the resulting TEXT rather than a cue
    // index, because the Kazura source follows the primary cue and arrives
    // asynchronously — an index comparison would miss it landing.
    // Which of the cog's two modes this line gets is a property of the LINE,
    // so it is resolved on every pass rather than cached with the option.
    const mode = translationModeFor(pi >= 0 ? p?.parsed[pi] : null);
    let sText = "";
    if (mode !== "off") {
      if (secondaryIsKazura()) {
        sText = (pi >= 0 && p?.parsed[pi]?.sentence_translation) || "";
      } else if (s) {
        const si = findActiveCueIndex(s.cues, subT);
        sText = si >= 0 ? s.cues[si].text : "";
      }
    }
    if (force || sText !== lastSText || mode !== lastSMode) {
      lastSText = sText;
      lastSMode = mode;
      secondaryLine.textContent = sText;
      secondaryLine.classList.toggle("hidden", !sText);
      // Blurred until hovered, so you attempt the target language
      // first instead of reading the translation reflexively.
      secondaryLine.classList.toggle("-blur", !!sText && mode === "blur");
    }

    // Outside the change guards above: these flags flip while the video may be
    // paused, so the paint has to happen on the forced calls from
    // generateLocalCaptions / generateSecondarySubtitles rather than waiting
    // for the next timeupdate.
    // Extracting an embedded track (pendingPrimaryId/pendingSecondaryId) does
    // NOT show here, deliberately: that slot sits on NO_TRACK_ID while it
    // loads rather than committing early, so there is no track "with nothing
    // to say right now" for a shimmer to stand in for — the picker's own
    // greyed-out "Loading…" is the only loading indicator for that case. See
    // fillEmbeddedTrackInBackground.
    const pendingLabel =
      state.creatingLocalCaptions ? "Generating captions"
      : state.translatingSubtitles ? "Translating captions"
      : "";
    pendingLine.classList.toggle("hidden", !pendingLabel);
    pendingLine.classList.toggle("-primary", !!state.creatingLocalCaptions);
    if (pendingLabel) pendingLine.setAttribute("aria-label", pendingLabel);

    // The robot describes the line that is up, so it changes with the line.
    refreshParseButton();

    // Start the tokenizer for a track it has not seen, then keep its idle pass
    // running. `ensureLocalTokenization` is a no-op once it has run for this
    // (parse generation, track, language), so the repaint it triggers on the
    // first call — `tokenizeTrackLocally` ends by refreshing the overlay, which
    // IS this function — re-enters here exactly once and does nothing.
    if (canParse()) {
      ensureLocalTokenization();
      pumpLocalTokenize();
    }
  };
  overlayRefresh = syncOverlay;

  // Progress saving (piece 2), throttled so we're not hammering storage.
  let lastSaveMs = 0;
  // Captured, not read from `state`: a replaced <video> still fires `pause`, by
  // which time `state` names the next video.
  const { videoKey, videoName } = state;
  const saveNow = () => { if (currentVideo === video) writeProgress(videoKey, videoName, video.currentTime, video.duration); };
  const saveThrottled = () => { const now = Date.now(); if (now - lastSaveMs > 4000) { lastSaveMs = now; saveNow(); } };

  // Both stop points — the replay window and "Pause after each subtitle line" —
  // are checked here, and the check runs per animation frame while the video
  // plays rather than on `timeupdate`. `timeupdate` fires about four times a
  // second, so a stop point AUTO_PAUSE_LEAD_S (0.1s) before the cue's end was
  // routinely noticed a quarter of a second late, i.e. after the line had
  // already left the screen — the very thing the lead exists to prevent.
  // Whatever slop is left is taken out by snapping the playhead back onto the
  // stop point, so the pause always lands with the line still up.
  const applyStopPoints = () => {
    let stopped = false;
    if (replayStopAt != null && video.currentTime >= replayStopAt) {
      const at = replayStopAt;
      replayStopAt = null;
      video.pause();
      if (video.currentTime > at + STOP_SNAP_TOLERANCE_S) video.currentTime = at;
      stopped = true;
    }
    const activeCue = primaryTrack()?.cues[activePrimaryIdx];
    // cuePauseTime is in subtitle-file time; shift it into video time before
    // comparing it against the playhead (see subOffsetSeconds).
    const pauseAt = activeCue ? cuePauseTime(activeCue) + subOffsetSeconds() : 0;
    if (prefs.videoPauseAfterLine && activeCue && activePrimaryIdx !== autoPauseCueIndex
        && video.currentTime >= pauseAt) {
      autoPauseCueIndex = activePrimaryIdx;
      video.pause();
      if (video.currentTime > pauseAt + STOP_SNAP_TOLERANCE_S) {
        video.currentTime = pauseAt;
      }
      stopped = true;
    }
    return stopped;
  };

  // Only runs while playing, and stops itself the moment it pauses the video,
  // so an idle player costs nothing.
  const watchStopPoints = () => {
    stopWatchFrame = null;
    if (video.paused || video.ended) return;
    const stopped = applyStopPoints();
    if (stopped) { syncOverlay(); return; }
    stopWatchFrame = requestAnimationFrame(watchStopPoints);
  };
  const startStopWatch = () => {
    if (stopWatchFrame != null || video.paused || video.ended) return;
    stopWatchFrame = requestAnimationFrame(watchStopPoints);
  };
  const cancelStopWatch = () => {
    if (stopWatchFrame != null) cancelAnimationFrame(stopWatchFrame);
    stopWatchFrame = null;
  };
  video.addEventListener("play", startStopWatch);
  video.addEventListener("playing", startStopWatch);
  video.addEventListener("pause", cancelStopWatch);
  video.addEventListener("ended", cancelStopWatch);

  video.addEventListener("timeupdate", () => {
    // Backstop for the frame loop above: a background tab throttles rAF to a
    // crawl (or stops it), and `timeupdate` keeps firing there.
    applyStopPoints();
    syncOverlay();
    saveThrottled();
  });
  video.addEventListener("seeked", () => syncOverlay());
  video.addEventListener("pause", saveNow);
  video.addEventListener("ended", saveNow);

  // Sample the watch-time tracker on the transitions as well as its own
  // heartbeat, so a pause is credited to the millisecond it happened rather
  // than rounded to the next 5-second beat.
  const sampleWatchTime = () => watchTime?.sample();
  video.addEventListener("play", sampleWatchTime);
  video.addEventListener("playing", sampleWatchTime);
  video.addEventListener("pause", sampleWatchTime);
  video.addEventListener("ended", sampleWatchTime);
  video.addEventListener("timeupdate", sampleWatchTime);

  video.addEventListener("loadedmetadata", () => {
    // Some containers fail silently (no error event, but no decodable video).
    if (video.videoWidth === 0 && video.videoHeight === 0) { showPlaybackError(stage, risky); return; }

    // Tracks the browser owns only exist once metadata is in (Safari); on Chrome
    // this finds nothing and the ffmpeg probe kicked off in loadVideo does it.
    if (collectEmbeddedTextTracks(video)) dropMissingTrackChoices();
    refreshBar();
    if (state.resumeTime > RESUME_MIN && state.resumeTime < video.duration - RESUME_END_PAD) {
      video.currentTime = state.resumeTime;
      showPlayerToast(stage, `Resumed at ${fmtTime(state.resumeTime)}`);
      // Once: an audio track switch loads another source into this element.
      state.resumeTime = 0;
    }
    syncOverlay(true);
  });

  barEl = buildBar();
  playerEl = el("div", { class: "player" + (opts.barPinned ? " -barpinned" : "") },
    [barEl, stage, buildBarPeek()]);
  ROOT.appendChild(playerEl);

  // Subtitles can be attached mid-film by dropping them on the video, and the
  // arrow keys step between cues. Both need the stage and the <video>, so they
  // are wired here rather than at boot.
  enablePlayerFileDrop(playerEl, stage);
  installCueHotkeys();
}

// ---------- drop files onto the playing video ----------
// Finding better subtitles halfway through a film shouldn't mean going back to
// the splash and re-picking the video, so the player view accepts drops too.

function dragHasFiles(dt) {
  // Dragged text and links also fire these events; only react to real files, or
  // the overlay flashes when the user drags a word out of the subtitle box.
  return !!dt && [...(dt.types || [])].includes("Files");
}

function enablePlayerFileDrop(root, stage) {
  stage.appendChild(el("div", { class: "dropover" }, [
    el("div", { class: "dropover__box" }, [
      el("div", { class: "dropover__icon", html: ICON_UPLOAD }),
      el("div", { class: "dropover__title" }, "Drop to attach subtitles"),
      el("div", { class: "dropover__hint" },
        `${SUB_EXTS.map((e) => "." + e).join(" · ")} — or drop a video to switch films`),
    ]),
  ]));

  let depth = 0; // dragenter/leave fire per child; count to avoid flicker.
  const hide = () => { depth = 0; root.classList.remove("-dropping"); };

  root.addEventListener("dragenter", (e) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    depth++;
    root.classList.add("-dropping");
  });
  root.addEventListener("dragover", (e) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  });
  root.addEventListener("dragleave", (e) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (--depth <= 0) hide();
  });
  root.addEventListener("drop", async (e) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    hide();
    const list = (await filesFromDataTransfer(e.dataTransfer)).filter((f) => f && f.name);
    if (!list.length) return;

    // A dropped video means "play this instead" — the same thing it means on the
    // splash — so hand the whole drop to the normal intake and let it pair subs.
    if (list.some((f) => VIDEO_EXTS.includes(ext(f.name)))) {
      ingestFiles(list);
      return;
    }

    const subFiles = list.filter((f) => SUB_EXTS.includes(ext(f.name)));
    if (!subFiles.length) {
      showPlayerToast(stage, "Nothing there Kazura can read — drop a subtitle or video file.", true);
      return;
    }
    const added = await attachSubtitleFiles(subFiles);
    if (!added.length) {
      showPlayerToast(stage, `Couldn't read any cues from ${subFiles.map((f) => f.name).join(", ")}.`, true);
      return;
    }
    const names = added.map((t) => t.name).join(", ");
    showPlayerToast(stage, added.length > 1
      ? `Attached ${names} — first as subtitles, second as translation.`
      : `Attached ${names}.`);
  });
}

// ---------- cue-step hotkeys ----------
// The local player steps by subtitle with the arrow keys, which is how you
// re-listen to a line you didn't catch. Bound on the document rather than the
// <video> so it works whatever has focus, and installed once for the page.
let cueHotkeysInstalled = false;

// Pressing Left partway into a line replays that line; pressing it again from
// near the line's start goes back a line. Without this window, replaying a line
// would be impossible — Left would always skip past it. A replay stops
// AUTO_PAUSE_LEAD_S before the cue's end, which is well outside this window, so
// repeated presses keep repeating the same line rather than walking backwards.
const CUE_REPLAY_GRACE = 0.4;

// Chrome's own control strip, along the bottom of the <video>.
const NATIVE_CONTROLS_PX = 90;
// How long Chrome leaves the strip up after a touch while the film plays.
const TOUCH_CONTROLS_MS = 3000;

/* Fullscreen is the whole page root, not the <video> and not the stage: the
 * Settings and Mined cards panels mount on the root, and an element outside the
 * fullscreen one is not drawn at all. */
function toggleFullscreen() {
  const change = document.fullscreenElement ? document.exitFullscreen() : ROOT.requestFullscreen();
  change.catch((e) => console.warn("[Kazura] fullscreen failed:", e));
}

/* The fullscreen button is drawn BY the browser's control strip (a background
 * on its panel, in player.css), so it fades in and out exactly as the strip
 * does; the presses are read here, off the <video>. An element of ours laid
 * over that corner would take the pointer off the <video>, and Chrome fades the
 * strip the moment that happens. */
function bindFullscreenCorner(video) {
  const inCorner = (e) => {
    // Read each time: the strip has a larger size on a wide video.
    const style = getComputedStyle(video);
    const px = (name) => parseFloat(style.getPropertyValue(name)) || 0;
    const x = video.clientWidth - e.offsetX - px("--fs-right");
    const y = video.clientHeight - e.offsetY - px("--fs-bottom");
    const size = px("--fs-size");
    return x >= 0 && x <= size && y >= 0 && y <= size;
  };
  const hover = (on) => {
    if (video.classList.contains("-fullscreen-hover") === on) return;
    video.classList.toggle("-fullscreen-hover", on);
    if (on) video.title = "Fullscreen (F)";
    else video.removeAttribute("title");
  };
  // A mouse cannot reach the corner without bringing the strip up, but a finger
  // can: its first tap only shows the strip. Read on pointerup because Chrome
  // sends no click for a touch on a <video> with controls.
  let lastTouch = -Infinity;
  let pressed = false;
  video.addEventListener("pointerdown", (e) => {
    const shown = e.pointerType !== "touch" || video.paused || e.timeStamp - lastTouch < TOUCH_CONTROLS_MS;
    pressed = e.button === 0 && shown && inCorner(e);
    if (e.pointerType === "touch") lastTouch = e.timeStamp;
  });
  video.addEventListener("pointermove", (e) => hover(e.pointerType !== "touch" && inCorner(e)));
  video.addEventListener("pointerleave", () => hover(false));
  video.addEventListener("pointerup", (e) => {
    if (pressed && inCorner(e)) toggleFullscreen();
    pressed = false;
  });
}

function installCueHotkeys() {
  if (cueHotkeysInstalled) return;
  cueHotkeysInstalled = true;
  // Capture phase: <video controls> handles arrows itself (±5s) once focused, and
  // we have to win before it does.
  document.addEventListener("keydown", onCueHotkey, true);
}

// Chromium keeps a native control's key and click events inside the <video>'s
// shadow tree: once Play has been clicked, no listener of ours, capture phase
// included, sees another key. The page cannot see that click either, so focus is
// handed back to the <video> on the control's effect. Not on pointer movement:
// losing focus closes the native overflow menu before a row can be pressed.
function keepKeysOnVideo(video) {
  const reclaim = () => { if (document.activeElement === video) video.focus({ preventScroll: true }); };
  for (const type of ["play", "pause", "seeked", "volumechange", "ratechange"]) video.addEventListener(type, reclaim);
}

function isTypingTarget(node) {
  const tag = node?.tagName;
  return tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || node?.isContentEditable;
}

function onCueHotkey(e) {
  if ((e.key === "f" || e.key === "F") && currentVideo && !e.repeat
      && !isTypingTarget(e.target) && !e.ctrlKey && !e.metaKey && !e.altKey
      && !document.querySelector(".smce-overlay")) {
    e.preventDefault();
    toggleFullscreen();
    return;
  }
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  // Never steal arrows from the deck-name field or a language picker, and leave
  // the ctrl/meta/shift variants (word-by-word, native shortcuts) alone.
  if (isTypingTarget(e.target) || e.ctrlKey || e.metaKey || e.shiftKey) return;
  // The mining card editor's trim handles nudge by 0.05s with the same two
  // keys (see bindWaveHandle in mining.js). Checked by presence rather than by
  // event target: it is a modal, so while it is up the arrows belong to it
  // whether or not a handle happens to hold focus, and seeking the video
  // behind it would be nonsense either way.
  if (document.querySelector(".smce-overlay")) return;

  // Alt+Left/Alt+Right adjust the manual subtitle sync offset instead of
  // stepping cues — a whole different gesture, so it is handled before the
  // rest of this function reads `currentVideo`/the primary track at all. This
  // is the local player's own file sync, so it does not exist on the
  // streaming card (content.js) and never touches YouTube/Bilibili subtitles.
  if (e.altKey) {
    e.preventDefault();
    e.stopPropagation();
    adjustSubOffset(e.key === "ArrowRight" ? SUB_OFFSET_STEP_MS : -SUB_OFFSET_STEP_MS);
    return;
  }

  const video = currentVideo;
  const track = primaryTrack();
  if (!video || !track?.cues.length) return;

  // Cue times are the subtitle file's own times, so the playhead is corrected
  // by the sync offset before comparing it against them (see
  // subOffsetSeconds). seekIntoCue re-applies the offset when converting a
  // cue time back into a video seek, so it is not doubled here.
  const t = video.currentTime - subOffsetSeconds();
  const cues = track.cues;

  if (e.key === "ArrowRight") {
    const target = nextCueStart(cues, t);
    if (target === null) return;
    e.preventDefault();
    e.stopPropagation();
    // Stepping forward abandons any replay window: the stop point belongs to
    // the line just left, and with playback resumed below it would otherwise
    // pause the new line on its very first frame.
    replayStopAt = null;
    seekIntoCue(video, target);
    // A paused video is started again — a step forward from a stopped line
    // ("Pause after each subtitle line", the hover pause, or a Left replay
    // that ran out) is a request to hear the next one, not just to look at
    // it. A playing video is left playing; nothing is ever paused here. The
    // "play" listener in enableHoverPause releases the hover's ownership.
    if (video.paused) video.play().catch(() => {});
    if (overlayRefresh) overlayRefresh(true);
    return;
  }

  // Left is a replay, not a bare seek: it plays the line it lands on and stops
  // just short of that line's end, which is the toolbar replay button's whole
  // behaviour (playCueToItsEnd, shared with it). That stop is also what makes
  // the key repeatable — playback ends AUTO_PAUSE_LEAD_S before the cue's end,
  // which is past CUE_REPLAY_GRACE, so the next press asks prevCueIndex about
  // the same line and gets it again. Left used to leave the video paused
  // wherever it was, so re-hearing a line took a press and then a play.
  const idx = prevCueIndex(cues, t);
  e.preventDefault();
  e.stopPropagation();
  if (idx < 0) {
    // Before the first line: rewind to the top, with nothing to replay. Any
    // pending stop point belongs to the line just left, so drop it.
    replayStopAt = null;
    autoPauseCueIndex = -1;
    video.currentTime = 0;
    if (overlayRefresh) overlayRefresh(true);
    return;
  }
  playCueToItsEnd(cues[idx]);
}

// Nudge inside the cue: seeking exactly to `start` can land a frame early and
// leave the line hidden until the next timeupdate. `start` is a cue's own
// (subtitle-file) time, so the manual sync offset is added here to land on
// the video time that actually shows it — see subOffsetSeconds.
function seekIntoCue(video, start) {
  const target = start + subOffsetSeconds() + 0.001;
  video.currentTime = Math.min(Math.max(0, target), video.duration || Infinity);
}

function nextCueStart(cues, t) {
  for (let i = 0; i < cues.length; i++) if (cues[i].start > t + 0.001) return cues[i].start;
  return null; // already at or past the last line
}

// The cue Left lands on, as an index rather than a time, because the caller
// replays it — and a replay needs the cue's end as well as its start. -1 means
// there is no line back there (rewind to the top instead).
function prevCueIndex(cues, t) {
  // Inside a line and past the grace window -> restart this line.
  const active = findActiveCueIndex(cues, t);
  if (active >= 0 && t - cues[active].start > CUE_REPLAY_GRACE) return active;
  const from = active >= 0 ? cues[active].start : t;
  for (let i = cues.length - 1; i >= 0; i--) if (cues[i].start < from - 0.001) return i;
  return -1; // before the first line
}

/* ---------- One-time analyzer download ----------
 *
 * Japanese and Korean cannot be segmented at all until 17 MB / 41.6 MB of
 * dictionary has arrived (analyzer-assets.js), and until it does the subtitle
 * line paints as plain, unclickable text. background.js downloads it on
 * install, on browser startup and when the study language changes, so this is
 * normally a cache lookup that says "ready" and shows nothing.
 *
 * Unlike the streaming card — which puts this in its toolbar because it is four
 * subtitle rows tall and `overflow: hidden` — the player has a whole stage, so
 * it gets the same pill every other one-off notice uses. It does NOT auto-fade:
 * `showPlayerToast` clears itself after ~4.5s, which is right for "Resumed at"
 * and wrong for a download measured in tens of seconds. It is mounted in
 * `.player__stage` rather than <body> for the reason the word pop-up is: a
 * body-mounted node disappears when the stage goes fullscreen.
 *
 * The wording and the arithmetic come from analyzer-status.js, shared with the
 * card and the extension popup.
 */
let analyzerToastUnsub = null;

function paintAnalyzerToast(view) {
  const stage = document.querySelector(".player__stage");
  if (!stage) return;
  let toast = stage.querySelector(".analyzer-toast");
  if (!view) {
    if (toast) toast.remove();
    return;
  }
  if (!toast) {
    toast = el("div", { class: "analyzer-toast" }, [
      el("div", { class: "analyzer-toast__msg" }, ""),
      el("div", { class: "analyzer-toast__bar" }, [el("span", {})]),
    ]);
    stage.appendChild(toast);
  }
  toast.classList.toggle("-error", !!view.error);
  toast.querySelector(".analyzer-toast__msg").textContent = view.title;
  const bar = toast.querySelector(".analyzer-toast__bar");
  // No denominator yet (the first frame precedes every response header) — a bar
  // pinned at zero reads as stuck, so show the sentence on its own.
  bar.style.display = view.percent === null ? "none" : "";
  if (view.percent !== null) bar.firstElementChild.style.width = `${view.percent}%`;
  if (view.done) {
    // Long enough to read the tick (or the failure), then out of the way.
    const linger = view.error ? 8000 : 2400;
    setTimeout(() => { if (toast.isConnected) toast.remove(); }, linger);
  }
}

async function watchAnalyzerSetup(language) {
  if (analyzerToastUnsub) { analyzerToastUnsub(); analyzerToastUnsub = null; }
  paintAnalyzerToast(null);
  if (!window.KazuraAnalyzerStatus) return;

  const status = await KazuraAnalyzerStatus.check(language);
  if (!status.needed || status.ready) return;

  const paint = (frame) => {
    // A frame for a language the user has since switched away from would leave
    // the wrong download on the stage.
    if (frame.language && frame.language !== state.language) return;
    const view = KazuraAnalyzerStatus.describe(frame, language);
    if (!view) return;
    paintAnalyzerToast(view);
    if (view.done && analyzerToastUnsub) { analyzerToastUnsub(); analyzerToastUnsub = null; }
  };

  paint(status.progress && status.progress.phase !== "idle"
    ? status.progress
    : { phase: "downloading", language, loaded: 0, total: 0 });
  analyzerToastUnsub = KazuraAnalyzerStatus.subscribe(paint);
}

function showPlayerToast(stage, msg, isError = false) {
  if (isError) {
    state.subtitleError = msg;
    refreshBar();
    return;
  }
  const old = stage.querySelector(".resume-toast");
  if (old) old.remove();
  const toast = el("div", { class: "resume-toast" + (isError ? " -error" : "") }, [
    el("span", { class: "resume-toast__msg" }, msg),
    el("button", { class: "resume-toast__x", title: "Dismiss", "aria-label": "Dismiss", html: ICON_X, onclick: () => toast.remove() }),
  ]);
  stage.appendChild(toast);
  setTimeout(() => { if (toast.isConnected) toast.classList.add("-fade"); }, 4200);
  setTimeout(() => { if (toast.isConnected) toast.remove(); }, 4800);
}

// Manual toolbar controls; the same replay action remains beside the chevron
// while the toolbar is collapsed.
const ICON_DOUBLE_V = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 8 12 14 18 8"/><polyline points="6 14 12 20 18 14"/></svg>`;
const ICON_REPLAY = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>`;
/* The streaming card's `CARET_SVG` (content.js) — lucide `chevron-down`. The
   dropdowns used to close on a "⌄" character, which rendered at whatever
   size and weight the font gave it. */
const ICON_CARET = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`;
const ICON_INFO = `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 10v6"/><path d="M12 7h.01"/></svg>`;

// Play one cue from its start and stop just short of its own end — the "pause
// after this subtitle line plays" arming that both the toolbar's replay button
// and the Left hotkey use (see onCueHotkey). One function so the two gestures
// cannot drift: a line replayed by the key has to stop where a line replayed by
// the button stops, or pressing the key twice would step onto the next line.
function playCueToItsEnd(cue) {
  if (!cue || !currentVideo) return;
  // Stop just short of the cue's own end, so the line — and its clickable
  // words — is still on screen when playback stops, and a second press replays
  // this same line rather than the next one. The floor keeps a cue shorter
  // than the lead from stopping on the very frame it started.
  replayStopAt = Math.max(cuePauseTime(cue), cue.start + STOP_SNAP_TOLERANCE_S) + subOffsetSeconds();
  // The line is being heard again from the top, so "Pause after each subtitle
  // line" gets to fire on it again too.
  autoPauseCueIndex = -1;
  seekIntoCue(currentVideo, cue.start);
  currentVideo.play().catch(() => {});
  if (overlayRefresh) overlayRefresh(true);
}

function replaySubtitleLine() {
  playCueToItsEnd(primaryTrack()?.cues[activePrimaryIdx]);
}

// Put the playhead back at the start of the cue a card was made from, once the
// mining editor is done with it. Same reasoning — and the same behaviour — as
// the streaming card's rewindToCueStart in content.js: editing a card takes
// long enough that the line which prompted it needs picking up again, and the
// top of that line is where the thought resumes. A rewind only; whatever was
// playing or paused stays that way, and the replay button is right there for
// hearing it again.
//
// A pending replay window is dropped and auto-pause re-armed, so playing on
// from here behaves like the first time through this cue rather than stopping
// at a boundary the mine left behind.
function rewindToCueStart(cue) {
  if (!cue || !currentVideo) return;
  replayStopAt = null;
  autoPauseCueIndex = -1;
  currentVideo.currentTime = cue.start + subOffsetSeconds();
  if (overlayRefresh) overlayRefresh(true);
}

async function saveVideoPreference(patch) {
  prefs = { ...prefs, ...patch };
  stampPrefs();
  if (!state.user?.id) return;
  const r = await bg({
    type: "SET_USER_PREFS",
    payload: { userId: state.user.id, language: prefsLanguage(), patch },
  });
  if (r?.ok && r.prefs) {
    prefs = { ...DEFAULT_PREFS, ...r.prefs };
    stampPrefs();
  }
}

function buildBarPeek() {
  const btn = el("button", {
    class: "player__peek" + (opts.barPinned ? " -pinned" : ""),
    title: opts.barPinned ? "Hide Kazura controls" : "Show Kazura controls",
    html: ICON_DOUBLE_V,
  });
  btn.addEventListener("click", () => {
    opts.barPinned = !opts.barPinned;
    saveOpts();
    btn.classList.toggle("-pinned", opts.barPinned);
    btn.title = opts.barPinned ? "Hide Kazura controls" : "Show Kazura controls";
    if (playerEl) playerEl.classList.toggle("-barpinned", opts.barPinned);
  });
  return el("div", { class: "player__peek-controls" }, [
    btn,
    el("button", { class: "player__peek", title: "Replay this subtitle line", html: ICON_REPLAY, onclick: replaySubtitleLine }),
  ]);
}

// ---------- overlay word rendering (piece 4) ----------
// Mirrors content.js renderWordSegments so the YouTube card and the local
// player style words identically. Underline rules (shared with the website):
//   unknown -> solid, pre-learned -> dashed, learned -> dashed at 50%,
//   known / blocked -> none.
function renderCueInto(lineEl, cue, parsed) {
  lineEl.lang = readingLanguageTag(state.language);
  lineEl.innerHTML = "";
  if (!parsed || !parsed.surface_form_start_char?.length) {
    // Not parsed yet (or parsing failed) — show the raw line so playback is
    // never blocked on the backend.
    lineEl.appendChild(document.createTextNode(cue.text));
    return;
  }
  // The status arrays below are re-derived here rather than taken as the server
  // left them: a parse is cached for as long as its cue is in the window, so
  // its booleans age, while the word-state store does not. No-ops when there is
  // no store (signed out, lists not loaded), leaving the server's answer.
  KazuraWordStates.apply(parsed);
  const text = parsed.sentence_display || cue.text;
  const starts = parsed.surface_form_start_char || [];
  const ends = parsed.surface_form_end_char || [];
  let last = 0;
  for (let i = 0; i < starts.length; i++) {
    if (starts[i] > last) lineEl.appendChild(document.createTextNode(text.substring(last, starts[i])));
    const surface = text.substring(starts[i], ends[i]);
    // A non-word — punctuation, a symbol, a bare space — is inert text: no
    // underline of any kind, no hover, no mining pop-up. The tokenizers emit
    // these as tokens of their own because the surface forms have to tile the
    // line, and painting them as words gives every 。 、 … a decoration and a
    // click target for nothing. One rule, two evaluators that must agree:
    // `word_filter.is_non_word` on the server, `isNonWord` in
    // tokenize-local.js for a cue that has not been sent there. The trim is the
    // same answer for a parse that predates the field. Same rule in content.js.
    if (parsed.is_non_word?.[i] || !surface.trim()) {
      lineEl.appendChild(document.createTextNode(surface));
      last = ends[i];
      continue;
    }
    const cls = ["subov__w"];
    if (parsed.should_underline?.[i]) cls.push("-underline");
    if (parsed.is_known?.[i]) cls.push("-known");
    if (parsed.is_blocked?.[i]) cls.push("-blocked");
    if (parsed.is_learning?.[i]) cls.push("-learning");
    if (parsed.is_pre_learned?.[i]) cls.push("-pre");
    // Keep the open word washed through a repaint — a status toggle rebuilds
    // this line while its pop-up is still up.
    if (wordPopupEl && KazuraWordPopup.currentIndex() === i) cls.push("-open");
    lineEl.appendChild(el("span", {
      class: cls.join(" "),
      "data-w": String(i),
      // Piece 8: clicking a word opens the mining popup for it.
      onclick: (e) => {
        e.stopPropagation();
        // A shift-drag that began and ended inside this span fires this click
        // too. The selection pop-up is already open on the user's own span —
        // opening the token's over it would undo the correction they just made.
        if (KazuraWordSelection.claimed()) return;
        openWordPopup(e.currentTarget, parsed, i);
      },
    }, surface));
    last = ends[i];
  }
  if (last < text.length) lineEl.appendChild(document.createTextNode(text.substring(last)));
}

// Everything that floats above the page and holds a module-level reference (or
// a document-level listener). Called before any wholesale re-render of ROOT.
function dismissFloatingUi() {
  closeWordPopup();
  closeMinePanel();
  closeDisplayOptions();
}

// ---------- word popup + mining (piece 8) ----------
// Clicking a word opens the shared pop-up (extension/word-popup.js) — the same
// panel the YouTube card and the website's reader show, with audio, the three
// word-state toggles, the bookmark, the contextual translation, the on-device
// dictionary and the frequency band. The player adds one action the website has
// no equivalent for: turning this word + this line + this frame into a card.
//
// The panel is mounted in `.player__stage` rather than <body> so it survives
// fullscreen, and it prefers to sit ABOVE the word — the subtitle is near the
// bottom of the stage, so below would run off-screen or cover the controls.
let wordPopupEl = null;

function closeWordPopup() {
  if (!wordPopupEl) return;
  wordPopupEl = null;
  KazuraWordPopup.close();
  // A hover pause held open for the pop-up is released now the panel is gone —
  // unless the pointer is back on the subtitle box, in which case the hover
  // still owns the pause.
  scheduleHoverResume();
}

/* `selection` is the optional shift-drag override — a base form the user named
 * themselves (extension/word-selection.js). It changes what the panel looks up
 * and mines; it does not change the line, the parse or the anchor. */
function openWordPopup(anchor, parsed, i, selection) {
  const stage = anchor.closest(".player__stage");
  if (!stage) return;

  // Clicking the word that is already open dismisses it, matching the reader,
  // where the trigger toggles its own popover. ignoreSelector below (passed
  // to KazuraWordPopup.open) is what keeps this check meaningful: without
  // it, the document-level outside-click listener would already have closed
  // (and cleared) the popup by the time this click handler runs.
  //
  // A selection is never a dismissal: the user has just named a different
  // word, so it always opens, even on the token that was already showing.
  const wasOpen = !selection && wordPopupEl && KazuraWordPopup.currentIndex() === i;
  closeWordPopup();
  if (wasOpen) return;

  const track = primaryTrack();
  const cueIdx = activePrimaryIdx;
  const cue = track?.cues[cueIdx];

  // No pause here: reaching a word means the pointer is already over the
  // subtitle box, so "Pause on subtitle hover" has stopped playback well
  // before the click. Same on the YouTube card — see enableHoverPause().

  /* Clicking a word costs NOTHING. The line is already tokenized locally and
   * the dictionary is local too, so the panel opens complete except for the
   * one thing only the model can say — what this word means in this line —
   * and that arrives fuzzed behind its own little robot. Pressing it glosses
   * the whole cue at once (`ensureCueGloss`); the toolbar's robot is the
   * separate, heavier ask that re-tokenizes the line with the LLM.
   */
  const node = KazuraWordPopup.open({
    anchor,
    container: stage,
    prefer: "top",
    theme: "dark",
    // The fuzzed gloss's own control. Returns the annotated parse, which the
    // panel applies in place — so it fills the reading row too, not just the
    // line that was pressed.
    onRequestGloss: cueGlossable(cueIdx, parsed)
      ? (() => ensureCueGloss(cueIdx, parsed))
      : null,
    // Only set when the robot's parse is already in flight for this cue — a
    // click alone never starts one. Without it the panel would wipe its reading
    // and base-form rows waiting for something nobody asked for.
    pendingParse: fullParsePending.get(cueIdx) || null,
    // The upgrade re-tokenizes the line, so its spans are rebuilt and the
    // panel's anchor has to be replaced — same contract as onStatusChange.
    onParseUpgrade: (_parsed, wordIdx) => {
      if (overlayRefresh) overlayRefresh(true);
      return document.querySelector(`.subov__primary .subov__w[data-w="${wordIdx}"]`);
    },
    // The word currently holding the popup open shouldn't count as an
    // "outside" click — that click is what the toggle-close check above
    // relies on to tell a re-click from a fresh open.
    ignoreSelector: ".subov__w.-open",
    parsed,
    index: i,
    selection: selection || null,
    sentenceText: cue?.text || "",
    language: state.language,
    hideReading: !!prefs.hideReading,
    userId: state.user?.id || null,
    mineEnabled: !!state.user && !!cue,
    mineDisabledReason: !state.user ? "Sign in to mine cards" : "No active subtitle line to mine",
    // `index` comes from the pop-up rather than the captured `i`: an upgraded
    // parse can re-tokenize the line and move the clicked word.
    onQuickMine: ({ button, status, index, wordOverride }) => runMine({
      cue, cueIdx, parsed, wordIndex: index ?? i, wordOverride, mineBtn: button, status,
    }),
    onEditMine: ({ button, status, index, wordOverride }) => runMineForEdit({
      cue, cueIdx, parsed, wordIndex: index ?? i, wordOverride, mineBtn: button, status,
    }),
    // A toggle restyles the word, so repaint the line and hand back the fresh
    // span — renderCueInto rebuilds the whole line, discarding the old anchor.
    onStatusChange: () => {
      if (overlayRefresh) overlayRefresh(true);
      return document.querySelector(`.subov__primary .subov__w[data-w="${i}"]`);
    },
    onClose: () => {
      wordPopupEl = null;
      document.querySelectorAll(".subov__w.-open").forEach((n) => n.classList.remove("-open"));
    },
  });
  wordPopupEl = node;
  anchor.classList.add("-open");

}

async function runMine({ cue, cueIdx, parsed, wordIndex, wordOverride, mineBtn, status }) {
  // Held so the auto-dismiss at the end can't close a *different* popup the
  // user has opened in the meantime.
  const myPopup = wordPopupEl;
  mineBtn.disabled = true;
  status.classList.remove("-error", "-ok");
  // The status line names steps; it does not announce that a press was
  // registered — the disabled pickaxe already says that. So it stays hidden
  // until something has a step to report, and empties itself back to hidden.
  const say = (t) => {
    status.textContent = t || "";
    status.classList.toggle("hidden", !t);
  };
  say("");

  // A mined card needs a meaning, and a word click no longer buys one — so ask
  // for the cue's glosses here if nobody has yet. See `contextGlossFor`.
  const contextGloss = await contextGlossFor(cueIdx, wordIndex, parsed);

  try {
    const card = await mineCard({
      video: currentVideo,
      file: state.videoFile,
      cue,
      parsed,
      contextGloss,
      wordIndex,
      wordOverride,
      language: state.language,
      videoName: state.videoName,
      dictionaryDefinition: KazuraWordPopup.currentDictionaryDefinition?.() || "",
      // A loaded translation track's own line for this cue, if there is one —
      // becomes the card's default sentence translation. See
      // trackTranslationForCue.
      trackTranslation: trackTranslationForCue(cueIdx, cue),
      // Mine the track the viewer is actually listening to. state.videoFile is
      // always the original file — a remux only repoints the <video> — so
      // without these two a multi-track file would mine its first audio stream
      // no matter which one is selected.
      audioTypeIndex: state.audioTypeIndex,
      remuxUrl: state.remuxUrl,
      onStatus: say,
    });

    // Capture is over, which is everything this cue is needed for; the send
    // itself carries on in the background and reports through its own toast.
    // See sendMinedCardInBackground.
    status.classList.add("-ok");
    say("Sending to Anki…");
    // The graduation is the mine, not Anki's answer — see the note on the same
    // call in openMiningCardEditor — so it goes out now, while the word is
    // still on screen to be repainted.
    toggleMinedWord({
      userId: state.user?.id,
      language: state.language,
      baseForm: card.word,
      wordState: minedWordStateFromParse(parsed, wordIndex),
    }).then((r) => {
      // The graduation is already in the word-state store — toggleMinedWord
      // adopts the row the toggle returns — so the cue only needs repainting.
      // This used to delete the parse and re-fetch it, which spent a Gemini
      // quota unit (the parse route is metered) to rediscover a status this
      // side already knew.
      if (r?.ok && !r.skipped && overlayRefresh) overlayRefresh(true);
    }).catch(() => {});
    sendMinedCardInBackground({
      card,
      userId: state.user?.id,
    });
    // Shorter than it was: the pop-up no longer has a delivery result to show,
    // only the line that says one is on its way.
    setTimeout(() => { if (wordPopupEl && wordPopupEl === myPopup) closeWordPopup(); }, 900);
  } catch (e) {
    status.classList.add("-error");
    say(e?.message || String(e));
    mineBtn.disabled = false;
  }
}

async function runMineForEdit({ cue, cueIdx, parsed, wordIndex, wordOverride, mineBtn, status }) {
  mineBtn.disabled = true;
  status.classList.remove("-error", "-ok");
  // The status line names steps; it does not announce that a press was
  // registered — the disabled pickaxe already says that. So it stays hidden
  // until something has a step to report, and empties itself back to hidden.
  const say = (text) => {
    status.textContent = text || "";
    status.classList.toggle("hidden", !text);
  };
  say("");
  // A mined card needs a meaning, and a word click no longer buys one — so ask
  // for the cue's glosses here if nobody has yet. See `contextGlossFor`.
  const contextGloss = await contextGlossFor(cueIdx, wordIndex, parsed);
  let loader = null;
  // Up the moment recording is over, not when the whole mine is — see the
  // matching note in content.js's runMineForEdit.
  const showLoader = () => { if (!loader) loader = showMiningEditorLoader(); };
  try {
    const card = await mineCard({
      video: currentVideo,
      file: state.videoFile,
      cue,
      parsed,
      contextGloss,
      wordIndex,
      wordOverride,
      language: state.language,
      videoName: state.videoName,
      dictionaryDefinition: KazuraWordPopup.currentDictionaryDefinition?.() || "",
      trackTranslation: trackTranslationForCue(cueIdx, cue),
      audioTypeIndex: state.audioTypeIndex,
      remuxUrl: state.remuxUrl,
      // Cut a little extra on each side so the editor's trim handles have room
      // to move outward. Quick mines deliver the clip untouched, so they don't.
      forEditor: true,
      onCaptureDone: showLoader,
      onStatus: say,
    });
    // A mine that failed before it got to capture never called back, so this
    // is both the fallback and the no-op for the normal path.
    showLoader();
    const result = await openMiningCardEditor({
      card,
      userId: state.user?.id,
      wordState: minedWordStateFromParse(parsed, wordIndex),
      ankiDeck: opts.ankiDeck,
      onAnkiDeckChange: (deckName) => {
        opts.ankiDeck = deckName;
        saveOpts();
        resetAnkiSetupCache();
      },
      onStatus: say,
      loader,
    });
    rewindToCueStart(cue);
    if (!result?.cancelled) {
      status.classList.add("-ok");
    }
  } catch (error) {
    loader?.close();
    status.classList.add("-error");
    say(error?.message || String(error));
  } finally {
    mineBtn.disabled = false;
  }
}

// ---------- subtitle box placement + appearance (piece 6) ----------
// The player lets you shove the subtitle wherever it doesn't cover the
// action and dial back the black plate behind it. Same idea here, persisted per
// user rather than per video — it's a preference, not a property of the file.
let subOverlayEl = null;
// The .player wrapper, so the chevron can toggle the pinned-toolbar class.
let playerEl = null;
// Keep the subtitle box below the manually opened toolbar (about 54px), so it
// never sits behind its controls.
const SUB_TOP_LIMIT = 56;

function applySubStyle(overlay) {
  if (!overlay) return;
  overlay.style.setProperty("--sub-bg", String(opts.subBgOpacity));
  overlay.style.setProperty("--sub-scale", String(opts.subScale));
  overlay.style.setProperty("--sub-scale-2", String(opts.subScaleSecondary));
  const pos = opts.subPos;
  if (pos && isFinite(pos.topPct)) {
    // -placed swaps the CSS default (vertically centred) for an explicit top
    // offset. Horizontal centring is kept by the stylesheet either way.
    overlay.classList.add("-placed");
    overlay.style.top = pos.topPct + "%";
  } else {
    overlay.classList.remove("-placed");
    overlay.style.top = "";
  }
}

function resetSubPos() {
  opts.subPos = null;
  saveOpts();
  applySubStyle(subOverlayEl);
}

// "Pause on subtitle hover" — the account setting shared with the streaming
// card and the extension popup. Hovering the subtitle box stops playback so
// the line can be read at leisure; moving off it starts again, but only if
// this hover is what stopped it.
let hoverPaused = false;
let subtitleHovered = false;
let hoverResumeTimer = null;

function enableHoverPause(overlay) {
  // renderPlayer runs again for every file loaded, so a pause held over from
  // the previous video would arm a play against the new one.
  clearTimeout(hoverResumeTimer);
  hoverPaused = false;
  subtitleHovered = false;
  // If playback is resumed by native controls, a shortcut, or mining while
  // the pointer remains over the cue, hover no longer owns the pause. The
  // later mouseleave must therefore be a no-op.
  currentVideo?.addEventListener("play", () => {
    if (!hoverPaused) return;
    clearTimeout(hoverResumeTimer);
    hoverPaused = false;
  });
  overlay.addEventListener("mouseenter", () => {
    subtitleHovered = true;
    clearTimeout(hoverResumeTimer);
    if (prefs.videoPauseOnHover === false || hoverPaused) return;
    // Only a video this hover actually stopped may be started again on the way
    // out. Without the check, hovering an already-paused video would arm a
    // resume the viewer never asked for.
    if (!currentVideo || currentVideo.paused) return;
    hoverPaused = true;
    currentVideo.pause();
  });
  overlay.addEventListener("mouseleave", () => {
    subtitleHovered = false;
    scheduleHoverResume();
  });
}

function scheduleHoverResume() {
  clearTimeout(hoverResumeTimer);
  hoverResumeTimer = setTimeout(() => {
    if (!hoverPaused || subtitleHovered) return;
    // The word pop-up mounts in .player__stage, outside the box, so moving the
    // pointer onto it counts as leaving. Resuming there would pull the video
    // out from under the panel the viewer just opened — the resume waits for
    // the panel to close instead (see closeWordPopup).
    if (wordPopupEl) return;
    hoverPaused = false;
    if (currentVideo) currentVideo.play().catch(() => {});
  }, HOVER_RESUME_GRACE_MS);
}

function enableSubDrag(overlay, stage) {
  overlay.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    // Shift is the lookup-a-span gesture (see bindSubSelection): dragging
    // with it held has to leave a selection behind, and this handler's
    // preventDefault below would stop one ever forming.
    if (e.shiftKey) return;
    // Words are for clicking (lookup + mining), not for grabbing. Everything
    // else on the box — punctuation, the secondary line, the padding — drags.
    if (e.target.closest?.(".subov__w, .swp")) return;

    const r = overlay.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    const startY = e.clientY;
    const startTop = r.top - sr.top;
    const h = r.height;
    overlay.classList.add("-dragging");
    e.preventDefault();

    // VERTICAL ONLY. Subtitles belong centred horizontally, and letting the box
    // drift sideways just creates a misalignment to correct later.
    const onMove = (ev) => {
      const box = stage.getBoundingClientRect();
      // Clamped so the box can't be dragged off the stage and lost, and kept
      // clear of the toolbar's hover strip at the top — that strip sits above
      // the overlay, so a box parked underneath it would stop being hoverable.
      const top = Math.max(SUB_TOP_LIMIT, Math.min(startTop + (ev.clientY - startY), box.height - h));
      overlay.classList.add("-placed");
      overlay.style.top = (top / box.height * 100) + "%";
    };
    const onUp = () => {
      // Listeners are per-drag: renderPlayer runs again on every file load, and
      // window-level handlers registered there would pile up.
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      overlay.classList.remove("-dragging");
      opts.subPos = { topPct: parseFloat(overlay.style.top) };
      saveOpts();
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });
}

/* Shift-drag across the subtitle to look that span up as the base form.
 *
 * The manual override for a line the tokenizer cut wrong — see
 * extension/word-selection.js for what it does and does not change, and
 * `enableSubtitleSelection` in extension/content.js for the streaming card's
 * copy of this wiring. The two are one gesture on two surfaces and must stay
 * one.
 *
 * On `document` rather than on the overlay, and bound once from boot() rather
 * than per render, for two separate reasons. A drag that starts on a word ends
 * wherever the pointer stopped — over the video, over the page — and the
 * mouseup that completes it lands there, not on the line; and renderPlayer
 * runs again on every file load, so a listener registered there would pile up
 * (the same rule enableSubDrag follows for its own window handlers). The line
 * is looked up per press instead, since each render builds a new one.
 */
function bindSubSelection() {
  // Anchors the drag where the pointer went down. Without it a shift-drag
  // extends from wherever the browser's caret last was — nowhere, on a page
  // like this — which clips to the first character of the cue and makes the
  // middle of a line unselectable. See `begin` in extension/word-selection.js.
  document.addEventListener("mousedown", (e) => {
    const line = document.querySelector(".subov__primary");
    if (line) KazuraWordSelection.begin(line, e);
  });
  // Shift held marks <html>, and player.css turns the line into text for as
  // long as it is: I-beam, no per-word hover wash. The card's copy of this is
  // in `enableSubtitleSelection` (extension/content.js).
  KazuraWordSelection.watchShift(document.documentElement, "sntc-shift");
  document.addEventListener("mouseup", (e) => {
    // Either Shift is still down, or this mouseup ends a drag `begin` took —
    // letting go of the key a moment before the button is not a cancel.
    if (e.button !== 0) return;
    if (!e.shiftKey && !KazuraWordSelection.dragging()) return;
    const line = document.querySelector(".subov__primary");
    const parsed = activePrimaryParse;
    if (!line || !parsed) return;
    const selection = KazuraWordSelection.read(line, parsed);
    if (!selection) return;
    // The word span this ended on fires its own `click` next; that click is
    // part of this gesture, not a second one.
    KazuraWordSelection.claim();
    const anchor = line.querySelector(`.subov__w[data-w="${selection.index}"]`);
    if (!anchor) return;
    openWordPopup(anchor, parsed, selection.index, selection);
  });
}

// ---------- settings modal (piece 6) ----------
// The panel itself is the shared component in extension/video-settings.js —
// the same one the streaming card's cog opens, so a setting means and looks
// the same on both surfaces. This file only supplies the accessors, because
// where each value lives differs: subtitle sizes are this player's own local
// options, `translationMode` is a local option shared with the card through
// `kazura_player_opts`, and the two pause switches are account preferences
// that round-trip through background.js.
//
// The track pickers and the "generate captions / generate translated
// subtitles" buttons used to live here too. They are the toolbar's Primary and
// Secondary dropdowns now, so the panel is display-and-behaviour only.

function closeDisplayOptions() {
  KazuraVideoSettings.close();
}

// One of the cog's two Translation line controls. Both write the shared
// `kazura_player_opts` keys the streaming card reads.
function translationAccessor(key) {
  return {
    get: () => opts[key] || "blur",
    set: (mode) => {
      opts[key] = mode;
      saveOpts();
      if (overlayRefresh) overlayRefresh(true);
    },
  };
}

function toggleDisplayOptions() {
  if (KazuraVideoSettings.isOpen()) { closeDisplayOptions(); return; }
  const localOption = (key) => ({
    get: () => opts[key],
    set: (value) => {
      opts[key] = value;
      applySubStyle(subOverlayEl);
    },
  });
  KazuraVideoSettings.open({
    mount: ROOT,
    // ROOT is the page, not a positioned box around the video, so this one
    // covers the window rather than a stage-sized area.
    fixed: true,
    translation: {
      default: translationAccessor("translationMode"),
      noUnknown: translationAccessor("translationModeNoUnknown"),
    },
    display: {
      primary: localOption("subScale"),
      secondary: localOption("subScaleSecondary"),
      background: localOption("subBgOpacity"),
      commit: saveOpts,
      resetPosition: resetSubPos,
    },
    // Local-player-only: presence of this key is what makes the panel show
    // the Shift subtitles row at all (see video-settings.js timingRow).
    // The streaming card's config never sets it, since Alt+Arrow sync
    // correction only exists for a dropped-in local subtitle file.
    timing: {
      get: () => opts.subOffsetMs || 0,
      set: (ms) => setSubOffsetMs(ms),
      step: SUB_OFFSET_STEP_MS,
      min: SUB_OFFSET_MIN_MS,
      max: SUB_OFFSET_MAX_MS,
    },
    prefs: {
      get: (key) => key === "videoPauseOnHover" ? prefs[key] !== false : !!prefs[key],
      set: async (key, value) => {
        await saveVideoPreference({ [key]: value });
        return key === "videoPauseOnHover" ? prefs[key] !== false : !!prefs[key];
      },
    },
  });
}

// ---------- mined-cards panel (piece 8c) ----------
// The queue is the safety net: every mined card lands there first, so Anki
// being closed never costs a card. This panel is where the user sends the
// backlog to Anki or exports the whole lot as one .apkg.
let minePanelEl = null;

function closeMinePanel() {
  if (!minePanelEl) return;
  minePanelEl.remove();
  minePanelEl = null;
}

// Still owed to Anki.
function isCardPending(card) { return card.status !== "sent" && card.status !== "duplicate"; }

// The user closing it, as opposed to a render tearing it down: the Files page
// behind it counts the cards still waiting, so it is drawn again.
function dismissMinePanel() {
  closeMinePanel();
  if (!currentVideo) renderSplash();
}

async function openMinePanel() {
  closeMinePanel();
  const body = el("div", { class: "minepanel__body" }, "Loading…");
  const status = el("div", { class: "minepanel__status hidden" });
  const foot = el("div", { class: "minepanel__foot" });

  const panel = el("div", { class: "minepanel" }, [
    el("div", { class: "minepanel__card", role: "dialog", "aria-label": "Mined cards" }, [
      el("div", { class: "minepanel__head" }, [
        el("h2", {}, "Mined cards"),
        el("button", { class: "minepanel__x", title: "Close", "aria-label": "Close", html: ICON_X, onclick: dismissMinePanel }),
      ]),
      body,
      status,
      foot,
    ]),
  ]);
  // Click the backdrop (but not the card) to dismiss.
  panel.addEventListener("mousedown", (e) => { if (e.target === panel) dismissMinePanel(); });

  ROOT.appendChild(panel);
  minePanelEl = panel;
  await renderMinePanelBody(body, status, foot);
}

async function renderMinePanelBody(body, status, foot) {
  const list = await readMineQueue();
  body.innerHTML = "";
  foot.innerHTML = "";

  const say = (t, kind) => {
    status.textContent = t;
    status.classList.remove("hidden", "-error", "-ok");
    if (kind) status.classList.add(kind);
  };
  const rerender = () => renderMinePanelBody(body, status, foot);

  body.appendChild(el("div", { class: "minegroup" }, [buildAnkiStatusRow(), ...buildMineSettingsRows()]));

  if (!list.length) {
    body.appendChild(el("p", { class: "minepanel__empty" },
      "No cards yet. Click a word in the subtitle while watching to mine it."));
    return;
  }

  const pending = list.filter(isCardPending);
  const rows = el("div", { class: "minegroup" });
  // Newest first — that's the card the user just made and might want to drop.
  for (const card of [...list].reverse()) rows.appendChild(buildMineRow(card, rerender));
  body.appendChild(rows);

  const sendBtn = el("button", { class: "-primary" },
    pending.length ? `Send ${pending.length} to Anki` : "All sent to Anki");
  sendBtn.disabled = !pending.length;
  sendBtn.addEventListener("click", async () => {
    sendBtn.disabled = true;
    say("Sending…");
    const r = await flushQueueToAnki((i, n) => say(`Sending ${i} of ${n}…`));
    if (r.failed) say(`Sent ${r.sent}, ${r.failed} still queued — ${r.lastError}`, "-error");
    else say(`Sent ${r.sent} card${r.sent === 1 ? "" : "s"} to Anki.`, "-ok");
    rerender();
  });

  const exportBtn = el("button", {}, "Export .apkg");
  exportBtn.addEventListener("click", async () => {
    exportBtn.disabled = true;
    try {
      await exportMinedApkg(list, opts.ankiDeck, (t) => say(t));
      say(`Exported ${list.length} card${list.length === 1 ? "" : "s"} — check your downloads.`, "-ok");
    } catch (e) {
      say(e?.message || String(e), "-error");
    }
    exportBtn.disabled = false;
  });

  const sentIds = list.filter((c) => !isCardPending(c)).map((c) => c.id);
  const clearSentBtn = el("button", {
    title: `Remove ${sentIds.length} already in Anki from this list`,
  }, "Clear sent");
  clearSentBtn.addEventListener("click", async () => {
    await removeMineQueueItems(sentIds);
    say(`Removed ${sentIds.length} card${sentIds.length === 1 ? "" : "s"} from the queue.`, "-ok");
    rerender();
  });

  if (sentIds.length) foot.appendChild(clearSentBtn);
  foot.append(el("span", { class: "minepanel__gap" }), exportBtn, sendBtn);
}

function buildMineRow(card, rerender) {
  const status = card.status === "sent" ? "In Anki" : card.status === "duplicate" ? "Duplicate" : "Waiting";

  const bits = [];
  if (card.imageName) bits.push("image");
  if (card.audioName) bits.push("audio");
  if (card.wordAudioName) bits.push("word audio");
  const source = [card.videoName, bits.length ? bits.join(", ") : "no media"].filter(Boolean).join(" · ");

  return el("div", { class: "minerow", title: source }, [
    el("div", { class: "minerow__main" }, [
      el("div", { class: "minerow__word" }, card.word || card.wordSurface || "(no word)"),
      // Plain text on purpose: card.sentenceHighlighted is pre-escaped HTML
      // built for Anki, and re-inserting it here would be a needless
      // injection surface for subtitle text from an arbitrary file.
      el("div", { class: "minerow__sentence" }, card.sentence || ""),
      card.lastError ? el("div", { class: "minerow__err" }, card.lastError) : null,
    ]),
    el("span", { class: "minerow__meta" }, `${status} · ${fmtTime(card.cueStart)}`),
    el("button", {
      class: "minepanel__x",
      title: "Remove this card from the list",
      "aria-label": "Remove this card from the list",
      html: ICON_X,
      onclick: async () => { await removeMineQueueItems([card.id]); rerender(); },
    }),
  ]);
}

const ICON_X = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;

// Connected / not connected is a checkmark and an X rather than a green and a
// red dot — see mined.js CONN_CHECK_SVG for why a coloured dot stopped carrying
// it. Same pair there and in the mining editor (mining.js
// MINING_CONNECTED_SVG); change the three together.
const ANKI_CHECK_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12" /></svg>`;
const ANKI_CROSS_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>`;

function buildAnkiStatusRow() {
  const icon = el("span", { class: "minepanel__icon", "aria-hidden": "true" });
  const text = el("span", { class: "minepanel__conn" }, "Checking Anki…");
  const help = el("div", { class: "minepanel__help hidden" });

  const recheck = el("button", {}, "Check again");
  const probe = async () => {
    text.textContent = "Checking Anki…";
    // Empty while the probe is in flight: the text already says so, and a third
    // glyph for "don't know yet" would read as a verdict.
    icon.innerHTML = "";
    help.classList.add("hidden");
    const r = await checkAnkiConnection();
    if (r.ok) {
      icon.innerHTML = ANKI_CHECK_SVG;
      text.textContent = `Anki connected (AnkiConnect v${r.version})`;
      return;
    }
    icon.innerHTML = ANKI_CROSS_SVG;
    text.textContent = r.error;
    // The origin whitelist is the one failure the user can't guess their way
    // out of, so spell out the exact fix.
    if (r.kind === "cors") {
      help.classList.remove("hidden");
      help.innerHTML = "";
      help.appendChild(el("p", {}, "In Anki: Tools → Add-ons → AnkiConnect → Config, and add this to \"webCorsOriginList\":"));
      help.appendChild(el("code", { class: "minepanel__origin" }, r.origin));
      help.appendChild(el("p", {}, "Then restart Anki and press Check again."));
    } else if (r.kind === "unreachable") {
      help.classList.remove("hidden");
      help.innerHTML = "";
      help.appendChild(el("p", {}, "Start Anki (with the AnkiConnect add-on installed) and press Check again. Mined cards wait here until then."));
    }
  };
  recheck.addEventListener("click", probe);
  probe();

  return el("div", { class: "minerow minerow--stack" }, [
    el("div", { class: "minepanel__conn-line" }, [icon, text, recheck]),
    help,
  ]);
}

function buildMineSettingsRows() {
  const deckInput = el("input", {
    class: "minepanel__input",
    type: "text",
    value: opts.ankiDeck,
    placeholder: "Anki deck name",
  });
  deckInput.addEventListener("change", () => {
    opts.ankiDeck = deckInput.value.trim() || "Kazura Mining";
    deckInput.value = opts.ankiDeck;
    saveOpts();
    // Deck/model may not exist under the new name yet.
    resetAnkiSetupCache();
  });

  const autoSend = el("input", { type: "checkbox", class: "svs__switch" });
  autoSend.checked = !!opts.ankiEnabled;
  autoSend.addEventListener("change", () => { opts.ankiEnabled = autoSend.checked; saveOpts(); });

  // Where a mined word lands is no longer decided here: it follows the
  // "SRS - Vocabulary Mining" preferences (toolbar popup → Settings), which all
  // three mining surfaces read, so this pane only owns the Anki side.
  return [
    el("label", { class: "minerow" }, [el("span", { class: "minerow__main" }, "Deck"), deckInput]),
    el("label", { class: "minerow" }, [el("span", { class: "minerow__main" }, "Send to Anki as I mine"), autoSend]),
  ];
}

// ---------- player bar ----------
// Kept separately re-renderable so signing in mid-playback can refresh the
// controls without rebuilding the <video> and losing the playback position.
let barEl = null;

function toolbarDropdown(label, value, items, { disabled = false } = {}) {
  const control = el("div", { class: "player__dd" });
  const btn = el("button", { class: "player__dd-btn", type: "button", title: label }, [
    el("span", { class: "player__dd-label" }, `${label}:`),
    el("span", { class: "player__dd-value" }, value),
    el("span", { class: "player__dd-caret", html: ICON_CARET }),
  ]);
  // Grey out and unclickable while a picked track is still loading — see
  // fillEmbeddedTrackInBackground. Native `disabled` already blocks the click
  // handler below from ever firing.
  btn.disabled = disabled;
  const menu = el("div", { class: "player__dd-menu hidden" });
  /* Outside-click dismissal.
   *
   * The listener is removed explicitly rather than registered with
   * `{ once: true }`. `once` fires on the first document click of ANY kind,
   * including one that lands inside this control — on the menu's own padding, a
   * divider, or a disabled row — which does not dismiss anything but does spend
   * the listener, leaving the menu open with nothing left to close it. Closing
   * from the button also never spends it (the handler stops propagation), so
   * the old registration leaked one stale listener per open/close cycle.
   */
  let closeOutside = null;
  const detach = () => {
    if (!closeOutside) return;
    document.removeEventListener("click", closeOutside);
    closeOutside = null;
  };
  const hide = () => { menu.classList.add("hidden"); detach(); };
  for (const item of items) {
    if (item === "divider") { menu.appendChild(el("div", { class: "player__dd-divider" })); continue; }
    const entry = el("button", {
      class: "player__dd-item" + (item.active ? " -active" : "") + (item.action ? " player__dd-item--action" : ""),
      type: "button",
      title: item.title || "",
      onclick: async (event) => {
        event.stopPropagation();
        hide();
        try {
          await item.onClick?.();
        } catch (e) {
          // A picker that throws used to skip the repaint below and leave the
          // bar showing the choice that did not happen.
          console.warn("[Kazura] player toolbar action failed:", e);
        }
        refreshBar();
      },
    }, [
      el("span", { class: "player__dd-tick", html: item.active ? ICON_CHECK : "" }),
      el("span", { class: "player__dd-name" }, item.label),
      item.detail ? el("span", { class: "player__dd-detail" }, item.detail) : null,
    ]);
    if (item.active) entry.setAttribute("aria-current", "true");
    if (item.loading) {
      entry.appendChild(el("span", { class: "player__dd-spinner", html: ICON_LOADER }));
    }
    entry.disabled = !!item.disabled;
    menu.appendChild(entry);
  }
  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    const willOpen = menu.classList.contains("hidden");
    document.querySelectorAll(".player__dd-menu").forEach((m) => m.classList.add("hidden"));
    if (!willOpen) { hide(); return; }
    menu.classList.remove("hidden");
    const current = menu.querySelector("[aria-current]");
    if (current) menu.scrollTop = current.offsetTop - menu.clientHeight / 2;
    detach();
    closeOutside = (outsideEvent) => {
      if (control.contains(outsideEvent.target)) return;
      hide();
    };
    setTimeout(() => {
      if (closeOutside) document.addEventListener("click", closeOutside);
    }, 0);
  });
  control.append(btn, menu);
  return control;
}

// The label a picker shows for a track, plus the "…" that says its cues are
// still being extracted. The picker commits the slot on the click, so the
// dropdown already reads as the track the user chose; this is what stops that
// from claiming the track is playing when it has no cues yet.
function trackPickerLabel(track, pendingId) {
  if (!track) return "None";
  if (track.generating) return `${track.label} - generating...`;
  const { name } = trackDisplayName(track);
  return track.id === pendingId || track.loading ? `${name} — loading…` : name;
}

/* A subtitle file is named by its language, with what is left of its file name
 * once the video's own is taken off beside it. Files dropped with a video all
 * start with that video's name, so the full names were cut off by the picker at
 * the same place and read alike. Every other kind of track already carries a
 * descriptive label, and a file whose language we can't tell keeps its name. */
function trackDisplayName(track) {
  const language = track.kind === "file" ? codeToLanguageName(track.lang) : "";
  if (!language) return { name: track.label, detail: "" };
  const file = track.id.replace(/^file:/, "");
  const video = baseName(state.videoName);
  const detail = file.toLowerCase().startsWith(video.toLowerCase())
    ? file.slice(video.length).replace(/^[.\-_ ]+/, "") : file;
  return { name: language, detail };
}

function buildToolbarPrimaryDropdown() {
  const tracks = selectablePrimaryTracks();
  const pending = state.pendingPrimaryId;
  const active = tracks.find((t) => t.id === state.primaryId);
  // A commit in flight for this slot means NO_TRACK_ID is what's actually
  // selected right now (see fillEmbeddedTrackInBackground) — "None" would be
  // technically accurate but reads as "no subtitles chosen" rather than
  // "still working on it", so the button says so directly and disables
  // itself rather than offering a menu mid-load.
  //
  // Generating captions from audio holds the slot the same way: the track it
  // will land on does not exist yet (generateLocalCaptions assigns the slot
  // itself when the cues arrive), so every choice in the menu would be
  // overwritten the moment it does. Progress still reports through the
  // overlay's pending line, and the picker reopens with the outcome —
  // including the failure message — once it finishes.
  // Track discovery holds the slot the same way, before any track is picked:
  // see subtitleTracksSettling.
  const busy = !!pending || state.creatingLocalCaptions || subtitleTracksSettling();
  const value = busy ? "Loading…" : trackPickerLabel(active, pending);
  return toolbarDropdown("Primary", value, [
    { label: "None", active: state.primaryId === NO_TRACK_ID, onClick: () => setPrimaryTrack(NO_TRACK_ID) },
    ...tracks.map((track) => ({
      label: trackPickerLabel(track, pending),
      detail: trackDisplayName(track).detail,
      title: track.label,
      active: track.id === state.primaryId,
      disabled: !!track.generating,
      loading: !!track.generating,
      onClick: () => setPrimaryTrack(track.id),
    })),
    "divider",
    {
      label: state.creatingLocalCaptions ? "Generating captions…" : "Generate captions from audio",
      action: true,
      disabled: state.creatingLocalCaptions || !state.videoFile,
      onClick: generateLocalCaptions,
    },
    // Progress and errors used to appear under the cog's "No subtitles?" row.
    // Generation is driven from here now, so the status belongs here too.
    ...(state.captionGenerationStatus ? [{ label: state.captionGenerationStatus, disabled: true }] : []),
  ], { disabled: busy });
}

function buildToolbarSecondaryDropdown() {
  const targetLanguage = subtitleTargetLanguage();
  const tracks = selectablePrimaryTracks().filter((track) => track.id !== state.primaryId);
  const generated = state.subTracks.filter((track) => track.kind === "shifted"
    || (track.kind === "translated" && track.sourceTrackId === state.primaryId));
  // Pressing translate again on a partial translation fills in only its gaps.
  const missing = generated.find((track) => track.kind === "translated" && track.targetLanguage === targetLanguage)?.missingCount;
  const pending = state.pendingSecondaryId;
  const active = [...tracks, ...generated].find((track) => track.id === state.secondaryId);
  // Generating a translated track holds this slot exactly as extracting an
  // embedded one does — the track it will land on does not exist yet, so the
  // picker reads "Loading…" and greys out rather than offering a menu whose
  // choices would be overwritten the moment the translation lands. Progress
  // still reports through the overlay's shimmering pending line.
  const busy = !!pending || state.translatingSubtitles || subtitleTracksSettling();
  const label = busy
    ? "Loading…"
    : state.secondaryId === KAZURA_TRACK_ID
    ? `${targetLanguage} (translated)`
    : trackPickerLabel(active, pending);
  return toolbarDropdown("Secondary", label, [
    {
      label: state.translatingSubtitles ? "Translating…"
        : missing ? `Translate ${missing} missing line${missing === 1 ? "" : "s"}`
        : `Translate selected primary subtitle track to ${targetLanguage}`,
      action: true,
      disabled: state.translatingSubtitles || !primaryTrack(),
      onClick: generateSecondarySubtitles,
    },
    "divider",
    { label: "None", active: state.secondaryId === NO_TRACK_ID, onClick: () => setSecondaryTrack(NO_TRACK_ID) },
    ...tracks.map((track) => ({
      label: trackPickerLabel(track, pending),
      detail: trackDisplayName(track).detail,
      title: track.label,
      active: track.id === state.secondaryId,
      disabled: !!track.generating,
      loading: !!track.generating,
      onClick: () => setSecondaryTrack(track.id),
    })),
    ...generated.map((track) => ({ label: track.label, active: track.id === state.secondaryId, onClick: () => setSecondaryTrack(track.id) })),
    ...(kazuraTranslationExists() ? [{ label: "Kazura Translation", active: state.secondaryId === KAZURA_TRACK_ID, onClick: () => setSecondaryTrack(KAZURA_TRACK_ID) }] : []),
    ...(state.subtitleTranslationStatus ? ["divider", { label: state.subtitleTranslationStatus, disabled: true }] : []),
  ], { disabled: busy });
}

function buildToolbarAudioDropdown() {
  const active = state.audioTracks.find((track) => track.typeIndex === state.audioTypeIndex);
  const tracks = state.audioTracks.length > 1 ? state.audioTracks : [];
  return toolbarDropdown("Audio", active?.label || (state.probeState === "running" ? "Reading…" : "Default"), [
    ...(tracks.length ? tracks.map((track) => ({
      label: track.label,
      active: track.typeIndex === state.audioTypeIndex,
      disabled: state.audioSwitching,
      onClick: () => setAudioTrack(track.typeIndex),
    })) : [{ label: state.probeError || "One audio track available", disabled: true }]),
  ]);
}

/* The file name, which is also the way to the folder's other videos. */
function buildVideoTitle() {
  const { videos } = state.library;
  const name = baseName(state.videoName);
  if (videos.length < 2) return el("div", { class: "player__title", title: state.videoName }, name);
  const control = toolbarDropdown("Choose video", name, videos.map((video) => ({
    label: baseName(video.name),
    title: video.webkitRelativePath || video.name,
    active: video === state.videoFile,
    onClick: () => { if (video !== state.videoFile) return openLibraryVideo(video); },
  })));
  control.classList.add("player__dd--video");
  control.querySelector(".player__dd-label").remove();
  control.querySelector(".player__dd-value").title = state.videoName;
  return control;
}

function buildBar() {
  const subtitleError = state.subtitleError ? el("button", {
    class: "player__subtitle-error", type: "button",
    title: `${state.subtitleError}\n\nClick to copy this message.`,
    "aria-label": `Subtitle issue: ${state.subtitleError}. Click to copy the message.`,
    html: ICON_INFO,
    onclick: async (event) => {
      try { await navigator.clipboard.writeText(state.subtitleError); } catch (_) { return; }
      event.currentTarget.classList.add("-copied");
      event.currentTarget.title = "Copied subtitle issue to clipboard.";
      setTimeout(() => {
        if (!event.currentTarget?.isConnected) return;
        event.currentTarget.classList.remove("-copied");
        event.currentTarget.title = `${state.subtitleError}\n\nClick to copy this message.`;
      }, 1400);
    },
  }) : null;
  return el("div", { class: "player__bar" }, [
    el("div", { class: "player__bar-left" }, [
      el("button", { class: "player__peek -pinned", title: "Hide Kazura controls", html: ICON_DOUBLE_V, onclick: () => {
        opts.barPinned = false;
        saveOpts();
        playerEl?.classList.remove("-barpinned");
      } }),
      el("button", { class: "player__peek", title: "Replay this subtitle line", html: ICON_REPLAY, onclick: replaySubtitleLine }),
    ]),
    el("button", { class: "player__back", onclick: backToSplash }, "← Files"),
    buildVideoTitle(),
    buildProcessingControls(),
    subtitleError,
  ]);
}

// Both long jobs — transcription and whole-file translation — report through
// the toolbar AND through the shimmering placeholder line in the subtitle box
// (see the `pendingLine` comment in renderPlayer). They flip their state flags
// and call this, so neither has to remember both halves.
function refreshProgressUi() {
  refreshBar();
  if (overlayRefresh) overlayRefresh(true);
}

function refreshBar() {
  if (!barEl || !barEl.isConnected) return;
  // The bar is what reports caption-generation and translation progress now
  // (the cog's panel is display-and-behaviour only), so this runs several
  // times a second while either is in flight — and a rebuild would drop the
  // very menu the user opened to watch it. Note which one is up and put it
  // back. Buttons are identified by their `title`, which toolbarDropdown sets
  // to the dropdown's label.
  const openMenu = barEl.querySelector(".player__dd-menu:not(.hidden)");
  const openLabel = openMenu?.previousElementSibling?.getAttribute("title") || null;
  const scrollTop = openMenu?.scrollTop || 0;
  const next = buildBar();
  barEl.replaceWith(next);
  barEl = next;
  if (!openLabel) return;
  const btn = next.querySelector(`.player__dd-btn[title="${openLabel}"]`);
  if (!btn) return;
  btn.click();
  btn.nextElementSibling.scrollTop = scrollTop;
}

let alignBtnEl = null;

/* Align the primary track with the audio, left of the robot. The icon is the
 * state: the offer, a loading circle until the first method is done, a checkmark
 * once this video has an aligned track. The checkmark stays pressable, to make
 * them again; methods still to come report in the pickers instead. */
function buildAlignButton() {
  alignBtnEl = el("button", { class: "player__gear player__align", onclick: alignPrimarySubtitles });
  refreshAlignButton();
  return alignBtnEl;
}

/* Repainted in place, because the host reports progress line by line and a bar
 * rebuild per line would restart the circle. */
function refreshAlignButton() {
  const btn = alignBtnEl;
  if (!btn) return;
  const phase = state.aligning ? "busy" : hasAlignedTracks() ? "done" : "idle";
  if (btn.dataset.phase !== phase) {
    btn.dataset.phase = phase;
    btn.innerHTML = { busy: ICON_LOADER, done: ICON_CHECK, idle: ICON_ALIGN }[phase];
  }
  btn.disabled = state.aligning || !alignSourceTrack()?.cues.length;
  btn.title = {
    busy: state.alignStatus || "Aligning subtitles…",
    done: "Aligned subtitle tracks generated",
    idle: "Align selected primary subtitle track with video's audio track",
  }[phase];
  btn.setAttribute("aria-label", btn.title);
}

let parseBtnEl = null;

/* Re-parse the line on screen with the LLM.
 *
 * Cues are tokenized in the browser and the pop-up's fuzzed gloss annotates
 * those tokens without moving them, so this is the one control that hands the
 * whole line back to the model and lets it choose the boundaries too. Hence
 * "Re-parse line with LLM": it replaces a tokenization that already exists. It
 * sits to the right of the subtitle dropdowns, beside the cog, and is the local
 * player's copy of the same control on the streaming card (`buildParseButton`
 * in content.js). Both carry lucide's `bot`, the glyph the website reader's
 * re-parse control uses — and the word pop-up's gloss control uses a smaller
 * copy of, because it is the same offer at a smaller scale.
 *
 * Greyed out, rather than hidden, once the line has been through the model: a
 * control that vanishes when it succeeds reads as a glitch, and the disabled
 * state plus "Line parsed by LLM" is what says there is nothing left to ask
 * for.
 */
function buildParseButton() {
  const btn = el("button", {
    class: "player__gear player__parse",
    "aria-label": "Re-parse line with LLM",
    html: ICON_BOT,
  });
  btn.addEventListener("click", () => {
    // Read the index at click time, not at build time: the bar outlives many
    // cues, so a captured index would parse whichever line was up when the bar
    // was drawn.
    const idx = activePrimaryIdx;
    const track = primaryTrack();
    if (!track?.cues[idx] || fullParsePending.has(idx)) return;
    ensureFullParse(idx).then((full) => {
      if (!full) return;
      // Upgrade the open pop-up in place if it is showing this cue — it has to
      // remap its word index against the old tokens — and adopt it here
      // otherwise.
      const handled = KazuraWordPopup.applyParseToOpen(
        full, (live) => live.parsed === primaryTrack()?.parsed[idx],
      );
      if (!handled) adoptParse(idx, full);
    }).catch(() => {});
    refreshParseButton();
  });
  parseBtnEl = btn;
  refreshParseButton();
  return btn;
}

/* Repaint the robot in place. The bar is rebuilt often but not on every cue,
 * so the button is also refreshed from the overlay sync, which is what knows
 * the line changed. */
function refreshParseButton() {
  const btn = parseBtnEl;
  if (!btn || !btn.isConnected) return;
  const idx = activePrimaryIdx;
  const parsed = primaryTrack()?.parsed[idx];
  const busy = fullParsePending.has(idx);
  // Done means "an LLM re-parse would change nothing here", which the server
  // decides — it has already run on this row, or this language's cheap
  // tokenization is the canonical one. Not simply "has a server parse": a line
  // annotated by the fuzzed gloss still carries this client's boundaries.
  const done = !!parsed && !parsed.local_tokenized && !parsed.llm_reparse_available;
  btn.classList.toggle("-busy", busy);
  btn.disabled = busy || done || idx < 0 || !state.user;
  btn.title = !state.user
    ? "Sign in to parse subtitle lines"
    : busy ? "Parsing this line…"
    : done ? "Line parsed by LLM"
    : "Re-parse line with LLM";
}

function buildProcessingControls() {
  const group = el("div", { class: "player__tools" });

  group.append(buildToolbarPrimaryDropdown(), buildToolbarSecondaryDropdown(), buildToolbarAudioDropdown());

  if (window.KazuraDesktop) group.appendChild(buildAlignButton());
  group.appendChild(buildParseButton());

  const gear = el("button", { class: "player__gear", title: "Settings", html: ICON_COG });
  gear.addEventListener("click", () => toggleDisplayOptions());
  group.append(gear);

  // PARSE_SENTENCE is per-user — word colours and underlines come from the
  // signed-in user's vocabulary — so without a user we can only show raw text.
  if (!state.user) {
    group.appendChild(el("button", {
      class: "player__signin -primary",
      title: "Sign in to colour words by what you already know",
      onclick: signIn,
    }, "Sign in"));
    return group;
  }

  return group;
}

async function signIn() {
  if (chrome.action?.openPopup) {
    try {
      await chrome.action.openPopup();
      return;
    } catch (_) {}
  }
  alert("Open the Kazura toolbar popup to sign in with your username and password.");
}

function showPlaybackError(stage, risky) {
  if (stage.querySelector(".player__error")) return;
  const format = ext(state.videoName);
  const msg = risky
    ? `Chrome can't decode <code>.${format}</code> files. The bundled ffmpeg can repackage this one into an <code>.mp4</code> without re-encoding the picture.`
    : `This file couldn't be played. It may use a codec your browser doesn't support — converting it is worth a try.`;

  const status = el("div", { class: "player__error-status hidden" });
  const convertBtn = el("button", { class: "-primary" }, "Convert and play");
  convertBtn.addEventListener("click", async () => {
    convertBtn.disabled = true;
    status.classList.remove("hidden", "-error");
    try {
      await convertUnplayable((t) => { status.textContent = t; });
    } catch (e) {
      status.classList.add("-error");
      status.textContent = e?.message || String(e);
      convertBtn.disabled = false;
    }
  });

  const card = el("div", { class: "player__error" }, [
    el("h2", {}, "Can't play this video"),
    el("p", { html: msg }),
    el("div", { class: "player__error-actions" }, [
      ffmpegSupported() ? convertBtn : null,
      el("button", { onclick: backToSplash }, "Choose another file"),
    ]),
    status,
    ffmpegSupported()
      ? el("p", { class: "player__error-note" },
          "Conversion runs on your machine and holds the result in memory, so it's capped at about 1.2 GB. Larger files need MKVToolNix or ffmpeg first.")
      : null,
  ]);
  stage.appendChild(card);
}

function backToSplash() {
  openVideoSeq++; // a video still being opened must not replace the Files page
  cancelAlign();
  // Tearing the <video> out does not fire `pause`, so bank the seconds it was
  // playing for before `currentVideo` stops being the thing that was playing.
  watchTime?.sample();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (currentVideo && state.videoKey) writeProgress(state.videoKey, state.videoName, currentVideo.currentTime, currentVideo.duration);
  if (state.videoUrl) { URL.revokeObjectURL(state.videoUrl); state.videoUrl = null; }
  if (state.remuxUrl) { URL.revokeObjectURL(state.remuxUrl); state.remuxUrl = ""; }
  // Hand back the ~31 MB of wasm heap; the next video re-spawns the worker.
  ffmpegRelease();
  dismissFloatingUi();
  subOverlayEl = null;
  playerEl = null;
  // Abandon any in-flight parsing for the file we're leaving (piece 4).
  resetParseState();
  overlayRefresh = null;
  barEl = null;
  activePrimaryIdx = -1;
  activePrimaryParse = null;
  parseAnchorIdx = 0;
  currentVideo = null;
  state.videoFile = null;
  state.videoKey = "";
  state.subTracks = [];
  state.primaryId = NO_TRACK_ID;
  state.secondaryId = NO_TRACK_ID;
  state.pendingPrimaryId = "";
  state.pendingSecondaryId = "";
  state.shiftSecondaryOnLoad = "";
  state.audioTracks = [];
  state.audioTypeIndex = 0;
  state.nativeAudioMap = null;
  state.nativeAudioPending = null;
  state.audioSwitching = false;
  state.originalUnplayable = false;
  state.probe = null;
  state.probeState = "idle";
  state.probeError = "";
  renderSplash();
}

// ---------- boot ----------
// Persist position when the tab is closed/hidden (throttled saves may lag).
window.addEventListener("pagehide", () => {
  if (currentVideo && state.videoKey) writeProgress(state.videoKey, state.videoName, currentVideo.currentTime, currentVideo.duration);
});

async function boot() {
  // Created before anything else so no playback can start untracked. It reads
  // the user and language through callbacks, so it does not care that neither
  // is resolved yet — a video cannot be playing before a file is chosen.
  watchTime = KazuraWatchTime.create({
    surface: "player",
    isPlaying: () => !!currentVideo && !currentVideo.paused && !currentVideo.ended,
    getUserId: () => state.user?.id || null,
    getLanguage: () => prefsLanguage(),
  });
  bindSubSelection();
  await loadOpts();
  // Paint from the cached mirror before anything renders; refreshPrefs() below
  // confirms it once the user and language are resolved.
  await loadPrefs();
  // Piece 4 needs the signed-in user before any cue can be parsed. Not being
  // signed in is not fatal: the player still plays and shows plain cues.
  const r = await bg({ type: "AUTH_GET_USER" });
  if (r?.ok) state.user = r.user || null;
  state.language = resolveLanguage();
  refreshPrefs();
  refreshWordStates();
  renderSplash();
}
boot();
