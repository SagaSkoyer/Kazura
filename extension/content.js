// Kazura streaming-player content script: YouTube, Bilibili and Netflix.
"use strict";

const OVERLAY_ID = "kazura-video-overlay";
const VIDEO_SITE = location.hostname.includes("netflix.com")
  ? { id: "netflix", label: "Netflix" }
  : location.hostname.includes("bilibili.com")
    ? { id: "bilibili", label: "Bilibili" }
    : { id: "youtube", label: "YouTube" };
const YOUTUBE_MINE_OPTS_KEY = "kazura_player_opts";
const EXTENSION_ENABLED_KEY = "kazura_extension_enabled";
let extensionEnabled = true;
const YOUTUBE_MINE_DEFAULTS = {
  ankiDeck: "Kazura Mining",
  ankiModel: "",
  ankiEnabled: true,
  // How the secondary (translation) line is shown: "on" plainly, "blur" until
  // hovered, "off" not at all. NOT site-scoped — these are the same keys the
  // local player writes, so the setting follows the reader across both
  // surfaces. Two of them, chosen per line: `translationModeNoUnknown` takes
  // over on a cue whose words the user has already marked known or ignored.
  translationMode: "blur",
  translationModeNoUnknown: "blur",
  youtubeSubScale: 1.1,
  youtubeSubScaleSecondary: 0.9,
  youtubeSubBgOpacity: 0.8,
  youtubeSubPos: null,
  youtubeToolbarCollapsed: false,
};
const siteOptionKey = (base) => VIDEO_SITE.id === "youtube" ? `youtube${base}` : `${VIDEO_SITE.id}${base}`;
const siteOption = (base, fallback) => opts[siteOptionKey(base)] ?? opts[`youtube${base}`] ?? fallback;
const setSiteOption = (base, value) => { opts[siteOptionKey(base)] = value; };
// mine-anki.js intentionally shares these settings with the local player.
let opts = { ...YOUTUBE_MINE_DEFAULTS };

// "Pause after each subtitle line" stops this far BEFORE the cue's own end, so
// the line is still on screen when playback stops. Landing on `end` exactly
// pauses on an empty subtitle box, which is useless for reading the line you
// just heard. Shared with the local player (extension/player.js) — the two
// surfaces must stop in the same place.
const AUTO_PAUSE_LEAD_S = 0.1;
// How often the playhead is sampled. The pause point is a moment, not a range,
// so the sampling interval is the worst-case overshoot; anything slower than
// this and a short cue can be missed entirely.
const AUTO_PAUSE_TICK_MS = 200;
// How far past a line's end the playhead may be and still count as "this line
// just finished". Generous next to the tick above so a busy tab still stops,
// but small enough that a stale selection can never claim a line the viewer
// left minutes ago.
const AUTO_PAUSE_MAX_LAG_S = 1;
// Never push the stop point back past the start of a very short cue.
const cuePauseTime = (cue) => Math.max(cue.start, cue.end - AUTO_PAUSE_LEAD_S);

// Pressing Left partway into a line replays that line; pressing it again from
// near the line's start goes back a line. Without this window, replaying a
// line would be impossible — Left would always skip past it. A replay stops
// AUTO_PAUSE_LEAD_S before the cue's end, which is well outside this window, so
// repeated presses keep repeating the same line rather than walking backwards.
// Shared with the local player (extension/player.js), which steps cues the same
// way.
const CUE_REPLAY_GRACE = 0.4;

// "Pause on subtitle hover" resumes this long after the pointer leaves the
// box, not immediately. The box is a column of lines with a 4px gap, and the
// gap is pointer-events: none, so sliding from the subtitle down to its
// translation really does leave the element for a frame — resuming on the raw
// mouseleave reads as the video stuttering. Shared with extension/player.js.
const HOVER_RESUME_GRACE_MS = 150;

// How close the draggable subtitle box may get to each edge of the player.
// The overlay paints above YouTube's own chrome (see the z-index note at the
// top of content.css), so wherever the box lands it also takes the clicks
// there — these keep it clear of our toolbar along the top and of YouTube's
// controls along the bottom (~72px of buttons plus the progress bar). Both
// shrink on a short player, so the line stays positionable in a miniplayer.
const SUB_TOP_GUARD_PX = 64;
const SUB_BOTTOM_GUARD_PX = 96;

