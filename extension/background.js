import { KAZURA_API_BASE, LEMMA_TABLE_URLS, ANALYZER_ASSET_URLS } from "./config.js";
import { analyzerAssetsReady, pruneAnalyzerCache } from "./analyzer-assets.js";
import { initAudioCapture } from "./audio-capture-background.js";

// YouTube caption generation's audio: the SABR-replay early hook and the 16x
// media-buffer capture. Its AUDIO_CAPTURE_* messages have their own listener.
initAudioCapture();

const STORAGE_KEYS = {
  USER: "kazura_user",
  // Session token from /api/auth/*. The website gets an httpOnly cookie
  // instead; a chrome-extension:// origin is third-party to kazura.io, so
  // a cookie there would have to be SameSite=None and would give up the
  // website's CSRF protection. See python-server/session_auth.py.
  TOKEN: "kazura_token",
};

const ANKI_URL = "http://127.0.0.1:8765";
const ANKI_VERSION = 6;
const MINING_DRAFT_INDEX_KEY = "kazura_mining_draft_index";
const MINING_DRAFT_PREFIX = "kazura_mining_draft:";
const MINING_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const MINING_DRAFT_MAX_BASE64_CHARS = 32 * 1024 * 1024;
const CAPTURE_REMINDER_PREFIX = "kazura_capture_permission_reminder:";
const ACTION_DEFAULT_TITLE = "Kazura";
const EXTENSION_ENABLED_KEY = "kazura_extension_enabled";
const captureReminderTimers = new Map();

async function syncExtensionActionState(enabled) {
  const isEnabled = enabled !== false;
  await chrome.action.setBadgeText({ text: isEnabled ? "" : "Ⅱ" });
  if (!isEnabled) {
    await chrome.action.setBadgeBackgroundColor({ color: "#c43d3d" });
    await chrome.action.setTitle({ title: "Kazura paused" });
  } else {
    await chrome.action.setTitle({ title: ACTION_DEFAULT_TITLE });
  }
}

chrome.storage.local.get(EXTENSION_ENABLED_KEY).then((stored) =>
  syncExtensionActionState(stored[EXTENSION_ENABLED_KEY]).catch(() => {}),
).catch(() => {});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[EXTENSION_ENABLED_KEY]) {
    syncExtensionActionState(changes[EXTENSION_ENABLED_KEY].newValue).catch(() => {});
  }
});

function captureReminderKey(tabId) {
  return `${CAPTURE_REMINDER_PREFIX}${tabId}`;
}

function stopCaptureReminderBlink(tabId) {
  const timer = captureReminderTimers.get(tabId);
  if (timer) clearInterval(timer);
  captureReminderTimers.delete(tabId);
}

async function clearCapturePermissionReminder(tabId) {
  stopCaptureReminderBlink(tabId);
  await Promise.all([
    chrome.action.setBadgeText({ tabId, text: "" }),
    chrome.action.setTitle({ tabId, title: ACTION_DEFAULT_TITLE }),
    chrome.storage.local.remove(captureReminderKey(tabId)),
  ]);
}

// Blink the toolbar badge the page's own cue points at. Raised by the content
// script when a mine has actually stopped for want of the recorder — not the
// moment getMediaStreamId is refused, because the downloaded-audio fallback
// usually rescues that mine and nagging about a permission nothing needed is
// how this ended up feeling broken.
async function showCapturePermissionReminder(tabId) {
  stopCaptureReminderBlink(tabId);
  await Promise.all([
    chrome.storage.local.set({
      [captureReminderKey(tabId)]: {
        tabId,
        createdAt: Date.now(),
      },
    }),
    chrome.action.setBadgeBackgroundColor({ tabId, color: "#C9821D" }),
    chrome.action.setTitle({
      tabId,
      title: "Click Kazura to enable video audio capture",
    }),
    chrome.action.setBadgeText({ tabId, text: "!" }),
  ]);

  let visible = true;
  let ticks = 0;
  const timer = setInterval(() => {
    visible = !visible;
    ticks += 1;
    chrome.action.setBadgeText({ tabId, text: visible ? "!" : "" }).catch(() => {});
    if (ticks >= 8) {
      stopCaptureReminderBlink(tabId);
      chrome.action.setBadgeText({ tabId, text: "!" }).catch(() => {});
    }
  }, 400);
  captureReminderTimers.set(tabId, timer);
}

async function acknowledgeCapturePermissionReminder() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const tabId = tab?.id;
  if (tabId == null) return { reminder: false };

  const key = captureReminderKey(tabId);
  const stored = await chrome.storage.local.get(key);
  const reminder = stored[key];
  if (!reminder) return { reminder: false };

  await clearCapturePermissionReminder(tabId);
  // Opening the popup is the invocation that grants activeTab on this tab, so
  // by the time this lands the recorder will work. The page replays the mine
  // that was refused off the back of this message.
  await chrome.tabs.sendMessage(tabId, { type: "CAPTURE_PERMISSION_READY" }).catch(() => {});
  return { reminder: true, tabId };
}

chrome.tabs.onRemoved.addListener((tabId) => {
  stopCaptureReminderBlink(tabId);
  chrome.storage.local.remove(captureReminderKey(tabId)).catch(() => {});
});

async function invokeAnki({ action, params = {}, timeoutMs = 20000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(Math.max(timeoutMs, 1000), 120000));
  let response;
  try {
    response = await fetch(ANKI_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, version: ANKI_VERSION, params }),
      signal: controller.signal,
    });
  } catch (error) {
    const wrapped = new Error(error?.name === "AbortError"
      ? "Anki didn't respond in time"
      : "Anki isn't running (or AnkiConnect isn't installed)");
    wrapped.kind = error?.name === "AbortError" ? "timeout" : "unreachable";
    throw wrapped;
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 403) {
    const error = new Error("AnkiConnect blocked this extension - add it to webCorsOriginList");
    error.kind = "cors";
    throw error;
  }
  if (!response.ok) {
    const error = new Error(`AnkiConnect returned HTTP ${response.status}`);
    error.kind = "http";
    throw error;
  }
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== "object") {
    const error = new Error("AnkiConnect sent an unreadable reply");
    error.kind = "protocol";
    throw error;
  }
  if (body.error) {
    const error = new Error(body.error);
    error.kind = "anki";
    throw error;
  }
  return body.result;
}

// ---------- Authenticated API access ----------
//
// Every call to kazura.io goes through here so the session token is
// attached in exactly one place. The server takes the user from the session,
// not from the userId in the URL or body, so a request without this header is
// simply rejected — there is no version of "signed out but still works".

async function getAuthToken() {
  const out = await chrome.storage.local.get(STORAGE_KEYS.TOKEN);
  return out[STORAGE_KEYS.TOKEN] || null;
}

class AuthExpiredError extends Error {
  constructor() {
    super("Your Kazura session expired. Open the extension and sign in again.");
    this.name = "AuthExpiredError";
  }
}

/** fetch() against the Kazura API with the session token attached.
 *  `path` is an absolute API path ("/api/..."); pass a full URL only for the
 *  media links the API itself hands back. */
async function apiFetch(path, options = {}) {
  const token = await getAuthToken();
  if (!token) throw new AuthExpiredError();

  const url = path.startsWith("http") ? path : `${KAZURA_API_BASE}${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      ...(options.headers || {}),
      Authorization: `Bearer ${token}`,
    },
  });

  if (res.status === 401) {
    // The session is gone server-side (expired, or signed out elsewhere).
    // Drop the local copy so the popup shows the signed-out state instead of
    // failing every call with a stale token.
    await chrome.storage.local.remove([STORAGE_KEYS.TOKEN, STORAGE_KEYS.USER]);
    throw new AuthExpiredError();
  }

  return res;
}

// Bilibili subtitle URLs live on a CDN that does not consistently allow
// page-origin CORS requests. The extension already has explicit host access
// for that CDN, so proxy only this narrowly validated request through here.
async function fetchBilibiliCaptions(url) {
  const parsed = new URL(String(url || ""));
  if (parsed.protocol !== "https:" || !/(^|\.)(bilibili\.com|bilivideo\.com|hdslb\.com)$/i.test(parsed.hostname)) {
    throw new Error("Unexpected Bilibili subtitle URL");
  }
  const response = await fetch(parsed.href, { credentials: "omit" });
  if (!response.ok) throw new Error(`Bilibili caption request returned ${response.status}`);
  const data = await response.json();
  if (!Array.isArray(data?.body)) throw new Error("Bilibili returned an invalid subtitle file");
  return data.body;
}

async function storeSession(data) {
  const user = data?.user;
  if (!user || !data?.token) {
    throw new Error("Sign-in response did not include a session");
  }
  await chrome.storage.local.set({
    [STORAGE_KEYS.USER]: user,
    [STORAGE_KEYS.TOKEN]: data.token,
  });
  // Watch time buffered while the session was expired has a live token again.
  flushWatchTime({ force: true });
  return user;
}

// Username + password sign-in.
async function signInWithPassword({ username, password }) {
  if (!username || !password) throw new Error("Enter your username and password");

  const res = await fetch(`${KAZURA_API_BASE}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Kazura-Client": "extension" },
    body: JSON.stringify({ username, password }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.user) {
    throw new Error(data?.message || `Kazura auth failed: ${res.status}`);
  }

  return await storeSession(data);
}

// Username + email + password account creation — the popup's "Create Account"
// path, mirroring the website's own signup form (login.tsx) against the same
// /api/auth/register endpoint. `language` is the popup's new-account language
// picker, not a field the endpoint knows about: it is written afterwards
// through the same PATCH updateLanguage() uses, so a freshly created account
// gets a users.last_language exactly the way an existing one gets a new one —
// including the analyzer pre-pull for Japanese/Korean.
async function registerLocalUser({ username, email, password, language }) {
  if (!username || !email || !password) {
    throw new Error("Enter an email, username and password");
  }

  const res = await fetch(`${KAZURA_API_BASE}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Kazura-Client": "extension" },
    body: JSON.stringify({ username, email, password }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.user) {
    throw new Error(data?.message || `Kazura registration failed: ${res.status}`);
  }

  let user = await storeSession(data);
  if (language) {
    try {
      user = (await updateUserLanguage({ userId: user.id, language })) || user;
    } catch (error) {
      // The account exists either way; the header flag lets them set the
      // language by hand if this write failed.
      console.warn("Kazura: could not set the new account's language", error);
    }
    warmLanguageAssets(language).catch(() => {});
  }
  return user;
}

async function getStoredUser() {
  const out = await chrome.storage.local.get(STORAGE_KEYS.USER);
  return out[STORAGE_KEYS.USER] || null;
}

async function signOut() {
  // Buffered watch time belongs to the session about to be revoked, so it has
  // to go out while the token is still valid.
  await flushWatchTime({ force: true });
  // Revoke server-side first so the token is dead even if it leaked; a failure
  // here must not leave the extension stuck in a signed-in state.
  try {
    const token = await getAuthToken();
    if (token) {
      await fetch(`${KAZURA_API_BASE}/api/auth/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
    }
  } catch (error) {
    console.warn("Kazura: could not revoke the session server-side", error);
  }
  await chrome.storage.local.remove([STORAGE_KEYS.USER, STORAGE_KEYS.TOKEN]);
}

async function parseSentence({ sentence, language, userId, sentenceIndex, totalSentences, priorContext, aiGenerated }) {
  const res = await apiFetch(`/api/video/parse-cue`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sentence,
      language,
      userId,
      sentenceIndex,
      totalSentences,
      priorContext,
      aiGenerated: !!aiGenerated,
    }),
  });
  if (!res.ok) throw new Error(`parse-sentence failed: ${res.status}`);
  return await res.json();
}

// ---------- the user's vocabulary lists ----------
//
// The four `user_words` arrays for one (user, language), mirrored into
// chrome.storage.local so every surface can answer "does this user know this
// word?" locally against a parse's `base_forms` instead of trusting
// booleans baked into a parse response at fetch time. See
// extension/word-states.js for why that distinction matters.
//
// This is the ONLY writer of the mirror. Surfaces update their own memory
// optimistically but never the mirror, so there is one order of writes and the
// server's answer is always the last word.
const WORD_STATES_CACHE_KEY = "kazura_word_states";

async function cacheWordStates(states) {
  try { await chrome.storage.local.set({ [WORD_STATES_CACHE_KEY]: states }); } catch (_) {}
  return states;
}