async function loadYoutubeMiningOptions() {
  try {
    const stored = (await chrome.storage.local.get(YOUTUBE_MINE_OPTS_KEY))[YOUTUBE_MINE_OPTS_KEY];
    if (stored && typeof stored === "object") opts = { ...YOUTUBE_MINE_DEFAULTS, ...stored };
    if (opts.ankiModel === "Kazura Video Mining") opts.ankiModel = "";
    if (!["on", "blur", "off"].includes(opts.translationMode)) opts.translationMode = YOUTUBE_MINE_DEFAULTS.translationMode;
    // The Translated subtitle control used to be a single mode for every cue.
    if (!["on", "blur", "off"].includes(stored?.translationModeNoUnknown)) {
      opts.translationModeNoUnknown = opts.translationMode;
    }
  } catch (_) {}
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
// keeps it unreadable, on shows it. Shared with extension/player.js.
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

function saveYoutubeOptions() {
  try { chrome.storage.local.set({ [YOUTUBE_MINE_OPTS_KEY]: opts }); } catch (_) {}
}

const LANG_DATA = [
  { name: "Japanese",   code: "ja", svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="2" fill="white"/><circle cx="1.5" cy="1" r="0.6" fill="#bc002d"/></svg>' },
  { name: "English",    code: "en", svg: '<svg viewBox="0 0 60 30" xmlns="http://www.w3.org/2000/svg"><rect width="60" height="30" fill="#012169"/><path d="M0,0 L60,30 M60,0 L0,30" stroke="white" stroke-width="6"/><path d="M0,0 L60,30 M60,0 L0,30" stroke="#C8102E" stroke-width="4"/><path d="M30,0 V30 M0,15 H60" stroke="white" stroke-width="10"/><path d="M30,0 V30 M0,15 H60" stroke="#C8102E" stroke-width="6"/></svg>' },
  { name: "Spanish",    code: "es", svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="0.5" fill="#aa151b"/><rect y="0.5" width="3" height="1" fill="#f1bf00"/><rect y="1.5" width="3" height="0.5" fill="#aa151b"/></svg>' },
  { name: "French",     code: "fr", svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="1" height="2" fill="#0055a4"/><rect x="1" width="1" height="2" fill="white"/><rect x="2" width="1" height="2" fill="#ef4135"/></svg>' },
  { name: "German",     code: "de", svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="0.67" fill="#000"/><rect y="0.67" width="3" height="0.67" fill="#dd0000"/><rect y="1.34" width="3" height="0.66" fill="#ffce00"/></svg>' },
  { name: "Italian",    code: "it", svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="1" height="2" fill="#009246"/><rect x="1" width="1" height="2" fill="white"/><rect x="2" width="1" height="2" fill="#ce2b37"/></svg>' },
  { name: "Portuguese", code: "pt", svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="2" fill="#f00"/><rect width="1.2" height="2" fill="#060"/><circle cx="1.2" cy="1" r="0.4" fill="none" stroke="#ffe900" stroke-width="0.1"/><ellipse cx="1.2" cy="1" rx="0.4" ry="0.14" fill="none" stroke="#ffe900" stroke-width="0.07"/><path d="M1.05,0.82h0.3v0.22a0.15,0.15 0 0,1 -0.3,0z" fill="#fff" stroke="#d00" stroke-width="0.07"/><circle cx="1.2" cy="0.99" r="0.05" fill="#039"/></svg>' },
  { name: "Korean",     code: "ko", svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="2" fill="#fff"/><circle cx="1.5" cy="1" r="0.5" fill="#0047a0"/><path d="M1.084,1.2774A0.5,0.5 0 0,1 1.916,0.7226A0.25,0.25 0 0,1 1.5,1A0.25,0.25 0 0,0 1.084,1.2774Z" fill="#cd2e3a"/><g fill="#000"><g transform="translate(0.768,0.512) rotate(-56.31)"><rect x="-0.4" y="-0.24" width="0.8" height="0.12"/><rect x="-0.4" y="-0.06" width="0.8" height="0.12"/><rect x="-0.4" y="0.12" width="0.8" height="0.12"/></g><g transform="translate(2.232,0.512) rotate(56.31)"><rect x="-0.4" y="-0.24" width="0.33" height="0.12"/><rect x="0.07" y="-0.24" width="0.33" height="0.12"/><rect x="-0.4" y="-0.06" width="0.8" height="0.12"/><rect x="-0.4" y="0.12" width="0.33" height="0.12"/><rect x="0.07" y="0.12" width="0.33" height="0.12"/></g><g transform="translate(0.768,1.488) rotate(56.31)"><rect x="-0.4" y="-0.24" width="0.8" height="0.12"/><rect x="-0.4" y="-0.06" width="0.33" height="0.12"/><rect x="0.07" y="-0.06" width="0.33" height="0.12"/><rect x="-0.4" y="0.12" width="0.8" height="0.12"/></g><g transform="translate(2.232,1.488) rotate(-56.31)"><rect x="-0.4" y="-0.24" width="0.33" height="0.12"/><rect x="0.07" y="-0.24" width="0.33" height="0.12"/><rect x="-0.4" y="-0.06" width="0.33" height="0.12"/><rect x="0.07" y="-0.06" width="0.33" height="0.12"/><rect x="-0.4" y="0.12" width="0.33" height="0.12"/><rect x="0.07" y="0.12" width="0.33" height="0.12"/></g></g></svg>' },
  { name: "Mandarin",   code: "zh", svg: '<svg viewBox="0 0 30 20" xmlns="http://www.w3.org/2000/svg"><rect width="30" height="20" fill="#de2910"/><polygon points="5,1.6 6.2,5.2 2.3,3.2 7.7,3.2 3.8,5.2" fill="#ffde00"/></svg>' },
  { name: "Russian",    code: "ru", svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="0.67" fill="#fff"/><rect y="0.67" width="3" height="0.67" fill="#0039A6"/><rect y="1.34" width="3" height="0.66" fill="#D52B1E"/></svg>' },
];
function languageByName(name) { return LANG_DATA.find((l) => l.name === name) || LANG_DATA[0]; }

const COG_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>`;
const INFO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 10v6"/><path d="M12 7h.01"/></svg>`;
const REPLAY_SVG  = `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>`;
const DOUBLE_CHEVRON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m7 13 5 5 5-5"/><path d="m7 6 5 5 5-5"/></svg>`;
// lucide's `bot` — the same glyph the website reader's re-parse control uses
// (`<Bot>` in document-reader.tsx), so "ask the model about this sentence"
// looks the same on every surface. The local player draws it as ICON_BOT.
const BOT_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>`;
const CARET_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`;

// ---------- Page-context bridge ----------
let pageReady = false;
let _pageReadyResolve = () => {};
const _pageReadyPromise = new Promise((res) => { _pageReadyResolve = res; });
let pendingPageRequests = new Map();
let pageReqId = 0;

function injectPageScript() {
  // The 16x audio-capture windows (see audio-capture-bridge.js) play one slice
  // of a video muted; nothing of Kazura's belongs in them.
  if (window.__kazuraIsCaptureWorker) return;
  if (VIDEO_SITE.id === "youtube" && !document.getElementById("kazura-sabr-replay")) {
    // Caption generation's SABR-replay audio tier. Independent of the scripts
    // below, so it goes in first and on its own.
    const sabr = document.createElement("script");
    sabr.id = "kazura-sabr-replay";
    sabr.src = chrome.runtime.getURL("sabr-replay.js");
    (document.head || document.documentElement).appendChild(sabr);
  }
  if (document.getElementById("kazura-injected")) return;
  const injectMain = () => {
    const s = document.createElement("script");
    s.id = "kazura-injected";
    s.src = chrome.runtime.getURL("injected.js");
    (document.head || document.documentElement).appendChild(s);
  };
  // bgutils/youtubei back the captions-only InnerTube/PoToken path in
  // injected.js (GET_TRANSCRIPT_INNERTUBE, fetchCaptions' PoToken) — load them
  // first so window.BG / window.Innertube exist before injected.js runs. Only
  // YouTube needs either.
  if (VIDEO_SITE.id !== "youtube") { injectMain(); return; }
  const injectYoutubei = (cb) => {
    if (document.getElementById("kazura-youtubei")) { cb(); return; }
    const s = document.createElement("script");
    s.id = "kazura-youtubei";
    s.src = chrome.runtime.getURL("vendor/youtubei.bundle.js");
    s.onload = cb;
    (document.head || document.documentElement).appendChild(s);
  };
  if (document.getElementById("kazura-bgutils")) { injectYoutubei(injectMain); return; }
  const bg = document.createElement("script");
  bg.id = "kazura-bgutils";
  bg.src = chrome.runtime.getURL("vendor/bgutils.bundle.js");
  bg.onload = () => injectYoutubei(injectMain);
  (document.head || document.documentElement).appendChild(bg);
}

window.addEventListener("message", (event) => {
  if (event.source !== window) return;
  const data = event.data;
  if (!data) return;
  if (data.__kazura === "ready") { pageReady = true; _pageReadyResolve(); return; }
  if (data.__kazura === "progress") {
    // Progress is a stream, not a reply, so the request stays pending. It also
    // counts as proof of life: the timeout below is a stall watchdog rather than
    // an overall deadline, because a full audio track can legitimately take
    // minutes on a slow connection while a hung one never reports anything.
    const inFlight = pendingPageRequests.get(data.id);
    if (!inFlight) return;
    inFlight.touch();
    if (inFlight.onProgress) { try { inFlight.onProgress(data); } catch (_) {} }
    return;
  }
  if (data.__kazura !== "res") return;
  const pending = pendingPageRequests.get(data.id);
  if (!pending) return;
  pendingPageRequests.delete(data.id);
  pending.clear();
  if (data.error) pending.reject(new Error(data.error));
  else pending.resolve(data.result);
});

// `timeout` is the longest this will wait without hearing anything at all —
// either the reply or a progress message. `onProgress` receives each progress
// message for calls that emit them (currently none).
function pageCall(action, payload, timeout = 5000, onProgress = null) {
  return new Promise((resolve, reject) => {
    const id = ++pageReqId;
    let timer = null;
    const clear = () => { if (timer) clearTimeout(timer); timer = null; };
    const touch = () => {
      clear();
      timer = setTimeout(() => {
        if (!pendingPageRequests.has(id)) return;
        pendingPageRequests.delete(id);
        reject(new Error("Page bridge timeout: " + action));
      }, timeout);
    };
    pendingPageRequests.set(id, { resolve, reject, onProgress, touch, clear });
    window.postMessage({ __kazura: "req", id, action, payload }, "*");
    touch();
  });
}

// ---------- Background bridge ----------
let extensionInvalidated = false;
function isExtensionAlive() { try { return !!chrome.runtime?.id; } catch (_) { return false; } }
function bg(msg) {
  return new Promise((resolve) => {
    if (extensionInvalidated || !isExtensionAlive()) { extensionInvalidated = true; resolve({ ok: false, error: `Extension reloaded — refresh this ${VIDEO_SITE.label} tab.` }); return; }
    try {
      chrome.runtime.sendMessage(msg, (response) => {
        const err = chrome.runtime.lastError;
        if (err) { if (/context invalidated|message port closed/i.test(err.message)) extensionInvalidated = true; resolve({ ok: false, error: err.message }); return; }
        resolve(response);
      });
    } catch (e) { extensionInvalidated = true; resolve({ ok: false, error: e?.message || "Extension context invalidated" }); }
  });
}

// ---------- Caption fetching ----------
function waitForPageReady(ms = 20000) {
  if (pageReady) return Promise.resolve();
  if (document.documentElement?.getAttribute("data-kazura-injected-ready") === "true") {
    pageReady = true;
    _pageReadyResolve();
    return Promise.resolve();
  }
  return Promise.race([_pageReadyPromise, new Promise((_, rej) => setTimeout(() => rej(new Error("Kazura page bridge never became ready")), ms))]);
}

async function getCaptionTracks() {
  await waitForPageReady(20000);
  // Bilibili's reply can wait up to 10 s for its player to publish the video id.
  const out = await pageCall("GET_CAPTION_TRACKS", undefined, VIDEO_SITE.id === "bilibili" ? 20000 : 5000);
  return out || { tracks: [], meta: {} };
}

// Promotes YouTube's own default CC to the top of the Primary Subtitle list, so
// the option a viewer would already be seeing with captions on is the first
// thing they find rather than buried wherever it happened to sort in the raw
// API order. `index` is null whenever injected.js couldn't determine a
// default (undocumented field, or the HTML-scrape fallback ran) — original
// order is left untouched rather than guessed at.
function reorderDefaultTrackFirst(tracks, index) {
  if (!Number.isInteger(index) || index <= 0 || index >= tracks.length) return tracks;
  const reordered = tracks.slice();
  const [defaultTrack] = reordered.splice(index, 1);
  reordered.unshift(defaultTrack);
  return reordered;
}

async function fetchCaptionsJson3(track, videoId) {
  if (VIDEO_SITE.id === "bilibili") {
    const result = await bg({ type: "FETCH_BILIBILI_CAPTIONS", payload: { url: track.baseUrl } });
    if (!result?.ok) throw new Error(result?.error || "Bilibili caption request failed");
    return { events: (result.body || []).map((cue) => ({
      tStartMs: Math.round((Number(cue.from) || 0) * 1000),
      dDurationMs: Math.max(1, Math.round(((Number(cue.to) || 0) - (Number(cue.from) || 0)) * 1000)),
      segs: [{ utf8: String(cue.content || "") }],
    })) };
  }
  const r = await pageCall("FETCH_CAPTIONS", {
    url: track.baseUrl,
    format: track.format,
    trackId: track.id,
    videoId,
    // Netflix can spend 8 s on the player's copy and 5 s on a download URL, and
    // a second request waits for the first.
  }, VIDEO_SITE.id === "netflix" ? 45000 : 15000);
  return r?.doc;
}

async function stableSourceHash(sourceKey) {
  const bytes = new TextEncoder().encode(String(sourceKey || ""));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

function json3ToCues(doc) {
  const cues = [];
  for (const ev of (doc?.events || [])) {
    if (!ev.segs) continue;
    const startMs = ev.tStartMs || 0;
    const durMs = ev.dDurationMs || 0;
    let text = ev.segs.map((s) => (typeof s.utf8 === "string" ? s.utf8 : "")).join("").replace(/\s+/g, " ").trim();
    if (!text) continue;
    cues.push({ start: startMs / 1000, end: (startMs + durMs) / 1000, text });
  }
  return cues;
}

// Bracket pairs whose contents mark non-speech information (sound effects,
// music cues, speaker names). CJK quote brackets 「」『』 are kept — they
// quote actual speech. Keep in sync with extension/player.js cleanCueText
// and python-server/text_processor.py.
const NON_SPEECH_BRACKETS_RE = /\([^()]*\)|\[[^\][]*\]|\{[^{}]*\}|（[^（）]*）|［[^［］]*］|【[^【】]*】|〔[^〔〕]*〕/g;
const MUSIC_NOTES_RE = /[♪♫♬♩🎵🎶]/g;
// ALL-CAPS speaker labels ("JOHN:", "- MAN 2:") common in SDH captions.
const SPEAKER_LABEL_RE = /^\s*(?:-\s*)?[A-ZÀ-ÖØ-Þ][A-ZÀ-ÖØ-Þ0-9 .'\-]{0,28}[:：]\s+/;

// Strip subtitle metadata from one cue's text: bracketed sound/music/speaker
// annotations, speaker labels, and music-note markers. Returns "" for cues
// that carried no actual speech, so they're never shown or sent for parsing.
function stripNonSpeech(raw) {
  let text = String(raw || "").replace(/\s+/g, " ").trim();
  // Off-screen / background-voice markers: ASCII <<...>> (teletext style),
  // Japanese broadcast ≪...≫ (often just an unpaired leading ≪), full-width
  // ＜...＞. These wrap actual speech, so strip the markers and keep the
  // speech. «» and 《》 are NOT touched — they're ordinary quotation marks
  // in Russian/French and Chinese.
  text = text.replace(/<<|>>|[≪≫＜＞]/g, " ");
  // Remove bracketed annotations; "" (not " ") so inline furigana readings
  // don't split CJK words: 元気(げんき)に -> 元気に.
  let prev;
  do { prev = text; text = text.replace(NON_SPEECH_BRACKETS_RE, ""); } while (text !== prev);
  text = text.replace(/\s+/g, " ").trim();
  text = text.replace(SPEAKER_LABEL_RE, "").trim();
  // A line wrapped in music notes marks background music / sung lyrics.
  // UK teletext-style subs wrap music in hashes ("# lyrics #") instead.
  if (/^[♪♫♬♩🎵🎶]/.test(text) && /[♪♫♬♩🎵🎶]$/.test(text)) return "";
  if (text.length > 1 && text.startsWith("#") && text.endsWith("#")) return "";
  text = text.replace(MUSIC_NOTES_RE, " ").replace(/\s+/g, " ").trim();
  if (!/[\p{L}\p{N}]/u.test(text)) return "";
  // Sentence parses and their character offsets use the server's NFKC display
  // form. Normalize before the raw cue is ever painted too, otherwise a
  // compatibility glyph can visibly change when the async parse lands.
  return text.normalize("NFKC");
}

function trackLabel(t, i) {
  return (t.name?.simpleText || t.name?.runs?.[0]?.text || t.languageCode || `Track ${i + 1}`) + (t.kind === "asr" ? " (auto)" : "");
}

// Independent lookup for the secondary track's own cue timing — unlike the
// primary sentence array it has no reason to stay "sticky" on the last cue
// between gaps, since it isn't driving selection, so it takes the active-cue
// answer directly. See the cue-lookup block near findActiveCueIndex().
function findCueForTime(cues, t) {
  const i = findActiveCueIndex(cues || [], t);
  return i >= 0 ? cues[i] : null;
}

// Clean a raw cue array into the shape every caption source hands to
// `this.sentences` (and to `secondaryCues`). YouTube captions are cue-timed
// already, so each cue stays its own mining unit — this does not stitch cues
// into sentence-shaped spans.
//
// The sort and the clamp are what make the cue lookups below sound. Both
// findActiveCueIndex() and findCueForTime() binary-search this array, which
// needs starts in order and spans that do not overlap. Neither holds of raw
// YouTube captions: an auto-generated track routinely runs a cue's
// dDurationMs past the next cue's tStartMs (that overlap is how the rolling
// two-line effect is drawn), and json3 can interleave simultaneous cue
// windows. Left overlapping, "which line is playing" has two answers and the
// drawn line lagged the audio by the width of the overlap.
function normalizeCues(rawCues) {
  const cues = (rawCues || [])
    .map((c) => ({ text: stripNonSpeech(c?.text), start: c?.start, end: c?.end }))
    .filter((c) => c.text && Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start)
    .sort((a, b) => a.start - b.start);
  // Truncate each cue at the next one's start. Cues that begin at (or before)
  // the same moment are left alone rather than collapsed to nothing — two
  // genuinely simultaneous lines are data, not an error, and the lookup below
  // resolves them to the later one.
  for (let i = 0; i < cues.length - 1; i++) {
    const nextStart = cues[i + 1].start;
    if (nextStart > cues[i].start && nextStart < cues[i].end) cues[i].end = nextStart;
  }
  return cues;
}

// ---------- Overlay settings ----------
//
// "Hide Text Underline" and "Word pop-up on" are account settings shared with
// the website's reader and the local player. They live in `user_preferences`;
// background.js owns the round-trip and mirrors the answer into
// `kazura_prefs`, which is what we paint from first.
//
// Colour scheme is deliberately not among them: it is device-local, and on
// this surface it is nothing at all. The overlay used to stamp
// `dataset.theme` from it, but no stylesheet has ever read that attribute —
// the card's tokens are the flattened greyscale block in content.css, one
// scheme on every surface — so the stamp was decorative. It is gone rather
// than moved to the device store. See the traps section of
// docs/project-overview.md.
const PREFS_CACHE_KEY = "kazura_prefs";
const DEFAULT_PREFS = {
  hideUnderline: false,
  // Display only — see background.js. The reading is still fetched and still
  // reaches a mined card; this hides the line in the word pop-up.
  hideReading: false,
  readerWordByWord: false,
  videoPauseAfterLine: false,
  videoPauseOnHover: true,
  readerPauseAudioOnPopup: false,
};

function stampPrefs(overlayRoot, prefs) {
  if (!overlayRoot) return;
  overlayRoot.dataset.hideUnderlines = String(!!prefs.hideUnderline);
  overlayRoot.dataset.videoPauseAfterLine = String(!!prefs.videoPauseAfterLine);
  overlayRoot.dataset.videoPauseOnHover = String(prefs.videoPauseOnHover !== false);
}

async function applyOverlaySettings(overlayRoot) {
  if (!overlayRoot) return;
  const stored = await chrome.storage.local.get([PREFS_CACHE_KEY]);
  stampPrefs(overlayRoot, { ...DEFAULT_PREFS, ...(stored[PREFS_CACHE_KEY] || {}) });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes[YOUTUBE_MINE_OPTS_KEY]?.newValue !== undefined) {
    const next = changes[YOUTUBE_MINE_OPTS_KEY].newValue || {};
    opts = { ...YOUTUBE_MINE_DEFAULTS, ...next };
    if (opts.ankiModel === "Kazura Video Mining") opts.ankiModel = "";
    if (!["on", "blur", "off"].includes(next.translationModeNoUnknown)) {
      opts.translationModeNoUnknown = opts.translationMode;
    }
    // The translation modes are shared with the local player, so a flip made
    // there has to land here without a reload — same contract as the account
    // prefs below.
    if (currentOverlay) {
      currentOverlay.applySubtitleStyle();
      currentOverlay._paintSecondaryLine();
    }
  }
  const overlay = document.getElementById(OVERLAY_ID);
  if (!overlay) return;
  if (changes[PREFS_CACHE_KEY]?.newValue !== undefined) {
    const prefs = { ...DEFAULT_PREFS, ...changes[PREFS_CACHE_KEY].newValue };
    stampPrefs(overlay, prefs);
    if (currentOverlay) currentOverlay.applyPrefs(prefs, { rerender: true });
  }
  if (changes.kazura_user?.newValue !== undefined && currentOverlay) {
    currentOverlay.user = changes.kazura_user.newValue || null;
    currentOverlay.selectedLanguage = currentOverlay.user?.lastLanguage || "Japanese";
    currentOverlay.loadCaptions();
  }
});

// ---------- Helpers ----------
function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "style") Object.assign(node.style, v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "html") node.innerHTML = v;
    else node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) {
    if (c == null) continue;
    node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return node;
}

// Wires open/close behaviour for a toolbar dropdown (.s-dd-menu-style control):
// click the button to toggle, click outside to close, and closing any other
// open dropdown in the same toolbar first so only one menu is up at a time.
function attachDropdownToggle(control, btn, menu) {
  const close = (e) => {
    if (!control.contains(e.target)) {
      menu.classList.add("hidden");
      document.removeEventListener("click", close);
    }
  };
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (btn.disabled) return;
    const willOpen = menu.classList.contains("hidden");
    control.closest(".s-topbar")?.querySelectorAll(".s-dd-menu, .s-flag-menu").forEach((m) => {
      if (m !== menu) m.classList.add("hidden");
    });
    menu.classList.toggle("hidden", !willOpen);
    document.removeEventListener("click", close);
    if (willOpen) setTimeout(() => document.addEventListener("click", close), 0);
  });
}

// ---------- Kazura video overlay ----------
// Cues are tokenized in the browser, for the whole track at once — see
// `tokenizeTrackLocally` and extension/tokenize-local.js. Nothing about that
// needs a window: it costs no request and no quota, so there is no scarce
// resource to aim at the playhead.
//
// These three describe the *server* parse window that used to do the job, and
// are kept for the commented-out pipeline in the class below, which they are
// now the only remaining reference to. A 45-minute video carries hundreds of
// cues, so that pipeline could not parse the whole transcript up front (the
// even older parseSentencesBatch behavior) and instead worked outwards from
// `this.selected`, nearest cue first.
const PARSE_CONCURRENCY = 3;
const PARSE_AHEAD = 24;   // sentences ahead of the playhead to pre-parse
const PARSE_BEHIND = 3;   // and a few behind, for small seeks backwards

function youtubeVideoIdFromUrl(url = location.href) {
  try { return new URL(url).searchParams.get("v") || null; } catch (_) { return null; }
}

class KazuraOverlay {
  constructor(root) {
    this.root = root;
    // YouTube leaves the previous player's response in globals briefly during
    // SPA navigation. Remember the route this overlay was created for so it
    // cannot adopt that stale response as the next video's captions.
    this.expectedVideoId = VIDEO_SITE.id === "youtube" ? youtubeVideoIdFromUrl() : null;
    this.destroyed = false;
    // The one-time Japanese/Korean analyzer download, when it has not already
    // finished. See _watchAnalyzerSetup below.
    this.analyzerNotice = "";
    this.analyzerUnsub = null;
    this.sentences = [];
    this.tracks = [];
    this.activeTrack = null;
    this.trackSentences = null;
    this.generatedSentences = null;
    // Where the primary line comes from: "none" (nothing painted), "track" (a
    // real caption track) or "generated" (captions transcribed from the audio).
    // A freshly opened video starts on "none" — see loadCaptions().
    this.captionSource = "none";
    this.selected = 0;
    this.user = null;
    this.videoId = null;
    this.sourceKey = null;
    this.videoTitle = "";
    this.canGenerateCaptions = false;
    this.audioTracks = [];
    this.currentAudioId = null;
    this.timeWatcherId = null;
    // Secondary subtitle: "off" (no second line), "llm" (Kazura's own
    // translation of the primary text, one entry per sentence index), or
    // "track" (a second real YouTube caption track, looked up independently
    // by playhead time since it has its own cue timing).
    this.secondaryMode = "off";
    this.secondaryTrack = null;
    this.secondaryCues = null;
    this.translatingSubtitles = false;
    this.subtitleTranslationStatus = "";
    this.subtitleTranslationMissing = 0;
    // Whether a cached translation already exists for the current primary
    // captions + target language — null until the background check resolves.
    // See _checkSecondaryTranslationCache().
    this.secondaryTranslationCached = null;
    this._secondaryCacheCheckKey = null;
    // Cue indices whose full (server) parse is in flight — a word click, or the
    // toolbar's manual re-parse.
    this.parseInFlight = new Set();
    // Cursor for the idle pass that tokenizes the rest of the track locally,
    // and a canceller for the callback it has outstanding (null when none).
    this.localTokenizeCursor = 0;
    this.localTokenizeIdle = null;
    // Bumped whenever the sentence array is swapped out (new track, generated
    // captions, language change), so in-flight work from the previous set
    // can't write its results onto the new one.
    this.parseGen = 0;
    this.cogOpen = false;
    this.cogAdvancedOpen = false;
    // Whether AUTH_GET_USER (in init(), below) has resolved yet. Gates the
    // sign-in panel: without it, a signed-in user would see the panel flash
    // on for the instant it takes that call to come back. this.toolbarStatus
    // is the small status word the toolbar shows in the meantime (and later,
    // while captions are loading) — see renderTopBar().
    this.authChecked = false;
    this.emptyMessage = "";
    this.toolbarStatus = "Loading…";
    // True once a caption load has resolved to a definite state — a loaded
    // track, or a settled empty/error state. Separate from toolbarStatus so
    // that clearing the "Loading captions…" text doesn't have to also be the
    // signal that unlocks the dropdowns; see renderTopBar()'s `ready`.
    this.captionsSettled = false;
    // Which spoken line owns the open word pop-up. The shared component allows
    // exactly one panel at a time.
    this.wordPopupSentence = null;
    this.selectedLanguage = "Japanese";
    this.playMode = "autoplay";
    this.mining = false;
    // True only while a real-time tab recorder is driving the page video
    // through the cue. Hover pause must not interrupt that playback.
    this._audioRecording = false;
    // Which cue index playback was last auto-paused at, so one line pauses
    // once. -1 means "nothing paused yet"; a seek or a replay clears it.
    this._autoPauseCueIndex = -1;
    // The cue the playhead is actually inside, or -1 in the gap between two
    // lines. Distinct from `selected`, which stays on the last line through
    // those gaps — see the cue-lookup block above findActiveCueIndex().
    this._activeIdx = -1;
    this._lastTime = 0;
    // When `_lastTime` was sampled, and whether the video was playing then, so
    // the playhead can be estimated between polls — see _estimatedTime().
    this._lastTimeAt = 0;
    this._lastPlaying = false;
    // Whether the page's video was playing at the last GET_TIME poll. Distinct
    // from `_lastPlaying`, which reads a missing video element as playing —
    // harmless for estimating a playhead, but it would bank watch time for a
    // page with no video at all. The tracker samples this rather than asking
    // the page itself, so one poll per tick serves the captions and the stats.
    this._videoPlaying = false;
    this._watchTime = KazuraWatchTime.create({
      surface: VIDEO_SITE.id,
      isPlaying: () => this._videoPlaying && !this.destroyed,
      getUserId: () => this.user?.id || null,
      getLanguage: () => this.prefsLanguage(),
    });
    this.render();
    this.startTimeWatcher();
    this.enableSubtitleSelection();
    installCueHotkeys();
  }

  destroy() {
    this.destroyed = true;
    if (this.timeWatcherId) clearInterval(this.timeWatcherId);
    // SPA navigation builds a new overlay per video; without this the old
    // one's subscription would keep it (and its detached DOM) alive.
    if (this.unbindWordStates) { this.unbindWordStates(); this.unbindWordStates = null; }
    if (this.unbindSelection) { this.unbindSelection(); this.unbindSelection = null; }
    if (this.analyzerUnsub) { this.analyzerUnsub(); this.analyzerUnsub = null; }
    // Banks the seconds since the last report before the overlay goes — an SPA
    // navigation to the next video destroys this one without a pagehide.
    this._watchTime.stop();
    this.parseGen++; // stop any in-flight parse workers from writing to a detached overlay
    releaseYoutubeMiningSource();
    bg({ type: "CANCEL_TAB_AUDIO_CAPTURE" }).catch(() => {});
    // The pop-up may live outside the overlay, so remove it with its anchor.
    this._hideWordPopup();
    document.body?.classList.remove("kazura-captions-active");
    this.root.parentElement?.classList.remove("kazura-overlay-active");
    this.root.remove();
  }

  async init() {
    await loadYoutubeMiningOptions();
    this.user = (await bg({ type: "AUTH_GET_USER" }))?.user || null;
    this.authChecked = true;
    this.toolbarStatus = this.user ? "Loading captions…" : "";
    this.captionsSettled = false;
    if (this.user?.lastLanguage) this.selectedLanguage = this.user.lastLanguage;
    await applyOverlaySettings(this.root);
    this.applyPrefs({
      ...DEFAULT_PREFS,
      videoPauseAfterLine: this.root.dataset.videoPauseAfterLine === "true",
      videoPauseOnHover: this.root.dataset.videoPauseOnHover !== "false",
    });
    this.render();
    // Painted from the cached mirror above; now confirm against the account so
    // a change made on the website (or in the player) shows up here.
    this.refreshPrefs();
    this.refreshWordStates();
    if (!this.unbindWordStates) {
      // Another surface changed the user's lists — the local player, the
      // website, a second tab. The parses stay valid; only their status arrays
      // are re-derived, which the repaint below does through
      // KazuraWordStates.apply.
      this.unbindWordStates = KazuraWordStates.onChange(() => this.renderSentenceRow(this.selected));
    }
    if (this.user) await this.loadCaptions();
  }

  // Pull the account-level reading preferences. background.js writes them to
  // `kazura_prefs`, and the storage listener up top re-stamps the dataset,
  // so there is nothing to do with the answer here.
  async refreshPrefs() {
    if (!this.user?.id) return;
    const r = await bg({
      type: "GET_USER_PREFS",
      payload: { userId: this.user.id, language: this.prefsLanguage() },
    });
    if (r?.ok && r.prefs) this.applyPrefs(r.prefs, { rerender: true });
  }

  // Pull the user's vocabulary lists for the language the LINES are parsed in
  // — `popupLanguage()`, the caption track's, since a parse's `base_forms` are
  // lemmas of that language. That is deliberately not `prefsLanguage()`,
  // which is the account's language and the right key for the settings the
  // popup writes. Cheap to call again — the guard below makes a repeat call
  // free — which is why the parse funnel can call it unconditionally.
  async refreshWordStates() {
    if (!this.user?.id) return;
    const language = this.popupLanguage();
    // Already holding this row: it is kept current by the storage mirror, so
    // asking again would only cost a request.
    if (KazuraWordStates.isLoaded(language)) return;
    await KazuraWordStates.load({ userId: this.user.id, language });
    this._recutForWordStates();
    this.renderSentenceRow(this.selected);
  }

  applyPrefs(prefs, { rerender = false } = {}) {
    const mergedPrefs = { ...DEFAULT_PREFS, ...prefs };
    // Kept on the instance because the word pop-up needs one of these at open
    // time and it is mounted on <body>, outside this.root's dataset.
    this.prefs = mergedPrefs;
    stampPrefs(this.root, mergedPrefs);
    this.playMode = mergedPrefs.videoPauseAfterLine ? "autopause" : "autoplay";
    if (rerender) this.render();
  }

  async loadCaptions() {
    try {
      let captionData = await getCaptionTracks();
      if (VIDEO_SITE.id === "youtube" && this.expectedVideoId) {
        // `yt-navigate-finish` precedes replacement of ytInitialPlayerResponse
        // on some transitions. Poll only while the response names a different
        // video; a matching video with zero tracks is a real empty state.
        for (let attempt = 0;
          attempt < 16 && captionData?.meta?.videoId !== this.expectedVideoId;
          attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          if (this.destroyed || youtubeVideoIdFromUrl() !== this.expectedVideoId) return;
          captionData = await getCaptionTracks();
        }
        if (this.destroyed || youtubeVideoIdFromUrl() !== this.expectedVideoId) return;
      }
      if (VIDEO_SITE.id === "netflix" && !captionData?.tracks?.length) {
        // Netflix does not always request the playback manifest immediately:
        // profile selection, DRM setup, and preroll can all precede it. Keep
        // checking while its player settles instead of deciding after the old
        // six-second window that no tracks exist.
        for (let attempt = 0; attempt < 60 && !captionData?.tracks?.length; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          if (this.destroyed || !isWatchPage()) return;
          captionData = await getCaptionTracks();
        }
      }
      const { tracks, audioTracks, currentAudioId, meta, defaultCaptionTrackIndex } = captionData;
      if (this.destroyed) return;
      this.tracks = reorderDefaultTrackFirst(tracks || [], defaultCaptionTrackIndex);
      this.audioTracks = audioTracks || [];
      this.currentAudioId = currentAudioId || this.audioTracks[0]?.id || null;
      this.videoId = meta?.videoId || null;
      this.sourceKey = meta?.sourceKey || `${VIDEO_SITE.id}:${this.videoId || location.href}`;
      this.videoTitle = meta?.title || document.title;
      // Caption generation needs the whole audio track: SABR replay or the 16x
      // media-buffer capture on YouTube (source-audio.js), the site's own audio
      // URLs on Netflix and Bilibili (site-audio.js).
      this.canGenerateCaptions = VIDEO_SITE.id === "youtube" || meta?.canGenerateCaptions !== false;
      if (!this.tracks.length) {
        const help = VIDEO_SITE.id === "netflix"
          ? "No Netflix caption files were detected. Refresh the playback page once so Kazura can see the manifest from the start."
          : this.canGenerateCaptions
            ? `This ${VIDEO_SITE.label} video has no captions. Open Primary Subtitle and choose Generate to create them from audio.`
            : "This video has no captions available.";
        this.renderEmpty(help);
        return;
      }
      // A video opens on "None": the track list is resolved and the dropdown
      // unlocks, but nothing is fetched, painted or tokenized until the viewer
      // picks a track. Auto-selecting one used to hide the site's own captions
      // behind ours on every video the moment the page settled, whether or not
      // the viewer wanted to study this one — and it spent the analyzer warm,
      // the lemma prime and a caption fetch to do it. The list is still ordered
      // with the site's default track first (reorderDefaultTrackFirst above),
      // so the option a viewer with captions on would already be seeing is the
      // first one under "None".
      this.setNoPrimary();
    } catch (e) {
      console.error("[Kazura] caption load failed", e);
      this.renderEmpty("Couldn't load captions: " + (e?.message || e));
    }
  }

  // A change to the primary text — a different track, or flipping between a
  // track and generated captions — makes any LLM-translated secondary line
  // stale, since it was translated from the old primary text. Rather than
  // silently show a mismatched translation, drop it and let the user hit
  // Translate again from the secondary dropdown. A real secondary *track*
  // doesn't depend on the primary at all, so it's left alone — unless the
  // new primary is literally the same track, which would leave both slots
  // pointing at the same thing.
  _invalidateSecondaryForPrimaryChange() {
    // A secondary line is an index-for-index translation of the selected
    // primary. Never carry it to another primary track, even if both tracks
    // coincidentally have the same number of cues.
    this.secondaryMode = "off";
    this.secondaryTrack = null;
    this.secondaryCues = null;
    this.sentences.forEach((s) => { delete s.subtitleTranslation; });
    this.subtitleTranslationStatus = "";
    this.subtitleTranslationMissing = 0;
    this.secondaryTranslationCached = null;
    this._secondaryCacheCheckKey = null;
    this._translationSourceKey = null;
    if (this.translationEl) { this.translationEl.remove(); this.translationEl = null; }
  }

  _primaryLanguage() {
    return this.captionSource === "track" && this.activeTrack?.languageCode
      ? codeToLanguageName(this.activeTrack.languageCode)
      : this.selectedLanguage || this.user?.lastLanguage || "Japanese";
  }

  _primaryTranslationCues() {
    // Times are part of the cache identity. Two subtitle tracks can reuse the
    // same words but split them differently; treating those as one cache entry
    // breaks the required 1:1 cue relationship.
    return this.sentences.map((s, i) => ({
      id: String(i), text: s.text,
      startMs: Math.round((Number(s.start) || 0) * 1000),
      endMs: Math.round((Number(s.end) || 0) * 1000),
    }));
  }

  _primaryTranslationKey(cues = this._primaryTranslationCues()) {
    const primaryId = this.captionSource === "track"
      ? this.activeTrack?.id || "unselected"
      : `generated:${this.sourceKey || this.videoId || "unidentified"}`;
    return JSON.stringify({ primaryId, cues });
  }

  async applyTrack(track) {
    if (!track) return;
    this.subtitleError = "";
    this.activeTrack = track;
    this.captionSource = "track";
    this._invalidateSecondaryForPrimaryChange();
    if (!this.selectedLanguage && track.languageCode) this.selectedLanguage = codeToLanguageName(track.languageCode);
    // A new track can be a new language, and the word-state store holds exactly
    // one (user, language) at a time.
    this.refreshWordStates();
    // Quiet load: no full-panel message, just a small word in the toolbar —
    // a fetch this fast doesn't need its own flashing panel.
    this.resetParseState();
    this.sentences = [];
    this.emptyMessage = "";
    this.toolbarStatus = "Loading captions…";
    this.captionsSettled = false;
    this.render();
    try {
      const doc = await fetchCaptionsJson3(track, this.videoId);
      const cues = json3ToCues(doc);
      const sents = normalizeCues(cues);
      if (!sents.length) {
        const next = this.canGenerateCaptions ? ' Open the Primary Subtitle dropdown → "Generate" to create them from audio.' : "";
        this.renderEmpty(`No captions were found in this track.${next}`);
        return;
      }
      this.sentences = sents.map((s) => ({ ...s, parsed: null }));
      this.trackSentences = this.sentences;
      this.selected = 0;
      this.toolbarStatus = "";
      this.captionsSettled = true;
      this.render();
      this.tokenizeTrackLocally();
    } catch (e) {
      const msg = e?.message || String(e);
      // Not logged yet: an EMPTY_CAPTION_RESPONSE is routine on YouTube and the
      // InnerTube fallback below recovers it often enough that warning here
      // reported a failure on loads that ended up fine. Every branch out of this
      // catch logs once, at the point the outcome is actually known.
      if (VIDEO_SITE.id === "youtube" && msg.includes("EMPTY_CAPTION_RESPONSE") && this.videoId) {
        let itError = null;
        try {
          const langName = this.activeTrack?.name?.simpleText || this.activeTrack?.name?.text || null;
          const { cues } = await pageCall("GET_TRANSCRIPT_INNERTUBE", { videoId: this.videoId, langName }, 25000);
          if (cues?.length) {
            const sents = normalizeCues(cues);
            if (sents.length) {
              this.sentences = sents.map((s) => ({ ...s, parsed: null }));
              this.trackSentences = this.sentences;
              this.selected = 0;
              this.toolbarStatus = "";
              this.captionsSettled = true;
              this.render();
              this.tokenizeTrackLocally();
              return;
            }
          }
          itError = "no segments returned";
        } catch (e2) {
          // Reported below with the timedtext failure it stands in for, rather
          // than on its own: on its own it reads as an unrelated second error.
          itError = e2?.message || String(e2);
        }
        const potDetail = msg.match(/PoToken:\s*([^)]+)/)?.[1];
        let detail = "";
        if (potDetail) detail += ` [PoToken: ${potDetail.trim()}]`;
        if (itError) detail += ` [InnerTube: ${itError.slice(0, 80)}]`;
        console.warn("[Kazura] caption fetch failed on every YouTube path:", msg, itError);
        this.renderEmpty(`YouTube blocked the caption request. Try another caption track or reload the video.${detail}`);
      } else {
        console.warn("[Kazura] timedtext fetch failed:", e);
        this.renderEmpty("Couldn't fetch captions: " + msg);
      }
    }
  }

  async generateCaptions() {
    if (this.creatingCaptions) return;
    if (!this.user?.id) { this.renderEmpty("Sign in to generate captions."); return; }
    if (!this.videoId) { this.renderEmpty("Video not detected — try reloading the page."); return; }
    if (!this.canGenerateCaptions) { this.renderEmpty(`Caption generation is unavailable for ${VIDEO_SITE.label}; select one of the site's subtitle tracks.`); return; }
    this.creatingCaptions = true;
    this.resetParseState();
    this.sentences = [];
    this.emptyMessage = "Checking for a cached transcript…";
    this.render();
    const emptyEl = this.root.querySelector(".s-empty");
    const setStatus = (text) => {
      this.emptyMessage = text;
      if (emptyEl) emptyEl.textContent = text;
    };
    try {
      const language = this.selectedLanguage || "Japanese";
      let transcriptKey = this.sourceKey;
      const netflixRequest = { videoId: this.videoId, languageCode: languageNameToCode(language), languageName: language };
      if (VIDEO_SITE.id === "netflix") {
        // Confirms the title and the language being spoken before the shared
        // cache is read or written. A title has many dubs, some with audio
        // description, and the cache key would not tell them apart by itself.
        const track = await KazuraSiteAudio.netflixSource(netflixRequest);
        transcriptKey = `${this.sourceKey}:audio:${netflixRequest.languageCode}${track.isAssistive ? ":described" : ""}`;
      }
      const identity = { localVideoHash: await stableSourceHash(transcriptKey) };
      // Cheap check first: the backend caches transcripts by video identity,
      // so a hit here skips the audio download entirely.
      const check = await bg({ type: "TRANSCRIBE_VIDEO", payload: { ...identity, language, userId: this.user.id } });
      let rawCues;
      if (check?.ok && check.cached) {
        rawCues = check.cues || [];
      } else {
        setStatus("Generating captions from audio… this can take a few minutes.");
        const audioFile = VIDEO_SITE.id === "youtube"
          ? await KazuraSourceAudio.downloadYoutubeAudio({ videoId: this.videoId, url: location.href, onStatus: setStatus })
          : VIDEO_SITE.id === "netflix"
            ? await KazuraSiteAudio.downloadNetflixAudio({ ...netflixRequest, onStatus: setStatus })
            : await KazuraSiteAudio.downloadBilibiliAudio({ videoId: this.videoId, onStatus: setStatus });
        if (!audioFile?.size) throw new Error("Couldn't download audio — try reloading the page.");
        setStatus("Transcribing audio… this can take a few minutes.");
        const r = await transcribeAudioFile(audioFile, { ...identity, language, userId: this.user.id });
        rawCues = r.cues || [];
      }
      const cues = rawCues.map((c) => ({ text: c.text, start: Number(c.start) || 0, end: Number(c.end) || 0 }));
      const sents = normalizeCues(cues);
      if (!sents.length) { this.renderEmpty("No captions returned from the transcription service."); return; }
      this.generatedSentences = sents.map((s) => ({ ...s, parsed: null }));
      this.captionSource = "generated";
      this.sentences = this.generatedSentences;
      this._invalidateSecondaryForPrimaryChange();
      this.selected = 0;
      this.render();
      this.tokenizeTrackLocally();
    } catch (e) {
      this.renderEmpty("Couldn't generate captions: " + (e?.message || e));
    } finally {
      this.creatingCaptions = false;
      // renderEmpty() above runs while the flag is still set, so the shimmer
      // would outlive the failure without this second paint. A success already
      // rendered its cues.
      if (!this.sentences.length) this.render();
    }
  }

  // Checks whether translateCurrentSubtitles below would be a cache hit,
  // without spending the quota unit to find out, so the secondary dropdown can
  // label a cached pairing as a selection rather than a generation. render()
  // calls this on every repaint; the key guards it down to one real check per
  // distinct (primary content, target language) pair, and a stale reply (the
  // primary changed again while this was in flight) is dropped rather than
  // applied.
  async _checkSecondaryTranslationCache() {
    if (!this.user?.id || !this.sentences.length) return;
    const sourceLanguage = this._primaryLanguage();
    const targetLanguage = subtitleTargetLanguage(this.user);
    const cues = this._primaryTranslationCues();
    const key = `${sourceLanguage}::${targetLanguage}::${this._primaryTranslationKey(cues)}`;
    if (key === this._secondaryCacheCheckKey) return;
    this._secondaryCacheCheckKey = key;
    // Drop straight back to the neutral "Generate X subtitles…" wording for the new
    // pairing rather than keep showing the previous pairing's cached state
    // until this check resolves. Not re-rendered immediately — this runs after
    // the render pass that call it has already finished building the DOM;
    // the reset shows up on whatever repaint comes next, and the check's own
    // completion below forces one if nothing else does first.
    this.secondaryTranslationCached = null;
    const r = await bg({ type: "CHECK_SUBTITLE_TRANSLATION_CACHE", payload: { cues, sourceLanguage, targetLanguage } });
    if (key !== this._secondaryCacheCheckKey) return;
    const cached = !!r?.exists;
    if (cached !== this.secondaryTranslationCached) {
      this.secondaryTranslationCached = cached;
      this.render();
    }
  }

  // Backend caches the result by (subtitle hash, source language, target
  // language) — see /api/subtitles/translate — so re-translating the same
  // primary text after switching away and back is a cache hit, not a fresh
  // Gemini call.
  async translateCurrentSubtitles({ regenerate = false } = {}) {
    if (this.translatingSubtitles) return;
    if (!this.user?.id) { this.renderEmpty("Sign in to translate captions."); return; }
    if (!this.sentences.length) {
      this.subtitleTranslationStatus = "Load or generate a primary caption track first.";
      this.render();
      return;
    }

    const sourceLanguage = this._primaryLanguage();
    const targetLanguage = subtitleTargetLanguage(this.user);
    const cues = this._primaryTranslationCues();
    const sourceKey = this._primaryTranslationKey(cues);

    this.translatingSubtitles = true;
    this.secondaryMode = "llm";
    this.secondaryTrack = null;
    this.secondaryCues = null;
    this._translationSourceKey = sourceKey;
    this.subtitleTranslationMissing = 0;
    this.subtitleTranslationStatus = `Translating ${cues.length} cues to ${targetLanguage}...`;
    this.render();
    try {
      const r = await bg({
        type: "TRANSLATE_SUBTITLES",
        payload: {
          cues,
          sourceLanguage,
          targetLanguage,
          userId: this.user.id,
          forceRefresh: regenerate,
          // The backend translates this whole transcript in one request, but
          // chunks it internally to stay under Gemini's token cap — pass the
          // sentence nearest the playhead so it prioritizes the region being
          // watched right now over the rest of the video.
          anchorIndex: this.selected,
        },
      });
      if (!r?.ok) throw new Error(r?.error || "Subtitle translation failed");
      // A route/primary change while Gemini was working makes this response
      // stale. Dropping it is safer than attaching translations to the wrong
      // cue array.
      if (this.destroyed || sourceKey !== this._primaryTranslationKey()) return;
      const byId = new Map((r.translations || []).map((t) => [String(t.id), String(t.text || "")]));
      this.sentences.forEach((s, i) => { s.subtitleTranslation = byId.get(String(i)) || ""; });
      const baseStatus = r.cached
        ? `Loaded cached ${targetLanguage} captions.`
        : `Translated captions to ${targetLanguage}.`;
      this.subtitleTranslationStatus = r.missingCount
        ? `${baseStatus} ${r.missingCount} cue${r.missingCount === 1 ? "" : "s"} left untranslated.`
        : baseStatus;
      // Flipped here because _checkSecondaryTranslationCache() will not re-fire
      // for the same primary text. Only a complete translation counts: after a
      // partial one the top item stays a press, and the server fills in just
      // the missing cues.
      this.subtitleTranslationMissing = r.missingCount || 0;
      this.secondaryTranslationCached = !r.missingCount;
    } catch (e) {
      this.secondaryMode = "off";
      this.subtitleTranslationStatus = e?.message || String(e);
    } finally {
      this.translatingSubtitles = false;
      this.render();
    }
  }

  // Sets which real caption track (or Kazura's own translation) shows as
  // the secondary line. Passing null turns the secondary line off.
  async setSecondaryTrack(track) {
    // Secondary subtitles are otherwise a 1:1 translation of the selected
    // primary cue array. Netflix is the exception: its own subtitle tracks can
    // be picked, and are shown by playhead time rather than by cue index.
    if (track && VIDEO_SITE.id !== "netflix") return;
    if (!track) {
      this.secondaryMode = "off";
      this.secondaryTrack = null;
      this.secondaryCues = null;
      this.render();
      return;
    }
    if (this.captionSource === "track" && track === this.activeTrack) return;
    this.secondaryMode = "track";
    this.secondaryTrack = track;
    this.secondaryCues = null;
    this.sentences.forEach((s) => { delete s.subtitleTranslation; });
    this.subtitleTranslationStatus = "";
    this.render();
    try {
      const doc = await fetchCaptionsJson3(track, this.videoId);
      // Same normalization as the primary track: findCueForTime() binary-searches
      // this array, so it needs the sort and the overlap clamp too.
      const cues = normalizeCues(json3ToCues(doc));
      if (this.secondaryTrack !== track) return; // superseded by another pick mid-fetch
      this.secondaryCues = cues;
      this._paintSecondaryLine();
    } catch (e) {
      console.warn("[Kazura] secondary track fetch failed:", e);
      if (this.secondaryTrack === track) this.secondaryCues = [];
    }
  }

  // Primary Subtitle -> "None": paint no primary line at all. This is where a
  // freshly opened video starts, and where the dropdown's own "None" item
  // lands. It forgets nothing — `activeTrack` and any generated set are kept,
  // so re-picking either from the dropdown reuses cues (and their parses)
  // instead of refetching. The secondary line goes with it: it is an
  // index-for-index translation of the primary and means nothing without one.
  setNoPrimary() {
    this._invalidateSecondaryForPrimaryChange();
    this.resetParseState();
    this.captionSource = "none";
    this.sentences = [];
    this.selected = 0;
    this.emptyMessage = "";
    this.subtitleError = "";
    this.toolbarStatus = "";
    // A settled state like any other: the dropdowns and the cog stay usable,
    // which is the whole point — "None" has to be somewhere to come back from.
    this.captionsSettled = true;
    this.render();
  }

  _switchCaptionSource(source) {
    if (source === "none") { this.setNoPrimary(); return; }
    if (source === "generated" && this.generatedSentences) {
      this.captionSource = "generated";
      this.resetParseState();
      this.sentences = this.generatedSentences;
      this._invalidateSecondaryForPrimaryChange();
      this.selected = 0;
      this.render();
      this.tokenizeTrackLocally();
    } else if (source === "track") {
      this.captionSource = "track";
      this._invalidateSecondaryForPrimaryChange();
      if (this.trackSentences?.length) {
        this.resetParseState();
        this.sentences = this.trackSentences;
        this.selected = 0;
        this.render();
        this.tokenizeTrackLocally();
      } else if (this.activeTrack) {
        this.applyTrack(this.activeTrack);
      } else {
        this.render();
      }
    }
  }

  // ---------- Local tokenization ----------
  //
  // The whole primary track is tokenized in the browser, with no network
  // request at all: `extension/tokenize-local.js` turns each cue into a
  // parse-shaped object, and `KazuraWordStates.apply` resolves the user's
  // known/learning/blocked status against it from the lists already in memory.
  // So a track becomes clickable, underlined and dictionary-searchable the
  // moment its cues are in hand, and nothing is written to our database.
  //
  // A word click costs NOTHING at all — it opens a pop-up out of what is
  // already in hand. The model is only reached by two deliberate presses: the
  // pop-up's fuzzed gloss, which annotates the tokens already on screen
  // (`ensureCueGloss` -> /api/video/gloss-cue), and the toolbar's robot, which
  // hands the line back to the LLM to re-tokenize as well (`ensureFullParse`
  // -> /api/video/parse-cue). Both write a `sentences` row; nothing else does.
  // See the block comment below for the pipeline this replaced.

  // Tokenize one cue locally if it has not been done yet. Sub-millisecond, so
  // callers do not need to batch or defer it.
  localParse(idx) {
    const s = this.sentences[idx];
    if (!s) return null;
    if (s.parsed) return s.parsed;
    const language = this.popupLanguage();
    const p = KazuraLocalTokenize.parse(s.text, language);
    if (!p) return null;
    /* Do not CACHE a segmented language's tokens until the lemma index is
     * loaded: for those languages the index chooses the boundaries, and a cut
     * made without it (食 / べ / ま / した rather than 食べました) would be kept for
     * the life of the track. Returning the provisional parse is still right —
     * the line paints now — it just gets re-tokenized on the next pass. */
    if (KazuraLocalTokenize.needsLemmaIndex(language)
        && !KazuraLemmaIndex.isLoaded(language)) {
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
    if (KazuraAnalyzer.supports(language)
        && !KazuraAnalyzer.analyzed(language, s.text)) {
      return null;
    }
    s.parsed = p;
    return s.parsed;
  }

  /* Tokenize the track. The visible line is done synchronously so it paints on
   * this frame; the rest follows during idle time.
   *
   * The split is only about jank. A 2000-cue film is ~70ms of segmentation,
   * which is worth avoiding in one blocking chunk on a page that is playing
   * video, but is nothing spread across idle callbacks. Either way there is no
   * request and no quota, so unlike the window this replaced there is no reason
   * to be clever about WHICH cues get done — only about when.
   */
  async tokenizeTrackLocally() {
    if (!this.user?.id || !this.sentences.length) return;
    // AWAITED, unlike everything else that calls this: for the segmented
    // languages the lemma index is not just what paints the tokens, it is what
    // *chooses* them — `segmentTokensWithLemmas` scans for spans the index
    // recognizes. Tokenizing before it loads would cut every cue with bare ICU
    // and cache that, and the lines already done would keep their worse
    // segmentation for the life of the track.
    //
    // Both are free when already loaded, which is the common case. They are
    // independent, so they load together rather than one after the other.
    // And the morphological analyzer, for the two languages a table cannot
    // serve. Like the index it is not merely lemmatizing: it *chooses* the
    // tokens, so tokenizing before it lands would cut every cue with bare ICU
    // and shatter Japanese into single characters. The whole track goes in one
    // message; per-cue reads afterwards are cache hits.
    const language = this.popupLanguage();
    // Not awaited — it only decides whether to SAY anything. The await below is
    // what actually waits, and on every session after the first it returns
    // immediately because the files are already stored.
    this._watchAnalyzerSetup(language);
    const lines = this.sentences.map((s) => s.text);
    // NOT awaited, unlike the two below. It is a request to kazura.io, and
    // the track does not need it to be CUT — only to be coloured, which the
    // store's own change callback repaints for free when the lists land. It
    // used to sit in this Promise.all, which put a server round trip in front
    // of the first painted cue for no gain. See `_recutForWordStates`.
    this.refreshWordStates();
    await Promise.all([
      KazuraLemmaIndex.load(
        language, KazuraLocalTokenize.lemmaProbeRequest(lines, language)),
      KazuraAnalyzer.analyzeTrack(language, lines),
    ]);
    if (!this.sentences.length) return;   // track swapped while we waited
    this.localParse(this.selected >= 0 ? this.selected : 0);
    this.renderSentenceRow(this.selected);
    this._pumpLocalTokenize();
  }

  /* Re-cut the track once the user's vocabulary lands.
   *
   * The vocabulary is the segmenter's SECOND authority: for Mandarin and Korean
   * `segmentTokensWithLemmas` accepts a span the lemma table does not know if
   * the user has marked it known. So a track cut before the lists arrived can
   * differ from one cut after, and since `localParse` caches, that difference
   * would be kept for the life of the track.
   *
   * Dropping the cache and re-pumping settles it — ~70 ms for a whole track, no
   * request and no quota — and it is what lets `refreshWordStates()` come out of
   * the gate above without changing what anything is cut into. The whitespace
   * languages have no such dependency and skip it.
   */
  _recutForWordStates() {
    if (!KazuraLocalTokenize.needsLemmaIndex(this.popupLanguage())) return;
    for (const sentence of this.sentences) sentence.parsed = null;
    this.localTokenizeCursor = 0;
    this._pumpLocalTokenize();
  }

  /* Say what the wait is, when there is one.
   *
   * Japanese and Korean cannot be segmented at all until 17 MB / 41.6 MB of
   * dictionary has arrived (analyzer-assets.js), and until that lands the
   * subtitle line is painted as unclickable text. background.js downloads it on
   * install, on browser startup and when the study language changes, so this is
   * normally a cache lookup that says "ready" and shows nothing.
   *
   * When it is not ready, the toolbar's status line carries it rather than a
   * toast: the card is `overflow: hidden` and about four subtitle rows tall —
   * the same constraint that sends the word pop-up to `<body>` — and a pill
   * floating over the video would cover the very captions the user is waiting
   * for. The wording comes from analyzer-status.js, shared with the player and
   * the popup.
   */
  async _watchAnalyzerSetup(language) {
    if (this.analyzerUnsub) { this.analyzerUnsub(); this.analyzerUnsub = null; }
    this.analyzerNotice = "";
    if (!window.KazuraAnalyzerStatus) return;

    const status = await KazuraAnalyzerStatus.check(language);
    if (this.destroyed || !status.needed || status.ready) return;

    const paint = (frame) => {
      if (this.destroyed) return;
      // A frame for a language the user has since switched away from would
      // otherwise leave the wrong flag's download on screen.
      if (frame.language && frame.language !== this.popupLanguage()) return;
      const view = KazuraAnalyzerStatus.describe(frame, language);
      if (!view) return;
      this.analyzerNotice = view.done && !view.error ? "" : view.title;
      this._refreshCaptionStatus();
      if (view.done) {
        if (this.analyzerUnsub) { this.analyzerUnsub(); this.analyzerUnsub = null; }
        // A failure is worth reading — words stay clickable but stop matching
        // what the user knows — and then worth giving the status line back, or
        // it would sit on top of "Analyzing language in captions…" for the rest
        // of the video.
        if (view.error) {
          setTimeout(() => {
            if (this.destroyed || this.analyzerNotice !== view.title) return;
            this.analyzerNotice = "";
            this._refreshCaptionStatus();
          }, 8000);
        }
      }
    };

    paint(status.progress && status.progress.phase !== "idle"
      ? status.progress
      : { phase: "downloading", language, loaded: 0, total: 0 });
    this.analyzerUnsub = KazuraAnalyzerStatus.subscribe(paint);
  }

  _pumpLocalTokenize() {
    if (this.localTokenizeIdle) return;
    const gen = this.parseGen;
    const step = (deadline) => {
      this.localTokenizeIdle = null;
      if (gen !== this.parseGen) return;  // track swapped under us
      // `timeRemaining` is unavailable on the setTimeout fallback, so cap the
      // slice by count as well as by time.
      let budget = 200;
      while (this.localTokenizeCursor < this.sentences.length && budget-- > 0) {
        if (deadline?.timeRemaining && deadline.timeRemaining() <= 1) break;
        this.localParse(this.localTokenizeCursor++);
      }
      if (this.localTokenizeCursor < this.sentences.length) this._pumpLocalTokenize();
    };
    // Hold the CANCELLER rather than the raw handle: requestIdleCallback and
    // setTimeout draw from separate id pools, so passing a timeout id to
    // cancelIdleCallback would cancel whichever idle callback happens to share
    // that number — on YouTube, one belonging to the page.
    if (typeof requestIdleCallback === "function") {
      const handle = requestIdleCallback(step, { timeout: 500 });
      this.localTokenizeIdle = () => cancelIdleCallback(handle);
    } else {
      const handle = setTimeout(step, 0);
      this.localTokenizeIdle = () => clearTimeout(handle);
    }
  }

  /* ---------- The full parse, for one cue, on demand ----------
   *
   * `/api/video/parse-cue` is cache-first: it answers from `sentences` +
   * `translated_sentences` when that text has been parsed before, by anyone,
   * and only calls Gemini on a miss. It is the ONLY thing that writes a
   * subtitle line to our database — which is why nothing reaches it except the
   * toolbar's robot, pressed deliberately.
   *
   * Returns the parse, or null. Deliberately does not adopt it: the open word
   * pop-up has to remap the clicked word's index against the OLD token
   * boundaries before the object is overwritten, so it upgrades in place and
   * the callers below handle the case where it did not.
   */
  ensureFullParse(idx) {
    const s = this.sentences[idx];
    if (!s || !this.user?.id) return Promise.resolve(null);
    // Already annotated — the endpoint would answer from the same cache row.
    // There is deliberately no force option here: re-parsing in place is a
    // repair for a bad shared tokenization and belongs to the reader's
    // /api/assisted-reader/reparse-sentence, which is quota-metered for it.
    // Already annotated AND already the LLM's cut — the endpoint would answer
    // from the same row. A server parse whose boundaries came from somewhere
    // else (this client's tokens, via gloss-cue, or the cheap route) still has
    // an upgrade to fetch, which is exactly what this press asked for.
    if (s.parsed && !s.parsed.local_tokenized && !s.parsed.llm_reparse_available) {
      return Promise.resolve(s.parsed);
    }
    // One request per cue no matter how many words get clicked in it.
    const existing = this._fullParsePending?.get(idx);
    if (existing) return existing;

    const gen = this.parseGen;
    const language = this.popupLanguage();
    // Feed the real preceding dialogue as context, same as the document reader
    // does. Text + language + this context form the shared cache key.
    const priorContext = this.sentences.slice(Math.max(0, idx - 5), idx).map((x) => x.text);
    // Kazura's own generate-from-audio captions are always AI-generated; a
    // real track is AI-generated when it's YouTube/Bilibili's ASR track
    // (kind === "asr" — the same flag trackLabel() renders as "(auto)").
    // Netflix and human-authored tracks never set kind === "asr".
    const aiGenerated = this.captionSource === "generated" || this.activeTrack?.kind === "asr";

    this.parseInFlight.add(idx);
    const pending = bg({
      type: "PARSE_SENTENCE",
      payload: {
        sentence: s.text, language, userId: this.user.id,
        sentenceIndex: idx + 1, totalSentences: this.sentences.length,
        priorContext, aiGenerated,
      },
    }).then((r) => {
      if (gen !== this.parseGen) return null;   // track swapped under us
      return (r?.ok && r.result) ? r.result : null;
    }).catch(() => null).finally(() => {
      this.parseInFlight.delete(idx);
      this._fullParsePending?.delete(idx);
      this.renderSentenceRow(this.selected);
      this._refreshParseButton();
    });

    if (!this._fullParsePending) this._fullParsePending = new Map();
    this._fullParsePending.set(idx, pending);
    // Repaint so the cue can show that something is being fetched for it.
    this.renderSentenceRow(this.selected);
    this._refreshParseButton();
    return pending;
  }

  /* ---------- The gloss for a whole cue, on demand ----------
   *
   * What clicking the fuzzed gloss in the word pop-up buys. The cue is already
   * tokenized locally, so `/api/video/gloss-cue` takes those tokens as given
   * and answers what each one means in this line — a gloss and a reading per
   * token, in one call — rather than the one word under the pointer. Unlike
   * the robot it does not re-tokenize, so nothing re-cuts under the user: the
   * boundaries on screen are the boundaries that come back.
   *
   * It does write a `sentences` row (with `llm_tokenized` false, since the LLM
   * did not choose the boundaries), which is what makes it cache-first for
   * every later viewer of this line.
   *
   * Memoized per cue so the pop-up and a mine that follows it await the same
   * promise rather than asking twice. Returns the annotated parse, or null.
   * Deliberately does not adopt it — same contract as `ensureFullParse`.
   */
  cueGlossable(idx) {
    const p = this.sentences[idx]?.parsed;
    return !!(p && p.local_tokenized && this.user?.id);
  }

  ensureCueGloss(idx) {
    const s = this.sentences[idx];
    const p = s?.parsed;
    if (!s || !p || !this.user?.id) return Promise.resolve(null);
    // Already annotated — by the robot, or by an earlier press of this control.
    if (!p.local_tokenized) return Promise.resolve(p);

    if (!this._glossPending) this._glossPending = new Map();
    const inFlight = this._glossPending.get(idx);
    if (inFlight) return inFlight;

    const gen = this.parseGen;
    const display = p.sentence_display || s.text;
    const pending = bg({
      type: "GLOSS_CUE",
      payload: {
        sentence: display,
        language: this.popupLanguage(),
        userId: this.user.id,
        sentenceIndex: idx + 1,
        totalSentences: this.sentences.length,
        // The real preceding dialogue, same as `ensureFullParse` sends: text +
        // language + this context are the shared cache key, so the two routes
        // have to agree on it or they would store two rows for one line.
        priorContext: this.sentences.slice(Math.max(0, idx - 5), idx).map((x) => x.text),
        aiGenerated: this.captionSource === "generated" || this.activeTrack?.kind === "asr",
        // The boundaries already painted on screen, and the lemmas the local
        // analyzer resolved for them.
        tokens: (p.surface_forms || []).slice(),
        baseForms: (p.base_forms || []).slice(),
      },
    }).then((r) => {
      if (gen !== this.parseGen) return null;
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
      this._glossPending.delete(idx);
    });

    this._glossPending.set(idx, pending);
    return pending;
  }

  /* The gloss a mined card's "meaning" field takes.
   *
   * A word click buys nothing now, so unless the viewer pressed the fuzzed
   * gloss (or the robot) this cue has no `word_translation` at all — and a
   * mined card with an empty meaning is a card that has to be fixed by hand
   * later. So a mine asks for the cue's glosses itself and waits for them.
   *
   * `ensureCueGloss` is memoized per cue, so when the panel is already
   * fetching this is the same promise rather than a second request. Awaited
   * rather than read off the open pop-up because a double-click quick mine can
   * outrun it.
   */
  async contextGlossFor(idx, wordIndex, parsed) {
    const existing = parsed?.word_translation?.[wordIndex];
    if (existing) return existing;
    const full = await this.ensureCueGloss(idx);
    if (full) {
      // Same handoff as the robot's: the open pop-up has to upgrade itself
      // before the object underneath it is rewritten.
      const handled = KazuraWordPopup.applyParseToOpen(full, (live) => live.parsed === parsed);
      if (!handled) this.adoptParse(idx, full);
    }
    return parsed?.word_translation?.[wordIndex]
      || KazuraWordPopup.currentContextGloss?.() || "";
  }

  /* Take an annotated parse as this cue's parse.
   *
   * Mutates the existing local parse in place rather than replacing the
   * reference, because a mining draft, the word pop-up and anything else that
   * captured `sentence.parsed` all hold that object — replacing the binding
   * would upgrade this array and none of them. Same reasoning, and the same
   * mechanism, as `applyParse` in word-popup.js.
   */
  adoptParse(idx, full) {
    const s = this.sentences[idx];
    if (!s || !full) return;
    // Handed back the object already in place — `ensureCueGloss` /
    // `ensureFullParse` resolve to it when there is nothing left to fetch. The
    // in-place rewrite below would empty it.
    if (s.parsed === full) return;
    // In place whenever there is something to mutate, not only for a local
    // parse: a re-parse replaces a server parse with another one, and a mining
    // draft or an open pop-up holds that same object either way.
    if (s.parsed && typeof s.parsed === "object") {
      for (const key of Object.keys(s.parsed)) delete s.parsed[key];
      Object.assign(s.parsed, full);
    } else {
      s.parsed = full;
    }
    // The server's own status booleans are a snapshot; re-derive from the store.
    KazuraWordStates.apply(s.parsed);
    this.renderSentenceRow(idx);
    if (idx === this.selected) {
      this._refreshCaptionStatus();
      // The parse that just landed decides whether the robot still has
      // anything to offer — a gloss leaves it live on a segmented language and
      // greys it on a whitespace one.
      this._refreshParseButton();
    }
  }

  /* Drop all parse state — used whenever `this.sentences` is swapped out (new
   * track, generated captions, language change) so stale results from the old
   * set can't land on the new one, and so the idle pass restarts from the top.
   */
  resetParseState() {
    this.parseGen++;
    this.parseInFlight.clear();
    this._fullParsePending?.clear();
    // Gloss promises are keyed by cue index, which means nothing once the
    // sentence array is swapped out.
    this._glossPending?.clear();
    this.localTokenizeCursor = 0;
    if (this.localTokenizeIdle) {
      this.localTokenizeIdle();
      this.localTokenizeIdle = null;
    }
    // An index into the array being replaced means nothing against the new
    // one; leave the line hidden until the next poll resolves it properly.
    this._activeIdx = -1;
  }

  /* ---------- The previous pipeline: LLM parse of a window around the
   * playhead. Kept commented out, not deleted — it may be turned back on.
   *
   * What it did: every cue within PARSE_BEHIND..PARSE_AHEAD of the playhead was
   * sent to `/api/video/parse-cue` (three concurrent workers, nearest-first),
   * which is a Gemini call behind a shared SQL cache. That is where underlines,
   * click targets and glosses came from, so nothing was clickable until its cue
   * had been round-tripped, and every cue the viewer passed was written to
   * `sentences` whether or not they ever looked at a word in it.
   *
   * To restore it: uncomment this block, call `requestParseWindow(this.selected)`
   * wherever `tokenizeTrackLocally()` is called now, and restore
   * `this.parseWanted` / `this.parseWorkers` in the constructor and in
   * `resetParseState`. The two can also coexist — local tokenization paints
   * first and a server parse replaces it, which is exactly what a word click
   * already does through `ensureFullParse`.
   *
   *   requestParseWindow(centerIdx) {
   *     if (!this.user?.id || centerIdx < 0 || !this.sentences.length) return;
   *     this.refreshWordStates();
   *     const lo = Math.max(0, centerIdx - PARSE_BEHIND);
   *     const hi = Math.min(this.sentences.length - 1, centerIdx + PARSE_AHEAD);
   *     let added = false;
   *     for (let i = lo; i <= hi; i++) {
   *       if (this.sentences[i].parsed || this.parseInFlight.has(i) || this.parseWanted.has(i)) continue;
   *       this.parseWanted.add(i);
   *       added = true;
   *     }
   *     if (added) this.pumpParseWorkers();
   *   }
   *
   *   // Nearest wanted sentence to the playhead, preferring ones not yet
   *   // reached — a sentence already gone by is worth less than the next one up.
   *   _takeNearestWanted(anchor) {
   *     let best = null, bestScore = Infinity;
   *     for (const idx of this.parseWanted) {
   *       const delta = idx - anchor;
   *       const score = delta >= 0 ? delta : -delta * 4;
   *       if (score < bestScore) { bestScore = score; best = idx; }
   *     }
   *     if (best != null) this.parseWanted.delete(best);
   *     return best;
   *   }
   *
   *   pumpParseWorkers() {
   *     while (this.parseWorkers < PARSE_CONCURRENCY && this.parseWanted.size) {
   *       this.parseWorkers++;
   *       this._parseWorker().finally(() => { this.parseWorkers--; });
   *     }
   *   }
   *
   *   async _parseWorker() {
   *     const gen = this.parseGen;
   *     const language = this.popupLanguage();
   *     while (gen === this.parseGen && this.parseWanted.size) {
   *       const idx = this._takeNearestWanted(this.selected);
   *       if (idx == null) return;
   *       if (!this.sentences[idx]) continue;
   *       this.parseInFlight.add(idx);
   *       try {
   *         const priorContext = this.sentences.slice(Math.max(0, idx - 5), idx).map((s) => s.text);
   *         const aiGenerated = this.captionSource === "generated" || this.activeTrack?.kind === "asr";
   *         const r = await bg({ type: "PARSE_SENTENCE", payload: { sentence: this.sentences[idx].text, language, userId: this.user.id, sentenceIndex: idx + 1, totalSentences: this.sentences.length, priorContext, aiGenerated } });
   *         if (gen === this.parseGen && r?.ok) {
   *           this.sentences[idx].parsed = r.result;
   *           this.renderSentenceRow(idx);
   *           if (idx === this.selected) this._refreshCaptionStatus();
   *         }
   *       } catch (_) {}
   *       this.parseInFlight.delete(idx);
   *     }
   *   }
   */

  // ---------- Rendering ----------

  render() {
    // innerHTML wipe orphans the pop-up's anchor, so dismiss the panel before repainting.
    this._hideWordPopup();
    document.body?.classList.toggle("kazura-captions-active", !!(this.authChecked && this.user && this.sentences.length));
    this.root.innerHTML = "";
    this.lineEl = null;
    this.translationEl = null;
    this.applySubtitleStyle();
    // Sign-in panel only appears once auth has actually resolved to "signed
    // out" — no premature flash for a user who turns out to be signed in.
    // No toolbar alongside it, same as before: a real signed-out visit is a
    // steady state, not a loading state.
    if (this.authChecked && !this.user) {
      this.root.appendChild(this.buildSignInPanel());
      if (this.cogOpen) this.root.appendChild(this.buildCogModal());
      return;
    }
    // Before auth resolves, this.authChecked is false and the body stays
    // empty entirely — no "Loading captions..." panel either. The toolbar
    // (always rendered below in this branch) carries a small status word for
    // both this window and the caption fetch that follows, instead of the
    // body flashing through a sequence of full-panel messages.
    if (this.authChecked) {
      const shell = el("div", { class: "s-overlay-shell" });
      if (this.sentences.length === 0) {
        if (this.emptyMessage) shell.appendChild(el("div", { class: "s-empty" }, this.emptyMessage));
      } else {
        this.lineEl = el("div", {
          class: "s-subtitle-line s-spoken-line",
          "data-idx": String(this.selected),
          lang: readingLanguageTag(this.popupLanguage()),
        });
        this.lineEl.appendChild(this.buildSentenceContent(this.selected));
        shell.appendChild(this.lineEl);
        this._paintSecondaryLine();
      }
      this.root.appendChild(shell);
      if (this.lineEl) {
        this.enableSubtitleDrag(shell);
        this.enableHoverPause(shell);
      }
    }
    this.root.appendChild(this.renderTopBar());
    if (this.cogOpen) this.root.appendChild(this.buildCogModal());
    // Fire-and-forget: the key inside guards this down to one real request per
    // distinct (primary content, target language) pair, so calling it on every
    // render costs nothing once the answer is already known.
    if (this.authChecked && this.user) this._checkSecondaryTranslationCache();
  }

  renderEmpty(msg) {
    this.resetParseState();
    this.sentences = [];
    this.emptyMessage = "";
    this.subtitleError = msg;
    // A definitive message (an error, or an explicit empty state) means
    // we're no longer just waiting — drop any "Loading…"-style toolbar
    // status so the two don't show contradictory things at once.
    this.toolbarStatus = "";
    this.captionsSettled = true;
    this.render();
  }

  buildSignInPanel() {
    const panel = el("div", { class: "s-signin-panel" });
    panel.appendChild(el("div", { class: "s-signin-title" }, "Kazura"));
    panel.appendChild(el("div", { class: "s-signin-sub" }, `Sign in from the Kazura extension popup to read ${VIDEO_SITE.label} captions sentence by sentence.`));
    return panel;
  }

  /* Re-parse the line on screen with the LLM.
   *
   * Cues are tokenized in the browser and the pop-up's fuzzed gloss annotates
   * those tokens without moving them, so this is the one control that hands
   * the whole line back to the model and lets it choose the boundaries too.
   * Hence "Re-parse line with LLM": it replaces a tokenization that already
   * exists. It sits to the right of the subtitle dropdowns, beside the cog,
   * and carries the same robot glyph as the reader's re-parse control — and as
   * the word pop-up's gloss control, at a smaller size.
   *
   * Greyed out, rather than hidden, once the line has been through the model:
   * a control that vanishes when it succeeds reads as a glitch, and the
   * disabled state plus "Line parsed by LLM" is what says there is nothing
   * left to ask for.
   */
  buildParseButton() {
    const btn = el("button", {
      class: "s-btn s-parse-btn",
      "aria-label": "Re-parse line with LLM",
      html: BOT_SVG,
      onclick: () => {
        // Read the index at click time, not at build time: the bar is not
        // rebuilt as the video plays, so a captured index would go stale and
        // parse whichever line happened to be up when the bar was drawn.
        const idx = this.selected;
        if (this.parseInFlight.has(idx) || !this.sentences[idx]) return;
        this.ensureFullParse(idx).then((full) => {
          if (!full) return;
          // Upgrade the open pop-up in place if it is showing this cue — it
          // has to remap its word index against the old tokens — and adopt it
          // here otherwise.
          const handled = KazuraWordPopup.applyParseToOpen(
            full, (live) => live.parsed === this.sentences[idx]?.parsed,
          );
          if (!handled) this.adoptParse(idx, full);
        }).catch(() => {});
      },
    });
    this.parseBtn = btn;
    this._refreshParseButton();
    return btn;
  }

  /* Repaint the robot in place. The toolbar is not rebuilt as the video plays
   * (that would drop an open dropdown and dismiss the word pop-up), so the
   * button has to be updated directly whenever the selected line changes or a
   * parse starts or finishes — same approach as `_refreshCaptionStatus`. */
  _refreshParseButton() {
    const btn = this.parseBtn;
    if (!btn || !btn.isConnected) return;
    const idx = this.selected;
    const cue = this.sentences[idx];
    const parsed = cue?.parsed;
    const busy = this.parseInFlight.has(idx);
    // Done means "an LLM re-parse would change nothing here", which the server
    // decides — it has already run on this row, or this language's cheap
    // tokenization is the canonical one. Not simply "has a server parse": a
    // line annotated by the fuzzed gloss still carries this client's
    // boundaries.
    const done = !!parsed && !parsed.local_tokenized && !parsed.llm_reparse_available;
    btn.classList.toggle("-busy", busy);
    btn.disabled = busy || done || idx < 0 || !cue;
    btn.title = busy
      ? "Parsing this line…"
      : done ? "Line parsed by LLM" : "Re-parse line with LLM";
  }

  buildCogButton() {
    return el("button", { class: "s-btn s-cog-btn", title: "Settings", html: COG_SVG, onclick: () => { this.cogOpen = !this.cogOpen; this.render(); } });
  }

  // The settings panel is the shared component in extension/video-settings.js,
  // the same one the local player's cog opens. Built rather than mounted,
  // because render() rebuilds this overlay's children wholesale and an
  // externally mounted node would be thrown away with them.
  buildCogModal() {
    const translationOption = (key) => ({
      get: () => opts[key] || "blur",
      set: (mode) => {
        opts[key] = mode;
        saveYoutubeOptions();
        this._paintSecondaryLine();
      },
    });
    const localOption = (base, fallback) => ({
      get: () => {
        const value = Number(siteOption(base, fallback));
        return Number.isFinite(value) ? value : fallback;
      },
      set: (value) => { setSiteOption(base, value); this.applySubtitleStyle(); },
    });
    return KazuraVideoSettings.build({
      onClose: () => { this.cogOpen = false; this.render(); },
      // Both of the cog's Translation line controls write the shared
      // `kazura_player_opts` keys the local player reads.
      translation: {
        default: translationOption("translationMode"),
        noUnknown: translationOption("translationModeNoUnknown"),
      },
      display: {
        primary: localOption("SubScale", 1.1),
        secondary: localOption("SubScaleSecondary", 0.9),
        background: localOption("SubBgOpacity", 0.8),
        commit: saveYoutubeOptions,
        resetPosition: () => {
          setSiteOption("SubPos", null);
          saveYoutubeOptions();
          this.applySubtitleStyle();
        },
      },
      prefs: {
        get: (key) => key === "videoPauseOnHover"
          ? this.root.dataset.videoPauseOnHover !== "false"
          : this.root.dataset.videoPauseAfterLine === "true",
        set: async (key, value) => {
          const r = await bg({
            type: "SET_USER_PREFS",
            payload: { userId: this.user?.id || null, language: this.prefsLanguage(), patch: { [key]: value } },
          });
          if (r?.ok && r.prefs) this.applyPrefs(r.prefs);
          return key === "videoPauseOnHover"
            ? this.root.dataset.videoPauseOnHover !== "false"
            : this.root.dataset.videoPauseAfterLine === "true";
        },
      },
    });
  }

  applySubtitleStyle() {
    this.root.style.setProperty("--s-primary-scale", String(siteOption("SubScale", 1.1) || 1.1));
    this.root.style.setProperty("--s-secondary-scale", String(siteOption("SubScaleSecondary", 0.9) || 0.9));
    this.root.style.setProperty("--s-bg-opacity", String(siteOption("SubBgOpacity", 0.8)));
    const top = siteOption("SubPos", null)?.topPct;
    // Re-apply the drag guards to the stored position too: a percentage saved
    // before those guards existed can still park the line over the toolbar or
    // over YouTube's controls, and the overlay now takes the clicks there.
    const height = this.root.getBoundingClientRect().height;
    const pct = (px) => (height > 0 ? Math.min(px, height * 0.2) / height * 100 : 0);
    const clamped = isFinite(top)
      ? Math.max(pct(SUB_TOP_GUARD_PX), Math.min(top, 100 - pct(SUB_BOTTOM_GUARD_PX)))
      : 72;
    this.root.style.setProperty("--s-sub-top", `${clamped}%`);
  }

  enableSubtitleDrag(shell) {
    shell.addEventListener("mousedown", (event) => {
      // Shift is the lookup-a-span gesture (see enableSubtitleSelection):
      // dragging with it held has to leave a selection behind, and the
      // preventDefault below would stop one ever forming.
      if (event.shiftKey) return;
      if (event.button !== 0 || event.target.closest?.(".s-word, .swp")) return;
      const rootRect = this.root.getBoundingClientRect();
      const shellRect = shell.getBoundingClientRect();
      const startY = event.clientY;
      const startCenter = shellRect.top - rootRect.top + shellRect.height / 2;
      shell.classList.add("s-overlay-shell--dragging");
      event.preventDefault();

      const onMove = (moveEvent) => {
        const rect = this.root.getBoundingClientRect();
        const topGuard = Math.min(SUB_TOP_GUARD_PX, rect.height * 0.2);
        const bottomGuard = Math.min(SUB_BOTTOM_GUARD_PX, rect.height * 0.2);
        const center = Math.max(topGuard, Math.min(startCenter + moveEvent.clientY - startY, rect.height - bottomGuard));
        const topPct = center / rect.height * 100;
        this.root.style.setProperty("--s-sub-top", `${topPct}%`);
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        shell.classList.remove("s-overlay-shell--dragging");
        const topPct = parseFloat(this.root.style.getPropertyValue("--s-sub-top"));
        if (isFinite(topPct)) setSiteOption("SubPos", { topPct });
        saveYoutubeOptions();
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  }

  /* Shift-drag across the subtitle to look that span up as the base form.
   *
   * The manual override for a line the tokenizer cut wrong — see
   * extension/word-selection.js for what it does and does not change, and
   * `bindSubSelection` in extension/player.js for the local player's copy of
   * this wiring. The two are one gesture on two surfaces and must stay one.
   *
   * Bound on `document`, once per overlay, and released in destroy(): a drag
   * that starts on a word ends wherever the pointer stopped — over YouTube's
   * video, over its chrome — and the mouseup that completes it lands there
   * rather than on our line. `read` clips the range to the line anyway, so a
   * gesture that never touched the subtitle answers null and costs a
   * `getSelection`.
   */
  enableSubtitleSelection() {
    if (this.unbindSelection) return;
    const onMouseUp = (event) => {
      // Either Shift is still down, or this mouseup ends a drag `begin` took —
      // letting go of the key a moment before the button is not a cancel.
      if (event.button !== 0) return;
      if (!event.shiftKey && !KazuraWordSelection.dragging()) return;
      const idx = this.selected;
      const parsed = this.sentences[idx]?.parsed;
      if (!this.lineEl || !parsed) return;
      const selection = KazuraWordSelection.read(this.lineEl, parsed);
      if (!selection) return;
      // The word span this ended on fires its own `click` next; that click is
      // part of this gesture, not a second one.
      KazuraWordSelection.claim();
      const anchor = this.lineEl.querySelector(`.s-word[data-word-idx="${selection.index}"]`);
      if (!anchor) return;
      this.openWordPopup(anchor, idx, selection.index, selection);
    };
    // Anchors the drag where the pointer went down. Without it a shift-drag
    // extends from wherever the browser's caret last was — nowhere, on a page
    // nobody has selected text on — which clips to the first character of the
    // cue and makes the middle of a line unselectable. See `begin` in
    // extension/word-selection.js.
    const onMouseDown = (event) => {
      if (this.lineEl) KazuraWordSelection.begin(this.lineEl, event);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("mouseup", onMouseUp);
    // Shift held marks the overlay, and content.css turns the line into text
    // for as long as it is: I-beam, no per-word hover wash. A getter rather
    // than the node, because `this.root` is rebuilt with the overlay.
    const unwatchShift = KazuraWordSelection.watchShift(() => this.root, "sntc-shift");
    this.unbindSelection = () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("mouseup", onMouseUp);
      unwatchShift();
    };
  }

  // "Pause on subtitle hover" — the account setting the extension popup and
  // the cog share with the local player. Hovering the subtitle box stops
  // playback so the line can be read at leisure; moving off it starts again,
  // but only if this hover is what stopped it.
  enableHoverPause(shell) {
    shell.addEventListener("mouseenter", () => {
      this._subtitleHovered = true;
      clearTimeout(this._hoverResumeTimer);
      this._hoverPause();
    });
    shell.addEventListener("mouseleave", () => {
      this._subtitleHovered = false;
      this._scheduleHoverResume();
    });
  }

  async _hoverPause() {
    if (this.root.dataset.videoPauseOnHover === "false" || this._hoverPaused || this._audioRecording) return;
    try {
      const state = await pageCall("GET_TIME");
      // Only a video this hover actually stopped may be started again on the
      // way out. Without the check, hovering a video that was already paused
      // would arm a resume the viewer never asked for.
      if (!state || state.paused) return;
      // The pointer can leave again while that round trip is in flight.
      if (!this._subtitleHovered || this._audioRecording) return;
      this._hoverPaused = true;
      await pageCall("PAUSE");
    } catch (_) {}
  }

  _scheduleHoverResume() {
    clearTimeout(this._hoverResumeTimer);
    this._hoverResumeTimer = setTimeout(() => this._hoverResume(), HOVER_RESUME_GRACE_MS);
  }

  _hoverResume() {
    if (!this._hoverPaused || this._subtitleHovered) return;
    // The word pop-up is mounted on <body>, outside this box, so moving the
    // pointer onto it counts as leaving. Resuming there would pull the video
    // out from under the panel the viewer just opened — the resume waits for
    // the panel to close instead (see _hideWordPopup).
    if (this.wordPopupSentence != null) return;
    this._hoverPaused = false;
    pageCall("PLAY").catch(() => {});
  }

  _setAudioRecording(recording) {
    this._audioRecording = !!recording;
    // Migaku's `-mgk-is-recording`: its own UI is hidden while a Netflix line is
    // recorded, because the screenshot is of the visible tab.
    if (VIDEO_SITE.id === "netflix") document.body?.classList.toggle("kazura-is-recording", !!recording);
    if (!recording) return;
    // The recorder's explicit PLAY now owns playback. Disarm any hover pause
    // established while opening the mining pop-up so mouseleave cannot act on
    // stale ownership after recording begins.
    clearTimeout(this._hoverResumeTimer);
    this._hoverPaused = false;
  }

  buildSentenceContent(idx) {
    const s = this.sentences[idx];
    const frag = document.createDocumentFragment();
    // Tokenize on demand: the idle pass usually got here first, but a seek can
    // land on a cue it has not reached yet, and local tokenization is cheap
    // enough to do inline rather than paint the line as plain text and repaint
    // it a moment later.
    if (this.user?.id && !s.parsed) this.localParse(idx);
    if (s.parsed && s.parsed.surface_form_start_char?.length) this.renderWordSegments(frag, s, idx);
    else frag.appendChild(document.createTextNode(s.text));
    return frag;
  }

  // What the secondary line should show right now, independent of how it
  // got there: an LLM translation follows the selected primary sentence
  // (falling back to the per-sentence contextual translation for any cue the
  // whole-subtitle translate call left untranslated); a real secondary track
  // is looked up by playhead time, since its cues aren't aligned to the
  // primary sentence array at all.
  secondaryText() {
    if (this.secondaryMode === "llm") {
      if (this._translationSourceKey !== this._primaryTranslationKey()) return "";
      const s = this.sentences[this.selected];
      return s ? (s.subtitleTranslation || s.parsed?.sentence_translation || "") : "";
    }
    if (this.secondaryMode === "track") {
      return findCueForTime(this.secondaryCues, this._lastTime)?.text || "";
    }
    return "";
  }

  // The secondary track's own line for one cue being mined — the word
  // miner's default "sentence translation" when one exists (see mining.js
  // createMinedCardRecord/mineYouTubeCard), same reasoning as the local
  // player's trackTranslationForCue in player.js. Looked up by the cue's own
  // midpoint rather than `this._lastTime`, since mining can run a moment
  // after the cue that prompted it stopped being the active one.
  //
  // A whole-track translation ("llm" mode, the only secondary YouTube and
  // Bilibili offer) counts too, as the player's `kind: "translated"` track
  // does. `cue` is the sentence object itself, so its line is read straight
  // off it. Only `subtitleTranslation`, never secondaryText()'s fallback to
  // the parse: that is the other side of the editor's swap button.
  trackTranslationForCue(cue) {
    if (!cue) return "";
    if (this.secondaryMode === "llm") {
      return this._translationSourceKey === this._primaryTranslationKey()
        ? cue.subtitleTranslation || "" : "";
    }
    if (this.secondaryMode !== "track") return "";
    const mid = (cue.start + cue.end) / 2;
    return findCueForTime(this.secondaryCues, mid)?.text || "";
  }

  // `secondaryMode` says where the second line comes from; the cog's two
  // translation modes say how it is shown once it's there ("on" / "blur" /
  // "off"), which is the shared reading setting the local player has always
  // had and the cog now offers here too. Which of the two this line gets
  // depends on whether it still holds an unknown word, so it is resolved per
  // paint — a word graduating repaints the line through the store's onChange.
  _paintSecondaryLine() {
    if (!this.lineEl) return;
    const mode = translationModeFor(this.sentences[this.selected]?.parsed);
    const text = mode === "off" ? "" : this.secondaryText();
    if (text) {
      if (!this.translationEl) {
        this.translationEl = el("div", { class: "s-subtitle-line s-translation" });
        this.lineEl.after(this.translationEl);
      }
      if (this.translationEl.textContent !== text) this.translationEl.textContent = text;
      // Blurred until hovered, so you attempt the target language first
      // instead of reading the translation reflexively.
      this.translationEl.classList.toggle("-blur", mode === "blur");
    } else if (this.translationEl) {
      this.translationEl.remove();
      this.translationEl = null;
    }
    this._applyLineVisibility();
  }

  // Hide the drawn line whenever the playhead is not inside its cue, so a
  // finished line stops sitting over the video through the silence after it —
  // YouTube's own caption would have gone, and ours claiming that moment is
  // what reads as the subtitles being decoupled from playback.
  //
  // This is a separate flag rather than a null selection because `selected`
  // has to keep pointing at a real line for mining, the word pop-up and the
  // arrow keys. The local player draws the same distinction with `pi < 0`
  // against its own parse anchor (syncOverlay in extension/player.js).
  _applyLineVisibility() {
    if (!this.lineEl) return;
    const hidden = this._activeIdx < 0
      || this._activeIdx !== this.selected
      || this._activeIdx >= this.sentences.length;
    this.lineEl.classList.toggle("s-line-hidden", hidden);
    if (this.translationEl) this.translationEl.classList.toggle("s-line-hidden", hidden);
  }

  renderSentenceRow(idx) {
    if (!this.lineEl || idx !== this.selected) return;
    this.lineEl.innerHTML = "";
    this.lineEl.appendChild(this.buildSentenceContent(idx));
    this._paintSecondaryLine();
  }

  renderWordSegments(parent, sentence, sentenceIdx) {
    const p = sentence.parsed, text = p.sentence_display || sentence.text;
    // The status arrays this paints from are re-derived here rather than taken
    // as the server left them. A parse is cached for as long as the line is in
    // the window, so its booleans age; the store does not. No-ops when there
    // is no store (signed out, lists not loaded), leaving the server's answer.
    KazuraWordStates.apply(p);
    const starts = p.surface_form_start_char || [], ends = p.surface_form_end_char || [];
    let last = 0;
    for (let i = 0; i < starts.length; i++) {
      if (starts[i] > last) parent.appendChild(document.createTextNode(text.substring(last, starts[i])));
      const surface = text.substring(starts[i], ends[i]);
      // A non-word — punctuation, a symbol, a bare space — is inert text: no
      // underline of any kind, no click handler, no word pop-up. Every
      // tokenizer emits these as tokens of their own because the surface forms
      // have to tile the sentence, and painting them as words decorates every
      // line with 。 、 …. One rule, two evaluators that must agree:
      // `word_filter.is_non_word` on the server, `isNonWord` in
      // tokenize-local.js for a cue that has not been sent there. The trim is
      // the same answer for a parse that predates the field.
      if (p.is_non_word?.[i] || !surface.trim()) {
        parent.appendChild(document.createTextNode(surface));
        last = ends[i];
        continue;
      }
      const cls = ["s-word"];
      if (p.should_underline?.[i]) cls.push("s-underline");
      if (p.is_known?.[i]) cls.push("s-known");
      if (p.is_blocked?.[i]) cls.push("s-blocked");
      if (p.is_learning?.[i]) cls.push("s-learning");
      if (p.is_pre_learned?.[i]) cls.push("s-pre-learned");
      // Keep the open word washed through a repaint — a status toggle rebuilds
      // this row while its pop-up is still up.
      if (this.wordPopupSentence === sentenceIdx && KazuraWordPopup.currentIndex() === i) cls.push("s-word-open");
      parent.appendChild(el("span", {
        class: cls.join(" "),
        "data-word-idx": String(i),
        // Clicking a word opens the full pop-up, same as the website's reader.
        // stopPropagation so it doesn't also seek to this sentence.
        onclick: (ev) => {
          ev.stopPropagation();
          // A shift-drag that began and ended inside this span fires this click
          // too. The selection pop-up is already open on the user's own span —
          // opening the token's over it would undo the correction just made.
          if (KazuraWordSelection.claimed()) return;
          this.openWordPopup(ev.currentTarget, sentenceIdx, i);
        },
      }, surface));
      last = ends[i];
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.substring(last)));
  }

  // Switching the reading language re-derives everything language-scoped
  // (generate/translate target, preferred track next video, account prefs),
  // same as the local player's setLanguage. Cached parses only need dropping
  // when they were done in this language in the first place — a real track's
  // own language always wins over the flag for parsing, so those are
  // untouched.
  async setLanguage(name) {
    if (!name || name === this.selectedLanguage) return;
    this.selectedLanguage = name;
    // For generated captions this changes the source-language contract, and
    // for all sources it can change the target language preference. Either
    // way a previous secondary is no longer guaranteed to be the matching
    // translation of the active primary.
    this._invalidateSecondaryForPrimaryChange();
    if (this.user?.id) {
      const r = await bg({ type: "UPDATE_USER_LANGUAGE", payload: { userId: this.user.id, language: name } });
      if (r?.ok && r.user) this.user = r.user;
    }
    if (this.captionSource !== "track" || !this.activeTrack?.languageCode) {
      this.resetParseState();
      this.sentences.forEach((s) => { s.parsed = null; });
      this.tokenizeTrackLocally();
    }
    this.refreshPrefs();
    this.refreshWordStates();
    this.render();
  }

  buildFlagControl() {
    const activeName = this.selectedLanguage || "Japanese";
    const active = languageByName(activeName);
    const control = el("div", { class: "s-flag" });
    const btn = el("button", {
      class: "s-flag-btn", type: "button", title: `Language: ${activeName}`,
    }, [el("span", { class: "s-flag-icon", html: active.svg, "aria-hidden": "true" })]);
    const menu = el("div", { class: "s-flag-menu hidden" });
    LANG_DATA.forEach((lang) => {
      menu.appendChild(el("button", {
        class: "s-dd-item" + (lang.name === activeName ? " -active" : ""), type: "button",
        onclick: (e) => { e.stopPropagation(); menu.classList.add("hidden"); this.setLanguage(lang.name); },
      }, [el("span", { class: "s-flag-icon", html: lang.svg, "aria-hidden": "true" }), ` ${lang.name}`]));
    });
    control.append(btn, menu);
    attachDropdownToggle(control, btn, menu);
    return control;
  }

  buildPrimaryDropdown() {
    let activeLabel;
    if (this.captionSource === "generated") activeLabel = `Generated (${this.selectedLanguage || "?"})`;
    else if (this.captionSource === "none") activeLabel = this.tracks.length ? "None" : "No captions";
    else activeLabel = this.activeTrack ? trackLabel(this.activeTrack) : (this.tracks.length ? "Select a track" : "No captions");
    const value = this.creatingCaptions
      ? ["Loading ", el("span", { class: "s-loading-spinner", html: REPLAY_SVG, "aria-hidden": "true" })]
      : activeLabel;
    const control = el("div", { class: "s-dd s-dd--primary" });
    const btn = el("button", { class: "s-dd-btn", type: "button", title: "Primary Subtitle" }, [
      el("span", { class: "s-dd-label" }, "Primary Subtitle:"),
      el("span", { class: "s-dd-value" }, value),
      el("span", { class: "s-dd-caret", html: CARET_SVG }),
    ]);
    // Greyed out and unclickable while captions are being generated from the
    // audio, the same treatment the secondary picker gets while it translates
    // and the local player's picker gets for both — the track it will land on
    // does not exist yet, so every choice in the menu would be overwritten the
    // moment it does. The spinner in the value is what says it is working.
    btn.disabled = this.creatingCaptions;
    const menu = el("div", { class: "s-dd-menu hidden" });
    // "None" leads the list because it is where every video starts: it reads as
    // the resting state the tracks below are chosen out of, rather than as an
    // off switch tacked onto the end.
    menu.appendChild(el("button", {
      class: "s-dd-item" + (this.captionSource === "none" ? " -active" : ""), type: "button",
      onclick: (e) => { e.stopPropagation(); menu.classList.add("hidden"); this.setNoPrimary(); },
    }, "None"));
    this.tracks.forEach((t) => {
      const isActive = this.captionSource === "track" && t === this.activeTrack;
      menu.appendChild(el("button", {
        class: "s-dd-item" + (isActive ? " -active" : ""), type: "button",
        // Re-picking the track that is already loaded goes through
        // _switchCaptionSource, which reuses the cues (and their parses) that
        // "None" left behind rather than refetching the caption file.
        onclick: (e) => {
          e.stopPropagation();
          menu.classList.add("hidden");
          if (t === this.activeTrack && this.trackSentences?.length) this._switchCaptionSource("track");
          else this.applyTrack(t);
        },
      }, trackLabel(t)));
    });
    if (this.generatedSentences) {
      const isActive = this.captionSource === "generated";
      menu.appendChild(el("button", {
        class: "s-dd-item" + (isActive ? " -active" : ""), type: "button",
        onclick: (e) => { e.stopPropagation(); menu.classList.add("hidden"); this._switchCaptionSource("generated"); },
      }, `Generated Captions (${this.selectedLanguage || "?"})`));
    }
    menu.appendChild(el("div", { class: "s-dd-divider" }));
    const generateItem = el("button", {
      class: "s-dd-item s-dd-item--action" + (this.canGenerateCaptions ? "" : " s-dd-item--disabled"), type: "button",
      title: this.canGenerateCaptions
        ? "Long videos can take several minutes"
        : `${VIDEO_SITE.label} does not expose a reusable source-audio file for caption generation`,
      onclick: (e) => {
        e.stopPropagation();
        if (!this.canGenerateCaptions) return;
        menu.classList.add("hidden");
        this.generateCaptions();
      },
    }, `Generate ${this.selectedLanguage || "Captions"}`);
    generateItem.disabled = !this.canGenerateCaptions;
    menu.appendChild(generateItem);
    control.append(btn, menu);
    attachDropdownToggle(control, btn, menu);
    return control;
  }

  buildSecondaryDropdown() {
    const hasPrimary = this.sentences.length > 0;
    const targetLanguage = subtitleTargetLanguage(this.user);
    const sameLanguage = hasPrimary && this._primaryLanguage() === targetLanguage;
    const canTranslate = hasPrimary && !sameLanguage;
    let activeLabel = "None";
    if (this.secondaryMode === "track" && this.secondaryTrack) activeLabel = trackLabel(this.secondaryTrack);
    else if (this.secondaryMode === "llm") activeLabel = `${targetLanguage} (translated)`;
    const value = this.translatingSubtitles
      ? ["Loading ", el("span", { class: "s-loading-spinner", html: REPLAY_SVG, "aria-hidden": "true" })]
      : activeLabel;
    const control = el("div", { class: "s-dd s-dd--secondary" });
    const btn = el("button", { class: "s-dd-btn", type: "button", title: "Secondary Subtitle" }, [
      el("span", { class: "s-dd-label" }, "Secondary Subtitle:"),
      el("span", { class: "s-dd-value" }, value),
      el("span", { class: "s-dd-caret", html: CARET_SVG }),
    ]);
    // Greyed out and unclickable while the translation is being generated, the
    // same treatment the player's picker gets — the track it will land on does
    // not exist yet, so every choice in the menu would be overwritten the
    // moment it does. The spinner in the value is what says it is working.
    btn.disabled = this.translatingSubtitles;
    const menu = el("div", { class: "s-dd-menu hidden" });
    // Cached-or-not is the one thing worth leading with: a cached pairing is a
    // free pick (same shape as picking a real track below), an uncached one
    // spends a Gemini call. Leading with it also means the divider below now
    // separates "the AI option" from "the static choices," same relationship
    // as the Primary dropdown's Generate item — just inverted top/bottom
    // because there the static choices are the common case and here, once a
    // translation exists, re-picking it is.
    let translateLabel;
    if (this.translatingSubtitles) translateLabel = "Translating...";
    else if (this.secondaryTranslationCached) translateLabel = `${targetLanguage} - Translated`;
    else if (this.subtitleTranslationMissing) translateLabel = `Translate ${this.subtitleTranslationMissing} missing line${this.subtitleTranslationMissing === 1 ? "" : "s"}`;
    else translateLabel = `Generate ${targetLanguage} subtitles by translating primary subtitle track`;
    const translateItem = el("button", {
      class: "s-dd-item s-dd-item--action" + (this.secondaryMode === "llm" ? " -active" : "") + (canTranslate ? "" : " s-dd-item--disabled"),
      type: "button",
      title: sameLanguage
        ? `These captions are already in ${targetLanguage}`
        : hasPrimary
        ? (this.secondaryTranslationCached
          ? `Use the ${targetLanguage} translation already cached for these captions`
          : `Translate current captions to ${targetLanguage}`)
        : "Select a primary caption track first",
      onclick: (e) => {
        e.stopPropagation();
        if (!canTranslate) return;
        menu.classList.add("hidden");
        this.translateCurrentSubtitles();
      },
    }, translateLabel);
    if (!canTranslate) translateItem.disabled = true;
    menu.appendChild(translateItem);
    if (this.secondaryTranslationCached) {
      menu.appendChild(el("button", {
        class: "s-dd-item s-dd-item--action", type: "button",
        title: `Discard the cached ${targetLanguage} translation and translate the currently selected primary captions again.`,
        onclick: (e) => {
          e.stopPropagation();
          menu.classList.add("hidden");
          this.translateCurrentSubtitles({ regenerate: true });
        },
      }, "↻ Regenerate"));
    }
    if (this.subtitleTranslationStatus && !this.translatingSubtitles) {
      // As the player's picker shows it: the only place a failed or partial
      // translation is reported.
      const status = el("button", { class: "s-dd-item s-dd-item--disabled", type: "button" }, this.subtitleTranslationStatus);
      status.disabled = true;
      menu.appendChild(status);
    }
    menu.appendChild(el("div", { class: "s-dd-divider" }));
    if (VIDEO_SITE.id === "netflix") {
      // The primary track is already on screen, so it is not offered twice.
      this.tracks
        .filter((t) => !(this.captionSource === "track" && t === this.activeTrack))
        .forEach((t) => {
          const isActive = this.secondaryMode === "track" && t === this.secondaryTrack;
          menu.appendChild(el("button", {
            class: "s-dd-item" + (isActive ? " -active" : ""), type: "button",
            onclick: (e) => { e.stopPropagation(); menu.classList.add("hidden"); this.setSecondaryTrack(t); },
          }, trackLabel(t)));
        });
    }
    menu.appendChild(el("button", {
      class: "s-dd-item" + (this.secondaryMode === "off" ? " -active" : ""), type: "button",
      onclick: (e) => { e.stopPropagation(); menu.classList.add("hidden"); this.setSecondaryTrack(null); },
    }, "None"));
    control.append(btn, menu);
    attachDropdownToggle(control, btn, menu);
    return control;
  }

  buildAudioDropdown() {
    if (this.audioTracks.length < 2) return null;
    const active = this.audioTracks.find((track) => String(track.id) === String(this.currentAudioId));
    const control = el("div", { class: "s-dd s-dd--audio" });
    const btn = el("button", { class: "s-dd-btn", type: "button", title: "Audio track" }, [
      el("span", { class: "s-dd-label" }, "Audio:"),
      el("span", { class: "s-dd-value" }, active?.label || "Select audio"),
      el("span", { class: "s-dd-caret", html: CARET_SVG }),
    ]);
    const menu = el("div", { class: "s-dd-menu hidden" });
    this.audioTracks.forEach((track) => {
      menu.appendChild(el("button", {
        class: "s-dd-item" + (String(track.id) === String(this.currentAudioId) ? " -active" : ""),
        type: "button",
        onclick: async (event) => {
          event.stopPropagation();
          menu.classList.add("hidden");
          try {
            await pageCall("SET_AUDIO_TRACK", { id: track.id });
            this.currentAudioId = track.id;
            this.render();
          } catch (error) {
            this.toolbarStatus = error?.message || "Couldn't switch audio";
            this.render();
          }
        },
      }, track.label || track.languageCode || "Audio"));
    });
    control.append(btn, menu);
    attachDropdownToggle(control, btn, menu);
    return control;
  }

  // toolbarStatus (an explicit "Loading…"/error string) always wins when set.
  // Otherwise, once captions have loaded but the sentence under the playhead
  // hasn't come back from its own word-level parse yet, say so — the LLM
  // parse of one line takes a real second or two, and a bare toolbar with no
  // word forms otherwise reads as stuck rather than working.
  _captionStatusText() {
    if (this.toolbarStatus) return this.toolbarStatus;
    // The analyzer download outranks the parse notice below it: it is the
    // reason nothing is painted, and it is measured in tens of seconds rather
    // than the second or two a parse takes.
    if (this.analyzerNotice) return this.analyzerNotice;
    // Cues are tokenized locally and instantly now, so an unparsed selected
    // line is no longer a wait worth reporting — it used to mean a request was
    // outstanding for it. What IS a wait is the annotated parse that a word
    // click or the robot asked for.
    if (this.parseInFlight.has(this.selected)) return "Analyzing language in captions…";
    return "";
  }

  // Cheap in-place update for the status word, so the playhead advancing onto
  // an unparsed line (or a parse landing for the selected line) doesn't need
  // a full render() — which would also tear down and rebuild the dropdowns
  // and hide the word pop-up.
  _refreshCaptionStatus() {
    if (!this.statusEl) return;
    const text = this._captionStatusText();
    this.statusEl.textContent = text;
    this.statusEl.style.display = text ? "" : "none";
  }

  renderTopBar() {
    const collapsed = !!siteOption("ToolbarCollapsed", false);
    const expanded = !collapsed;
    const collapseBtn = el("button", {
      class: "s-btn s-collapse-btn" + (expanded ? " s-collapse-btn--open" : ""),
      title: expanded ? "Hide Kazura controls" : "Show Kazura controls",
      html: DOUBLE_CHEVRON_SVG,
      onclick: () => {
        setSiteOption("ToolbarCollapsed", !siteOption("ToolbarCollapsed", false));
        saveYoutubeOptions();
        this.render();
      },
    });
    // Built for both branches: replay is useful precisely when the bar is
    // collapsed and out of the way, not only when it's fully open.
    const replayBtn = el("button", {
      class: "s-btn", title: "Replay this subtitle cue", html: REPLAY_SVG,
      onclick: () => this.replaySentence(),
    });
    const errorButton = this.subtitleError ? el("button", {
      class: "s-btn s-subtitle-error", type: "button",
      title: `${this.subtitleError}\n\nClick to copy this message.`,
      "aria-label": `Subtitle issue: ${this.subtitleError}. Click to copy the message.`,
      html: INFO_SVG,
      onclick: async () => {
        try { await navigator.clipboard.writeText(this.subtitleError); } catch (_) { return; }
        errorButton.classList.add("s-subtitle-error--copied");
        errorButton.title = "Copied subtitle issue to clipboard.";
        setTimeout(() => {
          if (!errorButton.isConnected) return;
          errorButton.classList.remove("s-subtitle-error--copied");
          errorButton.title = `${this.subtitleError}\n\nClick to copy this message.`;
        }, 1400);
      },
    }) : null;
    if (collapsed) {
      this.statusEl = null;
      return el("div", { class: "s-topbar s-topbar--collapsed" }, [collapseBtn, replayBtn, errorButton]);
    }
    // The subtitle dropdowns/cog need a signed-in user AND resolved captions
    // to mean anything — before that they'd only show placeholder text ("No
    // captions", "Select a track"), which is what used to flicker on screen
    // between the two "Loading…" states. So they join the bar only once auth
    // has resolved to "signed in" and captionsSettled (loadCaptions succeeded,
    // or failed into a definite empty/error state) — deliberately NOT tied to
    // toolbarStatus any more, since that now also carries the "still parsing
    // word forms" message, which must not hide these controls.
    const ready = this.authChecked && !!this.user && this.captionsSettled;
    const rightGroup = ready
      ? el("div", { class: "s-toolbar-right" }, [
          this.buildPrimaryDropdown(), this.buildSecondaryDropdown(), this.buildAudioDropdown(),
          this.buildParseButton(), this.buildCogButton(),
        ].filter(Boolean))
      : null;
    const statusText = this._captionStatusText();
    const statusEl = el("span", { class: "s-topbar-status" }, statusText);
    if (!statusText) statusEl.style.display = "none";
    this.statusEl = statusEl;
    // The flag is local UI state (this.selectedLanguage) with no dependency
    // on auth or captions, so unlike the rest of the right-hand controls it
    // renders immediately — including through both "Loading…" states — and
    // stays pinned to the bar's right edge via margin-left: auto.
    const flagControl = this.buildFlagControl();
    flagControl.classList.add("s-flag--pinned");
    return el("div", { class: "s-topbar" }, [
      el("div", { class: "s-toolbar-left" }, [collapseBtn, replayBtn]),
      rightGroup,
      statusEl,
      errorButton,
      flagControl,
    ]);
  }

  // ---------- Interactions ----------

  selectSentence(idx, seek = false) {
    if (idx < 0 || idx >= this.sentences.length) return;
    if (idx !== this.selected) this._hideWordPopup();
    this.selected = idx;
    if (this.lineEl) {
      this.lineEl.dataset.idx = String(idx);
      this.lineEl.innerHTML = "";
      this.lineEl.appendChild(this.buildSentenceContent(idx));
      this._paintSecondaryLine();
    }
    this._refreshCaptionStatus();
    // The robot describes the line that is up, so it changes with the line.
    this._refreshParseButton();
    if (seek) {
      this._autoPauseCueIndex = -1;
      pageCall("SEEK", { time: this.sentences[idx].start }).catch(() => {});
    }
  }

  /* The word pop-up: the shared component in extension/word-popup.js, which is
   * a port of the website reader's popover — audio, the three word-state
   * toggles, the bookmark, the contextual translation, the on-device dictionary
   * and the frequency band.
   *
   * In normal mode it is mounted on <body>; in fullscreen it is mounted inside
   * the fullscreen player so Chrome keeps it visible.
   */
  openWordPopup(element, sentenceIdx, i, selection) {
    const p = this.sentences[sentenceIdx]?.parsed;
    if (!p) return;

    // Clicking the word that is already open dismisses it, matching the
    // reader, where the trigger toggles its own popover. ignoreSelector below
    // is what keeps this check meaningful: without it, the document-level
    // outside-click listener would already have closed (and cleared) the
    // popup by the time this click handler runs, and a second click on the
    // same word would always look like opening a fresh one rather than
    // closing it.
    // A selection is never a dismissal: the user has just named a different
    // word, so it always opens, even on the token that was already showing.
    const wasOpen = !selection
      && this.wordPopupSentence === sentenceIdx && KazuraWordPopup.currentIndex() === i;
    this._hideWordPopup();
    if (wasOpen) return;

    this.wordPopupSentence = sentenceIdx;

    /* Clicking a word costs NOTHING. The line is already tokenized locally and
     * the dictionary is local too, so the panel opens complete except for the
     * one thing only the model can say — what this word means in this line —
     * and that arrives fuzzed behind its own little robot. Pressing it glosses
     * the whole cue at once (`ensureCueGloss`); the toolbar's robot is the
     * separate, heavier ask that re-tokenizes the line with the LLM.
     */
    // No pause here: reaching a word means the pointer is already over the
    // subtitle box, so "Pause on subtitle hover" has stopped playback well
    // before the click. See enableHoverPause().
    KazuraWordPopup.open({
      // The fuzzed gloss's own control. Returns the annotated parse, which the
      // panel applies in place — so it fills the reading row too, not just the
      // line that was pressed.
      onRequestGloss: this.cueGlossable(sentenceIdx)
        ? (() => this.ensureCueGloss(sentenceIdx))
        : null,
      // Only set when the robot's parse is already in flight for this cue — a
      // click alone never starts one. Without it the panel would wipe its
      // reading and base-form rows waiting for something nobody asked for.
      pendingParse: this._fullParsePending?.get(sentenceIdx) || null,
      // The upgrade re-tokenizes the line, so its spans are rebuilt and the
      // panel's anchor has to be replaced — same contract as onStatusChange.
      onParseUpgrade: (_parsed, wordIdx) => {
        this.renderSentenceRow(sentenceIdx);
        // The parse that just landed decides whether the robot still has
        // anything to offer, and the pop-up applies it in place rather than
        // going through adoptParse — so this is the only place that sees it.
        if (sentenceIdx === this.selected) this._refreshParseButton();
        return this.lineEl?.querySelector(`.s-word[data-word-idx="${wordIdx}"]`) || null;
      },
      anchor: element,
      container: document.fullscreenElement || document.body,
      scrollParent: null,
      prefer: "top",
      theme: "dark",
      // The word currently holding the popup open shouldn't count as an
      // "outside" click — that click is what the toggle-close check above
      // relies on to tell a re-click from a fresh open.
      ignoreSelector: ".s-word-open",
      parsed: p,
      index: i,
      selection: selection || null,
      sentenceText: this.sentences[sentenceIdx]?.text || "",
      language: this.popupLanguage(),
      hideReading: !!this.prefs?.hideReading,
      userId: this.user?.id || null,
      mineEnabled: !!this.user && !!this.sentences[sentenceIdx],
      mineDisabledReason: !this.user ? "Sign in to mine cards" : "No subtitle line to mine",
      // `index` comes from the pop-up rather than the captured `i`: an upgraded
      // parse can re-tokenize the line and move the clicked word.
      onQuickMine: ({ button, status, index, wordOverride }) => this.runMine({
        cue: this.sentences[sentenceIdx], sentenceIdx, parsed: p, wordIndex: index ?? i, wordOverride, mineBtn: button, status,
      }),
      onEditMine: ({ button, status, index, wordOverride }) => this.runMineForEdit({
        cue: this.sentences[sentenceIdx], sentenceIdx, parsed: p, wordIndex: index ?? i, wordOverride, mineBtn: button, status,
      }),
      // A toggle restyles the word, so repaint the row and hand back the fresh
      // span — renderSentenceRow rebuilds it, discarding the old anchor.
      onStatusChange: () => {
        this.renderSentenceRow(sentenceIdx);
        return this.lineEl?.querySelector(`.s-word[data-word-idx="${i}"]`) || null;
      },
      onClose: () => {
        this.wordPopupSentence = null;
        this.root.querySelectorAll(".s-word.s-word-open").forEach((n) => n.classList.remove("s-word-open"));
      },
    });
    element.classList.add("s-word-open");
  }

  async runMine({ cue, sentenceIdx, parsed, wordIndex, wordOverride, mineBtn, status }) {
    if (this.mining) {
      status.classList.remove("hidden", "-ok");
      status.classList.add("-error");
      status.textContent = "Another card is still being captured.";
      return;
    }
    this.mining = true;
    const popupSentence = this.wordPopupSentence;
    const popupWord = KazuraWordPopup.currentIndex();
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
    // A mined card needs a meaning, and a word click no longer buys one — so
    // ask for the cue's glosses here if nobody has yet. See `contextGlossFor`.
    const contextGloss = await this.contextGlossFor(sentenceIdx, wordIndex, parsed);

    try {
      const video = getMainVideoEl();
      const card = await mineYouTubeCard({
        video,
        videoId: this.videoId,
        cue,
        parsed,
        wordIndex,
        wordOverride,
        contextGloss,
        language: this.popupLanguage(),
        videoName: this.videoTitle || document.title,
        dictionaryDefinition: KazuraWordPopup.currentDictionaryDefinition?.() || "",
        trackTranslation: this.trackTranslationForCue(cue),
        onRealtimeRecordingChange: (recording) => this._setAudioRecording(recording),
        onStatus: say,
      });

      // Capture is over, which is everything this cue is needed for; the send
      // itself carries on in the background and reports through its own toast.
      // See sendMinedCardInBackground.
      status.classList.add("-ok");
      say("Sending to Anki...");
      sendMinedCardInBackground({ card, userId: this.user?.id });
      // The graduation is the mine, not Anki's answer — see the note on the
      // same call in openMiningCardEditor — so it goes out now, while the word
      // is still on screen to be repainted.
      toggleMinedWord({
        userId: this.user?.id,
        language: this.popupLanguage(),
        baseForm: card.word,
        wordState: minedWordStateFromParse(parsed, wordIndex),
      }).then((result) => {
        if (!result?.ok || result.skipped) return;
        // The graduation is already in the word-state store — toggleMinedWord
        // adopts the row the toggle returns — so the line only needs
        // repainting. This used to throw the parse away and re-fetch it, which
        // spent a Gemini quota unit (the parse route is metered) to rediscover
        // a status this side already knew.
        this.renderSentenceRow(sentenceIdx);
      }).catch(() => {});
      // Shorter than it was: the pop-up no longer has a delivery result to
      // show, only the line that says one is on its way.
      setTimeout(() => {
        if (this.wordPopupSentence === popupSentence && KazuraWordPopup.currentIndex() === popupWord) {
          this._hideWordPopup();
        }
      }, 900);
    } catch (error) {
      if (error?.kind === "capture-permission") { this.awaitCapturePermission(say, mineBtn); return; }
      status.classList.add("-error");
      say(error?.message || String(error));
      mineBtn.disabled = false;
    } finally {
      this.mining = false;
    }
  }

  // The mine was refused the tab recorder, which was the only way to get this
  // cue's audio. Nothing has been saved and nothing is opened: the pop-up flashes
  // beside the pickaxe, the toolbar badge blinks, and the mine is replayed by
  // itself when the user clicks it. Not an error state, so the status line stays
  // uncoloured and says what the one click actually does.
  awaitCapturePermission(say, mineBtn) {
    signalCapturePermissionNeeded();
    say("Waiting on the toolbar click; the mine retries itself.");
    mineBtn.disabled = false;
  }

  async runMineForEdit({ cue, sentenceIdx, parsed, wordIndex, wordOverride, mineBtn, status }) {
    if (this.mining) {
      status.classList.remove("hidden", "-ok");
      status.classList.add("-error");
      status.textContent = "Another card is still being captured.";
      return;
    }
    this.mining = true;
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
    // A mined card needs a meaning, and a word click no longer buys one — so
    // ask for the cue's glosses here if nobody has yet. See `contextGlossFor`.
    const contextGloss = await this.contextGlossFor(sentenceIdx, wordIndex, parsed);
    let loader = null;
    // The editor's loading surface goes up the moment recording is over, not
    // when the whole mine is: everything after capture (the word-audio
    // request, reading the media back, decoding the waveform) is preparation
    // for this editor, and the wipe animation is what says so. Covering the
    // video any earlier would hide the frame being screenshotted and the line
    // being recorded.
    const showLoader = () => { if (!loader) loader = showMiningEditorLoader(); };
    try {
      const video = getMainVideoEl();
      const card = await mineYouTubeCard({
        video,
        videoId: this.videoId,
        cue,
        parsed,
        wordIndex,
        wordOverride,
        contextGloss,
        language: this.popupLanguage(),
        videoName: this.videoTitle || document.title,
        dictionaryDefinition: KazuraWordPopup.currentDictionaryDefinition?.() || "",
        trackTranslation: this.trackTranslationForCue(cue),
        onRealtimeRecordingChange: (recording) => this._setAudioRecording(recording),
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
        userId: this.user?.id,
        wordState: minedWordStateFromParse(parsed, wordIndex),
        ankiDeck: opts.ankiDeck,
        onAnkiDeckChange: (deckName) => {
          opts.ankiDeck = deckName;
          saveYoutubeOptions();
          resetAnkiSetupCache();
        },
        onStatus: say,
        loader,
      });
      this.rewindToCueStart(cue);
      if (!result?.cancelled) status.classList.add("-ok");
    } catch (error) {
      loader?.close();
      if (error?.kind === "capture-permission") { this.awaitCapturePermission(say, mineBtn); return; }
      status.classList.add("-error");
      say(error?.message || String(error));
      mineBtn.disabled = false;
    } finally {
      this.mining = false;
      mineBtn.disabled = false;
    }
  }

  // Put the playhead back at the start of the cue the card was made from, once
  // the editor is done with it. Editing a card is a minute of reading and
  // typing, and by the time it closes the line that prompted it is either long
  // past (the tab recorder played through the cue to record it) or a few
  // seconds behind — either way the thought the mine interrupted has to be
  // picked up from somewhere, and the top of the line is that place. Playback
  // is left as the editor found it: this is a rewind, not a play command, so
  // whoever was paused stays paused and can replay the line from the toolbar.
  //
  // Auto-pause is re-armed so replaying the cue stops at its end the way it
  // would have the first time through — see _maybeAutoPause, which fires once
  // per cue index.
  rewindToCueStart(cue) {
    if (!cue) return;
    this._autoPauseCueIndex = -1;
    pageCall("SEEK", { time: cue.start }).catch(() => {});
  }

  popupLanguage() {
    return this.activeTrack?.languageCode
      ? codeToLanguageName(this.activeTrack.languageCode)
      : this.selectedLanguage || this.user?.lastLanguage || "Japanese";
  }

  // `user_preferences` rows are keyed per user AND language, so the surfaces
  // that share a setting have to agree on which language they mean. The
  // extension popup's Settings uses the account's own language, so this does
  // too — keying video preferences by the caption track's language instead
  // (which popupLanguage() reports, and which is right for glosses) meant
  // watching an English-subtitled video read and wrote a different row from
  // the one the popup's switches were writing, and the two silently disagreed.
  prefsLanguage() {
    return this.selectedLanguage || this.user?.lastLanguage || "Japanese";
  }

  _hideWordPopup() {
    this.wordPopupSentence = null;
    KazuraWordPopup.close();
    // A hover pause held open for the pop-up is released now the panel is
    // gone — unless the pointer is back on the subtitle box, in which case
    // the hover still owns the pause.
    this._scheduleHoverResume();
  }

  // Play one line from its own start and stop just short of its end — the
  // "pause after this subtitle line plays" arming that both the toolbar's
  // replay button and the Left hotkey use (see stepCue). One method so the two
  // gestures cannot drift: a line replayed by the key has to stop where a line
  // replayed by the button stops, or pressing the key twice would step onto the
  // next line instead of repeating this one.
  playLineToItsEnd(idx) {
    const s = this.sentences[idx];
    if (!s) return;
    // The line is being heard again from the top, so "Pause after each subtitle
    // line" gets to fire on it again too.
    this._autoPauseCueIndex = -1;
    // Replay seeks to this cue's own start, so it is the active line from here
    // — say so rather than letting it stay hidden until the next poll.
    this._activeIdx = idx;
    this._applyLineVisibility();
    // Stop just short of the cue's own end so the line is still on screen when
    // playback stops — landing exactly on `end` leaves you staring at a blank
    // subtitle box, which is the opposite of what a replay is for.
    pageCall("PLAY_RANGE", { start: s.start, end: cuePauseTime(s) }).catch(() => {});
  }

  replaySentence() {
    this.playLineToItsEnd(this.selected);
  }

  // The playhead, estimated forward from the last GET_TIME sample. The watcher
  // polls every AUTO_PAUSE_TICK_MS and each poll is a round trip to the page
  // world, so the newest reading can be a fifth of a second stale — enough to
  // step to the wrong line. It also means two quick presses both resolve
  // against the same pre-seek reading and land on the same line, which is
  // exactly what holding an arrow down does; stepCue() keeps this estimate up
  // to date on every press so a held arrow walks the subtitles one by one.
  _estimatedTime() {
    if (!this._lastPlaying || !this._lastTimeAt) return this._lastTime;
    return this._lastTime + (performance.now() - this._lastTimeAt) / 1000;
  }

  // Step one subtitle line back (dir < 0) or forward (dir > 0). Returns false
  // when there is nowhere to go, which lets the key fall through to the site's
  // own ±5s / ±10s seek rather than being swallowed.
  stepCue(dir) {
    const sents = this.sentences;
    if (!sents.length) return false;
    const t = this._estimatedTime();

    let idx;
    if (dir > 0) {
      idx = -1;
      for (let i = 0; i < sents.length; i++) {
        if (sents[i].start > t + 0.001) { idx = i; break; }
      }
      if (idx === -1) return false; // already on (or past) the last line
    } else {
      const here = findSentenceForTime(sents, t);
      if (here < 0) return false; // before the first line — nothing to step back to
      // Inside a line and past the grace window: restart this line instead of
      // skipping back past the thing you were trying to hear again.
      idx = t - sents[here].start > CUE_REPLAY_GRACE ? here : Math.max(0, here - 1);
    }

    // Assume the seek lands, so the next press steps from the new line rather
    // than from wherever the last poll left `_lastTime`. The watcher corrects
    // both of these within a tick if the site clamped the seek somewhere else.
    this._lastTime = sents[idx].start;
    this._lastTimeAt = performance.now();
    // The seek target is the cue's own start, so this line IS the active one
    // now. Without saying so the line would stay hidden until the next poll,
    // and a held arrow would blink the subtitle off on every press.
    this._activeIdx = idx;
    if (dir < 0) {
      // Back is a replay, not a bare seek: it plays the line it lands on and
      // stops just short of that line's end, exactly as the replay button does.
      // That stop is also what makes the key repeatable — playback ends
      // AUTO_PAUSE_LEAD_S before the cue's end, which is past CUE_REPLAY_GRACE,
      // so the next press resolves to the same line and hears it again.
      // selectSentence is told NOT to seek: PLAY_RANGE does its own seek, and a
      // SEEK first would only be a second round trip to the page world.
      this.selectSentence(idx, false);
      this.playLineToItsEnd(idx);
    } else if (!this._lastPlaying) {
      // Forward from a paused video starts it again: a step past a stopped
      // line ("Pause after each subtitle line", the hover pause, a Left
      // replay that ran out) is a request to hear the next one, not just to
      // look at it. PLAY takes the seek target itself, so this is one round
      // trip to the page world rather than a SEEK and then a PLAY — the same
      // reason the replay branch tells selectSentence not to seek.
      this.selectSentence(idx, false);
      this._autoPauseCueIndex = -1;
      // The key now owns playback, so a hover pause that stopped the video
      // must not fire a second PLAY on the way out of the subtitle box.
      clearTimeout(this._hoverResumeTimer);
      this._hoverPaused = false;
      this._lastPlaying = true;
      pageCall("PLAY", { time: sents[idx].start }).catch(() => {});
    } else {
      // A playing video is left playing; nothing is ever paused here.
      this.selectSentence(idx, true);
    }
    return true;
  }

  startTimeWatcher() {
    if (this.timeWatcherId) clearInterval(this.timeWatcherId);
    this.timeWatcherId = setInterval(async () => {
      if (extensionInvalidated) { clearInterval(this.timeWatcherId); this.timeWatcherId = null; return; }
      try {
        const s = await pageCall("GET_TIME");
        const t = s?.time ?? 0;
        const nowPlaying = !s?.paused;
        this._lastTime = t;
        this._lastTimeAt = performance.now();
        this._lastPlaying = nowPlaying;
        // `paused: true` is also what GET_TIME reports when there is no video
        // element at all, so watch time uses a positive test rather than
        // `!paused`. Counted for the video and not for the captions, so it is
        // sampled here rather than behind any caption guard: a video watched
        // while captions are still loading (or on a track that has none) still
        // counts.
        this._videoPlaying = s?.paused === false;
        this._watchTime.sample();
        // Auto-pause is judged against the cue that WAS playing, before the
        // playhead is allowed to move on. YouTube's cues are usually
        // back-to-back, so by the time a tick sees `t >= cue.end` the playhead
        // is already inside the next cue — checking after re-selecting meant
        // the condition was tested against the new cue's end, which is still
        // seconds away, and the pause simply never happened.
        this._maybeAutoPause(t, nowPlaying);
        // Which line is on screen and which line is selected are two questions
        // — see the cue-lookup block above findActiveCueIndex(). The paint
        // follows the active cue and clears between lines; the selection falls
        // back to the last line that started, so the anchor mining and the
        // arrow keys need is always there.
        this._activeIdx = findActiveCueIndex(this.sentences, t);
        const idx = this._activeIdx !== -1 ? this._activeIdx : findSentenceForTime(this.sentences, t);
        if (idx !== -1 && idx !== this.selected) {
          this.selectSentence(idx, false);
        } else if (this.secondaryMode === "track") {
          // A real secondary track has its own cue timing, independent of the
          // primary sentence index, so it needs its own per-tick repaint.
          this._paintSecondaryLine();
        }
        this._applyLineVisibility();
        // Nothing else to schedule per tick. The window this used to top up
        // was a network one; tokenization is local, done for the whole track by
        // the idle pass and on demand by buildSentenceContent for anything a
        // seek reaches first.
      } catch (_) {}
    }, AUTO_PAUSE_TICK_MS);
  }

  _maybeAutoPause(t, nowPlaying) {
    if (this.playMode !== "autopause" || !nowPlaying) return;
    const idx = this.selected;
    const cue = this.sentences[idx];
    if (!cue || idx === this._autoPauseCueIndex) return;
    const stopAt = cuePauseTime(cue);
    // Only the line the playhead is actually finishing. `this.selected` lags
    // the playhead by design here (see the caller), but it can also be stale by
    // a whole video — captions arriving while the user is an hour in start at
    // index 0 — and pausing on that would seek playback back to the opening
    // line.
    if (t < stopAt || t > cue.end + AUTO_PAUSE_MAX_LAG_S) return;
    this._autoPauseCueIndex = idx;
    pageCall("PAUSE").catch(() => {});
    // A poll can only ever land somewhere inside its own interval, so by now
    // the playhead may already have run past the end of the line and into the
    // next one. Put it back on the line that just finished, or the pause would
    // still leave the subtitle gone — the exact thing the lead-in above is for.
    if (t > stopAt + 0.05) pageCall("SEEK", { time: stopAt }).catch(() => {});
  }
}

// ---------- cue lookup ----------
//
// Two different questions, and answering both with one function is what left
// the drawn subtitle pinned to lines that had already finished:
//
//   findActiveCueIndex()  — which line is playing RIGHT NOW, or -1 in the gaps
//                           between lines. This is what gets PAINTED.
//   findSentenceForTime() — which line the viewer is on, staying on the last
//                           line through a gap instead of answering "none".
//                           This is the selection anchor that mining, parsing,
//                           the word pop-up and the arrow keys hang off, so it
//                           must never go back to -1 once a line has started.
//
// findActiveCueIndex() is the same function, by the same name, as the one in
// extension/player.js — the two surfaces have to resolve the same playhead to
// the same cue. Keep them in step, the way word-popup.js is kept in step.
//
// Both need the array normalizeCues() produces: sorted by start, with no
// overlapping spans.

// Index of the last cue that has started at or before `t`, or -1 if none has.
// Taking the LAST such cue rather than the first is what resolves cues sharing
// a start to the newer line.
function lastStartedCueIndex(cues, t) {
  let lo = 0, hi = cues.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= t) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans;
}

function findActiveCueIndex(cues, t) {
  const i = lastStartedCueIndex(cues, t);
  return i >= 0 && t <= cues[i].end ? i : -1;
}

function findSentenceForTime(sentences, t) {
  return lastStartedCueIndex(sentences, t);
}

// ---------- cue-step hotkeys ----------
// Left/Right step between subtitle lines instead of doing the site's blind
// ±5s (YouTube, Bilibili) or ±10s (Netflix) jump, which lands mid-sentence and
// is useless for re-hearing a line. The local player binds the same two keys
// the same way — see installCueHotkeys() in extension/player.js.
//
// Bound on `window` in the capture phase, which is the only place that wins:
// all three sites bind their own arrow handling on `document` or on the player
// element, and the window's capture phase is the first stop on the propagation
// path regardless of who registered first. stopImmediatePropagation() is then
// what actually keeps the site from also seeking — preventDefault() alone does
// nothing to a handler that calls video.currentTime itself.
//
// One listener for the life of the tab, keyed off `currentOverlay`, so an SPA
// navigation that tears the card down and builds a new one doesn't stack them.
let cueHotkeysInstalled = false;

function installCueHotkeys() {
  if (cueHotkeysInstalled) return;
  cueHotkeysInstalled = true;
  window.addEventListener("keydown", onCueHotkey, true);
}

function isTypingTarget(node) {
  const tag = node?.tagName;
  return tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || node?.isContentEditable;
}

function onCueHotkey(e) {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  // Never steal arrows from a search box or a comment field, and leave the
  // modified variants (the sites' own frame-step and seek shortcuts) alone.
  if (isTypingTarget(e.target) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  // The mining card editor's trim handles nudge by 0.05s with the same two
  // keys (see bindWaveHandle in mining.js). Checked by presence rather than by
  // event target: it is a modal, so while it is up the arrows belong to it
  // whether or not a handle happens to hold focus, and stepping the video
  // behind it would be nonsense either way.
  if (document.querySelector(".smce-overlay")) return;

  const overlay = currentOverlay;
  if (!overlay || overlay.destroyed) return;
  if (!overlay.stepCue(e.key === "ArrowRight" ? 1 : -1)) return;

  e.preventDefault();
  e.stopImmediatePropagation();
}

// ---------- Mounting ----------
let currentOverlay = null;

function disableCurrentOverlay() {
  if (currentOverlay) { currentOverlay.destroy(); currentOverlay = null; }
  const existing = document.getElementById(OVERLAY_ID);
  if (existing) existing.remove();
  document.querySelectorAll(".kazura-overlay-active").forEach((node) => node.classList.remove("kazura-overlay-active"));
  document.body?.classList.remove("kazura-youtube-active", "kazura-bilibili-active", "kazura-netflix-active", "kazura-captions-active", "kazura-is-recording");
}

function isWatchPage() {
  if (VIDEO_SITE.id === "youtube") return location.pathname === "/watch";
  if (VIDEO_SITE.id === "bilibili") return location.pathname.startsWith("/video/") || location.pathname.startsWith("/bangumi/play/");
  return location.pathname.startsWith("/watch/");
}

function getMountPoint() {
  if (VIDEO_SITE.id === "youtube") return document.querySelector("#movie_player");
  if (VIDEO_SITE.id === "bilibili") return document.querySelector(".bpx-player-video-area, .bpx-player-container, #bilibili-player");
  return document.querySelector('.watch-video--player-view, [data-uia="video-canvas"], .watch-video, .VideoContainer');
}

// The same site-aware element `injected.js`'s getVideoEl() resolves in the
// page's MAIN world — mirrored here so an isolated-world DOM query picks the
// identical <video>. A plain `document.querySelector("video")` fallback finds
// the first video anywhere on the page, and Netflix routinely has more than
// one (autoplaying preview thumbnails in "Because you watched" rows, etc.), so
// scoping to the player container first is required, not an optimization —
// without it, mining's screenshot crop and playback-rate reads silently
// operate on the wrong element while pageCall's SEEK/PLAY/PAUSE (which goes
// through this same lookup in injected.js) act on the right one.
function getMainVideoEl() {
  if (VIDEO_SITE.id === "youtube") return document.querySelector("video.html5-main-video") || document.querySelector("video");
  if (VIDEO_SITE.id === "bilibili") return document.querySelector(".bpx-player-video-perch video") || document.querySelector(".bpx-player-video-area video") || document.querySelector("video");
  return document.querySelector(".watch-video--player-view video, [data-uia='video-canvas'] video, video");
}

function ensureOverlay() {
  if (window.__kazuraIsCaptureWorker) return;
  if (!extensionEnabled) { disableCurrentOverlay(); return; }
  if (!isWatchPage()) { disableCurrentOverlay(); return; }
  const mount = getMountPoint();
  if (!mount) return;
  let overlayRoot = document.getElementById(OVERLAY_ID);
  if (!overlayRoot) {
    if (currentOverlay) { currentOverlay.destroy(); currentOverlay = null; }
    overlayRoot = document.createElement("div");
    overlayRoot.id = OVERLAY_ID;
    overlayRoot.dataset.site = VIDEO_SITE.id;
    // Mount in the player so the line survives theater and fullscreen modes.
    mount.classList.add("kazura-overlay-active");
    document.body.classList.add(`kazura-${VIDEO_SITE.id}-active`);
    mount.appendChild(overlayRoot);
    currentOverlay = new KazuraOverlay(overlayRoot);
    currentOverlay.init();
  } else if (!currentOverlay) {
    mount.classList.add("kazura-overlay-active");
    document.body.classList.add(`kazura-${VIDEO_SITE.id}-active`);
    currentOverlay = new KazuraOverlay(overlayRoot);
    currentOverlay.init();
  }
}

let navigationGeneration = 0;
async function reloadForVideoChange() {
  const generation = ++navigationGeneration;
  if (currentOverlay?.creatingCaptions && VIDEO_SITE.id === "youtube") KazuraSourceAudio.cancel(currentOverlay.videoId);
  disableCurrentOverlay();
  // Do not let a late reset from video A affect state already initialized for
  // video B. Mount the next overlay only after this reset has settled and only
  // if this navigation is still current.
  if (pageReady) await pageCall("RESET_CACHES", {}, 3000).catch(() => {});
  if (generation !== navigationGeneration) return;
  ensureOverlay();
}

let lastUrl = location.href;
const observer = new MutationObserver(() => {
  if (location.href !== lastUrl) { lastUrl = location.href; reloadForVideoChange(); }
  else ensureOverlay();
});
observer.observe(document.documentElement, { childList: true, subtree: true });

if (VIDEO_SITE.id === "youtube") {
  document.addEventListener("yt-navigate-finish", () => {
    lastUrl = location.href; // prevent double-reload from MutationObserver
    reloadForVideoChange();
  });
}

chrome.storage.local.get(EXTENSION_ENABLED_KEY).then((stored) => {
  extensionEnabled = stored[EXTENSION_ENABLED_KEY] !== false;
  if (extensionEnabled) {
    injectPageScript();
    injectReaderFonts();
    ensureOverlay();
  }
}).catch(() => { injectPageScript(); injectReaderFonts(); ensureOverlay(); });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[EXTENSION_ENABLED_KEY]) return;
  extensionEnabled = changes[EXTENSION_ENABLED_KEY].newValue !== false;
  if (!extensionEnabled) {
    disableCurrentOverlay();
    document.getElementById("kazura-injected")?.remove();
    document.getElementById("kazura-youtubei")?.remove();
    document.getElementById("kazura-bgutils")?.remove();
    document.getElementById("kazura-fonts")?.remove();
  } else {
    injectPageScript();
    injectReaderFonts();
    ensureOverlay();
  }
});

function injectReaderFonts() {
  if (document.getElementById("kazura-fonts")) return;
  const link = document.createElement("link");
  link.id = "kazura-fonts";
  link.rel = "stylesheet";
  // The same self-hosted bundle the local player uses, so the overlay renders in
  // the site's `font-reader` stack instead of falling back to whatever sans the
  // viewer happens to have installed. Shipped rather than fetched from the
  // Google Fonts CDN: no third-party request from every watch page, and the
  // overlay still renders offline. fonts.css is unicode-range subset, so only the
  // few subsets a given subtitle needs are downloaded.
  link.href = chrome.runtime.getURL("fonts/fonts.css");
  (document.head || document.documentElement).appendChild(link);
}

// ---------- Language helpers ----------
function codeToLanguageName(code) {
  if (!code) return "Japanese";
  const c = code.toLowerCase();
  if (c.startsWith("ja")) return "Japanese"; if (c.startsWith("en")) return "English";
  if (c.startsWith("es")) return "Spanish";  if (c.startsWith("fr")) return "French";
  if (c.startsWith("de")) return "German";   if (c.startsWith("it")) return "Italian";
  if (c.startsWith("pt")) return "Portuguese"; if (c.startsWith("ko")) return "Korean";
  if (c.startsWith("zh")) return "Mandarin"; if (c.startsWith("ru")) return "Russian";
  return "Japanese";
}
function languageNameToCode(name) {
  const n = (name || "").toLowerCase();
  if (n.startsWith("japan")) return "ja"; if (n.startsWith("eng")) return "en";
  if (n.startsWith("span")) return "es";  if (n.startsWith("fren")) return "fr";
  if (n.startsWith("germ")) return "de";  if (n.startsWith("ital")) return "it";
  if (n.startsWith("port")) return "pt";  if (n.startsWith("kor")) return "ko";
  if (n.startsWith("mand") || n.startsWith("chin")) return "zh"; if (n.startsWith("russ")) return "ru";
  if (n.startsWith("hind")) return "hi";
  return null;
}

// CJK unified ideographs share code points, but not always glyph shapes. Give
// Chromium the reading language at the DOM boundary so `直`, for example, is
// drawn from the Simplified Chinese face for Mandarin/Chinese instead of the
// Japanese face that otherwise appears first in the extension's fallback
// stack. Accept both backend names and caption-track codes.
function readingLanguageTag(language) {
  const value = (language || "").toLowerCase();
  if (value.startsWith("zh") || value.startsWith("mand") || value.startsWith("chin")) return "zh-Hans";
  if (value.startsWith("ja") || value.startsWith("jp") || value.startsWith("japan")) return "ja";
  if (value.startsWith("ko") || value.startsWith("kr") || value.startsWith("korean")) return "ko";
  return languageNameToCode(language) || "";
}

// The language the user reads translations IN — `users.native_language`,
// served as `nativeLanguage` by enrich_user_response(). Not to be confused
// with `lastLanguage`, which is the language being learned.
//
// This used to try `translationLanguage` and `interfaceLanguage` first. Neither
// ever existed on any user object — they were written for a setting that had
// not been built, so the chain always fell through to the literal below and
// every translation on every surface was English whatever the account said.
// Keep this to the one real field: a phantom name in front of it hides the day
// the real one stops working.
function subtitleTargetLanguage(user) {
  return user?.nativeLanguage || "English";
}