async function fetchWordStates({ userId, language }) {
  const res = await apiFetch(`/api/user-words/${userId}/${encodeURIComponent(language)}`);
  if (!res.ok) throw new Error(`user-words ${res.status}`);
  const data = await res.json();
  return await cacheWordStates({
    userId: Number(userId),
    language,
    known: data?.known || [],
    blocked: data?.blocked || [],
    learning: data?.learning || [],
    preLearned: data?.preLearned || [],
  });
}

// A signed-out user has no lists; that is not an error, it is "no store", and
// the surfaces fall back to whatever the parse says.
//
// This always goes to the server rather than answering from the mirror: a
// surface only asks on boot, on sign-in and on a language change (it holds the
// answer in memory in between), and the one thing the mirror cannot know is
// what the website did while the tab was closed. The mirror is a bus between
// surfaces, not a read cache.
async function getWordStates({ userId, language }) {
  if (!userId || !language) return null;
  return await fetchWordStates({ userId, language });
}

// One word's standing, read from the mirror rather than from whatever a parse
// said when it was fetched. Null when the mirror describes a different
// (user, language) or the word has no id — the caller then falls back to the
// state it was handed.
async function cachedWordState({ userId, language, baseForm }) {
  const lemma = typeof baseForm === "string" && baseForm ? baseForm.normalize("NFKC") : "";
  if (!userId || !language || !lemma) return null;
  const cached = (await chrome.storage.local.get(WORD_STATES_CACHE_KEY))[WORD_STATES_CACHE_KEY];
  if (!cached || cached.language !== language || Number(cached.userId) !== Number(userId)) return null;
  const has = (list) => (cached[list] || []).some((value) => String(value).normalize("NFKC") === lemma);
  return {
    known: has("known"),
    blocked: has("blocked"),
    learning: has("learning"),
    preLearned: has("preLearned"),
  };
}

// The whole updated row comes back from a toggle, so every mutation repairs
// the mirror as a side effect and drift cannot accumulate.
//
// The row's four columns are `text[]` of base forms, so there is nothing to
// resolve and nothing to carry forward: the lemmas ARE the row. (This used to
// have to preserve a lemma -> vocab id map across every toggle, and to graft on
// the id the route had just minted.)
async function cacheWordStatesFromRow(row, { userId, language }) {
  if (!row || !language || !userId) return;
  const forms = (column) => (row[column] || []).map(String);
  await cacheWordStates({
    userId: Number(userId),
    language,
    known: forms("known_words"),
    blocked: forms("blocked_words"),
    learning: forms("learning_words"),
    preLearned: forms("pre_learned_words"),
  });
}

/* Community frequency rank per lemma — the word pop-up's "Common" pill.
 *
 * The rank lives in `dictionary_base_words` and used to reach the clients only
 * folded into an annotated parse, so on the two video surfaces — whose cues are
 * tokenized in the browser and carry an array of nulls — the pill appeared only
 * once someone had bought a gloss for the line. It is a property of the lemma,
 * not of the line, so it belongs on the free route too: `/api/word-frequencies`
 * is a read-only lookup that mints nothing, spends nothing and is answered per
 * cue rather than per word.
 *
 * Memoized per (language, lemma) for the life of the service worker, and only
 * there: this is a display nicety nothing downstream depends on, so a torn-down
 * worker paying for one more small query beats a `chrome.storage.local` mirror
 * that would go on serving a community frequency table's old numbers forever.
 * A miss is cached as null too, or every re-click of a word we have no row for
 * would ask again.
 */
const wordFrequencyMemo = new Map();   // language -> Map(lemma -> rank|null)

async function getWordFrequencies({ language, baseForms }) {
  if (!language || !Array.isArray(baseForms)) return {};
  let memo = wordFrequencyMemo.get(language);
  if (!memo) { memo = new Map(); wordFrequencyMemo.set(language, memo); }

  const lemmas = [];
  const out = {};
  for (const raw of baseForms) {
    if (typeof raw !== "string" || !raw) continue;
    const lemma = raw.normalize("NFKC");
    if (memo.has(lemma)) { out[lemma] = memo.get(lemma); continue; }
    if (!lemmas.includes(lemma)) lemmas.push(lemma);
  }
  if (!lemmas.length) return out;

  const res = await apiFetch(`/api/word-frequencies`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ language, baseForms: lemmas }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`word-frequencies ${res.status}: ${body.slice(0, 160)}`);
  }
  const data = await res.json();
  const frequencies = data?.frequencies || {};
  for (const lemma of lemmas) {
    // Absent means "no row", which the pill reads exactly as a null rank.
    const rank = frequencies[lemma];
    const value = typeof rank === "number" && isFinite(rank) ? rank : null;
    memo.set(lemma, value);
    out[lemma] = value;
  }
  return out;
}

// Move a word in or out of one of the user's vocabulary lists.
//
// NOTE this endpoint is a genuine toggle — sending the same word twice puts it
// back where it started. Callers that mean "make sure this word is in the list"
// must check first (see mining.js toggleMinedWord).
async function toggleWord({ userId, language, baseForm, listType }) {
  const res = await apiFetch(`/api/user-words/toggle`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userId, language, baseForm, listType }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`user-words/toggle ${res.status}: ${body.slice(0, 160)}`);
  }
  const data = await res.json();
  await cacheWordStatesFromRow(data?.user_words, { userId, language }).catch(() => {});
  return data;
}

// Generate captions for a supported video by uploading its audio to the
// Kazura backend for Whisper transcription. The local player extracts audio
// client-side with ffmpeg.wasm; YouTube gets its through source-audio.js,
// Netflix and Bilibili through site-audio.js, and they hand the bytes
// here — this function doesn't care which site an upload came from.
//
// audioBase64 is optional: the backend caches transcripts by video identity,
// so callers can omit it to do a cheap cache-check first and only pay for
// audio extraction when the check comes back `cached: false`.
//
// Returns `{ cues: [{start, end, text}] | null, cached: bool }`.
async function transcribeVideo({ youtubeVideoId, localVideoHash, language, userId, audioBase64, mimeType, uploadId, partIndex, partCount }) {
  const form = new FormData();
  if (youtubeVideoId) form.append("youtubeVideoId", youtubeVideoId);
  if (localVideoHash) form.append("localVideoHash", localVideoHash);
  form.append("language", language || "Japanese");
  form.append("userId", String(userId));

  if (audioBase64) {
    // Decode the base64 audio blob and attach it as multipart — the backend
    // only needs to run Whisper on a cache miss, no yt-dlp, no cookies.
    const binaryStr = atob(audioBase64);
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
    const audioBlob = new Blob([bytes], { type: mimeType || "audio/mp4" });
    // Downloaded source media is typically m4a/mp4 (both sites) or webm on
    // Bilibili; name the upload to match. The server goes by the bytes.
    const mt = (mimeType || "").toLowerCase();
    const ext = mt.includes("wav") ? "wav" : mt.includes("webm") ? "webm" : "m4a";
    form.append("audio", audioBlob, `audio.${ext}`);
    if (partCount > 1) {
      form.append("uploadId", uploadId);
      form.append("partIndex", String(partIndex));
      form.append("partCount", String(partCount));
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10 * 60 * 1000);
  try {
    const res = await apiFetch(`/api/video-transcribe`, {
      method: "POST",
      body: form,
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`video-transcribe ${res.status}: ${body.slice(0, 160)}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function normalizeSubtitleCues(cues) {
  return (Array.isArray(cues) ? cues : [])
    .map((c) => ({
      id: String(c?.id ?? "").trim(),
      text: String(c?.text ?? "").trim(),
      startMs: Math.round(Number(c?.startMs) || 0),
      endMs: Math.round(Number(c?.endMs) || 0),
    }))
    .filter((c) => c.id && c.text);
}

async function postSubtitleTranslation({ cues, sourceLanguage, targetLanguage, userId, anchorIndex, forceRefresh }) {
  const res = await apiFetch(`/api/subtitles/translate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cues, sourceLanguage, targetLanguage, userId, anchorIndex, forceRefresh: !!forceRefresh }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`subtitles/translate ${res.status}: ${body.slice(0, 180)}`);
  }
  return await res.json();
}

async function translateSubtitles({ cues, sourceLanguage, targetLanguage, userId, anchorIndex, forceRefresh }) {
  const normalized = normalizeSubtitleCues(cues);
  if (!normalized.length) return { translations: [], cached: false };

  const requestPayload = {
    sourceLanguage: sourceLanguage || "Japanese",
    targetLanguage: targetLanguage || "English",
    cues: normalized,
  };

  const data = await postSubtitleTranslation({
    cues: normalized,
    sourceLanguage: requestPayload.sourceLanguage,
    targetLanguage: requestPayload.targetLanguage,
    userId,
    // Tells the backend which chunk of cues to translate first — the one the
    // viewer is actually watching — so a huge/dense transcript still surfaces
    // that region even if translation is still working through the rest.
    anchorIndex: Number.isInteger(anchorIndex) ? anchorIndex : undefined,
    forceRefresh: !!forceRefresh,
  });
  const translations = Array.isArray(data?.translations) ? data.translations : [];
  const expectedIds = new Set(normalized.map((cue) => cue.id));
  const byId = new Map();
  for (const translation of translations) {
    const id = String(translation?.id ?? "").trim();
    if (!expectedIds.has(id) || byId.has(id)) continue;
    byId.set(id, translation?.text == null ? null : String(translation.text));
  }
  // A cue the server could not answer comes back present with a null text — an
  // id it could not align, or a translation it rejected as carrying the next
  // cue's line. Counting only ABSENT ids missed every one of those, so the
  // status line's "N cues left untranslated" never fired for the case it exists
  // to describe and the viewer just saw a blank translation.
  const missingCount = normalized.reduce((count, cue) => count + (byId.get(cue.id) == null ? 1 : 0), 0);
  const ordered = normalized.map((cue) => ({ id: cue.id, text: byId.has(cue.id) ? byId.get(cue.id) : null }));
  return {
    translations: ordered,
    missingCount,
    sourceLanguage: requestPayload.sourceLanguage,
    targetLanguage: requestPayload.targetLanguage,
    suppliedSubtitleHash: data?.suppliedSubtitleHash || null,
    translatedDate: data?.translatedDate || null,
    cached: !!data?.cached,
  };
}

// Whether translateSubtitles above would be a cache hit — same cue hashing, no
// quota unit spent. The YouTube toolbar calls this to label a cached pairing
// as a selection rather than a generation before the user picks it.
async function subtitleTranslationCacheExists({ cues, sourceLanguage, targetLanguage }) {
  const normalized = normalizeSubtitleCues(cues);
  if (!normalized.length) return false;
  try {
    const res = await apiFetch(`/api/subtitles/translate/exists`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cues: normalized,
        sourceLanguage: sourceLanguage || "Japanese",
        targetLanguage: targetLanguage || "English",
      }),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return !!data?.exists;
  } catch (_) {
    return false;
  }
}

// ---------- Quick translate (hovered YouTube titles) ----------
//
// One short line, translated into the user's own language, for
// extension/title-translate.js. The backend also caches this in `sentences` /
// `translated_sentences`, keyed by the studied language (sourceLanguage) — see
// /api/quick-translate in routes.py. This in-memory cache sits in front of
// that round trip: hovering the same title twice — which browsing does
// constantly, since the same video is on the home page, the sidebar and the
// search results — should not even cost a network request, let alone a quota
// unit.
//
// Bounded because the worker keeps it in memory for the life of the service
// worker: a long browse session would otherwise accumulate every title the
// pointer ever crossed. Insertion order eviction (oldest first) is right for
// scrolling a feed, where old entries are behind you.
const QUICK_TRANSLATE_CACHE_MAX = 300;
const quickTranslateCache = new Map();

async function quickTranslate({ text, targetLanguage, sourceLanguage }) {
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  const language = targetLanguage || "English";
  const source = sourceLanguage || "";
  if (!cleaned) return { translation: "", targetLanguage: language };

  const key = `${source} ${language} ${cleaned}`;
  if (quickTranslateCache.has(key)) {
    return { translation: quickTranslateCache.get(key), targetLanguage: language, cached: true };
  }

  const res = await apiFetch(`/api/quick-translate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: cleaned, targetLanguage: language, sourceLanguage: source }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.message || `quick-translate failed: ${res.status}`);
  }
  const data = await res.json();
  const translation = String(data?.translation || "").trim();
  if (translation) {
    quickTranslateCache.set(key, translation);
    if (quickTranslateCache.size > QUICK_TRANSLATE_CACHE_MAX) {
      quickTranslateCache.delete(quickTranslateCache.keys().next().value);
    }
  }
  return { translation, targetLanguage: language, cached: false };
}

/* Gloss a whole subtitle cue the page has already tokenized.
 *
 * What clicking the fuzzed gloss in the word pop-up costs. The page tokenized
 * the track locally (extension/tokenize-local.js) and painted it, so the
 * boundaries are settled and already on screen; the gap is what each token
 * means in this line and how it reads. `/api/video/gloss-cue` takes the token
 * array as given and answers for every token at once, so one press fills the
 * whole line rather than the one word under the pointer.
 *
 * No cache here, unlike the per-word route this replaced. That one stored
 * nothing server-side, so this worker's map was the only thing standing
 * between a re-click and a fresh Gemini call. `/api/video/gloss-cue` writes a
 * `sentences` row and is cache-first for everyone, and the page memoizes the
 * in-flight promise per cue, so a second worker-side copy would only add a way
 * for the two to disagree.
 */
async function glossCue({ sentence, language, userId, sentenceIndex, totalSentences,
                          priorContext, aiGenerated, tokens, baseForms }) {
  const res = await apiFetch(`/api/video/gloss-cue`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sentence,
      language,
      userId,
      sentenceIndex,
      totalSentences,
      priorContext,
      aiGenerated: !!aiGenerated,
      // The page's own tokenization of this exact line. The server validates
      // that it reconstructs the sentence and falls back to tokenizing itself
      // if it does not, so a drifting client degrades rather than poisons the
      // shared row.
      tokens,
      baseForms,
    }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.message || `gloss-cue failed: ${res.status}`);
  }
  return await res.json();
}

/* Where this language's lemma table lives, straight from config.js.
 *
 * A tiny message on purpose: the TABLE is not passed through here. The content
 * script fetches the URL itself and caches the bytes in chrome.storage.local,
 * so a multi-megabyte JSON never crosses the message boundary and never has to
 * be held by a service worker Chrome is free to kill.
 *
 * A value with no scheme is an extension-relative path (the bundled
 * development copies in extension/lemma/), resolved here because a content
 * script's own `chrome.runtime.getURL` would be the same answer and this keeps
 * the resolution in one place.
 */
function lemmaTableUrl({ language } = {}) {
  const configured = LEMMA_TABLE_URLS?.[language];
  if (typeof configured !== "string" || !configured) return { url: null };
  if (/^https?:\/\//i.test(configured)) return { url: configured };
  try {
    return { url: chrome.runtime.getURL(configured) };
  } catch (_) {
    return { url: null };
  }
}

// Spoken audio for one line in the language being learned, given the line
// itself. Netflix mining is the caller: its media is DRM-backed, so a mined
// card's sentence audio is synthesized rather than recorded. The text route
// rather than /api/quick-reader/sentence-tts because a subtitle cue has no
// `sentences` row to look up by hash unless someone pressed the gloss or the
// robot — the server caches both under the same key regardless.
async function fetchSentenceTts({ text, language }) {
  const params = new URLSearchParams({ text, language });
  const res = await apiFetch(`/api/sentence-tts?${params}`);
  if (!res.ok) throw new Error(`sentence-tts failed: ${res.status}`);
  return await blobToDataUrl(await res.blob());
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

// Save a word + the sentence it appeared in, the way the reader's bookmark does.
async function saveUserSentence(payload) {
  const res = await apiFetch(`/api/user-sentences/save`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`user-sentences/save ${res.status}: ${body.slice(0, 160)}`);
  }
  return await res.json();
}

function miningDraftKey(draftId) {
  return `${MINING_DRAFT_PREFIX}${draftId}`;
}

function miningDraftMediaSize(media) {
  return [media?.imageB64, media?.audioB64, media?.wordAudioB64]
    .reduce((total, value) => total + (typeof value === "string" ? value.length : 0), 0);
}

async function removeMiningDraft(draftId) {
  await chrome.storage.local.remove(miningDraftKey(draftId));
  const stored = await chrome.storage.local.get(MINING_DRAFT_INDEX_KEY);
  const index = Array.isArray(stored[MINING_DRAFT_INDEX_KEY]) ? stored[MINING_DRAFT_INDEX_KEY] : [];
  await chrome.storage.local.set({
    [MINING_DRAFT_INDEX_KEY]: index.filter((item) => item?.id !== draftId),
  });
}

async function cleanupMiningDrafts() {
  const stored = await chrome.storage.local.get(MINING_DRAFT_INDEX_KEY);
  const index = Array.isArray(stored[MINING_DRAFT_INDEX_KEY]) ? stored[MINING_DRAFT_INDEX_KEY] : [];
  const now = Date.now();
  const expired = index.filter((item) => !item?.id || Number(item.expiresAt) <= now);
  if (expired.length) {
    await chrome.storage.local.remove(expired.filter((item) => item?.id).map((item) => miningDraftKey(item.id)));
  }
  const active = index.filter((item) => item?.id && Number(item.expiresAt) > now);
  if (active.length !== index.length) {
    await chrome.storage.local.set({ [MINING_DRAFT_INDEX_KEY]: active });
  }
}

async function createMiningDraft(payload, sender) {
  if (!payload?.card?.id || !payload?.userId) throw new Error("Mining draft is missing card ownership");
  if (miningDraftMediaSize(payload.media) > MINING_DRAFT_MAX_BASE64_CHARS) {
    throw new Error("Captured media is too large to edit in the browser");
  }
  await cleanupMiningDrafts();
  const draftId = crypto.randomUUID();
  const expiresAt = Date.now() + MINING_DRAFT_TTL_MS;
  const draft = {
    draftId,
    createdAt: new Date().toISOString(),
    expiresAt,
    userId: payload.userId,
    sourceKind: payload.sourceKind === "player" ? "player" : "youtube",
    sourceTabId: sender.tab?.id ?? null,
    wordState: payload.wordState || {},
    card: payload.card,
    media: payload.media || {},
  };
  const stored = await chrome.storage.local.get(MINING_DRAFT_INDEX_KEY);
  const index = Array.isArray(stored[MINING_DRAFT_INDEX_KEY]) ? stored[MINING_DRAFT_INDEX_KEY] : [];
  await chrome.storage.local.set({
    [miningDraftKey(draftId)]: draft,
    [MINING_DRAFT_INDEX_KEY]: [...index, { id: draftId, expiresAt }],
  });
  const editorUrl = `${KAZURA_API_BASE}/mining/edit/${encodeURIComponent(draftId)}`;
  await chrome.tabs.create({ url: editorUrl });
  return { draftId, editorUrl, expiresAt };
}

/* A word's shareable page on kazura.io, `/word/<code>/<word>`. The code
 * table and the NFKC normalization mirror `wordUrl` in
 * client/src/lib/word-url.ts — change them together. */
const WORD_PAGE_CODES = {
  English: "en", Japanese: "ja", Spanish: "es", French: "fr", German: "de",
  Mandarin: "zh", Russian: "ru", Korean: "ko", Italian: "it", Portuguese: "pt",
  Hindi: "hi",
};

async function openWordPage({ word, language } = {}) {
  const code = WORD_PAGE_CODES[language];
  const text = String(word || "").normalize("NFKC").trim();
  if (!code || !text) throw new Error("No page for that word");
  const url = `${KAZURA_API_BASE}/word/${code}/${encodeURIComponent(text)}`;
  await chrome.tabs.create({ url });
  return { url };
}

async function getMiningDraft(draftId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(draftId || ""))) throw new Error("Invalid mining draft");
  await cleanupMiningDrafts();
  const stored = await chrome.storage.local.get(miningDraftKey(draftId));
  const draft = stored[miningDraftKey(draftId)];
  if (!draft || Number(draft.expiresAt) <= Date.now()) throw new Error("This mining draft has expired");
  return draft;
}

function publicMiningDraft(draft) {
  const { sourceTabId: _sourceTabId, ...publicDraft } = draft;
  return publicDraft;
}

function finalizedMiningCard(draft, editedCard) {
  return {
    ...editedCard,
    id: draft.card.id,
    sentenceId: draft.card.sentenceId,
    language: draft.card.language,
    // The surface the card was mined on, and so the tag its Anki note gets.
    // Taken from the draft like the rest of this list: the editor may change
    // what is ON the card, never where it came from.
    source: draft.card.source || "",
    contentHash: draft.card.contentHash,
    wordSurface: draft.card.wordSurface,
    videoName: draft.card.videoName,
    cueStart: draft.card.cueStart,
    cueEnd: draft.card.cueEnd,
    imageName: draft.card.imageName,
    audioName: editedCard.audioName ? `kazura_audio_${draft.card.id}.wav` : "",
    wordAudioName: editedCard.wordAudioName ? `kazura_word_${draft.card.id}.mp3` : "",
  };
}

function editedDraftServerPayload(draft, finalized) {
  const card = finalized.card || {};
  const media = finalized.media || {};
  return {
    userId: draft.userId,
    sentenceId: card.sentenceId,
    language: card.language,
    targetBaseWord: card.word || card.wordSurface,
    targetSurfaceForm: card.wordSurface || card.word,
    savedSentenceTarget: (card.sentenceHighlighted || card.sentence || "")
      .replace(/<b>/g, "<t>")
      .replace(/<\/b>/g, "</t>"),
    targetTranslation: card.wordTranslation || "",
    dictionaryDefinition: card.dictionaryDefinition || "",
    minedCard: {
      id: card.id,
      source: card.source || "",
      videoName: card.videoName || "",
      cueStart: card.cueStart,
      cueEnd: card.cueEnd,
      imageName: card.imageName || "",
      imageB64: media.imageB64 || "",
      audioName: card.audioName || "",
      audioB64: media.audioB64 || "",
      wordAudioName: card.wordAudioName || "",
      wordAudioB64: media.wordAudioB64 || "",
    },
  };
}

async function deliverMiningDraft(draft, finalized) {
  if (!finalized?.card || finalized.card.id !== draft.card?.id) throw new Error("Edited card does not match this draft");
  if (miningDraftMediaSize(finalized.media) > MINING_DRAFT_MAX_BASE64_CHARS) {
    throw new Error("Edited media is too large to deliver");
  }
  const safeFinalized = { ...finalized, card: finalizedMiningCard(draft, finalized.card) };
  const message = {
    target: "mining-draft-delivery",
    draftId: draft.draftId,
    payload: {
      card: safeFinalized.card,
      media: safeFinalized.media || {},
      userId: draft.userId,
      wordState: draft.wordState || {},
    },
  };
  try {
    const result = draft.sourceKind === "youtube" && draft.sourceTabId != null
      ? await chrome.tabs.sendMessage(draft.sourceTabId, message)
      : await chrome.runtime.sendMessage(message);
    if (result?.ok) return result;
  } catch (_) {
    // The source tab can be closed while the editor remains open. Save below.
  }

  // The draft's own snapshot was taken when the card was mined, possibly a day
  // ago; the mirror knows where the word stands now.
  // The card already carries the lemma as `word`, and the lemma IS the
  // identity now, so there is nothing extra to stash on the draft for this.
  const liveState = await cachedWordState({
    userId: draft.userId,
    language: safeFinalized.card?.language,
    baseForm: safeFinalized.card?.word,
  }).catch(() => null);
  const listType = minedWordDestination(await getCachedPrefs(), liveState || draft.wordState || {});
  if (listType && safeFinalized.card?.word) {
    await toggleWord({
      userId: draft.userId,
      language: safeFinalized.card.language,
      baseForm: safeFinalized.card.word,
      listType,
    }).catch(() => {});
  }
  await saveUserSentence(editedDraftServerPayload(draft, safeFinalized));
  return { ok: true, destination: "kazura", message: "Saved to Kazura" };
}

// The full pronunciation list, not just the best one — the word pop-up's audio
// row lets the reader step through every speaker, so it needs them all. An
// empty list is a valid answer and means "fall back to TTS", which is why this
// does not throw the way fetchWordAudio's Forvo attempt swallows failures.
async function fetchWordPronunciations({ word, language }) {
  const params = new URLSearchParams({ word, language });
  const res = await apiFetch(`/api/forvo/pronunciations?${params}`);
  if (!res.ok) throw new Error(`forvo/pronunciations failed: ${res.status}`);
  const data = await res.json();
  return { pronunciations: data?.pronunciations || [] };
}

// One pronunciation clip. `audioUrl` is the relative path the list above hands
// out (`/api/word-audio/<id>`); it is validated rather than trusted so this
// can't be turned into a fetch of an arbitrary origin by a compromised caller.
async function fetchPronunciationAudio({ audioUrl }) {
  if (typeof audioUrl !== "string" || !/^\/api\/word-audio\/\d+$/.test(audioUrl)) {
    throw new Error("Unsupported pronunciation URL");
  }
  const res = await apiFetch(`${audioUrl}`);
  if (!res.ok) throw new Error(`word-audio failed: ${res.status}`);
  return await blobToDataUrl(await res.blob());
}

// Synthesized word audio, used when the word has no recorded pronunciations.
async function fetchWordTts({ word, language }) {
  const params = new URLSearchParams({ word, language });
  const res = await apiFetch(`/api/word-tts?${params}`);
  if (!res.ok) throw new Error(`word-tts failed: ${res.status}`);
  return await blobToDataUrl(await res.blob());
}

// Spoken translation for a mined card's gloss or sentence meaning, used when
// `mining_translation_tts` is on. The translation language is English
// everywhere else in the export path, so the caller doesn't pass one.
async function fetchTranslationTts({ text, language }) {
  // No language means "the one this account reads in": the route resolves it
  // from `users.native_language`, which is also what the .apkg exporter keys
  // its TTS cache on. Sending a guess of "English" from here would miss that
  // cache for anyone reading in something else and pay Google twice.
  const params = new URLSearchParams({ text });
  if (language) params.set("language", language);
  const res = await apiFetch(`/api/translation-tts?${params}`);
  if (!res.ok) throw new Error(`translation-tts failed: ${res.status}`);
  return await blobToDataUrl(await res.blob());
}

// Try Forvo (local word_audio table) first; fall back to Google word-tts.
async function fetchWordAudio({ word, language }) {
  const params = new URLSearchParams({ word, language });
  try {
    const forvoRes = await apiFetch(`/api/forvo/pronunciations?${params}`);
    if (forvoRes.ok) {
      const data = await forvoRes.json();
      const prons = data?.pronunciations || [];
      if (prons.length) {
        const best = prons.slice().sort((a, b) => (b.rate || 0) - (a.rate || 0))[0];
        const audioRes = await apiFetch(`${best.audioUrl}`);
        if (audioRes.ok) return await blobToDataUrl(await audioRes.blob());
      }
    }
  } catch (_) {
    // fall through to TTS
  }
  const ttsRes = await apiFetch(`/api/word-tts?${params}`);
  if (!ttsRes.ok) throw new Error(`word-tts failed: ${ttsRes.status}`);
  return await blobToDataUrl(await ttsRes.blob());
}

// ---------- Account-level reading preferences ----------
//
// `user_preferences` is the single source of truth for the settings that are
// about *reading*, not about one surface: the website's Settings dialog, the
// YouTube card and the local player all show the same values. Anything here is
// per (user, language) on the backend.
//
// The last-read row is mirrored into chrome.storage.local so a surface can
// paint correctly on its first frame instead of flashing the default while the
// round-trip is in flight, and so a change made on one surface reaches the
// other live through storage.onChanged.
//
// Colour scheme is NOT here and must not come back: it is device-local now
// (`kazura_color_scheme` in chrome.storage.local, and localStorage on the
// website), because a scheme is about the screen it is read on rather than the
// account. Reasoning in the traps section of docs/project-overview.md.
const PREFS_CACHE_KEY = "kazura_prefs";
const DEFAULT_PREFS = {
  hideUnderline: false,
  // Hides the kana/pinyin line in the word pop-up on every surface. A display
  // preference only: the reading is still fetched, still stored on the parse
  // and still lands on a mined Anki card, because a user who does not want a
  // reading while reading may well want one on the card.
  hideReading: false,
  readerWordByWord: false,
  videoPauseAfterLine: false,
  videoPauseOnHover: true,
  readerPauseAudioOnPopup: false,
  // SRS - Vocabulary Mining. These describe what a mine DOES rather than how a
  // surface looks, so they live with the reader prefs (per user AND language)
  // and are honoured by both extension mining surfaces and the website's
  // saved-sentence export.
  miningTranslationTts: false,
  // Seconds of audio cut either side of a subtitle cue when mining. Two
  // settings because the two ends fail differently — a cue that starts late
  // needs lead-in, one that is cut hard at the end needs tail.
  miningPadStart: 0.3,
  miningPadEnd: 0.3,
  miningUnknownTarget: "LEARNING",
  miningPreLearnedTarget: "LEARNING",
  miningLearningTarget: "KNOWN",
};

// The padding bounds and notch, matching popup.js (which steps the value) and
// routes.py (which validates the write). A row written before the setting
// existed has NULL here, which means the default rather than 0 — no padding at
// all is a legitimate choice, so it cannot double as "unset".
const MINING_PAD_MIN = 0;
const MINING_PAD_MAX = 3;

function miningPad(value, fallback) {
  const n = Number(value);
  if (value === null || value === undefined || !Number.isFinite(n)) return fallback;
  // Stored as `real`, so 0.3 comes back as 0.30000001192092896. Snap to the
  // tenth the user actually chose.
  return Math.round(Math.min(MINING_PAD_MAX, Math.max(MINING_PAD_MIN, n)) * 10) / 10;
}

// An unrecognised (or absent) graduation target means "this row predates the
// setting", so it falls back to the default rather than to "no graduation".
function graduationTarget(value, fallback) {
  return ["NONE", "LEARNING", "KNOWN"].includes(value) ? value : fallback;
}

// The API speaks 'YES'/'NO'; the surfaces want booleans. One place converts,
// so no surface has to know the wire shape.
function prefsFromRow(row) {
  return {
    hideUnderline: row?.hide_underline === "YES",
    hideReading: row?.hide_reading === "YES",
    readerWordByWord: row?.word_by_word === "YES",
    videoPauseAfterLine: row?.video_pause_after_line === "YES",
    videoPauseOnHover: row?.video_pause_on_hover === "NO" ? false : DEFAULT_PREFS.videoPauseOnHover,
    readerPauseAudioOnPopup: row?.reader_pause_audio_on_popup === "YES",
    miningTranslationTts: row?.mining_translation_tts === "YES",
    miningPadStart: miningPad(row?.mining_pad_start, DEFAULT_PREFS.miningPadStart),
    miningPadEnd: miningPad(row?.mining_pad_end, DEFAULT_PREFS.miningPadEnd),
    miningUnknownTarget: graduationTarget(row?.mining_unknown_target, DEFAULT_PREFS.miningUnknownTarget),
    miningPreLearnedTarget: graduationTarget(row?.mining_pre_learned_target, DEFAULT_PREFS.miningPreLearnedTarget),
    miningLearningTarget: graduationTarget(row?.mining_learning_target, DEFAULT_PREFS.miningLearningTarget),
  };
}

async function getCachedPrefs() {
  const cached = (await chrome.storage.local.get(PREFS_CACHE_KEY))[PREFS_CACHE_KEY];
  return { ...DEFAULT_PREFS, ...(cached && typeof cached === "object" ? cached : {}) };
}

// A copy of minedWordDestination() in mining.js. background.js is an ES module
// and the mining surfaces are classic scripts, so there is no shared global to
// import; the rule has to be the same on both sides, so change them together.
function minedWordDestination(prefs, wordState) {
  // Known is the top of the ladder — nothing to graduate to.
  if (wordState?.known) return "";
  // Each starting state has its own destination, and "NONE" is a destination
  // like any other rather than a separate off switch.
  const target = wordState?.learning
    ? prefs.miningLearningTarget
    : wordState?.preLearned
      ? prefs.miningPreLearnedTarget
      : prefs.miningUnknownTarget;
  const listType = target === "KNOWN" ? "known" : target === "LEARNING" ? "learning" : "";
  if (!listType) return "";
  // /api/user-words/toggle really toggles, so asking for the state a word is
  // already in would REMOVE it — "Learning -> Learning" has to be a no-op, not
  // an un-learn. See the traps section of docs/project-overview.md.
  if (listType === "learning" && wordState?.learning) return "";
  return listType;
}

async function cachePrefs(prefs) {
  try { await chrome.storage.local.set({ [PREFS_CACHE_KEY]: prefs }); } catch (_) {}
  return prefs;
}

// A signed-out user, or a user who has never opened Settings, has no row. That
// is not an error — it means "the defaults", which is what 404 gets turned into.
async function getUserPrefs({ userId, language }) {
  if (!userId || !language) return { ...DEFAULT_PREFS };
  const res = await apiFetch(
    `/api/user-preferences/${userId}/${encodeURIComponent(language)}`
  );
  if (res.status === 404) return await cachePrefs({ ...DEFAULT_PREFS });
  if (!res.ok) throw new Error(`user-preferences failed: ${res.status}`);
  return await cachePrefs(prefsFromRow(await res.json()));
}

// Only the fields present in `patch` are sent; the endpoint COALESCEs the rest,
// so writing one preference never clobbers another surface's.
async function setUserPrefs({ userId, language, patch }) {
  const body = { userId, language };
  if (patch?.hideUnderline !== undefined) body.hideUnderline = patch.hideUnderline ? "YES" : "NO";
  if (patch?.readerWordByWord !== undefined) body.wordByWord = patch.readerWordByWord ? "YES" : "NO";
  if (patch?.videoPauseAfterLine !== undefined) body.videoPauseAfterLine = patch.videoPauseAfterLine ? "YES" : "NO";
  if (patch?.videoPauseOnHover !== undefined) body.videoPauseOnHover = patch.videoPauseOnHover ? "YES" : "NO";
  if (patch?.readerPauseAudioOnPopup !== undefined) body.readerPauseAudioOnPopup = patch.readerPauseAudioOnPopup ? "YES" : "NO";
  if (patch?.miningTranslationTts !== undefined) body.miningTranslationTts = patch.miningTranslationTts ? "YES" : "NO";
  if (patch?.miningPadStart !== undefined) body.miningPadStart = miningPad(patch.miningPadStart, DEFAULT_PREFS.miningPadStart);
  if (patch?.miningPadEnd !== undefined) body.miningPadEnd = miningPad(patch.miningPadEnd, DEFAULT_PREFS.miningPadEnd);
  if (patch?.miningUnknownTarget !== undefined) body.miningUnknownTarget = patch.miningUnknownTarget;
  if (patch?.miningPreLearnedTarget !== undefined) body.miningPreLearnedTarget = patch.miningPreLearnedTarget;
  if (patch?.miningLearningTarget !== undefined) body.miningLearningTarget = patch.miningLearningTarget;

  if (!userId || !language) {
    // Signed out: there is nowhere to persist this, but the surface that asked
    // still has to reflect the flip, so keep it in the local mirror only.
    const current = (await chrome.storage.local.get(PREFS_CACHE_KEY))[PREFS_CACHE_KEY];
    return await cachePrefs({ ...DEFAULT_PREFS, ...current, ...patch });
  }

  const res = await apiFetch(`/api/user-preferences`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`user-preferences ${res.status}: ${text.slice(0, 160)}`);
  }
  return await cachePrefs(prefsFromRow(await res.json()));
}

async function updateUserLanguage({ userId, language }) {
  if (!userId || !language) throw new Error("userId and language are required");
  const res = await apiFetch(`/api/user/${userId}/language`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ language }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`language ${res.status}: ${text.slice(0, 160)}`);
  }
  const current = await getStoredUser();
  const user = current && Number(current.id) === Number(userId)
    ? { ...current, lastLanguage: language }
    : current;
  if (user) await chrome.storage.local.set({ [STORAGE_KEYS.USER]: user });
  return user;
}

// The UI language — what the user reads in, written to `users.native_language`.
// The stored user object is the extension's local copy: content.js, player.js,
// popup.js and title-translate.js all answer "which language do I translate
// into?" from it, and title-translate.js re-reads it on the storage change this
// write produces. So the local update is not a nicety — without it the picker
// would appear to work while every surface kept using the old language until
// the next sign-in.
async function updateUserNativeLanguage({ userId, language }) {
  if (!userId || !language) throw new Error("userId and language are required");
  const res = await apiFetch(`/api/user/${userId}/native-language`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ language }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`native-language ${res.status}: ${text.slice(0, 160)}`);
  }
  const data = await res.json().catch(() => null);
  const current = await getStoredUser();
  const user = current && Number(current.id) === Number(userId)
    // Prefer the row the server sends back, so anything else it normalized
    // comes along; fall back to patching the one field locally.
    ? { ...current, ...(data?.user || {}), nativeLanguage: language }
    : current;
  if (user) await chrome.storage.local.set({ [STORAGE_KEYS.USER]: user });
  // Titles translated into the previous language are the wrong answer now,
  // and so is every contextual gloss — both are keyed by target language.
  quickTranslateCache.clear();
  defineContextCache.clear();
  return user;
}

// ---------- Watch time ----------
//
// The second stage of the funnel described at the top of watch-time.js. Every
// video surface reports its watched seconds here; this is the only place that
// writes them to the server, which is what keeps the update rate down:
//
// - One writer. Two YouTube tabs and the local player at once still produce
//   one request, because they all add into the same buffer.
// - The buffer lives in chrome.storage.local, not in a variable. An MV3
//   service worker is killed whenever it goes idle, so anything held in memory
//   between a report and a flush would be lost on a routine shutdown.
// - The flush is driven by a chrome.alarms tick rather than a setTimeout, for
//   the same reason: alarms wake a dead worker, timers do not.
// - A failed flush puts the seconds back. Losing a request must cost latency,
//   never data — the buffer only ever grows until the server has taken it.
const WATCH_PENDING_KEY = "kazura_watch_pending";
const WATCH_FLUSH_ALARM = "kazura-watch-flush";
// How often the alarm fires. The flush itself is rate-limited below; this is
// just how finely the worker is woken to consider one.
const WATCH_ALARM_PERIOD_MIN = 1;
// Don't post more often than this, however fast the seconds arrive…
const WATCH_MIN_FLUSH_INTERVAL_MS = 2 * 60 * 1000;
// …unless this much has piled up, so a long uninterrupted film is not one
// enormous write at the end of the evening.
const WATCH_FLUSH_THRESHOLD_S = 300;
// A single day+language+source bucket cannot legitimately exceed a day.
const WATCH_MAX_BUCKET_S = 86400;
// The locations watch time is counted for. Each has its own column server-side
// (Storage.VIDEO_SECONDS_COLUMNS), so an unrecognised one is dropped here
// rather than posted and 400'd — one bad bucket must not block the batch.
const WATCH_SOURCES = ["youtube", "bilibili", "netflix", "player"];
// A batch parked in `inflight` for longer than this belonged to a request that
// will never come back (the worker was killed mid-flush) and rejoins the buffer.
const WATCH_INFLIGHT_STALE_MS = 60 * 1000;

// Flushes are serialized through this promise so an alarm and a report cannot
// both read the buffer, both post it, and double-count it.
let watchFlushChain = Promise.resolve();

// Buckets are keyed by location as well as day and language, because the four
// locations are stored in four columns and a total cannot be split back up.
function watchBucketKey(date, language, source) {
  return `${date}|${language}|${source}`;
}

function mergeWatchBuckets(into, from) {
  for (const key of Object.keys(from || {})) {
    const seconds = Number(from[key]) || 0;
    if (seconds > 0) into[key] = Math.min(WATCH_MAX_BUCKET_S, (into[key] || 0) + seconds);
  }
  return into;
}

async function readWatchPendingRaw() {
  const raw = (await chrome.storage.local.get(WATCH_PENDING_KEY))[WATCH_PENDING_KEY];
  return {
    userId: raw?.userId ?? null,
    lastFlushMs: Number(raw?.lastFlushMs) || 0,
    buckets: raw?.buckets && typeof raw.buckets === "object" ? { ...raw.buckets } : {},
    inflight: raw?.inflight && typeof raw.inflight === "object" ? raw.inflight : null,
  };
}

async function readWatchPending() {
  const pending = await readWatchPendingRaw();
  // A batch handed to a request that never came back — the worker was killed
  // mid-flush, or the browser closed. Nothing else will ever resolve it, so it
  // rejoins the buffer. The age check is what keeps this from stealing a batch
  // from a request that is genuinely still running; the flush's own paths
  // resolve `inflight` themselves and read raw so they cannot double-count it.
  if (pending.inflight && Date.now() - (Number(pending.inflight.at) || 0) > WATCH_INFLIGHT_STALE_MS) {
    mergeWatchBuckets(pending.buckets, pending.inflight.buckets);
    pending.inflight = null;
  }
  return pending;
}

async function writeWatchPending(pending) {
  await chrome.storage.local.set({ [WATCH_PENDING_KEY]: pending });
}

function watchPendingTotal(buckets) {
  return Object.values(buckets).reduce((sum, n) => sum + (Number(n) || 0), 0);
}

async function ensureWatchFlushAlarm() {
  try {
    const existing = await chrome.alarms.get(WATCH_FLUSH_ALARM);
    // Recreating it on every service-worker wake would keep pushing the next
    // fire out, and a busy worker wakes constantly.
    if (!existing) {
      await chrome.alarms.create(WATCH_FLUSH_ALARM, { periodInMinutes: WATCH_ALARM_PERIOD_MIN });
    }
  } catch (_) {}
}

/** Take seconds from a surface into the buffer, and flush if it is time.
 *  Queued on the same chain as the flush: both read-modify-write the same
 *  storage key, and interleaving them would let a report resurrect a batch the
 *  flush had already sent. */
function recordWatchTime(payload) {
  const run = watchFlushChain.then(() => recordWatchTimeOnce(payload));
  watchFlushChain = run.catch(() => {});
  return run;
}

async function recordWatchTimeOnce({ userId, entries }) {
  const uid = Number(userId) || null;
  if (!uid || !Array.isArray(entries) || !entries.length) return { buffered: 0 };

  const pending = await readWatchPending();
  // Buckets belong to whoever was signed in when they were watched. A sign-out
  // and sign-in as somebody else discards the old ones rather than crediting
  // them to the new account.
  if (pending.userId != null && pending.userId !== uid) pending.buckets = {};
  pending.userId = uid;

  for (const entry of entries) {
    const seconds = Math.floor(Number(entry?.seconds) || 0);
    const date = String(entry?.date || "");
    const language = String(entry?.language || "");
    const source = String(entry?.source || "");
    if (seconds <= 0 || seconds > WATCH_MAX_BUCKET_S) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !language) continue;
    if (!WATCH_SOURCES.includes(source)) continue;
    const key = watchBucketKey(date, language, source);
    pending.buckets[key] = Math.min(WATCH_MAX_BUCKET_S, (pending.buckets[key] || 0) + seconds);
  }

  await writeWatchPending(pending);
  await ensureWatchFlushAlarm();

  const total = watchPendingTotal(pending.buckets);
  const due = Date.now() - pending.lastFlushMs >= WATCH_MIN_FLUSH_INTERVAL_MS;
  if (total >= WATCH_FLUSH_THRESHOLD_S || (total > 0 && due)) flushWatchTime();
  return { buffered: total };
}

/** Post the buffer. Serialized; returns the chain so callers may await it. */
function flushWatchTime({ force = false } = {}) {
  watchFlushChain = watchFlushChain.then(() => flushWatchTimeOnce(force)).catch(() => {});
  return watchFlushChain;
}

async function flushWatchTimeOnce(force) {
  const pending = await readWatchPending();
  const buckets = pending.buckets || {};
  const total = watchPendingTotal(buckets);
  if (!pending.userId || total <= 0) return;
  if (!force && Date.now() - pending.lastFlushMs < WATCH_MIN_FLUSH_INTERVAL_MS
      && total < WATCH_FLUSH_THRESHOLD_S) return;

  const entries = Object.keys(buckets).map((key) => {
    const [date, language, source] = key.split("|");
    return { date, language, source, seconds: buckets[key] };
  }).filter((e) => e.seconds > 0);
  if (!entries.length) return;

  // Move the batch out of the buffer and into `inflight` before the request:
  // seconds watched *during* it then accumulate in a clean buffer instead of
  // being wiped by the write below, and a worker killed mid-request leaves the
  // batch somewhere the next readWatchPending() can recover it from.
  await writeWatchPending({
    userId: pending.userId,
    lastFlushMs: Date.now(),
    buckets: {},
    inflight: { at: Date.now(), buckets },
  });

  let delivered = false;
  try {
    const res = await apiFetch(`/api/user/${pending.userId}/video-stats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: pending.userId, entries }),
    });
    // A 4xx other than auth means this batch will never be accepted — retrying
    // it forever would block every later flush behind it.
    delivered = res.ok || (res.status >= 400 && res.status < 500 && res.status !== 401);
    if (!res.ok) throw new Error(`video-stats ${res.status}`);
  } catch (e) {
    if (!delivered) {
      // Signed out, offline, or a 500 — put them back and let the next alarm
      // try again. AuthExpiredError included: the user may sign back in.
      const now = await readWatchPendingRaw();
      await writeWatchPending({
        userId: now.userId ?? pending.userId,
        lastFlushMs: now.lastFlushMs,
        buckets: mergeWatchBuckets({ ...now.buckets }, buckets),
        inflight: null,
      });
      return;
    }
  }
  const after = await readWatchPendingRaw();
  await writeWatchPending({ ...after, inflight: null });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === WATCH_FLUSH_ALARM) flushWatchTime();
});

// The alarm survives worker shutdown but not an uninstall/update, and a buffer
// left behind by the previous version has to find its way out.
ensureWatchFlushAlarm();

// ---------- Dictionary store ----------
//
// Dictionaries live in OPFS inside an offscreen document (see offscreen.js for
// why it has to be exactly one context). This service worker only brokers:
// every surface talks to it, it makes sure the offscreen document exists, and
// it forwards the call.

const OFFSCREEN_URL = "offscreen.html";
const DICTIONARY_TARGET = "offscreen-dictionary";
const MEDIA_TARGET = "offscreen-media";
const ANALYZER_TARGET = "offscreen-analyzer";
const LEMMA_TARGET = "offscreen-lemma";

let creatingOffscreen = null;

async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  if (existing.length) return;

  // Two surfaces can ask at once (popup opening while the player syncs), and a
  // second createDocument() while the first is in flight throws. Share the promise.
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_URL,
        reasons: ["WORKERS", "USER_MEDIA", "BLOBS"],
        justification:
          "Hosts downloaded dictionaries, runs Japanese and Korean morphological analysis, and records short media clips for mined cards.",
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

async function callDictionary(op, payload) {
  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({
    target: DICTIONARY_TARGET,
    op,
    payload,
  });
  if (!res) throw new Error("Dictionary store did not respond");
  if (!res.ok) throw new Error(res.error || "Dictionary call failed");
  return res.result;
}

/* Japanese and Korean morphological analysis, in the offscreen document.
 *
 * Same shape as callDictionary: the engines cannot live in the service worker
 * (MV3 forbids compiling wasm there) or in a content script (which cannot hold
 * one across navigations), so the offscreen document owns them and this is the
 * only way in. See offscreen.js for why the two languages sit in different
 * places once they get there.
 */
async function callAnalyzer(op, payload) {
  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({ target: ANALYZER_TARGET, op, payload });
  if (!res) throw new Error("Analyzer did not respond");
  if (!res.ok) throw new Error(res.error || "Analyzer call failed");
  return res;
}

/* The lemma table store, in the offscreen document.
 *
 * Same shape and the same reason as callAnalyzer above: the table is far too
 * expensive to materialize per page (the Spanish one is 5.18 million keys,
 * ~25 s and 2.3 GB to build), so exactly one context builds it and everyone
 * else asks it for the entries their track touches. A service worker cannot
 * hold it either — it is torn down on idle, and rebuilding on every wake would
 * be worse than what this replaced.
 */
async function callLemmaStore(op, payload) {
  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({ target: LEMMA_TARGET, op, payload });
  if (!res) throw new Error("Lemma store did not respond");
  if (!res.ok) throw new Error(res.error || "Lemma store call failed");
  return res;
}

/* ---------- Analyzer warm-up ----------
 *
 * Japanese and Korean need 17 MB and 41.6 MB of dictionary respectively before
 * a single subtitle can be segmented, and until this existed those bytes were
 * fetched at the moment the user opened their first video of the session —
 * which is why the first track sat unpainted for the better part of a minute.
 *
 * So: check on install, on browser startup, and whenever the study language
 * changes, and download ahead of time. Nine of the eleven languages have no
 * analyzer and this is a no-op for them.
 *
 * The download itself runs in the offscreen document, not here. A service
 * worker is torn down on idle and 41.6 MB does not reliably fit inside that;
 * the offscreen document is created with reason WORKERS and lives until it is
 * closed, which nothing does. See `ensureAnalyzer` in offscreen.js.
 *
 * The health check, by contrast, runs here: Cache Storage is per-origin and
 * every extension context sees the same one, so asking "do I already have
 * this?" costs a lookup and does not need to wake anything.
 */

// The last progress frame seen, so a popup opened halfway through a download
// has something to paint. Broadcasts only reach listeners that already exist —
// without this the popup would show nothing until the next 512 KB arrived.
let analyzerWarmState = null;

function analyzerStatus(language) {
  const frame = analyzerWarmState || { phase: "idle", done: true };
  // Only one download runs at a time, so the last frame can easily belong to a
  // language the caller is no longer studying — a switch away mid-download is
  // exactly the case. Reporting it would put the previous flag's name in the
  // banner.
  if (language && frame.language && frame.language !== language) {
    return { phase: "idle", done: true };
  }
  return frame;
}

async function setAnalyzerBadge(active, language) {
  try {
    if (active) {
      await chrome.action.setBadgeText({ text: "↓" });
      await chrome.action.setBadgeBackgroundColor({ color: "#2f7d63" });
      await chrome.action.setTitle({
        title: `Kazura — downloading ${language} language files (one-time setup)`,
      });
      return;
    }
    // Hand the badge back to whoever owns it normally: the paused-state
    // indicator. Re-reading the stored flag rather than assuming "on" keeps a
    // warm-up from clearing the "Ⅱ" of a paused extension.
    const stored = await chrome.storage.local.get(EXTENSION_ENABLED_KEY);
    await syncExtensionActionState(stored[EXTENSION_ENABLED_KEY]);
  } catch (_) {
    // A badge is decoration; never let it fail a download.
  }
}

/* Download this language's analyzer assets if they are not already stored.
 *
 * Resolves to a small status object rather than throwing: every caller here is
 * speculative (a startup, a language switch), and a failed warm-up must leave
 * the on-demand path in offscreen.js to try again rather than surface an error
 * the user did not ask for.
 */
async function warmAnalyzerAssets(language) {
  const base = ANALYZER_ASSET_URLS[language];
  if (!base) return { needed: false, ready: true };
  if (await analyzerAssetsReady(language, base)) {
    analyzerWarmState = { language, phase: "ready", done: true };
    return { needed: true, ready: true };
  }
  analyzerWarmState = { language, phase: "downloading", loaded: 0, total: 0, done: false };
  await setAnalyzerBadge(true, language);
  try {
    await callAnalyzer("ensure", { language, base });
    analyzerWarmState = { language, phase: "ready", done: true };
    // Only once something downloaded successfully, so a transient failure does
    // not evict a good cache on the way past.
    await pruneAnalyzerCache(ANALYZER_ASSET_URLS);
    return { needed: true, ready: true };
  } catch (e) {
    analyzerWarmState = {
      language, phase: "error", done: true, error: e?.message || String(e),
    };
    return { needed: true, ready: false, error: e?.message || String(e) };
  } finally {
    await setAnalyzerBadge(false, language);
  }
}

/* One install per dictionary at a time, whoever asked for it.
 *
 * Both the popup's Add button and the background warm below reach the store
 * through here, and they can now overlap: a warm started at browser launch is
 * still running when the user opens the popup and presses Add on the same row.
 * Two concurrent installs of one id would both unlink the OPFS file and both
 * importDb over it, and the SAH pool holds exclusive handles on those.
 *
 * Sharing the in-flight promise makes the second caller wait for the first
 * rather than race it, and both get the same answer.
 */
const dictionaryInstalls = new Map();

function installDictionaryOnce(payload) {
  const id = payload?.dictionaryId;
  const existing = dictionaryInstalls.get(id);
  if (existing) return existing;
  const pending = callDictionary("install", payload)
    .finally(() => dictionaryInstalls.delete(id));
  dictionaryInstalls.set(id, pending);
  return pending;
}

/* Dictionaries the extension installs on the user's behalf.
 *
 * Every recommended one — a non-null `recommended_rank` IS the decision to
 * ship it to every user of that language, and the rank itself only orders the
 * list. A dictionary nobody should get by default carries a null rank and is
 * installed only by whoever asks for it by id.
 */

// Which (user, language) pairs have already had that seeding done, so it
// happens ONCE and not on every browser start. Without this, removing a
// dictionary would be undone at the next launch: an uninstall is a hard row
// delete server-side, so "removed it" and "never had it" look identical from
// the catalog. This flag is the only thing that tells them apart.
const DICTIONARY_SEED_KEY = "kazura_dictionary_seeded";

async function dictionarySeeded(userId, language) {
  const out = await chrome.storage.local.get(DICTIONARY_SEED_KEY);
  return !!(out[DICTIONARY_SEED_KEY] || {})[`${userId}:${language}`];
}

async function markDictionarySeeded(userId, language) {
  const out = await chrome.storage.local.get(DICTIONARY_SEED_KEY);
  const seeded = out[DICTIONARY_SEED_KEY] || {};
  seeded[`${userId}:${language}`] = true;
  await chrome.storage.local.set({ [DICTIONARY_SEED_KEY]: seeded });
}

/* The user's dictionary priority, mirrored out of `user_dictionaries`.
 *
 * `ud.priority` is the server's, and it is what decides which dictionary the
 * word pop-up opens on. But a word click must not cost a round-trip — that is
 * the whole reason the bundles are in OPFS — so the order is mirrored here and
 * read locally, the same shape of trade as `kazura_word_states`.
 *
 * Keyed by language because priority is per (user, language): the server ranks
 * one language's dictionaries at a time and every read of the table filters on
 * `word_language` first. The store itself holds every language's bundles at
 * once, which makes this mirror the only thing standing between a lookup and
 * another language's dictionaries: a lemma is looked up as a bare string, so a
 * Chinese bundle answers 生 for a Japanese reader just as confidently as a
 * Japanese one would. `dictionaryPriorityOrder` therefore answers with the
 * studied language's list ALONE — an earlier revision let the other languages
 * trail behind it, which is exactly that bug — and every lookup carries the
 * language itself, which the worker enforces against each bundle's own
 * `meta.word_language` so its "everything installed" fallback stays inside the
 * language too.
 *
 * Written by the two places that learn the order — the background warm, which
 * reads it off the account, and the popup, which is where the user drags it.
 * A missing entry is not an error: the worker then answers in OPFS order, which
 * is arbitrary but complete — minus any bundle built for another language.
 */
const DICTIONARY_ORDER_KEY = "kazura_dictionary_order";

async function rememberDictionaryOrder(language, dictionaryIds) {
  if (!language || !Array.isArray(dictionaryIds)) return;
  const out = await chrome.storage.local.get(DICTIONARY_ORDER_KEY);
  const orders = out[DICTIONARY_ORDER_KEY] || {};
  orders[language] = dictionaryIds.map(Number).filter((id) => Number.isFinite(id));
  await chrome.storage.local.set({ [DICTIONARY_ORDER_KEY]: orders });
}

async function readDictionaryOrders() {
  const [out, user] = await Promise.all([
    chrome.storage.local.get(DICTIONARY_ORDER_KEY),
    getStoredUser(),
  ]);
  return { orders: out[DICTIONARY_ORDER_KEY] || {}, language: user?.lastLanguage || null };
}

/** The studied language's dictionaries, in priority order. */
async function dictionaryPriorityOrder() {
  try {
    const { orders, language } = await readDictionaryOrders();
    return language ? orders[language] || [] : [];
  } catch (_) {
    return [];
  }
}

/* The language whose dictionaries may answer a lookup — the account's, not the
 * caption track's, in line with every other per-language preference here.
 *
 * Sent with every lookup and enforced in the worker against each bundle's own
 * `meta.word_language`. The order above scopes what is ASKED for; this is what
 * holds when that mirror is empty or stale and the worker falls back to
 * everything OPFS holds, which is the second way another language's bundle
 * reaches a pop-up. Undefined when the account's language is unknown, which the
 * worker reads as "no filter" — the same degradation as an unknown order.
 */
async function dictionaryLanguage() {
  try {
    return (await readDictionaryOrders()).language || undefined;
  } catch (_) {
    return undefined;
  }
}

/* The dictionary's display name — the catalog's, then the user's own.
 *
 * Two strings per dictionary, and neither is read off the bundle:
 *
 * - `server` is `dictionaries.title`, the catalog text, learned from the
 *   listings the popup and the warm below already fetch. It is recorded when
 *   the dictionary is *picked up* and never on the click path, for the same
 *   reason the priority order above is mirrored: a word click must not cost a
 *   round-trip. Curating the name server-side is what makes fixing a title an
 *   UPDATE rather than a rebuild-and-reupload of a 75 MB bundle, so it wins
 *   over the bundle's own `meta.title` — which the worker still returns, and
 *   which stays the fallback for a dictionary picked up before this mirror
 *   existed.
 * - `custom` is the user's rename, typed over the name in the word pop-up.
 *   Deliberately local to this browser: it is a label on someone's own copy,
 *   there is no column for it, and `dictionaries` is a shared catalog nobody's
 *   nickname belongs in. Clearing it falls back to `server`.
 *
 * Keyed by dictionary id alone — ids are global, unlike priority, which is per
 * (user, language).
 */
const DICTIONARY_NAME_KEY = "kazura_dictionary_names";

async function readDictionaryNames() {
  try {
    const out = await chrome.storage.local.get(DICTIONARY_NAME_KEY);
    const names = out[DICTIONARY_NAME_KEY];
    return names && typeof names === "object" ? names : {};
  } catch (_) {
    // A missing mirror degrades to the bundle's title, never to a blank header.
    return {};
  }
}

/* Record catalog titles for dictionaries we have just been told about.
 *
 * `list` is any `[{ dictionaryId, title }]` — the account listing or the
 * catalog, both of which carry `title` already. A rename on the row survives:
 * only the `server` half is written here.
 */
async function rememberDictionaryNames(list) {
  if (!Array.isArray(list) || !list.length) return;
  const names = await readDictionaryNames();
  let changed = false;
  for (const dict of list) {
    const id = Number(dict?.dictionaryId);
    const title = typeof dict?.title === "string" ? dict.title.trim() : "";
    if (!Number.isFinite(id) || !title) continue;
    const row = names[id] || {};
    if (row.server === title) continue;
    names[id] = { ...row, server: title };
    changed = true;
  }
  if (changed) await chrome.storage.local.set({ [DICTIONARY_NAME_KEY]: names });
}

/* The user typed over the name in the word pop-up. Empty restores the
 * catalog's, which is what makes the rename undoable without a reinstall. */
async function renameDictionary(dictionaryId, name) {
  const id = Number(dictionaryId);
  if (!Number.isFinite(id)) throw new Error("Unknown dictionary");
  const names = await readDictionaryNames();
  const row = { ...(names[id] || {}) };
  const custom = typeof name === "string" ? name.trim().slice(0, 80) : "";
  if (custom) row.custom = custom;
  else delete row.custom;
  names[id] = row;
  await chrome.storage.local.set({ [DICTIONARY_NAME_KEY]: names });
  return { dictionaryId: id, title: custom || row.server || "", customName: custom };
}

/* Overlay those names onto whatever the worker returned.
 *
 * Works on both shapes the worker answers with — `lookup` results and `list`
 * rows — because both carry `dictionaryId` and `title`. `serverTitle` rides
 * along so a surface offering the rename can show what it would revert to.
 */
function applyDictionaryNames(rows, names) {
  return (rows || []).map((row) => {
    const stored = names[row.dictionaryId] || {};
    const serverTitle = stored.server || row.title || "";
    return {
      ...row,
      title: stored.custom || serverTitle,
      serverTitle,
      customName: stored.custom || "",
    };
  });
}

/* Every lookup goes through here so the priority order is applied once.
 *
 * Both entrances use it — the extension's own surfaces over `DICT_LOOKUP` and
 * kazura.io over `onMessageExternal` — because a website borrowing this
 * store should get the same dictionary leading its pop-up as the video surfaces
 * do. An explicit `dictionaryIds` in the payload wins — kazura.io sends its
 * own mirror, which is already scoped to the language it is studying.
 *
 * The language guard is not part of that hand-off, though: an explicit list from
 * a page running an older build names no language, and a bundle built for
 * another one must not answer either way. So the caller's `language` is honoured
 * when it sends one and this store's own view of the account is used when it
 * does not.
 */
async function lookupDictionary(payload) {
  const request = payload || {};
  const language = request.language || (await dictionaryLanguage());
  // Named here rather than in the worker: the worker reads the bundle, and the
  // name the pop-up shows comes from the catalog and the user's rename, neither
  // of which is in OPFS.
  const named = async (res) => ({
    ...res,
    results: applyDictionaryNames(res.results, await readDictionaryNames()),
  });
  if (request.dictionaryIds && request.dictionaryIds.length) {
    return named(await callDictionary("lookup", { ...request, language }));
  }
  const order = await dictionaryPriorityOrder();
  // The worker drops ids it does not hold and falls back to everything
  // installed when the list comes out empty, so an order that has gone stale
  // degrades to "unordered" rather than to "no results" — and `language` is
  // what keeps that fallback out of another language's bundles.
  const base = { ...request, language };
  return named(await callDictionary(
    "lookup",
    order.length ? { ...base, dictionaryIds: order } : base,
  ));
}

/* `list`, with the same names applied to its `dictionaries` rows, so the
 * settings panes and the pop-up header never disagree about what a dictionary
 * is called. */
async function listDictionaries(payload) {
  const res = await callDictionary("list", payload || {});
  return {
    ...res,
    dictionaries: applyDictionaryNames(res.dictionaries, await readDictionaryNames()),
  };
}

/* Install this language's dictionaries in the background.
 *
 * Two different jobs, and only the first one runs every time:
 *
 * 1. SYNC — anything on the account but missing from this device gets
 *    downloaded. Dictionaries sync as a *list*, not as data (the server holds
 *    no bytes), so a second machine has the row and still has to fetch the
 *    file. This is unambiguous and repeats safely: the account is the source
 *    of truth and OPFS is being reconciled against it.
 *
 * 2. SEED — on the FIRST run for a (user, language), every recommended
 *    dictionary for it is added to the account too, in rank order (the catalog
 *    is already sorted by rank, and attaching in that order is what makes the
 *    user's dictionary priority match it). This is the part that must not
 *    repeat, hence DICTIONARY_SEED_KEY above.
 *
 * Failures are swallowed. Every caller is speculative, the popup's Add button
 * is still there, and step 1 retries on its own next launch — once a row is on
 * the account, a failed download is just "not on this device" until the next
 * warm picks it up.
 */
async function warmRecommendedDictionaries(language) {
  if (!language) return { installed: [] };
  try {
    const user = await getStoredUser();
    if (!user?.id) return { installed: [] };

    const lang = encodeURIComponent(language);
    const localIds = new Set((await callDictionary("list", {})).installed || []);
    const mineRes = await apiFetch(`/api/users/${user.id}/dictionaries?language=${lang}`);
    if (!mineRes.ok) return { installed: [] };
    const mine = (await mineRes.json()).dictionaries || [];
    const onAccount = new Set(mine.map((d) => d.dictionaryId));

    // In priority order, since that is the order the popup lists them in.
    const queue = mine.filter((d) => !localIds.has(d.dictionaryId) && d.bundleUrl);

    // The listing came back ordered by `ud.priority`, so this IS the order —
    // mirrored now rather than after the downloads, since it decides which
    // dictionary the pop-up leads with and that answer is useful for the
    // bundles already on disk regardless of what the queue below does.
    const order = mine.map((d) => d.dictionaryId);

    // The one server-side read of the name, and it is free: this listing is
    // already on the wire. See the names mirror above for why the pop-up must
    // not fetch it on the click path.
    await rememberDictionaryNames(mine);

    if (!(await dictionarySeeded(user.id, language))) {
      const catalogRes = await apiFetch(`/api/dictionaries/catalog?language=${lang}`);
      if (catalogRes.ok) {
        const catalog = (await catalogRes.json()).dictionaries || [];
        // Titles for the recommended set too, so a dictionary seeded on this
        // run is already named by the time its first word click lands.
        await rememberDictionaryNames(catalog);
        const wanted = catalog.filter(
          (d) => d.recommendedRank != null
            && !onAccount.has(d.dictionaryId)
            && d.bundleUrl
        );
        for (const dict of wanted) {
          // Attach first, so the user's other devices see it even if the
          // download below fails or this worker is torn down mid-way.
          const res = await apiFetch(
            `/api/users/${user.id}/dictionaries/${dict.dictionaryId}/install`,
            { method: "POST" }
          );
          if (res.ok) {
            // install_dictionary appends at MAX + 1, so a seeded dictionary
            // lands at the end of the order in exactly the sequence it is
            // attached in — which is rank order, because the catalog is.
            order.push(dict.dictionaryId);
            if (!localIds.has(dict.dictionaryId)) queue.push(dict);
          }
        }
        // Marked once the rows are attached, not once the bytes have landed:
        // attaching is the part that must happen exactly once, and the sync
        // pass above is what finishes an interrupted download later.
        await markDictionarySeeded(user.id, language);
      }
    }

    await rememberDictionaryOrder(language, order);

    // One at a time. These are tens of megabytes each and the SAH pool takes
    // exclusive handles, so there is nothing to win by overlapping them.
    const installed = [];
    for (const dict of queue) {
      try {
        await installDictionaryOnce({
          dictionaryId: dict.dictionaryId,
          url: dict.bundleUrl,
          schemaVersion: dict.bundleSchemaVersion,
        });
        installed.push(dict.dictionaryId);
      } catch (e) {
        console.warn("Kazura: could not install dictionary", dict.title, e);
      }
    }
    return { installed };
  } catch (_) {
    // Includes AuthExpiredError — signed out mid-warm is not an error worth
    // surfacing from speculative work.
    return { installed: [] };
  }
}

/* Build the lemma table in the store, ahead of the first track.
 *
 * The store answers a prime in tens of milliseconds — but only once the table
 * is built, and building the Spanish one takes about fourteen seconds. Without
 * this the cost does not disappear, it just moves: the first video of a browser
 * session pays it instead of every video.
 *
 * A prime with no probes in it, so it builds and returns nothing. Idempotent
 * and shared inside the store, so a track opened mid-warm joins this build
 * rather than starting a second.
 */
async function warmLemmaStore(language) {
  if (!language) return;
  await callLemmaStore("prime", { language });
}

/* Everything this language needs on disk, in priority order.
 *
 * The analyzer comes first and is awaited: without it a Japanese or Korean
 * subtitle cannot be cut into words at all, so it is what the user actually
 * needs to read the next line. The lemma table is the same argument one step
 * down — for Mandarin it chooses the boundaries too, and for the eight
 * whitespace languages it is the difference between `hablamos` matching a known
 * `hablar` and painting as unknown. Dictionaries only enrich a word pop-up that
 * already works from the contextual gloss, so they queue behind — deliberately
 * sequential rather than parallel, to keep two large downloads off the same
 * connection.
 */
async function warmLanguageAssets(language) {
  if (!language) return;
  try {
    await warmAnalyzerAssets(language);
  } catch (_) {
    // Never let a failed analyzer warm cancel what is behind it.
  }
  try {
    await warmLemmaStore(language);
  } catch (_) {
    // Nor a failed table build. A track primes on its own and would rebuild.
  }
  await warmRecommendedDictionaries(language);
}

/* Warm the language the account is actually studying.
 *
 * `lastLanguage` on the stored user is the same value the popup's flag shows
 * and the video surfaces parse in. Signed out there is nothing to warm — and
 * nothing to warm it FOR, since no track will be painted either.
 */
async function warmStoredLanguageAnalyzer() {
  try {
    const user = await getStoredUser();
    if (user?.lastLanguage) await warmLanguageAssets(user.lastLanguage);
  } catch (_) {
    // Startup work: never let it break the worker's install.
  }
}

// Both events, deliberately. onInstalled covers a fresh install and an update
// (where a changed asset URL means a re-download); onStartup covers every
// browser launch after that, where the answer is normally "already stored" and
// costs one cache lookup.
chrome.runtime.onInstalled.addListener(() => { warmStoredLanguageAnalyzer(); });
chrome.runtime.onStartup.addListener(() => { warmStoredLanguageAnalyzer(); });

async function callOffscreenMedia(op, payload) {
  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({
    target: MEDIA_TARGET,
    op,
    payload,
  });
  if (!res) throw new Error("Media recorder did not respond");
  if (!res.ok) throw new Error(res.error || "Media recorder failed");
  return res;
}

// Messages from kazura.io itself (see externally_connectable in the
// manifest). This exists so a user who installed a dictionary here does not have
// to download it a second time for the website: OPFS cannot be shared across
// origins, but the website can ask us to read ours.
//
// The allowlist is explicit rather than a passthrough. Mining operations require
// an unguessable, expiring draft ID created by the extension; arbitrary Anki,
// auth, storage, and install operations stay unreachable from website code.
const EXTERNAL_OPS = {
  DICT_LOOKUP: (payload) => lookupDictionary(payload),
  DICT_LIST: (payload) => listDictionaries(payload),
  // The website's own word popover offers the same rename, and when this store
  // is the one answering its lookups the rename has to land here or the two
  // surfaces would show different names for the same dictionary.
  DICT_RENAME: (payload) => renameDictionary(payload?.dictionaryId, payload?.name),
};

chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  const op = EXTERNAL_OPS[msg?.type];
  if (op) {
    op(msg.payload || {})
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }
  if (msg?.type === "MINING_DRAFT_GET") {
    getMiningDraft(msg.payload?.draftId)
      .then((draft) => sendResponse({ ok: true, draft: publicMiningDraft(draft) }))
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }
  if (msg?.type === "MINING_DRAFT_COMMIT") {
    getMiningDraft(msg.payload?.draftId)
      .then(async (draft) => {
        const result = await deliverMiningDraft(draft, msg.payload?.finalized || {});
        await removeMiningDraft(draft.draftId).catch(() => {});
        sendResponse(result);
      })
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }
  if (msg?.type === "MINING_DRAFT_DISCARD") {
    removeMiningDraft(msg.payload?.draftId)
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }
  sendResponse({ ok: false, error: "Unsupported external message" });
  return false;
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Addressed to the offscreen document, not us — its own listener answers.
  if (msg?.target) return false;
  // Answered by audio-capture-background.js's listener.
  if (typeof msg?.type === "string" && msg.type.startsWith("AUDIO_CAPTURE_")) return false;
  (async () => {
    try {
      switch (msg?.type) {
        case "DICT_INSTALL": {
          const result = await installDictionaryOnce(msg.payload);
          sendResponse({ ok: true, ...result });
          break;
        }
        case "DICT_REMOVE": {
          const result = await callDictionary("remove", msg.payload);
          sendResponse({ ok: true, ...result });
          break;
        }
        case "DICT_LIST": {
          const result = await listDictionaries(msg.payload);
          sendResponse({ ok: true, ...result });
          break;
        }
        case "DICT_LOOKUP": {
          const result = await lookupDictionary(msg.payload);
          sendResponse({ ok: true, ...result });
          break;
        }
        case "DICT_SET_ORDER": {
          // The popup has just persisted a drag to the server; mirror it here
          // so the next word click leads with the dictionary the user moved to
          // the top, without waiting for the next warm.
          await rememberDictionaryOrder(msg.payload?.language, msg.payload?.dictionaryIds);
          sendResponse({ ok: true });
          break;
        }
        case "DICT_SET_NAMES": {
          // Settings is open, so the catalog and the account listing have just
          // been fetched with their titles on them. Recording them here is the
          // other half of the warm's pickup — same trade as DICT_SET_ORDER.
          await rememberDictionaryNames(msg.payload?.dictionaries);
          sendResponse({ ok: true });
          break;
        }
        case "DICT_RENAME": {
          const result = await renameDictionary(msg.payload?.dictionaryId, msg.payload?.name);
          sendResponse({ ok: true, ...result });
          break;
        }
        case "AUTH_GET_TOKEN": {
          // For the two extension contexts that call the API directly rather
          // than through this worker: the popup's api() helper, and the local
          // player's Anki export, which posts a multi-megabyte .apkg and would
          // be far worse off routed back through this message channel.
          sendResponse({ ok: true, token: await getAuthToken() });
          break;
        }
        case "AUTH_SIGN_IN_LOCAL": {
          const user = await signInWithPassword(msg.payload || {});
          // The language the flag shows comes straight from this response
          // (users.last_language); pre-pull its analyzer assets and its
          // recommended dictionaries now instead of waiting for the next
          // browser start to notice via warmStoredLanguageAnalyzer().
          if (user?.lastLanguage) warmLanguageAssets(user.lastLanguage).catch(() => {});
          sendResponse({ ok: true, user });
          break;
        }
        case "AUTH_REGISTER_LOCAL": {
          const user = await registerLocalUser(msg.payload || {});
          sendResponse({ ok: true, user });
          break;
        }
        case "GET_API_BASE": {
          // The player page is a classic script and can't import config.js.
          // It needs the base URL so it can POST a mining export straight to
          // the backend — routing a multi-megabyte .apkg (screenshots + audio
          // clips) back through this message channel would be far worse.
          sendResponse({ ok: true, apiBase: KAZURA_API_BASE });
          break;
        }
        case "OPEN_WORD_PAGE": {
          const result = await openWordPage(msg.payload || {});
          sendResponse({ ok: true, ...result });
          break;
        }
        case "CREATE_MINING_DRAFT": {
          const result = await createMiningDraft(msg.payload || {}, sender);
          sendResponse({ ok: true, ...result });
          break;
        }
        case "ANKI_INVOKE": {
          const result = await invokeAnki(msg.payload || {});
          sendResponse({ ok: true, result });
          break;
        }
        case "START_TAB_AUDIO_CAPTURE": {
          const tabId = sender.tab?.id;
          if (tabId == null) throw new Error("Mining capture requires a browser tab");
          let streamId;
          try {
            streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
          } catch (error) {
            // Reported, not advertised: mining tries this rung before it knows
            // whether the downloaded track can stand in, and only the caller
            // knows whether the refusal actually cost anything.
            error.kind = "capture-permission";
            throw error;
          }
          const result = await callOffscreenMedia("start", { streamId });
          sendResponse({ ok: true, ...result });
          break;
        }
        case "ENABLE_NETFLIX_AUDIO_CAPTURE": {
          const tabId = sender.tab?.id;
          if (tabId == null) throw new Error("Netflix mining capture requires a browser tab");
          // Migaku's ensureThisTabIsRecording: a tab whose stream is already
          // held is not asked for again.
          const recording = await callOffscreenMedia("netflix-status", {});
          if (recording?.tabId === tabId) {
            sendResponse({ ok: true, ready: true });
            break;
          }
          let streamId;
          try {
            streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
          } catch (error) {
            error.kind = "capture-permission";
            throw error;
          }
          const result = await callOffscreenMedia("netflix-enable", { tabId, streamId });
          sendResponse({ ok: true, ...result });
          break;
        }
        case "START_NETFLIX_AUDIO_RECORDING": {
          const result = await callOffscreenMedia("netflix-start", {});
          sendResponse({ ok: true, ...result });
          break;
        }
        case "STOP_NETFLIX_AUDIO_CAPTURE": {
          const result = await callOffscreenMedia("netflix-stop", {});
          sendResponse({ ok: true, ...result });
          break;
        }
        case "STOP_NETFLIX_AUDIO_RECORDING": {
          await callOffscreenMedia("netflix-stop-recording", {}).catch(() => {});
          sendResponse({ ok: true });
          break;
        }
        case "CANCEL_NETFLIX_AUDIO_CAPTURE": {
          await callOffscreenMedia("netflix-cancel", {}).catch(() => {});
          sendResponse({ ok: true });
          break;
        }
        case "REQUEST_CAPTURE_PERMISSION": {
          const tabId = sender.tab?.id;
          if (tabId == null) throw new Error("Capture permission belongs to a browser tab");
          await showCapturePermissionReminder(tabId);
          sendResponse({ ok: true });
          break;
        }
        case "ACK_CAPTURE_PERMISSION_REMINDER": {
          const result = await acknowledgeCapturePermissionReminder();
          sendResponse({ ok: true, ...result });
          break;
        }
        case "STOP_TAB_AUDIO_CAPTURE": {
          const result = await callOffscreenMedia("stop", {});
          sendResponse({ ok: true, ...result });
          break;
        }
        case "CANCEL_TAB_AUDIO_CAPTURE": {
          await callOffscreenMedia("cancel", {}).catch(() => {});
          sendResponse({ ok: true });
          break;
        }
        case "CAPTURE_TAB_SCREEN": {
          if (sender.tab?.windowId == null) throw new Error("Mining screenshot requires a browser tab");
          // The Working Addon's Netflix recorder captures PNG. Other sites keep
          // Kazura's existing JPEG path unchanged.
          const format = msg.payload?.format === "png" ? "png" : "jpeg";
          const options = format === "png"
            ? { format }
            : { format, quality: 88 };
          const dataUrl = await chrome.tabs.captureVisibleTab(sender.tab.windowId, options);
          sendResponse({ ok: true, dataUrl });
          break;
        }
        case "AUTH_GET_USER": {
          const user = await getStoredUser();
          sendResponse({ ok: true, user });
          break;
        }
        case "AUTH_SIGN_OUT": {
          await signOut();
          sendResponse({ ok: true });
          break;
        }
        case "GET_USER_PREFS": {
          const prefs = await getUserPrefs(msg.payload || {});
          sendResponse({ ok: true, prefs });
          break;
        }
        case "SET_USER_PREFS": {
          const prefs = await setUserPrefs(msg.payload || {});
          sendResponse({ ok: true, prefs });
          break;
        }
        case "REPORT_WATCH_TIME": {
          const result = await recordWatchTime(msg.payload || {});
          sendResponse({ ok: true, ...result });
          break;
        }
        case "UPDATE_USER_LANGUAGE": {
          const user = await updateUserLanguage(msg.payload || {});
          sendResponse({ ok: true, user });
          // Not awaited: switching to Korean should repaint the popup now, not
          // after 41.6 MB has arrived. The popup subscribes to ANALYZER_PROGRESS
          // and draws the bar as it goes, and to DICT_PROGRESS for the
          // dictionaries that follow.
          warmLanguageAssets(msg.payload?.language).catch(() => {});
          break;
        }
        case "UPDATE_USER_NATIVE_LANGUAGE": {
          const user = await updateUserNativeLanguage(msg.payload || {});
          sendResponse({ ok: true, user });
          break;
        }
        case "PARSE_SENTENCE": {
          const result = await parseSentence(msg.payload);
          sendResponse({ ok: true, result });
          break;
        }
        case "TOGGLE_WORD": {
          const data = await toggleWord(msg.payload);
          sendResponse({ ok: true, ...data });
          break;
        }
        case "GET_WORD_FREQUENCIES": {
          const frequencies = await getWordFrequencies(msg.payload || {});
          sendResponse({ ok: true, frequencies });
          break;
        }
        case "GET_WORD_STATES": {
          const states = await getWordStates(msg.payload || {});
          sendResponse({ ok: true, states });
          break;
        }
        case "FETCH_SENTENCE_TTS": {
          const dataUrl = await fetchSentenceTts(msg.payload);
          sendResponse({ ok: true, dataUrl });
          break;
        }
        case "FETCH_BILIBILI_CAPTIONS": {
          const body = await fetchBilibiliCaptions(msg.payload?.url);
          sendResponse({ ok: true, body });
          break;
        }
        case "FETCH_WORD_AUDIO": {
          const dataUrl = await fetchWordAudio(msg.payload);
          sendResponse({ ok: true, dataUrl });
          break;
        }
        case "FETCH_WORD_PRONUNCIATIONS": {
          const data = await fetchWordPronunciations(msg.payload);
          sendResponse({ ok: true, ...data });
          break;
        }
        case "FETCH_PRONUNCIATION_AUDIO": {
          const dataUrl = await fetchPronunciationAudio(msg.payload);
          sendResponse({ ok: true, dataUrl });
          break;
        }
        case "FETCH_WORD_TTS": {
          const dataUrl = await fetchWordTts(msg.payload);
          sendResponse({ ok: true, dataUrl });
          break;
        }
        case "FETCH_TRANSLATION_TTS": {
          const dataUrl = await fetchTranslationTts(msg.payload);
          sendResponse({ ok: true, dataUrl });
          break;
        }
        case "SAVE_SENTENCE": {
          const data = await saveUserSentence(msg.payload);
          sendResponse({ ok: true, ...data });
          break;
        }
        case "TRANSCRIBE_VIDEO": {
          const result = await transcribeVideo(msg.payload);
          sendResponse({ ok: true, ...result });
          break;
        }
        case "TRANSLATE_SUBTITLES": {
          const result = await translateSubtitles(msg.payload || {});
          sendResponse({ ok: true, ...result });
          break;
        }
        case "QUICK_TRANSLATE": {
          const result = await quickTranslate(msg.payload || {});
          sendResponse({ ok: true, ...result });
          break;
        }
        case "GET_LEMMA_TABLE_URL": {
          sendResponse({ ok: true, ...lemmaTableUrl(msg.payload || {}) });
          break;
        }
        // A surface asking the store for the slice of the table its track
        // touches. See callLemmaStore.
        case "LEMMA_PRIME": {
          const { hasTable, entries } = await callLemmaStore("prime", msg.payload || {});
          sendResponse({ ok: true, hasTable, entries });
          break;
        }
        // Broadcast from the offscreen document, not a request. Kept here so
        // the last frame survives for a popup that opens mid-download, and so
        // it lands on a real case rather than falling through to "Unknown
        // message type".
        case "ANALYZER_PROGRESS": {
          const { type, ...frame } = msg;
          analyzerWarmState = frame;
          sendResponse({ ok: true });
          break;
        }
        // The cheap half of GET_ANALYZER_STATUS, for the streaming card's poll:
        // the last frame only, with no cache lookup behind it. A content script
        // cannot receive the offscreen document's broadcast, so it asks — once
        // a second, and only while a download is actually running.
        case "GET_ANALYZER_PROGRESS": {
          sendResponse({ ok: true, progress: analyzerStatus() });
          break;
        }
        case "GET_ANALYZER_STATUS": {
          const language = msg.payload?.language;
          const base = ANALYZER_ASSET_URLS[language];
          sendResponse({
            ok: true,
            // "This language needs an analyzer at all" — false for nine of the
            // eleven, and the callers use it to stay silent rather than to
            // report a download of nothing.
            needed: !!base,
            ready: base ? await analyzerAssetsReady(language, base) : true,
            progress: analyzerStatus(language),
          });
          break;
        }
        case "WARM_ANALYZER": {
          const result = await warmAnalyzerAssets(msg.payload?.language);
          sendResponse({ ok: true, ...result });
          break;
        }
        case "LOAD_ANALYZER": {
          const language = msg.payload?.language;
          const base = ANALYZER_ASSET_URLS[language];
          // A language with no analyzer is the expected state for nine of the
          // eleven, not an error: the caller falls back to Intl.Segmenter.
          if (!base) {
            sendResponse({ ok: true, available: false });
            break;
          }
          await callAnalyzer("load", { language, base });
          sendResponse({ ok: true, available: true });
          break;
        }
        case "ANALYZE_TRACK": {
          const { language, lines } = msg.payload || {};
          if (!ANALYZER_ASSET_URLS[language] || !Array.isArray(lines)) {
            sendResponse({ ok: true, results: null });
            break;
          }
          const { results } = await callAnalyzer("analyze", { language, lines });
          sendResponse({ ok: true, results });
          break;
        }
        case "GLOSS_CUE": {
          const result = await glossCue(msg.payload || {});
          sendResponse({ ok: true, result });
          break;
        }
        case "CHECK_SUBTITLE_TRANSLATION_CACHE": {
          const exists = await subtitleTranslationCacheExists(msg.payload || {});
          sendResponse({ ok: true, exists });
          break;
        }
        default:
          sendResponse({ ok: false, error: "Unknown message type" });
      }
    } catch (e) {
      sendResponse({ ok: false, error: e?.message || String(e), kind: e?.kind || null });
    }
  })();
  // Keep channel open for async sendResponse.
  return true;
});
