// Kazura video card mining (local player and supported streaming sites).
// ---------------------------------------------------------------------------
// Turns "this word, in this line, at this moment in the video" into a card:
//   * a screenshot of the current frame,
//   * the audio for that subtitle cue, clipped out of the local video file,
//   * the word + sentence data that PARSE_SENTENCE already returned (piece 4).
//
// Delivery is handled after capture: AnkiConnect first, Kazura's saved-card
// storage second, and the local IndexedDB-backed queue if both are unavailable.
// It also happens *behind* the surface that asked for it — the editor closes on
// the press and the send reports through a toast, see the background delivery
// section at the bottom of this file.
//
// Loaded as a plain script before player.js, so these are shared globals.
"use strict";

// ---------- capture tuning ----------
// Cards get viewed on phones; a full 1080p still would bloat the collection for
// no benefit.
const MINE_IMAGE_MAX_W = 640;
const MINE_IMAGE_QUALITY = 0.82;
// Subtitle timings routinely clip the first/last syllable, so pad both ends.
// These are the fallbacks; the live values are the account's
// `miningPadStart` / `miningPadEnd` preferences, read through mineAudioPads().
const MINE_AUDIO_PAD_START = 0.3;
const MINE_AUDIO_PAD_END = 0.3;
// A cue with broken timings must not produce a minutes-long clip.
const MINE_AUDIO_MAX = 20;
// Extra audio cut on each side of the standard window when the clip is headed
// for the card editor, so the trim handles have somewhere to go when a cue's
// timings cut a syllable off. Quick mines never get it: they deliver the clip
// as-is, so slack would just be slack on the card. See mineAudioWindow.
//
// This is only free on the ffmpeg path, which seeks in the compressed file and
// pays nothing for a wider window. The real-time recorders pay for every extra
// second, so they take the standard window and the editor opens at full width.
const MINE_AUDIO_EDIT_HEADROOM = 0.5;

// Record where the standard cue window sits inside a clip that was cut with
// editor headroom, so openMiningCardEditor can open its handles there. Left
// unset for clips with no headroom, which is what tells the editor to open at
// full width.
function applyMinedAudioTrim(card, trim) {
  if (!trim) return;
  card.trimStart = trim.start;
  card.trimEnd = trim.end;
}

// How much to cut either side of a cue, from the account's preferences. Set
// from the extension popup's "SRS - Vocabulary Mining" settings and mirrored
// into chrome.storage.local by background.js, so this is a local read rather
// than a round trip — see minedWordPrefs, which is the same mirror.
async function mineAudioPads() {
  const prefs = await minedWordPrefs();
  return {
    start: Number.isFinite(prefs.miningPadStart) ? prefs.miningPadStart : MINE_AUDIO_PAD_START,
    end: Number.isFinite(prefs.miningPadEnd) ? prefs.miningPadEnd : MINE_AUDIO_PAD_END,
  };
}

// The audio window for a cue, and where the standard window sits inside it.
// `trim` is null unless headroom was added — openMiningCardEditor seeds its
// handles from it, and a null means "open at full width", which is what a
// recorded clip wants.
async function mineAudioWindow(cue, forEditor) {
  const pads = await mineAudioPads();
  const from = Math.max(0, cue.start - pads.start);
  const to = Math.min(cue.end + pads.end, from + MINE_AUDIO_MAX);
  if (!forEditor) return { clipStart: from, clipEnd: to, trim: null };
  // Clamped at 0, so a cue near the start of the video simply gets less slack
  // on that edge rather than a negative offset.
  const clipStart = Math.max(0, from - MINE_AUDIO_EDIT_HEADROOM);
  const leading = from - clipStart;
  return {
    clipStart,
    clipEnd: to + MINE_AUDIO_EDIT_HEADROOM,
    trim: { start: leading, end: leading + (to - from) },
  };
}

// ---------- storage ----------
// Card metadata is small and lives in chrome.storage.local. Media does NOT:
// that area has a few-MB quota, and screenshots plus clips would exhaust it
// within a couple of dozen cards. Blobs go to IndexedDB instead.
const MINE_QUEUE_KEY = "kazura_mine_queue";
const MINE_DB_NAME = "kazura_player";
const MINE_DB_VERSION = 1;
const MINE_MEDIA_STORE = "mined_media";

function openMineDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(MINE_DB_NAME, MINE_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(MINE_MEDIA_STORE)) db.createObjectStore(MINE_MEDIA_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
  });
}

function mediaTx(mode, run) {
  return openMineDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(MINE_MEDIA_STORE, mode);
    const store = tx.objectStore(MINE_MEDIA_STORE);
    let result;
    try { result = run(store); } catch (e) { reject(e); return; }
    // `run` hands back an IDBRequest for get/put; unwrap it once the
    // transaction has actually committed. A miss must resolve to undefined,
    // not to the request object.
    tx.oncomplete = () => { db.close(); resolve(result instanceof IDBRequest ? result.result : result); };
    tx.onerror = () => { db.close(); reject(tx.error || new Error("IndexedDB transaction failed")); };
    tx.onabort = () => { db.close(); reject(tx.error || new Error("IndexedDB transaction aborted")); };
  }));
}

function mediaPut(key, blob) { return mediaTx("readwrite", (s) => s.put(blob, key)); }
function mediaGet(key) { return mediaTx("readonly", (s) => s.get(key)); }
function mediaDelete(keys) {
  const list = [].concat(keys).filter(Boolean);
  // Cards with no media at all are normal (capture can fail), so don't open a
  // database connection just to delete nothing.
  if (!list.length) return Promise.resolve();
  return mediaTx("readwrite", (s) => { for (const k of list) s.delete(k); });
}

function discardMinedCardMedia(card) {
  return mediaDelete([card?.imageKey, card?.audioKey, card?.wordAudioKey]);
}

async function readMineQueue() {
  try {
    const got = (await chrome.storage.local.get(MINE_QUEUE_KEY))[MINE_QUEUE_KEY];
    return Array.isArray(got) ? got : [];
  } catch (_) { return []; }
}

async function writeMineQueue(list) {
  try { await chrome.storage.local.set({ [MINE_QUEUE_KEY]: list }); } catch (_) {}
}

async function appendMineQueue(card) {
  const list = await readMineQueue();
  const existing = list.findIndex((item) => item.id === card.id);
  if (existing >= 0) list[existing] = card;
  else list.push(card);
  await writeMineQueue(list);
  return list.length;
}

async function updateMineQueueItem(id, patch) {
  const list = await readMineQueue();
  const i = list.findIndex((c) => c.id === id);
  if (i === -1) return null;
  list[i] = { ...list[i], ...patch };
  await writeMineQueue(list);
  return list[i];
}

// Drops the card AND its media, so removing a card actually reclaims the space.
async function removeMineQueueItems(ids) {
  const drop = new Set([].concat(ids));
  const list = await readMineQueue();
  const keys = [];
  for (const c of list) {
    if (!drop.has(c.id)) continue;
    keys.push(c.imageKey, c.audioKey, c.wordAudioKey);
  }
  await writeMineQueue(list.filter((c) => !drop.has(c.id)));
  await mediaDelete(keys.filter(Boolean)).catch(() => {});
}

// ---------- media capture ----------

// Screenshot of whatever frame is on screen right now. Blob URLs made from a
// local File are same-origin to this page, so the canvas is not tainted and
// toBlob works.
function captureVideoFrame(video) {
  return new Promise((resolve, reject) => {
    const w = video?.videoWidth || 0, h = video?.videoHeight || 0;
    if (!w || !h) { reject(new Error("No video frame to capture")); return; }
    const scale = Math.min(1, MINE_IMAGE_MAX_W / w);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("Frame encoding failed"))),
      "image/jpeg",
      MINE_IMAGE_QUALITY
    );
  });
}

// Capture format. WAV, not WebM/Opus: MediaRecorder can only produce the
// latter and AnkiMobile won't play it. WAV needs no encoder library — a header
// plus the samples — and every Anki client plays it.
//
// Speech doesn't need CD quality, and the clip is embedded in a card that syncs
// to a phone, so: mono at 24 kHz, 16-bit. ~48 KB/second, i.e. a 3-second line
// costs ~145 KB. (Swapping in an MP3 encoder later only changes encodePcm* —
// the capture path below stays exactly as it is.)
const MINE_AUDIO_SAMPLE_RATE = 24000;

// Concatenate the captured render quanta into one contiguous buffer.
function joinPcmChunks(chunks, total) {
  const out = new Float32Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

// Float32 [-1,1] -> 16-bit PCM WAV. Clamped, because a sample can overshoot
// slightly and would otherwise wrap into loud noise.
function encodePcmToWav(samples, sampleRate) {
  const channels = 1;
  const bytesPerSample = 2;
  const dataBytes = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset, text) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);   // size of everything after this field
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);              // fmt chunk length
  view.setUint16(20, 1, true);               // PCM, uncompressed
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * bytesPerSample, true); // byte rate
  view.setUint16(32, channels * bytesPerSample, true);              // block align
  view.setUint16(34, 8 * bytesPerSample, true);                     // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    // Asymmetric on purpose: int16 runs -32768..32767.
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

function mediaEvent(node, name, timeoutMs) {
  return new Promise((resolve, reject) => {
    const onOk = () => { cleanup(); resolve(); };
    const onErr = () => { cleanup(); reject(new Error(`Media ${name} failed`)); };
    const timer = setTimeout(() => { cleanup(); reject(new Error(`Timed out waiting for ${name}`)); }, timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      node.removeEventListener(name, onOk);
      node.removeEventListener("error", onErr);
    }
    node.addEventListener(name, onOk, { once: true });
    node.addEventListener("error", onErr, { once: true });
  });
}

// Resolve once playback reaches `target`, with a wall-clock backstop so a
// stalled decode can't wedge the capture.
function waitUntilTime(video, target, timeoutMs, onTick) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeEventListener("timeupdate", tick);
      video.removeEventListener("ended", finish);
      resolve();
    };
    const tick = () => {
      if (onTick) onTick(video.currentTime);
      if (video.currentTime >= target) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    video.addEventListener("timeupdate", tick);
    video.addEventListener("ended", finish);
    tick();
  });
}

// Clip the cue's audio out of the video file.
//
// There is no way to do this faster than real time in a browser: decoding the
// whole file's audio up front would need gigabytes for a feature film, and
// playback is what feeds the graph, so playing faster just yields chipmunk
// audio. So we spin up a SECOND, off-screen video element on the same file,
// seek it to the cue, and let it play through. A 3-second line costs ~3s.
//
// The element's audio is routed ONLY into the capture node — never to
// AudioContext.destination — so mining doesn't play the clip out loud on top of
// whatever the viewer is already hearing.
//
// Samples are taken straight off the graph via an AudioWorklet and written to
// WAV (see encodePcmToWav) rather than handed to MediaRecorder, whose only
// output format is Opus-in-WebM — which AnkiMobile can't play.
// `source` is either the video File or an existing object URL. The URL form is
// what the local player passes once it has remuxed for an alternate audio track:
// a media element playing the original file gets the container's DEFAULT audio
// track, so recording from it would mine the English dub for someone watching in
// Japanese. The remuxed blob holds only the chosen track, so it records correctly.
async function captureCueAudio(source, start, end, onProgress) {
  const pads = await mineAudioPads();
  const from = Math.max(0, start - pads.start);
  const to = Math.min(end + pads.end, from + MINE_AUDIO_MAX);
  const span = Math.max(0.2, to - from);

  // Only revoke a URL we created; the player owns the lifetime of its remux URL.
  const ownedUrl = typeof source === "string" ? null : URL.createObjectURL(source);
  const url = ownedUrl || source;
  const v = document.createElement("video");
  v.preload = "auto";
  v.src = url;

  let ac = null;
  let tap = null;
  try {
    await mediaEvent(v, "loadedmetadata", 20000);
    v.currentTime = from;
    await mediaEvent(v, "seeked", 20000);

    // The context resamples the source to this rate for us, so the samples
    // arrive already at the rate we want to write.
    ac = new AudioContext({ sampleRate: MINE_AUDIO_SAMPLE_RATE });
    await ac.audioWorklet.addModule(chrome.runtime.getURL("pcm-worklet.js"));

    const src = ac.createMediaElementSource(v);
    tap = new AudioWorkletNode(ac, "kazura-pcm-tap", {
      numberOfInputs: 1,
      // One output, which the processor never writes to. Web Audio pulls the
      // graph backwards from the destination, so a node with no route there
      // isn't reliably processed at all — process() never fires and we capture
      // nothing. The output is therefore connected below purely to keep this
      // node in the pull graph; it carries silence.
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: "explicit",
      channelInterpretation: "speakers", // downmix stereo to mono for us
    });

    const chunks = [];
    let total = 0;
    tap.port.onmessage = (e) => {
      const frame = e.data;
      if (frame && frame.length) { chunks.push(frame); total += frame.length; }
    };

    // src -> tap -> destination. The media element's audio reaches the speakers
    // ONLY through the tap, which emits silence, so mining stays inaudible
    // while still being scheduled.
    src.connect(tap);
    tap.connect(ac.destination);

    if (ac.state === "suspended") await ac.resume();

    await v.play();
    await waitUntilTime(v, to, span * 1000 + 8000, (t) => {
      if (onProgress) onProgress(Math.min(1, Math.max(0, (t - from) / span)));
    });
    try { v.pause(); } catch (_) {}
    // Let the last render quantum land before tearing the graph down.
    await new Promise((r) => setTimeout(r, 60));
    tap.port.postMessage("stop");

    if (!total) throw new Error("No audio was captured — the file may have no audio track");
    return encodePcmToWav(joinPcmChunks(chunks, total), ac.sampleRate);
  } finally {
    try { v.pause(); } catch (_) {}
    if (tap) { try { tap.port.onmessage = null; tap.disconnect(); } catch (_) {} }
    v.removeAttribute("src");
    try { v.load(); } catch (_) {}
    if (ownedUrl) URL.revokeObjectURL(ownedUrl);
    if (ac) ac.close().catch(() => {});
  }
}

// ---------- card assembly ----------

function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Bold the mined word inside the sentence. Matches the convention the website's
// saved-sentences export already uses on the Anki card (<b> around the target).
function highlightTargetWord(text, parsed, i, wordOverride) {
  // A manual selection bolds the span the user dragged, not the token it
  // landed on — the card should show the word it is about. See
  // extension/word-selection.js.
  const start = wordOverride?.startChar != null ? wordOverride.startChar : parsed?.surface_form_start_char?.[i];
  const end = wordOverride?.endChar != null ? wordOverride.endChar : parsed?.surface_form_end_char?.[i];
  if (start == null || end == null) return escapeHtml(text);
  return escapeHtml(text.slice(0, start))
    + "<b>" + escapeHtml(text.slice(start, end)) + "</b>"
    + escapeHtml(text.slice(end));
}

function mineId() {
  return `mine_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// A filename Anki's media folder is happy with, unique per card.
function mineMediaName(id, kind, ext) {
  return `kazura_${kind}_${id}.${ext}`;
}

const WORD_TTS_VOICE_BY_LANGUAGE = {
  Japanese: "Kore",
  English: "Kore",
  German: "Kore",
  Spanish: "Kore",
  Mandarin: "Kore",
  French: "Kore",
  Russian: "Kore",
  Korean: "Kore",
  Italian: "Kore",
  Portuguese: "Kore",
  Hindi: "Kore",
};

function wordTtsSourceLabel(language) {
  const voice = WORD_TTS_VOICE_BY_LANGUAGE[language] || "Generated voice";
  return `${voice} TTS`;
}

function extForMime(mime, fallback) {
  const m = (mime || "").toLowerCase();
  if (m.includes("wav")) return "wav";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  if (m.includes("ogg")) return "ogg";
  if (m.includes("webm")) return "webm";
  return fallback;
}

function dataUrlToBlob(dataUrl) {
  const [head, b64] = String(dataUrl || "").split(",");
  if (!b64) return null;
  const mime = (head.match(/data:([^;]+)/) || [])[1] || "application/octet-stream";
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error || new Error("Blob read failed"));
    // readAsDataURL gives "data:<mime>;base64,<payload>" — AnkiConnect and the
    // .apkg endpoint both want just the payload.
    reader.onloadend = () => resolve(String(reader.result).split(",")[1] || "");
    reader.readAsDataURL(blob);
  });
}

// One request's worth of audio. An extension message tops out at 64 MB, base64
// included, and hosting proxies commonly refuse request bodies over 32 MB.
const TRANSCRIBE_PART_BYTES = 16 * 1024 * 1024;

// Send a video's audio for transcription, in as many parts as it takes. Only the
// last part's answer carries cues, unless someone else's transcript of the same
// video lands in the shared cache meanwhile.
async function transcribeAudioFile(blob, identity) {
  const partCount = Math.ceil(blob.size / TRANSCRIBE_PART_BYTES);
  const uploadId = crypto.randomUUID();
  let result = null;
  for (let partIndex = 0; partIndex < partCount; partIndex++) {
    const from = partIndex * TRANSCRIBE_PART_BYTES;
    const audioBase64 = await blobToBase64(blob.slice(from, from + TRANSCRIBE_PART_BYTES));
    result = await bg({
      type: "TRANSCRIBE_VIDEO",
      payload: { ...identity, audioBase64, mimeType: blob.type || "audio/mp4", uploadId, partIndex, partCount },
    });
    if (!result?.ok) throw new Error(result?.error || "Transcription failed");
    if (result.cues) break;
  }
  return result;
}

function base64ToBlob(base64, mimeType) {
  const binary = atob(base64 || "");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimeType || "application/octet-stream" });
}

// The surface a card was mined on, recorded on the card itself so the Anki
// note can be tagged with where it came from however it reaches Anki — straight
// over AnkiConnect, through the mined-cards window after a spell in the queue,
// or via the .apkg the backend builds. Values are the tag suffixes
// mine-anki.js ANKI_SOURCE_TAGS and pre_learn_export.SOURCE_TAGS both know:
// youtube / bilibili / netflix / local-video (reader is the website's own).
//
// content.js defines VIDEO_SITE on the three streaming sites; the local player
// loads this file without it, which is what tells the two apart.
function miningSourceId() {
  return typeof VIDEO_SITE !== "undefined" && VIDEO_SITE?.id ? VIDEO_SITE.id : "local-video";
}

// The two forms of the clicked word, derived in one place because the mining
// prewarm keys its word-audio fetch on the base form: if the prewarm and the
// mine disagreed about what the base form is, the cache would simply never hit
// and the fetch would silently run twice.
/* The two strings a card is built around: what was on screen, and what the
 * vocabulary side of the card is filed under.
 *
 * `wordOverride` is a base form the user named themselves by shift-dragging
 * across the subtitle (extension/word-selection.js) — the manual correction
 * for a tokenizer that cut the line wrong. It wins outright when present,
 * because the whole point of the gesture is that the parse's answer here is
 * the one being rejected. It reaches this from the word pop-up, which is where
 * the user is looking at the same two strings.
 */
function minedWordForms(parsed, wordIndex, display, wordOverride) {
  if (wordOverride?.base) {
    return { surface: wordOverride.surface || wordOverride.base, base: wordOverride.base };
  }
  const surface = parsed && wordIndex != null && parsed.surface_form_start_char?.[wordIndex] != null
    ? display.slice(parsed.surface_form_start_char[wordIndex], parsed.surface_form_end_char[wordIndex])
    : "";
  return { surface, base: parsed?.base_forms?.[wordIndex] || surface };
}

/* The card's "meaning in context".
 *
 * For a manual selection this is the meaning of the SPAN — every token the
 * selection touches, joined (`spanGloss` in extension/word-selection.js) —
 * rather than the one token it happens to be anchored to. A selection covering
 * two tokens is exactly the case where the tokenizer split a word, and a card
 * that says "look" for "look up" is wrong in a way nobody notices until they
 * are reviewing it. Computed here, at card-build time, rather than snapshotted
 * when the pickaxe was pressed: `word_translation` is filled by the cue gloss
 * the mine itself awaits, so at press time there is usually nothing to read.
 */
function minedWordTranslation(parsed, wordIndex, wordOverride, contextGloss) {
  if (wordOverride && wordOverride.startChar != null) {
    const span = window.KazuraWordSelection?.spanGloss?.(
      parsed, wordOverride.startChar, wordOverride.endChar,
    ) || "";
    if (span) return span;
  }
  return parsed?.word_translation?.[wordIndex] || contextGloss || "";
}

// `contextGloss` is the gloss the host resolved for the clicked word — see
// `contextGlossFor` in content.js / player.js. On the video surfaces a word
// click buys nothing, so `parsed.word_translation` is empty for any line the
// pop-up's fuzzed gloss and the toolbar's robot have both been left alone on,
// and the host asks for the cue's glosses itself before mining. The parse still
// wins when it already has one: it is aligned to the tokenization on screen.
// `trackTranslation` is the loaded subtitle track's own translation of this
// cue, when the host found one — see `trackTranslationForCue` in player.js
// and `secondaryText`'s "track" mode in content.js. It becomes the card's
// default `sentenceTranslation` (a line someone already translated on purpose
// beats an LLM guess), and both values ride along on the card so the editor's
// swap button can flip between them without a second fetch.
function createMinedCardRecord({ cue, parsed, wordIndex, language, videoName, dictionaryDefinition, contextGloss, wordOverride, trackTranslation }) {
  const id = mineId();
  const display = parsed?.sentence_display || cue.text;
  const { surface, base } = minedWordForms(parsed, wordIndex, display, wordOverride);
  const sentenceTranslationTrack = trackTranslation || "";
  const sentenceTranslationLlm = parsed?.sentence_translation || "";
  return {
    base,
    card: {
      id,
      createdAt: new Date().toISOString(),
      status: "queued",
      language,
      source: miningSourceId(),
      sentenceId: parsed?.sentence_id || null,
      videoName: videoName || "",
      cueStart: cue.start,
      cueEnd: cue.end,
      word: base,
      wordSurface: surface,
      wordTranslation: minedWordTranslation(parsed, wordIndex, wordOverride, contextGloss),
      // The note type's Reading field (v1.1), and the snapshot saving the card
      // to Kazura writes onto the saved row (user_sentences.target_reading)
      // — the same reading the word pop-up showed. word_readings is indexed by
      // token position, so it has to be read here, while the parse this card
      // was cut from is still the one on screen: a later re-parse of the shared
      // sentence can move this word to a different index.
      // An override gets the token's reading only when the selection was
      // exactly that token (`exact`, decided by the pop-up): a reading belongs
      // to a string, and the token's is not the selection's unless they are the
      // same span. Read here rather than snapshotted at press time, so it picks
      // up the glosses the mine itself just awaited.
      wordReading: (!wordOverride || wordOverride.exact) ? (parsed?.word_readings?.[wordIndex] || "") : "",
      dictionaryDefinition: dictionaryDefinition || "",
      sentence: display,
      sentenceHighlighted: (wordIndex != null || wordOverride)
        ? highlightTargetWord(display, parsed, wordIndex, wordOverride)
        : escapeHtml(display),
      sentenceTranslation: sentenceTranslationTrack || sentenceTranslationLlm,
      sentenceTranslationTrack,
      sentenceTranslationLlm,
      sentenceTranslationSource: sentenceTranslationTrack ? "track" : "llm",
      contentHash: parsed?.content_hash || "",
      imageKey: "", imageName: "",
      audioKey: "", audioName: "",
      wordAudioKey: "", wordAudioName: "",
    },
  };
}

function addMediaWarning(card, message) {
  card.mediaWarning = [card.mediaWarning, message].filter(Boolean).join(" | ");
}

// ---------- mining prewarm ----------
//
// The pickaxe cannot know whether a press is a single click (editor) or a
// double click (quick mine) until the double-click window closes, so the work
// that does not depend on that answer starts on mousedown and is waiting by the
// time the mine asks for it. Only card-INDEPENDENT, side-effect-free work
// belongs here. The capture itself deliberately does not: it seeks and plays
// the video and writes blobs to IndexedDB, so starting one speculatively would
// have to be visibly taken back on the gesture that turned out to be the other
// one. See prewarmMining.

// Keyed on the base form and language because that is all FETCH_WORD_AUDIO
// depends on, and both are known the moment the pop-up opens. BOTH mine paths
// fetch this, so a prewarm is never wasted — a double click that quick-mines
// consumes the same entry the single click would have.
const WORD_AUDIO_CACHE_TTL = 120000;
let wordAudioCache = null;

function fetchWordAudioCached(base, language) {
  const key = `${language}\u0000${base}`;
  const now = Date.now();
  if (wordAudioCache && wordAudioCache.key === key && now - wordAudioCache.at < WORD_AUDIO_CACHE_TTL) {
    return wordAudioCache.promise;
  }
  const entry = { key, at: now, promise: null };
  // Only a hit is worth keeping. A miss or a transport failure is dropped so
  // the mine that actually needs the audio retries it, rather than inheriting
  // a stale nothing from a prewarm that ran while the network was down.
  const forget = () => { if (wordAudioCache === entry) wordAudioCache = null; };
  entry.promise = bg({ type: "FETCH_WORD_AUDIO", payload: { word: base, language } })
    .then((r) => { if (!r?.ok || !r.dataUrl) forget(); return r; })
    .catch((e) => { forget(); throw e; });
  wordAudioCache = entry;
  return entry.promise;
}

// AnkiConnect's version + deck list is the only part of the editor that does
// not need the captured card, and today it starts when the overlay mounts —
// i.e. after the capture, with the deck picker disabled until it lands.
// Prewarming it means the picker is populated the moment the editor appears.
const ANKI_HANDSHAKE_TTL = 20000;
let ankiHandshakeCache = null;

// `force` is the editor's refresh icon: the user has just started Anki (or
// fixed the origin whitelist) and is telling us so, which makes a cached answer
// from seconds ago exactly the wrong one to reuse.
function ankiEditorHandshake({ force = false } = {}) {
  const now = Date.now();
  if (force) ankiHandshakeCache = null;
  if (ankiHandshakeCache && now - ankiHandshakeCache.at < ANKI_HANDSHAKE_TTL) {
    return ankiHandshakeCache.promise;
  }
  const entry = { at: now, promise: null };
  entry.promise = Promise.all([
    ankiInvoke("version", {}, 4000),
    ankiInvoke("deckNames", {}, 7000),
  ]).catch((e) => {
    // Anki being started (or stopped) between the prewarm and the editor is the
    // normal case, so a failed handshake is never cached: the editor asks again
    // rather than showing "not connected" for a program that is now running.
    if (ankiHandshakeCache === entry) ankiHandshakeCache = null;
    throw e;
  });
  ankiHandshakeCache = entry;
  return entry.promise;
}

// Called on the pickaxe's mousedown, before the gesture is known. Every call
// here must be safe to throw away, and safe to run twice — the second mousedown
// of a double click lands here too, and both hit the caches above. Rejections
// are swallowed because nothing is awaiting this yet; the real mine re-asks and
// reports the failure through its own status line.
function prewarmMining({ parsed, wordIndex, display, language, wordOverride }) {
  const { base } = minedWordForms(parsed, wordIndex, display || "", wordOverride);
  if (base) fetchWordAudioCached(base, language).catch(() => {});
  ankiEditorHandshake().catch(() => {});
}

// Awaits a word-audio fetch already in flight — started as soon as the base
// form was known, in parallel with the frame grab / cue audio below, rather
// than after them — and writes the result onto the card once it lands.
async function attachWordAudio(card, wordAudioPromise, say) {
  if (!wordAudioPromise) return null;
  say("Fetching word audio...");
  try {
    const r = await wordAudioPromise;
    if (!r?.ok || !r.dataUrl) return null;
    const blob = dataUrlToBlob(r.dataUrl);
    if (!blob?.size) return null;
    card.wordAudioName = mineMediaName(card.id, "word", extForMime(blob.type, "mp3"));
    card.wordAudioKey = `${card.id}:wordaudio`;
    await mediaPut(card.wordAudioKey, blob);
    return blob;
  } catch (e) {
    console.warn("[Kazura] word audio failed", e);
    return null;
  }
}

// An advanced mine already has everything the editor needs to open (frame +
// cue audio) the moment capture is done, so it doesn't wait on word audio —
// this hangs the still-running fetch off the card for the editor to pick up.
// Non-enumerable so it never rides along into chrome.storage/IndexedDB, which
// only round-trip plain enumerable data and would silently write a Promise as
// `{}`.
function setPendingWordAudio(card, promise) {
  Object.defineProperty(card, "wordAudioPromise", {
    value: promise,
    enumerable: false,
    configurable: true,
  });
}

// Mine one word out of one local-video cue. Captures media into IndexedDB and
// returns the card record; the caller then chooses Anki, server, or local queue.
//
// `audioTypeIndex` is the audio track the viewer has selected (ffmpeg's per-kind
// ordinal), and `remuxUrl` is the player's remuxed blob URL when it has one. Both
// exist so mining follows the track being watched rather than the container's
// first one.
//
// `onStatus(text)` drives the small progress line in the mining popup.
async function mineCard({ video, file, cue, parsed, wordIndex, language, videoName, dictionaryDefinition, contextGloss, wordOverride, audioTypeIndex, remuxUrl, trackTranslation, forEditor, onCaptureDone, onStatus }) {
  if (!file) throw new Error("No video file loaded");
  if (!cue) throw new Error("No subtitle line to mine");

  const say = (t) => { if (onStatus) onStatus(t); };
  const id = mineId();
  const display = parsed?.sentence_display || cue.text;

  const { surface, base } = minedWordForms(parsed, wordIndex, display, wordOverride);
  // See createMinedCardRecord's comment above for why the track translation
  // (when the player has one) beats the LLM's for the default.
  const sentenceTranslationTrack = trackTranslation || "";
  const sentenceTranslationLlm = parsed?.sentence_translation || "";
  // Kick this off now, in parallel with the frame grab and audio clip below,
  // instead of after them: a Forvo miss falls through to live TTS synthesis
  // (see /api/word-tts), the slowest single thing a mine does, so it should
  // never be sitting in a queue behind the capture work.
  const wordAudioPromise = base ? fetchWordAudioCached(base, language) : null;

  const card = {
    id,
    createdAt: new Date().toISOString(),
    status: "queued",
    language,
    source: miningSourceId(),
    sentenceId: parsed?.sentence_id || null,
    videoName: videoName || "",
    cueStart: cue.start,
    cueEnd: cue.end,
    // Vocab side. `wordReading` is the note type's Reading field (v1.1) — kana
    // for Japanese, pinyin for Mandarin, empty everywhere else because the
    // parse carries no reading for the other languages (READING_LANGUAGES in
    // python-server/gemini_client.py). Same key as the mine-editor draft above
    // and as the cards mined.js builds from saved rows, because all three reach
    // Anki through ankiFieldsForCard and a second name for this would silently
    // deliver an empty field from one of them.
    //
    // Taken off the parse at mine time rather than looked up later: the queued
    // card is the whole record of the mine, and the cue's parse is not around
    // when the batch is finally delivered.
    word: base,
    // An override gets the token's reading only when the selection was exactly
    // that token (`exact`, decided by the pop-up): a reading belongs to a
    // string, and the token's is not the selection's unless they are the same
    // span. Read here rather than snapshotted at press time, so it picks up the
    // glosses the mine itself just awaited.
    wordReading: (!wordOverride || wordOverride.exact) ? (parsed?.word_readings?.[wordIndex] || "") : "",
    wordSurface: surface,
    wordTranslation: minedWordTranslation(parsed, wordIndex, wordOverride, contextGloss),
    dictionaryDefinition: dictionaryDefinition || "",
    // Sentence side
    sentence: display,
    sentenceHighlighted: (wordIndex != null || wordOverride)
      ? highlightTargetWord(display, parsed, wordIndex, wordOverride)
      : escapeHtml(display),
    sentenceTranslation: sentenceTranslationTrack || sentenceTranslationLlm,
    sentenceTranslationTrack,
    sentenceTranslationLlm,
    sentenceTranslationSource: sentenceTranslationTrack ? "track" : "llm",
    contentHash: parsed?.content_hash || "",
    imageKey: "", imageName: "",
    audioKey: "", audioName: "",
    wordAudioKey: "", wordAudioName: "",
  };

  // 1. Screenshot first: it's instant, and it must come from the frame the
  //    viewer is looking at right now. The video keeps playing while the audio
  //    is cut, so grabbing this afterwards would drift off the cue.
  say("Capturing frame…");
  try {
    const img = await captureVideoFrame(video);
    card.imageName = mineMediaName(id, "img", "jpg");
    card.imageKey = `${id}:image`;
    await mediaPut(card.imageKey, img);
  } catch (e) {
    // A card without a screenshot is still a useful card.
    console.warn("[Kazura] screenshot failed", e);
    card.imageKey = ""; card.imageName = "";
    card.mediaWarning = `Screenshot failed: ${e?.message || e}`;
  }

  // 2. Cue audio. ffmpeg seeks straight to the cue inside the compressed file and
  //    decodes only that, so this is near-instant no matter how long the film is
  //    — and it is the only path that can honour the selected audio track or cut
  //    the extra headroom the card editor opens with. Playing the cue through a
  //    hidden media element, which costs its own duration in real time, is kept
  //    only for files ffmpeg cannot handle.
  const clip = await mineAudioWindow(cue, forEditor);
  let audio = null;
  let audioError = null;
  let audioTrim = null;
  try {
    // No status for the clip itself: ffmpeg seeks straight to the cue, so the
    // line would flash faster than it can be read. The real-time fallback below
    // does take time, and does report.
    audio = await ffmpegClipAudio(file, clip.clipStart, clip.clipEnd, null, audioTypeIndex || 0);
    audioTrim = clip.trim;
  } catch (clipError) {
    console.warn("[Kazura] ffmpeg clip failed; recording in real time instead", clipError);
    const standard = await mineAudioWindow(cue, false);
    say(`Recording ${(standard.clipEnd - standard.clipStart).toFixed(1)}s of audio…`);
    try {
      // A hidden element plays the file's default track. With another one picked
      // in the player (no remux to play instead), no audio beats the wrong one.
      if (audioTypeIndex && !remuxUrl) throw clipError;
      audio = await captureCueAudio(remuxUrl || file, cue.start, cue.end, (frac) => {
        say(`Recording audio… ${Math.round(frac * 100)}%`);
      });
    } catch (e) {
      audioError = e;
      console.warn("[Kazura] cue audio capture failed", e);
    }
  }
  if (audio?.size) {
    card.audioName = mineMediaName(id, "audio", extForMime(audio.type, "wav"));
    card.audioKey = `${id}:audio`;
    await mediaPut(card.audioKey, audio);
    applyMinedAudioTrim(card, audioTrim);
  } else {
    card.audioKey = ""; card.audioName = "";
    const detail = audioError?.message || audioError || "no audio produced";
    card.mediaWarning = [card.mediaWarning, `Audio failed: ${detail}`].filter(Boolean).join(" · ");
  }

  // Capture is over: the screenshot is taken and the clip is cut, so nothing
  // left in this call needs the video visible or the page quiet. An advanced
  // mine puts its editor up from here — see the note on onCaptureDone in
  // runMineForEdit — rather than after the network fetch below: the word
  // audio promise (already in flight since step 0) rides along on the card
  // and the editor's word-audio picker fills in once it lands.
  onCaptureDone?.();

  // 3. Word pronunciation from Kazura (Forvo, falling back to TTS). Purely
  //    a bonus — never block the card on it.
  if (forEditor) {
    setPendingWordAudio(card, attachWordAudio(card, wordAudioPromise, say));
    return card;
  }
  await attachWordAudio(card, wordAudioPromise, say);
  return card;
}

function releaseYoutubeMiningSource() {
  if (typeof ffmpegRelease === "function") ffmpegRelease();
}

function waitMs(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function cropTabScreenshot(dataUrl, video) {
  const image = new Image();
  image.src = dataUrl;
  await new Promise((resolve, reject) => {
    image.onload = resolve;
    image.onerror = () => reject(new Error("Captured tab image could not be decoded"));
  });
  const rect = video.getBoundingClientRect();
  if (!rect.width || !rect.height || !video.videoWidth || !video.videoHeight) {
    throw new Error("Video dimensions are unavailable");
  }

  const videoAspect = video.videoWidth / video.videoHeight;
  let contentWidth = rect.width;
  let contentHeight = rect.height;
  if (rect.width / rect.height > videoAspect) contentWidth = contentHeight * videoAspect;
  else contentHeight = contentWidth / videoAspect;
  const contentLeft = rect.left + (rect.width - contentWidth) / 2;
  const contentTop = rect.top + (rect.height - contentHeight) / 2;
  const scaleX = image.width / window.innerWidth;
  const scaleY = image.height / window.innerHeight;
  const visibleLeft = Math.max(0, contentLeft);
  const visibleTop = Math.max(0, contentTop);
  const visibleRight = Math.min(window.innerWidth, contentLeft + contentWidth);
  const visibleBottom = Math.min(window.innerHeight, contentTop + contentHeight);
  const sourceX = visibleLeft * scaleX;
  const sourceY = visibleTop * scaleY;
  const sourceWidth = Math.max(1, (visibleRight - visibleLeft) * scaleX);
  const sourceHeight = Math.max(1, (visibleBottom - visibleTop) * scaleY);
  const outputScale = Math.min(1, MINE_IMAGE_MAX_W / sourceWidth);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(sourceWidth * outputScale));
  canvas.height = Math.max(1, Math.round(sourceHeight * outputScale));
  canvas.getContext("2d").drawImage(
    image, sourceX, sourceY, sourceWidth, sourceHeight,
    0, 0, canvas.width, canvas.height
  );
  return await new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => blob ? resolve(blob) : reject(new Error("Screenshot encoding failed")),
      "image/jpeg", MINE_IMAGE_QUALITY
    );
  });
}

// ---------- Netflix capture ----------
// A port of the Migaku extension's Netflix card capture: its ScreenshotCapturer
// and TabRecorder (WORKING_ADDON app-window-d37670ea.js, prettified lines
// 5991-6324) and the content-side recordSegment request (player-store). Logic,
// constants and order are Migaku's and proven on Netflix. Two hosts differ:
// the recorder lives in Kazura's offscreen document instead of Migaku's app
// window, and captureVisibleTab runs in background.js, so the crop below runs
// here.

// Migaku's getDimensionsToClip: letterbox-correct the <video> rect (CSS px),
// taken from the player data snapshot made before seeking.
function netflixDimensionsToClip(playerData) {
  const { top, left, width, height } = playerData.playerBoundingRect;
  let clippedWidth = width;
  let clippedHeight = height;
  const { videoWidth, videoHeight } = playerData;
  const aspect = videoWidth / videoHeight;
  if (width / videoWidth > height / videoHeight) clippedWidth = clippedHeight * aspect;
  else clippedHeight = clippedWidth / aspect;
  const widthOffset = left + (width - clippedWidth) / 2;
  const heightOffset = top + (height - clippedHeight) / 2;
  return [widthOffset, heightOffset, clippedWidth, clippedHeight];
}

// Migaku's prepareImageData. Resolves null where Migaku resolves "".
function prepareNetflixImageData(dataUrl, playerData) {
  return new Promise((resolve) => {
    try {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      const image = new Image();
      image.onload = () => {
        const [x, y, w, h] = netflixDimensionsToClip(playerData);
        canvas.width = w;
        canvas.height = h;
        const { pixelRatio } = playerData;
        ctx?.drawImage(image, x * pixelRatio, y * pixelRatio, w * pixelRatio, h * pixelRatio, 0, 0, w, h);
        canvas.toBlob((blob) => {
          if (blob) resolve(blob);
          else {
            console.error("null canvas blob - unable to take screenshot");
            resolve(null);
          }
        }, "image/png");
      };
      image.src = dataUrl;
    } catch (error) {
      console.error("failed to prepare image data", error);
      resolve(null);
    }
  });
}

// Migaku's takeScreenshotIfTabIsStillValid.
async function takeNetflixScreenshot(playerData) {
  try {
    const response = await bg({ type: "CAPTURE_TAB_SCREEN", payload: { format: "png" } });
    const dataUrl = response?.ok ? response.dataUrl : null;
    if (!dataUrl) throw new Error(response?.error || "image could not be captured");
    return await prepareNetflixImageData(dataUrl, playerData);
  } catch (error) {
    console.error("failed to take screenshot:", error);
    return null;
  }
}

// Migaku's getAudioRecordingURL: stop the recorder and take what it wrote.
async function getNetflixAudioRecording() {
  const stopped = await bg({ type: "STOP_NETFLIX_AUDIO_CAPTURE" });
  if (!stopped?.ok || !stopped.audioBase64) return null;
  return base64ToBlob(stopped.audioBase64, stopped.mimeType || "audio/webm");
}

// Migaku's getRecordingResponse: start recording, screenshot at the halfway
// tick, stop at the second. Playback is not paused afterwards.
async function getNetflixRecordingResponse(playerData, durationMs) {
  try {
    const started = await bg({ type: "START_NETFLIX_AUDIO_RECORDING" });
    if (!started?.ok) throw new Error(started?.error || "[TabRecorder] Failed to start recording");
    let tick = 0;
    let imagePromise;
    let audioPromise;
    return await new Promise((resolve) => {
      const timer = setInterval(() => {
        if (tick === 0) {
          imagePromise = takeNetflixScreenshot(playerData);
        } else {
          audioPromise = getNetflixAudioRecording();
          clearInterval(timer);
          Promise.all([imagePromise, audioPromise]).then((values) => resolve({ image: values[0], audio: values[1] }));
        }
        tick++;
      }, durationMs / 2);
    });
  } catch (error) {
    console.error("failed to record audio", error);
    await bg({ type: "STOP_NETFLIX_AUDIO_RECORDING" }).catch(() => {});
    return { image: null, audio: null };
  }
}

async function captureYoutubeScreenshot(video) {
  // Drawing the decoded video frame produces exactly the media content: no
  // YouTube chrome, recommendations, captions, or page margins. Some browser
  // configurations taint cross-origin video canvases, so retain the cropped
  // visible-tab path only as a fallback for those cases.
  try {
    return await captureVideoFrame(video);
  } catch (frameError) {
    const response = await bg({ type: "CAPTURE_TAB_SCREEN" });
    if (response?.ok && response.dataUrl) return await cropTabScreenshot(response.dataUrl, video);
    throw frameError;
  }
}

async function captureYoutubeTabMedia(video, cue, say, onRealtimeRecordingChange) {
  const started = await bg({ type: "START_TAB_AUDIO_CAPTURE" });
  if (!started?.ok) {
    const error = new Error(started?.error || "Tab audio capture is unavailable");
    error.kind = started?.kind || null;
    throw error;
  }
  // Always the standard window: this path records in real time, so the editor
  // headroom would cost the user a second of waiting for every mine.
  const { clipStart: from, clipEnd: to } = await mineAudioWindow(cue, false);
  const playbackRate = Math.max(0.25, Number(video.playbackRate) || 1);
  const durationMs = Math.max(200, ((to - from) * 1000) / playbackRate);
  onRealtimeRecordingChange?.(true);
  try {
    say(`Recording ${((to - from) || 0).toFixed(1)}s of tab audio...`);
    await pageCall("PLAY", { time: from });
    await waitMs(durationMs / 2);
    const imagePromise = captureYoutubeScreenshot(video).then(
      (image) => ({ image, error: null }),
      (error) => ({ image: null, error })
    );
    await waitMs(durationMs / 2);
    await pageCall("PAUSE").catch(() => {});
    const stopped = await bg({ type: "STOP_TAB_AUDIO_CAPTURE" });
    if (!stopped?.ok || !stopped.audioBase64) {
      throw new Error(stopped?.error || "Tab audio capture returned no audio");
    }
    const screenshot = await imagePromise;
    return {
      image: screenshot.image,
      audio: base64ToBlob(stopped.audioBase64, stopped.mimeType || "audio/wav"),
      imageError: screenshot.error,
      audioError: null,
      method: "tab-capture",
    };
  } catch (error) {
    await pageCall("PAUSE").catch(() => {});
    await bg({ type: "CANCEL_TAB_AUDIO_CAPTURE" }).catch(() => {});
    throw error;
  } finally {
    onRealtimeRecordingChange?.(false);
  }
}

function isNetflixSite() {
  return typeof VIDEO_SITE !== "undefined" && VIDEO_SITE.id === "netflix";
}

// Matches SENTENCE_TTS_MAX_CHARS in routes.py — a subtitle cue is nowhere near
// it, so a line this long means the caller passed something that is not a cue.
const SENTENCE_TTS_MAX_CHARS = 1000;

// The fallback for a Netflix recording that came back empty. Netflix's media
// is EME/DRM-backed, and before Migaku's own capture sequence was ported
// (captureNetflixTabMedia below) every tab capture tried returned silence —
// so when the recorder hands back no audio the card's sentence audio is
// synthesized from the line itself, in the language being learned, rather
// than left blank.
//
// Word audio is untouched by this: it is fetched exactly as on every other
// surface (fetchWordAudioCached — Forvo first, /api/word-tts otherwise) and
// stays the editor's own pick.
async function synthesizeNetflixMedia(sentenceText, language, say) {
  const text = String(sentenceText || "").trim();
  say("Generating sentence audio…");
  try {
    if (!text) throw new Error("The subtitle line is empty");
    if (text.length > SENTENCE_TTS_MAX_CHARS) throw new Error("The subtitle line is too long to speak");
    const r = await bg({ type: "FETCH_SENTENCE_TTS", payload: { text, language } });
    if (!r?.ok || !r.dataUrl) throw new Error(r?.error || "Sentence audio is unavailable");
    const audio = dataUrlToBlob(r.dataUrl);
    if (!audio?.size) throw new Error("Sentence audio was empty");
    return { image: null, audio, imageError: null, audioError: null, method: "sentence-tts" };
  } catch (error) {
    // Degrade rather than stop, the way a failed screenshot does elsewhere: the
    // card's text, word and word audio are all still worth keeping, and the
    // warning says what is missing.
    return { image: null, audio: null, imageError: null, audioError: error, method: "sentence-tts" };
  }
}

async function captureNetflixTabMedia(video, cue, say, onRealtimeRecordingChange) {
  // Migaku's ensureThisTabIsRecording: the tab's stream is enabled once and
  // reused for every later card from the same tab.
  const enabled = await bg({ type: "ENABLE_NETFLIX_AUDIO_CAPTURE" });
  if (!enabled?.ok) {
    const error = new Error(enabled?.error || "Netflix tab audio capture is unavailable");
    error.kind = enabled?.kind || null;
    throw error;
  }

  // The clip window is the account's padding (mineAudioWindow), not Migaku's
  // own 500ms default.
  const { clipStart: from, clipEnd: to } = await mineAudioWindow(cue, false);
  const startTimeMs = Math.round(from * 1000);
  const endTimeMs = Math.round(to * 1000);
  const isPausedByUser = !!video?.paused;
  say(`Recording ${((to - from) || 0).toFixed(1)}s of Netflix audio...`);

  // Migaku's prepareVideoCardFields + requestRecordSegment + recordSegment.
  let response = null;
  let failure = null;
  onRealtimeRecordingChange?.(true);
  await pageCall("NETFLIX_HIDE_VIDEO_UI").catch(() => {});
  try {
    const playerData = await pageCall("NETFLIX_GET_VIDEO_PLAYER_DATA");
    if (!playerData) throw new Error("player data not found");
    const durationMs = (endTimeMs - startTimeMs) / playerData.playbackRate;
    const seek = await pageCall("NETFLIX_SEEK_THEN_PLAY", { time: startTimeMs }, 90000)
      .catch(() => ({ status: "failed", seekTarget: startTimeMs }));
    if (seek?.status !== "success") {
      failure = new Error(`Netflix did not seek to the line (${seek?.status || "no response"})`);
    } else {
      response = await getNetflixRecordingResponse(playerData, durationMs);
    }
  } catch (error) {
    failure = error;
  } finally {
    onRealtimeRecordingChange?.(false);
    pageCall("NETFLIX_SHOW_VIDEO_UI_ON_POINTER").catch(() => {});
  }

  // Migaku's repositionAfterRecording, for a video the user had paused.
  if (isPausedByUser) {
    try {
      await pageCall("NETFLIX_PAUSE", {}, 10000);
      await pageCall("NETFLIX_SEEK", { time: Math.round(cue.end * 1000) - 100 }, 15000);
    } catch (_) {}
  }

  if (failure) throw failure;
  const image = response?.image?.size ? response.image : null;
  const audio = response?.audio?.size ? response.audio : null;
  return {
    image,
    audio,
    imageError: image ? null : new Error("Netflix screenshot could not be captured"),
    audioError: audio ? null : new Error("Netflix tab audio capture returned no audio"),
    method: "netflix-tab-recorder",
  };
}

// The message the pop-up flashes beside the pickaxe and the alert falls back to.
// Short on purpose: it sits in the panel's action row, and the toolbar badge it
// names is the whole instruction.
const CAPTURE_PERMISSION_MESSAGE = "Permission needed in toolbar!";

// Terminal, unlike every other media failure here. A card whose audio is missing
// because Chrome has not been invoked on this tab is not a card worth keeping —
// one click fixes it, and the mine is replayed afterwards — so this stops the
// mine instead of degrading it.
function capturePermissionError() {
  const error = new Error(CAPTURE_PERMISSION_MESSAGE);
  error.kind = "capture-permission";
  return error;
}

// Streaming-site mining uses only user-invoked tab capture. This keeps the
// extension's executable logic self-contained for Manifest V3 and avoids
// downloading or deciphering a site's source media.
// Netflix: record the cue from the tab, Migaku's way, and keep whatever came
// back — the screenshot alone is still worth keeping when the audio is empty.
// Only the audio has a fallback (synthesizeNetflixMedia); a refused recorder
// propagates so the caller can ask for permission and replay the mine.
async function captureNetflixMedia(video, cue, sentenceText, language, say, onRealtimeRecordingChange) {
  let captured;
  try {
    captured = await captureNetflixTabMedia(video, cue, say, onRealtimeRecordingChange);
  } catch (error) {
    if (error?.kind === "capture-permission") throw error;
    captured = { image: null, audio: null, imageError: null, audioError: error, method: "netflix-tab-recorder" };
  }
  if (captured.audio?.size) return captured;
  const spoken = await synthesizeNetflixMedia(sentenceText, language, say);
  if (!spoken.audio?.size) return captured;
  return { ...captured, audio: spoken.audio, audioError: null, method: "sentence-tts" };
}

async function captureYoutubeMedia(video, videoId, cue, forEditor, say, onRealtimeRecordingChange) {
  try {
    return await captureYoutubeTabMedia(video, cue, say, onRealtimeRecordingChange);
  } catch (tabError) {
    if (tabError?.kind === "capture-permission") throw capturePermissionError();
    throw tabError;
  }
}

async function mineYouTubeCard({ video, videoId, cue, parsed, wordIndex, language, videoName, dictionaryDefinition, contextGloss, wordOverride, trackTranslation, forEditor, onRealtimeRecordingChange, onCaptureDone, onStatus }) {
  if (!video || !videoId) throw new Error("Streaming video is unavailable");
  if (!cue) throw new Error("No subtitle line to mine");
  const say = (text) => { if (onStatus) onStatus(text); };
  const { card, base } = createMinedCardRecord({
    cue, parsed, wordIndex, language, videoName, dictionaryDefinition, contextGloss, wordOverride, trackTranslation,
  });
  // Kick this off now, so it runs alongside the real-time tab recording below
  // instead of after it — captureYoutubeMedia already costs the cue's own
  // duration in wall-clock time, so this rides for free instead of adding on.
  const wordAudioPromise = base ? fetchWordAudioCached(base, language) : null;

  let media;
  try {
    // Netflix records the cue through the tab (captureNetflixMedia — Migaku's
    // own sequence) and speaks the line only if that recording comes back
    // empty. `card.sentence` rather than `cue.text` so the audio speaks
    // exactly the line the card carries, which is also what makes it share
    // the server's TTS cache row with the same sentence read anywhere else.
    media = isNetflixSite()
      ? await captureNetflixMedia(video, cue, card.sentence, language, say, onRealtimeRecordingChange)
      : await captureYoutubeMedia(video, videoId, cue, forEditor, say, onRealtimeRecordingChange);
  } catch (error) {
    // Nothing is built for a refused recorder: the caller raises the two cues
    // and replays this whole call once permission lands, so a silent card here
    // would only be something to notice and throw away.
    if (error?.kind === "capture-permission") throw error;
    addMediaWarning(card, `Media failed: ${error?.message || error}`);
  }

  if (media?.image?.size) {
    card.imageName = mineMediaName(card.id, "img", "jpg");
    card.imageKey = `${card.id}:image`;
    await mediaPut(card.imageKey, media.image);
  }
  if (media?.audio?.size) {
    card.audioName = mineMediaName(card.id, "audio", extForMime(media.audio.type, "wav"));
    card.audioKey = `${card.id}:audio`;
    await mediaPut(card.audioKey, media.audio);
    applyMinedAudioTrim(card, media.trim);
  }
  if (media?.imageError) addMediaWarning(card, `Screenshot failed: ${media.imageError?.message || media.imageError}`);
  if (media?.audioError) addMediaWarning(card, `Audio failed: ${media.audioError?.message || media.audioError}`);
  card.captureMethod = media?.method || "none";
  // Recording is finished and the frame is stored, so an advanced mine can put
  // its editor up now instead of waiting on the word-audio request below — the
  // promise (already in flight since before capture started) rides along on
  // the card and the editor's word-audio picker fills in once it lands.
  onCaptureDone?.();
  if (forEditor) {
    setPendingWordAudio(card, attachWordAudio(card, wordAudioPromise, say));
    return card;
  }
  await attachWordAudio(card, wordAudioPromise, say);
  return card;
}

// A mine stopped because the tab recorder was its only source of audio and
// Chrome has not granted it. Two cues go up together, and neither is a dialog
// the user has to clear: the pop-up flashes the message beside the pickaxe it
// was clicked on, and background.js blinks the toolbar badge that message names.
//
// The pop-up is where every mine starts, so it normally carries the cue and also
// owns the replay. The floating alert below is only for the case where the panel
// was closed while the mine was in flight and there is nothing left to flash —
// then there is no pickaxe to retry from either, and the alert says so.
function signalCapturePermissionNeeded() {
  bg({ type: "REQUEST_CAPTURE_PERMISSION" }).catch(() => {});
  const flashed = typeof KazuraWordPopup !== "undefined"
    && KazuraWordPopup.capturePermissionNeeded(CAPTURE_PERMISSION_MESSAGE);
  if (!flashed) showMiningCapturePermissionAlert();
}

let miningCapturePermissionAlert = null;

function dismissMiningCapturePermissionAlert(ready = false) {
  if (!miningCapturePermissionAlert) return;
  const alert = miningCapturePermissionAlert;
  miningCapturePermissionAlert = null;
  if (ready) {
    alert.classList.add("smcp--ready");
    alert.querySelector("strong").textContent = "Audio recording is ready";
    alert.querySelector("p").textContent = "Mine the sentence again to capture the video's audio.";
    setTimeout(() => alert.remove(), 2600);
    return;
  }
  alert.remove();
}

function showMiningCapturePermissionAlert() {
  if (miningCapturePermissionAlert) return;
  const alert = miningEditorNode("aside", "smcp");
  alert.setAttribute("role", "alert");
  alert.innerHTML = `
    <span class="smcp__mark" aria-hidden="true">!</span>
    <div><strong>One click enables audio recording</strong><p>Click the blinking Kazura icon in Chrome's toolbar, then mine again.</p></div>
    <button type="button" aria-label="Dismiss recording reminder" title="Dismiss">${miningEditorIcon("close")}</button>`;
  alert.querySelector("button").addEventListener("click", () => dismissMiningCapturePermissionAlert(false));
  document.body.appendChild(alert);
  miningCapturePermissionAlert = alert;
}

// Sent once the user has clicked the toolbar icon, which is the invocation that
// grants this tab to the recorder. If the pop-up is still open on the word that
// was refused it replays that mine itself, and the alert (if one was up) just
// goes away; otherwise the alert turns into the "try again" note, because there
// is no longer a pickaxe that knows what to retry.
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== "CAPTURE_PERMISSION_READY") return false;
  const retried = typeof KazuraWordPopup !== "undefined"
    && KazuraWordPopup.capturePermissionGranted();
  dismissMiningCapturePermissionAlert(!retried);
  return false;
});

async function saveMinedCardToServer(card, userId, onStatus) {
  if (!userId) throw new Error("Sign in before saving mined cards");
  if (!card?.sentenceId) throw new Error("This sentence has not finished parsing yet");
  const say = (t) => { if (onStatus) onStatus(t); };
  say("Saving to Kazura...");

  const media = await loadCardMedia(card);
  const response = await bg({
    type: "SAVE_SENTENCE",
    payload: {
      userId,
      sentenceId: card.sentenceId,
      language: card.language,
      targetBaseWord: card.word || card.wordSurface,
      targetSurfaceForm: card.wordSurface || card.word,
      savedSentenceTarget: (card.sentenceHighlighted || card.sentence || "")
        .replace(/<b>/g, "<t>")
        .replace(/<\/b>/g, "</t>"),
      targetTranslation: card.wordTranslation || "",
      dictionaryDefinition: card.dictionaryDefinition || "",
      // The editor's copy, not the parse's — if the user corrected the
      // translation before saving, the correction is what belongs on the row.
      sentenceTranslation: card.sentenceTranslation || "",
      targetReading: card.wordReading || "",
      minedCard: {
        id: card.id,
        // Kept on the saved row (mined_media.surface) so a card that goes to
        // Anki later — from the mined-cards window, or a saved-sentence .apkg —
        // still says which surface it was mined on.
        source: card.source || "",
        videoName: card.videoName,
        cueStart: card.cueStart,
        cueEnd: card.cueEnd,
        imageName: card.imageName,
        imageB64: media.image || "",
        audioName: card.audioName,
        audioB64: media.audio || "",
        wordAudioName: card.wordAudioName,
        wordAudioB64: media.wordAudio || "",
      },
    },
  });
  if (!response?.ok) throw new Error(response?.error || "Server save failed");
  return response;
}

// ---------- "SRS - Vocabulary Mining" preferences ----------
//
// Mining a word is a statement about it, and what that statement means is the
// account's business rather than each surface's — so these preferences decide,
// and the YouTube card, the local player and the card editor all read the same
// answer. Written from the popup's settings and mirrored into
// chrome.storage.local by background.js.
//
// Note the row these come from is keyed by the ACCOUNT's language, not the
// caption track's — see the traps section of docs/project-overview.md. Every
// surface refreshes the mirror with `prefsLanguage()`, so reading the mirror
// here gets the right row without this having to know which language that is.
const MINE_PREFS_CACHE_KEY = "kazura_prefs";
const MINE_PREFS_DEFAULTS = {
  miningTranslationTts: false,
  miningPadStart: MINE_AUDIO_PAD_START,
  miningPadEnd: MINE_AUDIO_PAD_END,
  miningUnknownTarget: "LEARNING",
  miningPreLearnedTarget: "LEARNING",
  miningLearningTarget: "KNOWN",
};

async function minedWordPrefs() {
  try {
    const cached = (await chrome.storage.local.get(MINE_PREFS_CACHE_KEY))[MINE_PREFS_CACHE_KEY];
    return { ...MINE_PREFS_DEFAULTS, ...(cached && typeof cached === "object" ? cached : {}) };
  } catch (_) {
    return { ...MINE_PREFS_DEFAULTS };
  }
}

// ---------- translation-side TTS ----------
//
// `mining_translation_tts` says whether a card carries spoken English — the
// gloss and the sentence meaning — and it is one decision for every surface
// that builds a card: the website's pre-learn and saved-sentence exports read
// the same row (see client/src/hooks/use-mining-translation-tts.ts), and so
// does mining.
//
// The audio is fetched at DELIVERY time rather than at mine time, unlike the
// screenshot and the cue clip. Those are captured from the user's own video and
// exist nowhere else, so they have to be grabbed the moment the card is mined;
// this is derived from text the card already carries and is cached server-side
// by content hash, so fetching it when the card actually goes to Anki keeps it
// off the mining hot path, keeps it out of IndexedDB and out of S3, and means a
// card mined before the setting was turned on still gets it.

// A gloss or sentence meaning long enough to blow past this is malformed, and
// /api/translation-tts rejects it anyway. Matches TRANSLATION_TTS_MAX_CHARS.
const TRANSLATION_TTS_MAX_CHARS = 1000;

async function fetchTranslationTtsBlob(text) {
  const value = String(text || "").trim();
  if (!value || value.length > TRANSLATION_TTS_MAX_CHARS) return null;
  try {
    const r = await bg({ type: "FETCH_TRANSLATION_TTS", payload: { text: value } });
    if (!r?.ok || !r.dataUrl) return null;
    const blob = dataUrlToBlob(r.dataUrl);
    return blob && blob.size ? blob : null;
  } catch (e) {
    // Purely a bonus track — a card without it is still a card.
    console.warn("[Kazura] translation TTS failed", e);
    return null;
  }
}

// The two translation-side clips for one card, or nulls when the preference is
// off or the fetch failed. `id` only names the media files.
//
// Returns `{ sentenceTranslation: {blob, name} | null, vocabDefinition: ... }`.
async function loadTranslationTtsMedia(card) {
  const empty = { sentenceTranslation: null, vocabDefinition: null };
  const prefs = await minedWordPrefs();
  if (!prefs.miningTranslationTts) return empty;

  // Local queue cards have `id`; server rows (mined.js) have `savedId`. Both
  // are safe in a filename — a card's `key` is not, so it isn't used here.
  const id = card?.id || card?.savedId || Date.now();
  const [sentence, vocab] = await Promise.all([
    fetchTranslationTtsBlob(card?.sentenceTranslation),
    fetchTranslationTtsBlob(card?.wordTranslation),
  ]);
  return {
    sentenceTranslation: sentence
      ? { blob: sentence, name: mineMediaName(id, "senttr", extForMime(sentence.type, "mp3")) }
      : null,
    vocabDefinition: vocab
      ? { blob: vocab, name: mineMediaName(id, "vocabtr", extForMime(vocab.type, "mp3")) }
      : null,
  };
}

// Which list a mined word should end up in, or "" for leave it alone.
//
// A word already Known has nowhere further to go. Learning and Pre-Learned are
// the same case: the user has met the word before and is now mining it, which
// is the graduation the first toggle describes. Anything else is Unknown.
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

// Move the mined word to where the preferences say it belongs.
//
// /api/user-words/toggle really does TOGGLE — but it is also mutually
// exclusive, so setting a word to "known" takes it out of learning in the same
// call, which is exactly what graduating means. The one thing it must never be
// asked to do is toggle a word that is ALREADY in the destination list: that
// would silently remove it, and re-mining a word would undo the user's own
// progress. minedWordDestination returns "" for every such case.
async function toggleMinedWord({ userId, language, baseForm, wordState }) {
  if (!userId || !baseForm) return { ok: true, skipped: true };
  const listType = minedWordDestination(await minedWordPrefs(), wordState);
  if (!listType) return { ok: true, skipped: true };
  const r = await bg({
    type: "TOGGLE_WORD",
    payload: { userId, language, baseForm, listType },
  });
  // Adopt the row the toggle returned so this surface knows where the word
  // stands before the storage round trip reaches it — mining the same word
  // again a moment later has to see the graduation that just happened.
  if (r?.ok) window.KazuraWordStates?.ingestRow?.(r.user_words, language);
  return r || { ok: false, error: "No response" };
}

// The word's current standing.
//
// The parse's own `is_known` / `is_learning` / `is_pre_learned` were computed
// on the server when the line was fetched, and both video surfaces keep a
// window of parsed lines around the playhead — so the same word in a line
// parsed a minute ago still claims the status it had then. Mining on a stale
// answer is destructive rather than merely wrong: /api/user-words/toggle
// really toggles, so "graduate to Learning" for a word already learning
// REMOVES it. The local word-state store is refreshed on every toggle, so it
// is asked first and the parse is only a fallback for a word with no lemma id
// or a surface with no store loaded (signed out, or the fetch failed).
function minedWordStateFromParse(parsed, wordIndex) {
  const states = window.KazuraWordStates;
  if (states?.isLoaded?.(parsed?.sentence_language)) {
    // Keyed on the lemma — `user_words` holds base forms, and `apply()` has
    // already written any resolved inflection back into base_forms.
    const live = states.stateFor?.(parsed?.base_forms?.[wordIndex]);
    if (live) return live;
  }
  return {
    known: !!parsed?.is_known?.[wordIndex],
    learning: !!parsed?.is_learning?.[wordIndex],
    preLearned: !!parsed?.is_pre_learned?.[wordIndex],
  };
}

// ---------- .apkg export (piece 8c) ----------
// The path that works with Anki closed: pack the whole queue, media included,
// and let the backend turn it into one .apkg the user imports whenever they
// like. See python-server/mined_export.py for the deck side.

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoked late: Chrome needs the URL alive until the download has started.
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function apkgFileName(deckName) {
  const stamp = new Date().toISOString().slice(0, 10);
  const safe = (deckName || "Kazura Mining").replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 50) || "kazura_mining";
  return `${safe}_${stamp}.apkg`;
}

async function exportMinedApkg(cards, deckName, onStatus) {
  if (!cards.length) throw new Error("No cards to export");
  const say = (t) => { if (onStatus) onStatus(t); };

  const cfg = await bg({ type: "GET_API_BASE" });
  if (!cfg?.ok || !cfg.apiBase) throw new Error("Couldn't read the Kazura server address");

  // Media is read back out of IndexedDB one card at a time rather than all at
  // once, so a big queue doesn't spike memory before the request is even sent.
  const payload = { deckName: deckName || "Kazura Mining", cards: [] };
  for (let i = 0; i < cards.length; i++) {
    say(`Packing card ${i + 1} of ${cards.length}…`);
    const c = cards[i];
    const media = await loadCardMedia(c);
    // Spoken English is derived from the card's own text, so it is fetched here
    // rather than read out of the store — see loadTranslationTtsMedia. No-op
    // when `mining_translation_tts` is off.
    const translationTts = await loadTranslationTtsMedia(c);
    payload.cards.push({
      word: c.word || "",
      wordTranslation: c.wordTranslation || "",
      wordReading: c.wordReading || "",
      sentence: c.sentence || "",
      sentenceHighlighted: c.sentenceHighlighted || "",
      sentenceTranslation: c.sentenceTranslation || "",
      dictionaryDefinition: c.dictionaryDefinition || "",
      videoName: c.videoName || "",
      cueStart: c.cueStart || 0,
      language: c.language || "",
      source: c.source || "",
      imageName: c.imageName || "",
      imageB64: media.image || "",
      audioName: c.audioName || "",
      audioB64: media.audio || "",
      wordAudioName: c.wordAudioName || "",
      wordAudioB64: media.wordAudio || "",
      sentenceTranslationAudioName: translationTts.sentenceTranslation?.name || "",
      sentenceTranslationAudioB64: translationTts.sentenceTranslation
        ? await blobToBase64(translationTts.sentenceTranslation.blob)
        : "",
      vocabDefinitionTtsName: translationTts.vocabDefinition?.name || "",
      vocabDefinitionTtsB64: translationTts.vocabDefinition
        ? await blobToBase64(translationTts.vocabDefinition.blob)
        : "",
    });
  }

  say("Building the deck…");
  // Posted straight to the backend rather than through background.js — the
  // .apkg is multi-megabyte and the message channel would have to carry it
  // twice. That means carrying the session token by hand; the API takes the
  // user from it, so the export is scoped to whoever is signed in.
  const auth = await bg({ type: "AUTH_GET_TOKEN" });
  if (!auth?.token) throw new Error("Sign in to Kazura before exporting.");
  const res = await fetch(`${cfg.apiBase}/api/player/export-anki`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${auth.token}`,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.message || `Export failed (HTTP ${res.status})`);
  }

  const blob = await res.blob();
  downloadBlob(blob, apkgFileName(payload.deckName));
  say(`Downloaded ${cards.length} card${cards.length === 1 ? "" : "s"}.`);
  return cards.length;
}

// Media for one card, as base64 payloads ready for AnkiConnect or the .apkg
// endpoint. Returns nulls for pieces that failed to capture.
async function loadCardMedia(card) {
  const out = { image: null, audio: null, wordAudio: null };
  const pairs = [["image", card.imageKey], ["audio", card.audioKey], ["wordAudio", card.wordAudioKey]];
  for (const [slot, key] of pairs) {
    if (!key) continue;
    try {
      const blob = await mediaGet(key);
      if (blob && blob.size) out[slot] = await blobToBase64(blob);
    } catch (e) {
      console.warn("[Kazura] media read failed", key, e);
    }
  }
  return out;
}

let activeMiningEditor = null;

// Keeps the card editor's keys and presses away from the video under it.
//
// Keys are taken on `window` in the capture phase, the first stop on the way
// down. Stopping them as they bubble out of the editor is too late for a player
// that listens in the capture phase, and misses a key pressed while focus is on
// the page (after a click on a blank part of the editor). All three key events
// are taken, because a player can act on keyup too.
//
// A stopped event reaches no listener below `window`, the editor's own included,
// so its key handlers are registered here instead of with addEventListener.
// Typing, Tab and Space on a button are default actions and still happen.
function isolateMiningEditorInput(overlay) {
  const handlers = new Map();
  let escape = null;
  const onKey = (event) => {
    event.stopImmediatePropagation();
    const down = event.type === "keydown";
    if (down && event.key === "Escape") { escape?.(event); return; }
    if (!overlay.contains(event.target)) {
      // A focused <video controls> or page button acts on these by default.
      // Tab and browser shortcuts are left alone.
      if (!event.ctrlKey && !event.metaKey && !event.altKey
          && (event.key.length === 1 || /^(Enter|Arrow.*|Home|End|Page.*)$/.test(event.key))) {
        event.preventDefault();
      }
      return;
    }
    if (down) handlers.get(event.target)?.(event);
  };
  const keyTypes = ["keydown", "keypress", "keyup"];
  for (const type of keyTypes) window.addEventListener(type, onKey, true);
  // In fullscreen the editor is mounted inside the player's own element, where
  // a press that bubbles out of it is a press on the video.
  for (const type of ["click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup",
    "touchstart", "touchend", "wheel", "contextmenu"]) {
    overlay.addEventListener(type, (event) => event.stopPropagation(), { passive: true });
  }
  return {
    onKeydown: (el, handler) => handlers.set(el, handler),
    onEscape: (handler) => { escape = handler; },
    release: () => { for (const type of keyTypes) window.removeEventListener(type, onKey, true); },
  };
}

function miningEditorIcon(name) {
  const paths = {
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
    play: '<path d="m5 3 14 9-14 9V3z"/>',
    pause: '<path d="M8 5v14M16 5v14"/>',
    scissors: '<circle cx="6" cy="7" r="3"/><circle cx="6" cy="17" r="3"/><path d="m8.7 8.3 11.3 6.2M8.7 15.7 20 9.5"/>',
    robot: '<rect x="4" y="7" width="16" height="13" rx="2"/><path d="M9 3h6M12 3v4M8 12h.01M16 12h.01M8 16h8"/>',
    mute: '<path d="M11 5 6 9H2v6h4l5 4V5zM23 9l-6 6M17 9l6 6"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
  };
  return `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths[name] || ""}</svg>`;
}

// Feather-style glyphs, matching the stroke weight the mined-cards window uses
// for the same two controls (mined.html).
const MINING_REFRESH_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36" /><polyline points="21 3 21 9 15 9" /></svg>`;
// The delivery toast's glyph: an arrow into a tray, the save/download mark the
// mined-cards window uses for the same act of putting a card somewhere.
const MINING_SAVE_SVG = `<svg class="smce-toast__save" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v11" /><polyline points="7.5 9.5 12 14 16.5 9.5" /><path d="M4 17.5V19a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-1.5" /></svg>`;
const MINING_INFO_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5" /><path d="M12 7.6h.01" /></svg>`;
// Anki connected / not connected. A checkmark and an X rather than a green and a
// red dot — see mined.js CONN_CHECK_SVG for why a coloured dot stopped carrying
// it. The mined-cards window and the player's mined pane (player.js
// ANKI_CHECK_SVG) hold the same pair — change the three together.
const MINING_CONNECTED_SVG = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12" /></svg>`;
const MINING_DISCONNECTED_SVG = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>`;

function miningEditorNode(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// Rich-text fields (sentence, sentence translation, dictionary definition) are
// stored as plain strings where <b>/<i>/<u> are the only real tags allowed;
// everything else is text and gets HTML-escaped. sanitizeRichHtml turns such a
// string into safe innerHTML for a contenteditable field; serializeRichField
// (below) is the inverse, walking a contenteditable's live DOM back into the
// same string shape after the user has typed or used Ctrl+B/I/U.
function sanitizeRichHtml(value) {
  return String(value || "").split(/(<\/?(?:b|i|u)>)/gi).map((part) => {
    const m = /^<(\/?)(b|i|u)>$/i.exec(part);
    return m ? `<${m[1]}${m[2].toLowerCase()}>` : escapeHtml(decodeMiningEntities(part));
  }).join("");
}

function plainRichText(value) {
  return decodeMiningEntities(String(value || "").replace(/<\/?(?:b|i|u)>/gi, ""));
}

// Older mined-card records escaped quotes even though these values live in HTML
// text nodes, not attributes. Decode one or more stored entity layers for the
// editor, then let escapeHtml add back only the markup-sensitive characters.
function decodeMiningEntities(value) {
  let decoded = String(value || "");
  const textarea = document.createElement("textarea");
  for (let pass = 0; pass < 3 && /&(?:#\d+|#x[\da-f]+|[a-z]+);/i.test(decoded); pass++) {
    textarea.innerHTML = decoded;
    const next = textarea.value;
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function setRichField(el, markup) {
  el.innerHTML = sanitizeRichHtml(markup);
}

// Walks a contenteditable's DOM (built by typing, pasting, or the bold/italic/
// underline commands) back into the plain+<b>/<i>/<u> string other card fields
// are stored as. <strong>/<em> are folded into <b>/<i> since some browsers'
// default bold/italic commands produce those instead. Anything else (a <div>
// from pressing Enter, a pasted <span>) is unwrapped: its line break or text
// content survives, its tag does not.
function serializeRichField(root) {
  let out = "";
  const walk = (node) => {
    if (node.nodeType === Node.TEXT_NODE) { out += escapeHtml(node.textContent); return; }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const tag = node.tagName.toLowerCase();
    if (tag === "br") { out += "\n"; return; }
    if (tag === "div" || tag === "p") {
      if (out && !/\n$/.test(out)) out += "\n";
      node.childNodes.forEach(walk);
      return;
    }
    const wrap = (tag === "b" || tag === "strong") ? "b" : (tag === "i" || tag === "em") ? "i" : tag === "u" ? "u" : null;
    if (!wrap) { node.childNodes.forEach(walk); return; }
    out += `<${wrap}>`;
    node.childNodes.forEach(walk);
    out += `</${wrap}>`;
  };
  root.childNodes.forEach(walk);
  return out;
}

// Shown after frame/audio capture completes, while the remaining media reads
// and editor preparation finish. Keep this visually aligned with the real
function showMiningEditorLoader() {
  const mount = document.fullscreenElement || document.body;
  const overlay = miningEditorNode("div", "smce-overlay smce-overlay--loading");
  overlay.innerHTML = `
    <section class="smce smce--skeleton" role="dialog" aria-modal="true" aria-label="Preparing card editor">
      <div class="smce__body">
        <div class="smce__skel smce__skel--wave"></div>
        <div class="smce__row smce__row--triple">
          <div class="smce__skel smce__skel--input"></div>
          <div class="smce__skel smce__skel--input"></div>
          <div class="smce__skel smce__skel--input"></div>
        </div>
        <div class="smce__row smce__row--pair">
          <div class="smce__skel smce__skel--block"></div>
          <div class="smce__skel smce__skel--block"></div>
        </div>
        <div class="smce__row smce__row--pair">
          <div class="smce__skel smce__skel--frame"></div>
          <div class="smce__skel smce__skel--wide"></div>
        </div>
      </div>
      <footer class="smce__footer"><div class="smce__skel smce__skel--status"></div></footer>
    </section>`;
  mount.appendChild(overlay);
  let closed = false;
  return {
    overlay,
    close() {
      if (closed) return;
      closed = true;
      overlay.remove();
    },
  };
}

async function inspectMiningAudio(blob, bins = 220) {
  if (!blob?.size) return { duration: 0, peaks: [] };
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return { duration: 0, peaks: [] };
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    const peaks = new Array(bins).fill(0);
    const framesPerBin = Math.max(1, Math.floor(decoded.length / bins));
    for (let bin = 0; bin < bins; bin++) {
      const from = bin * framesPerBin;
      const to = Math.min(decoded.length, from + framesPerBin);
      let peak = 0;
      for (let channel = 0; channel < decoded.numberOfChannels; channel++) {
        const samples = decoded.getChannelData(channel);
        for (let frame = from; frame < to; frame++) peak = Math.max(peak, Math.abs(samples[frame]));
      }
      peaks[bin] = peak;
    }
    const maxPeak = Math.max(0.001, ...peaks);
    return { duration: decoded.duration || 0, peaks: peaks.map((peak) => peak / maxPeak) };
  } catch (_) {
    return { duration: 0, peaks: [] };
  } finally {
    ctx.close().catch(() => {});
  }
}

function drawMiningWaveform(canvas, peaks) {
  const rect = canvas.getBoundingClientRect();
  const ratio = Math.max(1, window.devicePixelRatio || 1);
  canvas.width = Math.max(1, Math.round(rect.width * ratio));
  canvas.height = Math.max(1, Math.round(rect.height * ratio));
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!peaks.length) return;
  const mid = canvas.height / 2;
  const step = canvas.width / peaks.length;
  const barWidth = Math.max(1, step * 0.58);
  ctx.fillStyle = "rgba(163, 194, 153, 0.92)";
  peaks.forEach((peak, index) => {
    const height = Math.max(2 * ratio, peak * canvas.height * 0.84);
    ctx.fillRect(index * step, mid - height / 2, barWidth, height);
  });
}

async function trimMiningAudio(blob, fromSeconds, toSeconds) {
  if (!blob?.size) return blob;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) throw new Error("Audio trimming is unavailable in this browser");
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    const from = Math.max(0, Math.min(decoded.duration, Number(fromSeconds) || 0));
    const to = Math.max(from, Math.min(decoded.duration, Number(toSeconds) || decoded.duration));
    if (from <= 0.01 && to >= decoded.duration - 0.01) return blob;
    const startFrame = Math.floor(from * decoded.sampleRate);
    const endFrame = Math.max(startFrame + 1, Math.ceil(to * decoded.sampleRate));
    const samples = new Float32Array(endFrame - startFrame);
    for (let channel = 0; channel < decoded.numberOfChannels; channel++) {
      const source = decoded.getChannelData(channel);
      for (let frame = startFrame; frame < endFrame; frame++) {
        samples[frame - startFrame] += source[frame] / decoded.numberOfChannels;
      }
    }
    return encodePcmToWav(samples, decoded.sampleRate);
  } finally {
    ctx.close().catch(() => {});
  }
}

async function openMiningCardEditor({ card, userId, wordState, ankiDeck, onAnkiDeckChange, onStatus, loader }) {
  if (activeMiningEditor) throw new Error("Finish the open card editor first");
  const say = (text) => { if (onStatus) onStatus(text); };
  say("Preparing card editor...");

  const [imageBlob, sentenceAudioBlob, initialWordAudioBlob] = await Promise.all([
    card.imageKey ? mediaGet(card.imageKey).catch(() => null) : null,
    card.audioKey ? mediaGet(card.audioKey).catch(() => null) : null,
    card.wordAudioKey ? mediaGet(card.wordAudioKey).catch(() => null) : null,
  ]);
  // An advanced mine hands the editor its card before word audio has landed
  // (see setPendingWordAudio in mineCard/mineYouTubeCard) — this reassigns
  // once the still-running fetch resolves, wherever it's read below.
  let currentWordAudioBlob = initialWordAudioBlob;
  const audioInfo = await inspectMiningAudio(sentenceAudioBlob);
  const audioDuration = audioInfo.duration;
  const mount = document.fullscreenElement || document.body;
  loader?.close();
  const overlay = miningEditorNode("div", "smce-overlay");
  const formatGroup = (target, label) => `
          <div class="smce__format-group" role="group" aria-label="${label} formatting">
            <button class="smce__format-btn" type="button" data-format="bold" data-target="${target}" title="Bold (Ctrl+B)"><b>B</b></button>
            <button class="smce__format-btn" type="button" data-format="italic" data-target="${target}" title="Italic (Ctrl+I)"><i>I</i></button>
            <button class="smce__format-btn" type="button" data-format="underline" data-target="${target}" title="Underline (Ctrl+U)"><u>U</u></button>
          </div>`;
  // Only shown when the host found a subtitle track translation for this cue
  // (card.sentenceTranslationTrack) — otherwise there is nothing to swap TO,
  // and the field falls back to the plain LLM translation exactly as it did
  // before this button existed. Reuses MINING_REFRESH_SVG's looping-arrow
  // glyph rather than a new asset, since it is the same "get the other one"
  // gesture as the Anki recheck icon in this same editor.
  const translationSwapHtml = card.sentenceTranslationTrack
    ? `<button class="smce__source-btn" type="button" data-action="swap-translation" title="Swap between the subtitle's translation and the AI translation" aria-label="Swap between the subtitle's translation and the AI translation">${MINING_REFRESH_SVG}</button>`
    : "";
  overlay.innerHTML = `
    <section class="smce" role="dialog" aria-modal="true" aria-label="Edit mined card">
      <button class="smce__icon-btn smce__close" type="button" data-action="close" aria-label="Close editor" title="Close">${miningEditorIcon("close")}</button>
      <div class="smce__body">
        <section class="smce__section">
          <div class="smce__section-head"><h3>Sentence audio</h3><button class="smce__icon-btn smce__icon-btn--sm" type="button" data-action="play-sentence" aria-label="Play sentence audio" title="Play sentence audio">${miningEditorIcon("play")}</button></div>
          <div class="smce__waveform" data-waveform>
            <canvas aria-hidden="true"></canvas>
            <div class="smce__wave-mask smce__wave-mask--start" data-wave-mask="start"></div>
            <div class="smce__wave-mask smce__wave-mask--end" data-wave-mask="end"></div>
            <div class="smce__wave-playhead" data-wave-playhead aria-hidden="true"></div>
            <button class="smce__wave-handle smce__wave-handle--start" type="button" data-wave-handle="start" aria-label="Drag clip start" title="Drag clip start"></button>
            <button class="smce__wave-handle smce__wave-handle--end" type="button" data-wave-handle="end" aria-label="Drag clip end" title="Drag clip end"></button>
          </div>
          <div class="smce__trim-times"><span>Start <output data-trim-output="start">0.00s</output></span><span>End <output data-trim-output="end">0.00s</output></span></div>
          <p class="smce__empty hidden" data-audio-empty>No sentence audio captured</p>
        </section>
        <div class="smce__row smce__row--triple">
          <label class="smce__field"><span>Word</span><input data-field="word" type="text"></label>
          <label class="smce__field"><span>Word translation</span><input data-field="wordTranslation" type="text"></label>
          <!-- Play sits beside the label, where the two audio sections put
               theirs, leaving the source picker the field's full width so its
               chevron lands at the box's right edge. -->
          <div class="smce__field">
            <div class="smce__field-head"><span>Word audio</span><button class="smce__icon-btn smce__icon-btn--sm" type="button" data-action="play-word" aria-label="Play selected word audio" title="Play selected word audio">${miningEditorIcon("play")}</button></div>
            <div class="smce__word-audio-controls">
              <div class="smce__word-audio-picker" data-word-audio-picker>
                <button class="smce__word-audio-trigger" type="button" data-word-audio-trigger aria-haspopup="listbox" aria-expanded="false" aria-label="Word audio source">
                  <span class="smce__word-option-icon" data-word-audio-icon aria-hidden="true">${miningEditorIcon("robot")}</span>
                  <span data-word-audio-label title="${wordTtsSourceLabel(card.language)}">${wordTtsSourceLabel(card.language)}</span>
                  <span class="smce__word-audio-chevron" aria-hidden="true">${miningEditorIcon("chevron")}</span>
                </button>
                <div class="smce__word-audio-menu hidden" data-word-audio-menu role="listbox" aria-label="Word audio source"></div>
              </div>
            </div>
          </div>
        </div>
        <section class="smce__section smce__word-trim hidden" data-word-trim>
          <div class="smce__section-head"><h3>Word audio · Trim sentence audio</h3><button class="smce__icon-btn smce__icon-btn--sm" type="button" data-action="play-word-trim" aria-label="Play trimmed word audio" title="Play trimmed word audio">${miningEditorIcon("play")}</button></div>
          <div class="smce__waveform" data-word-waveform>
            <canvas aria-hidden="true"></canvas>
            <div class="smce__wave-mask smce__wave-mask--start" data-word-wave-mask="start"></div>
            <div class="smce__wave-mask smce__wave-mask--end" data-word-wave-mask="end"></div>
            <div class="smce__wave-playhead" data-word-wave-playhead aria-hidden="true"></div>
            <button class="smce__wave-handle smce__wave-handle--start" type="button" data-word-wave-handle="start" aria-label="Drag word clip start" title="Drag word clip start"></button>
            <button class="smce__wave-handle smce__wave-handle--end" type="button" data-word-wave-handle="end" aria-label="Drag word clip end" title="Drag word clip end"></button>
          </div>
          <div class="smce__trim-times"><span>Start <output data-word-trim-output="start">0.00s</output></span><span>End <output data-word-trim-output="end">0.00s</output></span></div>
          <p class="smce__empty hidden" data-word-audio-empty>No sentence audio is available to trim</p>
        </section>
        <div class="smce__row smce__row--pair">
          <div class="smce__field">
            <div class="smce__field-head"><span>Sentence</span>${formatGroup("sentence", "Sentence")}</div>
            <div class="smce__rich" data-field="sentence" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Sentence" data-placeholder="Sentence"></div>
          </div>
          <div class="smce__field">
            <div class="smce__field-head"><span class="smce__swap-label">Sentence translation${translationSwapHtml}</span>${formatGroup("sentenceTranslation", "Sentence translation")}</div>
            <div class="smce__rich" data-field="sentenceTranslation" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Sentence translation" data-placeholder="Sentence translation"></div>
          </div>
        </div>
        <div class="smce__row smce__row--pair">
          <div class="smce__field">
            <div class="smce__field-head"><span>Image</span></div>
            <div class="smce__frame" data-image-preview><span>No image captured</span></div>
          </div>
          <div class="smce__field smce__field--fill">
            <div class="smce__field-head"><span>Dictionary definition</span>${formatGroup("dictionaryDefinition", "Dictionary definition")}</div>
            <div class="smce__rich smce__rich--wide" data-field="dictionaryDefinition" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Dictionary definition" data-placeholder="Dictionary definition"></div>
          </div>
        </div>
      </div>
      <footer class="smce__footer">
        <p data-editor-status role="status" aria-live="polite"></p>
        <div>
          <div class="smce__anki" data-anki>
            <span class="smce__anki-state" data-anki-state aria-hidden="true"></span>
            <span class="smce__anki-text" data-anki-text role="status" aria-live="polite">Checking Anki...</span>
            <!-- Both icons belong to the failure state only: they are the two
                 things a user can do when Anki is missing (look again, find out
                 why), and neither has a job once the bridge answers. -->
            <button class="smce__anki-icon hidden" type="button" data-anki-recheck title="Look for Anki again" aria-label="Look for Anki again">${MINING_REFRESH_SVG}</button>
            <span class="smce__anki-tip hidden" data-anki-tip>
              <button class="smce__anki-icon" type="button" aria-label="How to connect Anki" aria-describedby="smce-anki-tip-body">${MINING_INFO_SVG}</button>
              <span class="smce__anki-tip-body" id="smce-anki-tip-body" role="tooltip" data-anki-tip-body></span>
            </span>
            <select class="smce__anki-deck" data-anki-deck disabled aria-label="Anki deck for mined cards"></select>
          </div>
          <button class="smce__button smce__button--primary" type="button" data-action="save">Send card</button>
        </div>
      </footer>
    </section>`;
  mount.appendChild(overlay);
  activeMiningEditor = overlay;
  const input = isolateMiningEditorInput(overlay);

  const field = (name) => overlay.querySelector(`[data-field="${name}"]`);
  for (const name of ["word", "wordTranslation"]) {
    field(name).value = decodeMiningEntities(card[name] || "");
  }
  setRichField(field("sentence"), card.sentenceHighlighted || card.sentence || "");
  setRichField(field("sentenceTranslation"), card.sentenceTranslation || "");
  setRichField(field("dictionaryDefinition"), card.dictionaryDefinition || "");
  overlay.querySelectorAll(".smce__rich").forEach((el) => {
    input.onKeydown(el, (event) => {
      if (!event.ctrlKey || event.altKey || event.shiftKey) return;
      const key = event.key.toLowerCase();
      const format = key === "b" ? "bold" : key === "i" ? "italic" : key === "u" ? "underline" : "";
      if (!format) return;
      event.preventDefault();
      document.execCommand(format);
      paintFormatButtons();
    });
  });
  // The B / I / U buttons sit faint and light up only while the caret or the
  // selection in their own field carries that format (`-on`, word-popup.css).
  const formatButtons = [...overlay.querySelectorAll(".smce__format-btn")];
  function paintFormatButtons() {
    for (const button of formatButtons) {
      const on = document.activeElement === field(button.dataset.target)
        && document.queryCommandState(button.dataset.format);
      button.classList.toggle("-on", on);
      button.setAttribute("aria-pressed", String(on));
    }
  }
  document.addEventListener("selectionchange", paintFormatButtons);
  overlay.addEventListener("focusout", () => setTimeout(paintFormatButtons));
  // The swap arrow sits beside the field's label. Which translation is showing
  // is said by its tooltip alone.
  const swapTranslationButton = overlay.querySelector('[data-action="swap-translation"]');
  if (swapTranslationButton) {
    const paintSwapTitle = () => {
      swapTranslationButton.title = card.sentenceTranslationSource === "track"
        ? "Showing the subtitle's own translation — click to use the AI translation instead"
        : "Showing the AI translation — click to use the subtitle's own translation instead";
    };
    paintSwapTitle();
    swapTranslationButton.addEventListener("mousedown", (event) => event.preventDefault());
    swapTranslationButton.addEventListener("click", () => {
      card.sentenceTranslationSource = card.sentenceTranslationSource === "track" ? "llm" : "track";
      const next = card.sentenceTranslationSource === "track"
        ? card.sentenceTranslationTrack : card.sentenceTranslationLlm;
      setRichField(field("sentenceTranslation"), next || "");
      paintSwapTitle();
    });
  }
  formatButtons.forEach((button) => {
    // Keeps the field's current selection/focus in place — a click would
    // otherwise blur the field and collapse the selection before the format
    // command below ever runs.
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => {
      field(button.dataset.target).focus();
      document.execCommand(button.dataset.format);
      paintFormatButtons();
    });
  });
  const editorStatus = overlay.querySelector("[data-editor-status]");
  const ankiState = overlay.querySelector("[data-anki-state]");
  const ankiText = overlay.querySelector("[data-anki-text]");
  const ankiDeckSelect = overlay.querySelector("[data-anki-deck]");
  const ankiRecheck = overlay.querySelector("[data-anki-recheck]");
  const ankiTip = overlay.querySelector("[data-anki-tip]");
  // Mirrors deliverMinedCard's own choice below: it sends to Anki when the
  // bridge answers and falls back to Kazura's saved-card queue otherwise,
  // so the button says up front which one this click will do.
  const saveButton = overlay.querySelector('[data-action="save"]');
  fillAnkiSetupTip(overlay.querySelector("[data-anki-tip-body]"));
  ankiDeckSelect.appendChild(miningEditorNode("option", null, ankiDeck || "Kazura Mining"));
  ankiDeckSelect.value = ankiDeck || "Kazura Mining";
  ankiDeckSelect.addEventListener("change", () => {
    const deckName = ankiDeckSelect.value.trim() || "Kazura Mining";
    onAnkiDeckChange?.(deckName);
  });

  let ankiProbing = false;
  // `force` comes from the refresh icon; the mount-time probe takes whatever
  // the pickaxe's prewarm already fetched.
  async function probeAnkiForEditor(force) {
    if (ankiProbing) return;
    ankiProbing = true;
    ankiRecheck.disabled = true;
    ankiRecheck.classList.add("-spin");
    if (force) {
      // Empty while the probe is in flight: the text says "Checking Anki…", and a
      // third glyph for "don't know yet" would read as a verdict.
      ankiState.innerHTML = "";
      ankiText.textContent = "Checking Anki...";
    }
    try {
      // Usually already resolved: the pickaxe starts this on mousedown, a
      // capture ago. See ankiEditorHandshake.
      const [version, decks] = await ankiEditorHandshake({ force });
      if (!overlay.isConnected) return;
      const current = ankiDeckSelect.value.trim() || ankiDeck || "Kazura Mining";
      const names = Array.isArray(decks) ? decks.slice().sort((a, b) => String(a).localeCompare(String(b))) : [];
      if (!names.includes(current)) names.unshift(current);
      ankiDeckSelect.innerHTML = "";
      for (const name of names) {
        const option = miningEditorNode("option", null, name);
        option.value = name;
        if (name === current) option.selected = true;
        ankiDeckSelect.appendChild(option);
      }
      ankiDeckSelect.disabled = false;
      ankiState.innerHTML = MINING_CONNECTED_SVG;
      ankiText.textContent = `Anki connected (v${version})`;
      saveButton.textContent = "Send to Anki";
      ankiRecheck.classList.add("hidden");
      ankiTip.classList.add("hidden");
    } catch (error) {
      if (!overlay.isConnected) return;
      ankiDeckSelect.disabled = true;
      ankiState.innerHTML = MINING_DISCONNECTED_SVG;
      ankiText.textContent = error?.message || "Anki is not connected";
      saveButton.textContent = "Save for Later";
      ankiRecheck.classList.remove("hidden");
      ankiTip.classList.remove("hidden");
    } finally {
      ankiProbing = false;
      ankiRecheck.disabled = false;
      ankiRecheck.classList.remove("-spin");
    }
  }
  ankiRecheck.addEventListener("click", () => probeAnkiForEditor(true));
  probeAnkiForEditor(false);
  const waveform = overlay.querySelector("[data-waveform]");
  const waveformCanvas = waveform.querySelector("canvas");
  const startHandle = waveform.querySelector('[data-wave-handle="start"]');
  const endHandle = waveform.querySelector('[data-wave-handle="end"]');
  const startMask = waveform.querySelector('[data-wave-mask="start"]');
  const endMask = waveform.querySelector('[data-wave-mask="end"]');
  const sentencePlayhead = waveform.querySelector("[data-wave-playhead]");
  const startOutput = overlay.querySelector('[data-trim-output="start"]');
  const endOutput = overlay.querySelector('[data-trim-output="end"]');
  const sentencePlay = overlay.querySelector('[data-action="play-sentence"]');
  const wordPlay = overlay.querySelector('[data-action="play-word"]');
  const wordAudioPicker = overlay.querySelector("[data-word-audio-picker]");
  const wordAudioTrigger = overlay.querySelector("[data-word-audio-trigger]");
  const wordAudioMenu = overlay.querySelector("[data-word-audio-menu]");
  const wordAudioLabel = overlay.querySelector("[data-word-audio-label]");
  const wordAudioIcon = overlay.querySelector("[data-word-audio-icon]");
  const wordTrimSection = overlay.querySelector("[data-word-trim]");
  const wordTrimPlay = overlay.querySelector('[data-action="play-word-trim"]');
  const wordWaveform = overlay.querySelector("[data-word-waveform]");
  const wordWaveformCanvas = wordWaveform.querySelector("canvas");
  const wordStartHandle = wordWaveform.querySelector('[data-word-wave-handle="start"]');
  const wordEndHandle = wordWaveform.querySelector('[data-word-wave-handle="end"]');
  const wordStartMask = wordWaveform.querySelector('[data-word-wave-mask="start"]');
  const wordEndMask = wordWaveform.querySelector('[data-word-wave-mask="end"]');
  const wordPlayhead = wordWaveform.querySelector("[data-word-wave-playhead]");
  const wordStartOutput = overlay.querySelector('[data-word-trim-output="start"]');
  const wordEndOutput = overlay.querySelector('[data-word-trim-output="end"]');
  const objectUrls = [];
  let playingAudio = null;
  let sentenceStopTimer = null;
  let previewAnimationFrame = null;
  let submitting = false;
  // Clips captured for this editor carry MINE_AUDIO_EDIT_HEADROOM of extra audio
  // on each side and record where the standard cue window sits inside them. Open
  // the handles on that window so the slack shows up outside them, ready to drag
  // into when a cue's timings cut a syllable. Clips from the real-time recorders
  // have no headroom and no marks, so they open at full width as they always did.
  let trimStart = 0;
  let trimEnd = audioDuration || 0;
  const seedStart = Number(card.trimStart);
  const seedEnd = Number(card.trimEnd);
  if (audioDuration > 0 && Number.isFinite(seedStart) && Number.isFinite(seedEnd) && seedEnd > seedStart) {
    trimStart = Math.max(0, Math.min(seedStart, audioDuration - 0.05));
    trimEnd = Math.max(trimStart + 0.05, Math.min(seedEnd, audioDuration));
  }
  let wordTrimStart = trimStart;
  let wordTrimEnd = trimEnd;
  let waveformResizeObserver = null;
  let wordWaveformResizeObserver = null;
  const wordAudioCache = new Map();

  if (imageBlob?.size) {
    const imageUrl = URL.createObjectURL(imageBlob);
    objectUrls.push(imageUrl);
    const image = miningEditorNode("img");
    image.src = imageUrl;
    image.alt = "Captured video frame";
    const preview = overlay.querySelector("[data-image-preview]");
    preview.replaceChildren(image);
  }

  const paintTrim = () => {
    const startPercent = audioDuration ? (trimStart / audioDuration) * 100 : 0;
    const endPercent = audioDuration ? (trimEnd / audioDuration) * 100 : 100;
    startMask.style.width = `${startPercent}%`;
    endMask.style.left = `${endPercent}%`;
    startHandle.style.left = `${startPercent}%`;
    endHandle.style.left = `${endPercent}%`;
    startHandle.setAttribute("aria-valuenow", trimStart.toFixed(2));
    endHandle.setAttribute("aria-valuenow", trimEnd.toFixed(2));
    startOutput.value = `${trimStart.toFixed(2)}s`;
    endOutput.value = `${trimEnd.toFixed(2)}s`;
  };
  const setTrimFromPointer = (edge, clientX) => {
    const rect = waveform.getBoundingClientRect();
    const seconds = Math.max(0, Math.min(audioDuration, ((clientX - rect.left) / rect.width) * audioDuration));
    if (edge === "start") trimStart = Math.min(seconds, trimEnd - 0.05);
    else trimEnd = Math.max(seconds, trimStart + 0.05);
    paintTrim();
  };
  const bindWaveHandle = (handle, edge) => {
    handle.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      waveform.classList.add("smce__waveform--dragging");
      setTrimFromPointer(edge, event.clientX);
    });
    handle.addEventListener("pointermove", (event) => {
      if (!handle.hasPointerCapture(event.pointerId)) return;
      setTrimFromPointer(edge, event.clientX);
    });
    const finish = (event) => {
      if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
      waveform.classList.remove("smce__waveform--dragging");
    };
    handle.addEventListener("pointerup", finish);
    handle.addEventListener("pointercancel", finish);
    input.onKeydown(handle, (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const delta = event.key === "ArrowLeft" ? -0.05 : 0.05;
      if (edge === "start") trimStart = Math.max(0, Math.min(trimEnd - 0.05, trimStart + delta));
      else trimEnd = Math.min(audioDuration, Math.max(trimStart + 0.05, trimEnd + delta));
      paintTrim();
    });
  };
  bindWaveHandle(startHandle, "start");
  bindWaveHandle(endHandle, "end");
  paintTrim();
  const hasSentenceAudio = !!sentenceAudioBlob?.size && audioDuration > 0;
  sentencePlay.disabled = !hasSentenceAudio;
  startHandle.disabled = !hasSentenceAudio;
  endHandle.disabled = !hasSentenceAudio;
  drawMiningWaveform(waveformCanvas, audioInfo.peaks);
  if (typeof ResizeObserver === "function") {
    waveformResizeObserver = new ResizeObserver(() => drawMiningWaveform(waveformCanvas, audioInfo.peaks));
    waveformResizeObserver.observe(waveform);
  }
  overlay.querySelector("[data-audio-empty]").classList.toggle("hidden", hasSentenceAudio);

  const paintWordTrim = () => {
    const startPercent = audioDuration ? (wordTrimStart / audioDuration) * 100 : 0;
    const endPercent = audioDuration ? (wordTrimEnd / audioDuration) * 100 : 100;
    wordStartMask.style.width = `${startPercent}%`;
    wordEndMask.style.left = `${endPercent}%`;
    wordStartHandle.style.left = `${startPercent}%`;
    wordEndHandle.style.left = `${endPercent}%`;
    wordStartHandle.setAttribute("aria-valuenow", wordTrimStart.toFixed(2));
    wordEndHandle.setAttribute("aria-valuenow", wordTrimEnd.toFixed(2));
    wordStartOutput.value = `${wordTrimStart.toFixed(2)}s`;
    wordEndOutput.value = `${wordTrimEnd.toFixed(2)}s`;
  };
  const setWordTrimFromPointer = (edge, clientX) => {
    const rect = wordWaveform.getBoundingClientRect();
    const seconds = Math.max(0, Math.min(audioDuration, ((clientX - rect.left) / rect.width) * audioDuration));
    if (edge === "start") wordTrimStart = Math.min(seconds, wordTrimEnd - 0.05);
    else wordTrimEnd = Math.max(seconds, wordTrimStart + 0.05);
    paintWordTrim();
  };
  const bindWordWaveHandle = (handle, edge) => {
    handle.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      wordWaveform.classList.add("smce__waveform--dragging");
      setWordTrimFromPointer(edge, event.clientX);
    });
    handle.addEventListener("pointermove", (event) => {
      if (handle.hasPointerCapture(event.pointerId)) setWordTrimFromPointer(edge, event.clientX);
    });
    const finish = (event) => {
      if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
      wordWaveform.classList.remove("smce__waveform--dragging");
    };
    handle.addEventListener("pointerup", finish);
    handle.addEventListener("pointercancel", finish);
    input.onKeydown(handle, (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const delta = event.key === "ArrowLeft" ? -0.05 : 0.05;
      if (edge === "start") wordTrimStart = Math.max(0, Math.min(wordTrimEnd - 0.05, wordTrimStart + delta));
      else wordTrimEnd = Math.min(audioDuration, Math.max(wordTrimStart + 0.05, wordTrimEnd + delta));
      paintWordTrim();
    });
  };
  bindWordWaveHandle(wordStartHandle, "start");
  bindWordWaveHandle(wordEndHandle, "end");
  paintWordTrim();
  wordTrimPlay.disabled = !hasSentenceAudio;
  wordStartHandle.disabled = !hasSentenceAudio;
  wordEndHandle.disabled = !hasSentenceAudio;
  overlay.querySelector("[data-word-audio-empty]").classList.toggle("hidden", hasSentenceAudio);
  drawMiningWaveform(wordWaveformCanvas, audioInfo.peaks);
  if (typeof ResizeObserver === "function") {
    wordWaveformResizeObserver = new ResizeObserver(() => drawMiningWaveform(wordWaveformCanvas, audioInfo.peaks));
    wordWaveformResizeObserver.observe(wordWaveform);
  }

  const wordAudioOptions = new Map();
  let wordAudioChoice = currentWordAudioBlob?.size ? "tts" : "none";
  let wordAudioUserPicked = false;
  const closeWordAudioMenu = () => {
    wordAudioMenu.classList.add("hidden");
    wordAudioTrigger.setAttribute("aria-expanded", "false");
  };
  const setWordAudioChoice = (value, userPicked = true) => {
    const option = wordAudioOptions.get(value);
    if (!option || option.disabled) return;
    wordAudioChoice = value;
    if (userPicked) wordAudioUserPicked = true;
    wordAudioLabel.textContent = option.label;
    wordAudioLabel.title = option.label;
    // Never `hidden` (display:none) this span: the trigger is a fixed
    // icon/label/chevron grid, and removing the icon column when a source has
    // none (e.g. a Forvo pronunciation) shifts the label and chevron left by a
    // column each, squeezing the label into the 18px icon slot and stranding
    // the chevron short of the box's right edge.
    wordAudioIcon.innerHTML = option.icon ? miningEditorIcon(option.icon) : "";
    for (const entry of wordAudioOptions.values()) {
      const selected = entry.value === value;
      entry.row.classList.toggle("-selected", selected);
      entry.row.setAttribute("aria-selected", String(selected));
    }
    wordTrimSection.classList.toggle("hidden", value !== "trim-sentence");
    wordPlay.disabled = value === "none" || (value === "trim-sentence" && !hasSentenceAudio);
    closeWordAudioMenu();
    if (value === "trim-sentence") {
      drawMiningWaveform(wordWaveformCanvas, audioInfo.peaks);
    }
  };
  const addWordAudioOption = (value, label, { icon = "", audioUrl = "", preview = false, disabled = false } = {}) => {
    const row = miningEditorNode("div", "smce__word-option");
    row.setAttribute("role", "option");
    row.dataset.value = value;
    const select = miningEditorNode("button", "smce__word-option-select");
    select.type = "button";
    select.disabled = disabled;
    select.innerHTML = `${icon ? `<span class="smce__word-option-icon" aria-hidden="true">${miningEditorIcon(icon)}</span>` : ""}<span>${escapeHtml(label)}</span>`;
    select.addEventListener("click", () => setWordAudioChoice(value));
    row.appendChild(select);
    const entry = { value, label, icon, audioUrl, row, disabled };
    wordAudioOptions.set(value, entry);
    if (preview) {
      const previewButton = miningEditorNode("button", "smce__word-option-preview");
      previewButton.type = "button";
      previewButton.dataset.wordOptionPreview = value;
      previewButton.title = `Preview ${label}`;
      previewButton.setAttribute("aria-label", `Preview ${label}`);
      previewButton.innerHTML = miningEditorIcon("play");
      previewButton.addEventListener("click", async (event) => {
        event.stopPropagation();
        try { await playBlob(await resolveWordAudio(value), previewButton); }
        catch (error) { editorStatus.textContent = error?.message || String(error); }
      });
      row.appendChild(previewButton);
    }
    wordAudioMenu.appendChild(row);
    return entry;
  };
  addWordAudioOption("trim-sentence", "Trim sentence audio", { icon: "scissors", disabled: !hasSentenceAudio });
  addWordAudioOption("tts", wordTtsSourceLabel(card.language), { icon: "robot" });
  addWordAudioOption("none", "No word audio", { icon: "mute" });
  const wordAudioDivider = miningEditorNode("div", "smce__word-option-divider hidden");
  wordAudioMenu.appendChild(wordAudioDivider);
  // The word audio already captured for this card (via FETCH_WORD_AUDIO, which
  // tries Forvo before falling back to TTS — see background.js's fetchWordAudio)
  // is free to reuse: it saves the editor a re-fetch of whichever source wins
  // below, rather than showing it as a separate, confusingly-duplicate option.
  if (currentWordAudioBlob?.size) {
    wordAudioCache.set("tts", currentWordAudioBlob);
  }
  setWordAudioChoice(wordAudioChoice, false);
  wordAudioTrigger.addEventListener("click", () => {
    const opening = wordAudioMenu.classList.contains("hidden");
    wordAudioMenu.classList.toggle("hidden", !opening);
    wordAudioTrigger.setAttribute("aria-expanded", String(opening));
  });
  const closeWordAudioOnOutside = (event) => {
    if (!wordAudioPicker.contains(event.target)) closeWordAudioMenu();
  };
  overlay.addEventListener("mousedown", closeWordAudioOnOutside);

  const resolveWordAudio = async (choice = wordAudioChoice) => {
    if (choice === "none") return null;
    if (choice === "trim-sentence") {
      if (!hasSentenceAudio) throw new Error("No sentence audio is available to trim");
      return await trimMiningAudio(sentenceAudioBlob, wordTrimStart, wordTrimEnd);
    }
    if (wordAudioCache.has(choice)) return wordAudioCache.get(choice);
    let response;
    if (choice === "tts") {
      response = await bg({ type: "FETCH_WORD_TTS", payload: { word: field("word").value.trim(), language: card.language } });
    } else {
      const audioUrl = wordAudioOptions.get(choice)?.audioUrl;
      response = await bg({ type: "FETCH_PRONUNCIATION_AUDIO", payload: { audioUrl } });
    }
    const blob = response?.ok && response.dataUrl ? dataUrlToBlob(response.dataUrl) : null;
    if (!blob?.size) throw new Error(response?.error || "That pronunciation could not be loaded");
    wordAudioCache.set(choice, blob);
    return blob;
  };

  bg({ type: "FETCH_WORD_PRONUNCIATIONS", payload: { word: card.word, language: card.language } }).then((response) => {
    const pronunciations = response?.ok && Array.isArray(response.pronunciations) ? response.pronunciations : [];
    wordAudioDivider.classList.toggle("hidden", !pronunciations.length);
    pronunciations.forEach((pronunciation, index) => {
      addWordAudioOption(`pron:${index}`, pronunciation.username || `Pronunciation ${index + 1}`, {
        audioUrl: pronunciation.audioUrl || "",
        preview: true,
      });
    });
    // Forvo beats TTS by default — same preference FETCH_WORD_AUDIO already
    // applied when this card was mined — unless the reader picked a source
    // themselves in the meantime.
    if (pronunciations.length && !wordAudioUserPicked) {
      const bestIndex = pronunciations.reduce((best, p, idx) =>
        (p.rate || 0) > (pronunciations[best].rate || 0) ? idx : best, 0);
      if (currentWordAudioBlob?.size) {
        wordAudioCache.delete("tts");
        wordAudioCache.set(`pron:${bestIndex}`, currentWordAudioBlob);
      }
      setWordAudioChoice(`pron:${bestIndex}`, false);
    }
  }).catch(() => {});

  // An advanced mine opens this editor before word audio has landed — see
  // setPendingWordAudio — so the fetch that started back when capture began
  // is still in flight here. Fill the "tts" option in once it resolves,
  // exactly like a late-arriving pronunciation above; guarded the same way so
  // whichever of the two lands second doesn't clobber a choice the other (or
  // the reader) already made.
  if (card.wordAudioPromise) {
    card.wordAudioPromise.then((blob) => {
      if (!blob?.size) return;
      currentWordAudioBlob = blob;
      wordAudioCache.set("tts", blob);
      if (!wordAudioUserPicked && wordAudioChoice === "none") {
        setWordAudioChoice("tts", false);
      }
    }).catch(() => {});
  }

  const stopPreview = () => {
    clearTimeout(sentenceStopTimer);
    sentenceStopTimer = null;
    if (previewAnimationFrame != null) cancelAnimationFrame(previewAnimationFrame);
    previewAnimationFrame = null;
    if (playingAudio) {
      playingAudio.pause();
      playingAudio = null;
    }
    sentencePlayhead.classList.remove("smce__wave-playhead--visible");
    wordPlayhead.classList.remove("smce__wave-playhead--visible");
    sentencePlay.innerHTML = miningEditorIcon("play");
    wordPlay.innerHTML = miningEditorIcon("play");
    wordTrimPlay.innerHTML = miningEditorIcon("play");
    overlay.querySelectorAll("[data-word-option-preview]").forEach((button) => {
      button.innerHTML = miningEditorIcon("play");
    });
  };
  const playBlob = async (blob, button, from = 0, to = null, playhead = null) => {
    stopPreview();
    if (!blob?.size) return;
    const url = URL.createObjectURL(blob);
    objectUrls.push(url);
    const audio = new Audio(url);
    playingAudio = audio;
    audio.currentTime = from;
    button.innerHTML = miningEditorIcon("pause");
    if (playhead && audioDuration > 0) {
      playhead.classList.add("smce__wave-playhead--visible");
      const updatePlayhead = () => {
        if (playingAudio !== audio) return;
        playhead.style.left = `${Math.max(0, Math.min(100, (audio.currentTime / audioDuration) * 100))}%`;
        previewAnimationFrame = requestAnimationFrame(updatePlayhead);
      };
      updatePlayhead();
    }
    audio.addEventListener("ended", stopPreview, { once: true });
    try { await audio.play(); }
    catch (error) { stopPreview(); throw error; }
    if (to != null) sentenceStopTimer = setTimeout(stopPreview, Math.max(0, to - from) * 1000);
  };
  sentencePlay.addEventListener("click", () => {
    if (playingAudio) { stopPreview(); return; }
    playBlob(sentenceAudioBlob, sentencePlay, trimStart, trimEnd, sentencePlayhead).catch((error) => {
      editorStatus.textContent = error?.message || String(error);
    });
  });
  wordTrimPlay.addEventListener("click", () => {
    if (playingAudio) { stopPreview(); return; }
    playBlob(sentenceAudioBlob, wordTrimPlay, wordTrimStart, wordTrimEnd, wordPlayhead).catch((error) => {
      editorStatus.textContent = error?.message || String(error);
    });
  });
  wordPlay.addEventListener("click", async () => {
    if (playingAudio) { stopPreview(); return; }
    try { await playBlob(await resolveWordAudio(), wordPlay); }
    catch (error) { editorStatus.textContent = error?.message || String(error); }
  });

  say("Card editor opened.");
  field("word").focus();
  return await new Promise((resolve, reject) => {
    const cleanup = () => {
      stopPreview();
      waveformResizeObserver?.disconnect();
      wordWaveformResizeObserver?.disconnect();
      objectUrls.forEach((url) => URL.revokeObjectURL(url));
      overlay.remove();
      if (activeMiningEditor === overlay) activeMiningEditor = null;
      input.release();
      document.removeEventListener("selectionchange", paintFormatButtons);
    };
    const cancel = async () => {
      if (submitting) return;
      cleanup();
      await discardMinedCardMedia(card).catch(() => {});
      say("Edit cancelled.");
      resolve({ ok: false, cancelled: true });
    };
    const submit = async () => {
      if (submitting) return;
      const word = field("word").value.trim();
      const sentenceMarkup = serializeRichField(field("sentence")).trim();
      const sentence = plainRichText(sentenceMarkup).trim();
      if (!word || !sentence) {
        editorStatus.textContent = "Word and sentence are required.";
        return;
      }
      submitting = true;
      card.word = word;
      card.wordTranslation = field("wordTranslation").value.trim();
      card.dictionaryDefinition = serializeRichField(field("dictionaryDefinition")).trim();
      card.sentence = sentence;
      card.sentenceTranslation = serializeRichField(field("sentenceTranslation")).trim();
      card.sentenceHighlighted = sentenceMarkup;
      // Everything above is what the user typed, and reading it is the whole of
      // what the press needs the editor for. The media work below and the send
      // after it run once this modal is off the video — see
      // sendMinedCardInBackground. The fields are read out of the overlay while
      // it is still mounted; `resolveWordAudio` is deliberately left for the
      // background step even though it reads one of them, because it only ever
      // queries this overlay's own (now detached, but still live) DOM.
      const prepare = async () => {
        if (sentenceAudioBlob?.size) {
          const trimmed = await trimMiningAudio(sentenceAudioBlob, trimStart, trimEnd);
          await mediaPut(card.audioKey, trimmed);
          card.audioName = mineMediaName(card.id, "audio", extForMime(trimmed.type, "wav"));
        }
        const selectedWordAudio = await resolveWordAudio();
        if (selectedWordAudio?.size) {
          card.wordAudioKey = card.wordAudioKey || `${card.id}:wordaudio`;
          card.wordAudioName = mineMediaName(card.id, "word", extForMime(selectedWordAudio.type, "mp3"));
          await mediaPut(card.wordAudioKey, selectedWordAudio);
        } else {
          await mediaDelete([card.wordAudioKey]).catch(() => {});
          card.wordAudioKey = "";
          card.wordAudioName = "";
        }
      };
      // The graduation is the press, not Anki's answer: mining the word is what
      // says the user has met it, and the send has three destinations that all
      // count. So it goes out now rather than on the delivery, which keeps the
      // word's new status on screen as part of the gesture — and being early is
      // the right way to be wrong here, since the only send that would take it
      // back is one whose card is sitting in the local queue waiting to be
      // retried anyway.
      toggleMinedWord({
        userId, language: card.language, baseForm: card.word, wordState,
      }).catch(() => {});
      const delivery = sendMinedCardInBackground({ card, userId, prepare });
      say("Sending to Anki…");
      cleanup();
      resolve({ ok: true, pending: true, delivery });
    };
    input.onEscape((event) => {
      event.preventDefault();
      if (!wordAudioMenu.classList.contains("hidden")) {
        closeWordAudioMenu();
        wordAudioTrigger.focus();
        return;
      }
      cancel();
    });
    overlay.querySelector('[data-action="close"]').addEventListener("click", cancel);
    overlay.querySelector('[data-action="save"]').addEventListener("click", submit);
    overlay.addEventListener("mousedown", (event) => { if (event.target === overlay) cancel(); });
  });
}

// Single click opens the editor, double click quick-mines. The editor is the
// path that has to wait out the double-click window: it is the one a stray
// second click would have to take back, and it is the one that mounts a modal
// over the video. A quick mine fires the moment the second click lands, so the
// no-editing path stays the fast one despite being the double click.
//
// The window is deliberately short. It is dead time on the editor path — the
// gesture users make most — and 200 ms still comfortably clears a deliberate
// double click, which lands well inside 100 ms. The cost of trimming it is
// that a slow double click degrades into opening the editor, which is
// recoverable (Escape) in a way a wrongly-skipped editor would not be.
const MINE_DOUBLE_CLICK_MS = 200;

function bindMiningButton(button, onQuickMine, onEditMine, prewarm) {
  let singleClickTimer = null;
  button.title = "Edit and mine; double-click to quick mine";
  // On mousedown rather than click, so the prewarmed fetches get the press
  // itself as well as the whole double-click window to run in.
  if (typeof prewarm === "function") {
    button.addEventListener("mousedown", () => { try { prewarm(); } catch (_) {} });
  }
  button.addEventListener("click", (event) => {
    if (event.detail !== 1) return;
    clearTimeout(singleClickTimer);
    singleClickTimer = setTimeout(() => {
      singleClickTimer = null;
      onEditMine();
    }, MINE_DOUBLE_CLICK_MS);
  });
  button.addEventListener("dblclick", (event) => {
    event.preventDefault();
    event.stopPropagation();
    clearTimeout(singleClickTimer);
    singleClickTimer = null;
    onQuickMine();
  });
}

async function deliverMinedCard(card, userId, onStatus) {
  const say = (text) => { if (onStatus) onStatus(text); };
  say("Sending to Anki...");
  const delivery = await sendCardToAnki(card);
  if (delivery.ok) {
    await discardMinedCardMedia(card).catch(() => {});
    return {
      ok: true,
      destination: "anki",
      duplicate: !!delivery.duplicate,
      message: delivery.duplicate ? "Already in Anki" : "Added to Anki",
    };
  }
  try {
    await saveMinedCardToServer(card, userId, say);
    await discardMinedCardMedia(card).catch(() => {});
    return { ok: true, destination: "kazura", message: "Saved to Kazura" };
  } catch (serverError) {
    await appendMineQueue(card);
    return {
      ok: true,
      destination: "local",
      message: `Saved locally; server fallback failed (${serverError?.message || serverError})`,
    };
  }
}

// ---------- background delivery ----------
// Pressing "Send to Anki" is the end of the gesture, not the start of a wait.
// Everything the user decided is on the card by then; what follows — trimming
// the clip, base64-ing a screenshot and up to four audio files, the TTS
// fetch, AnkiConnect's several round trips — is machine work that used to hold
// the modal (and the video behind it) open for seconds. So the surface that
// asked for the send closes on the press and the delivery carries on out here,
// reporting through a toast that outlives both the card editor and the word
// pop-up, either of which may be gone by the time Anki answers.
//
// Two rules make that safe to do, and both are load-bearing:
//
//   * Deliveries are serialized. Mining again while one is in flight is now the
//     normal case, and two cards talking to AnkiConnect at once would race
//     ensureAnkiCollection into creating the same deck and note type twice.
//   * The card is written to the local queue BEFORE the send and removed only
//     once it has landed somewhere. Nothing holds the user on the page any
//     more, so a tab closed or navigated mid-send would otherwise drop the card
//     silently; queued, it is picked up by the mined-cards window's "Send to
//     Anki" (flushQueueToAnki) instead.
let mineDeliveryChain = Promise.resolve();

function queueMineDelivery(task) {
  const run = mineDeliveryChain.then(task, task);
  // The chain is a lane, not a dependency: one card's failure must not cancel
  // the next card's send.
  mineDeliveryChain = run.then(() => {}, () => {});
  return run;
}

// Report surface for a send that has outlived the panel that started it.
// Mounted like the editor overlay — the fullscreen element when there is one,
// <body> otherwise — and one shared stacking layer rather than each toast
// pinning itself to the same corner, because mining a second card while the
// first is still going out is the normal case now and two panels at the same
// coordinates would hide each other.
let miningToastLayer = null;

function mountMiningToastLayer() {
  if (!miningToastLayer) miningToastLayer = miningEditorNode("div", "smce-toasts");
  const host = document.fullscreenElement || document.body;
  if (miningToastLayer.parentNode !== host) host.appendChild(miningToastLayer);
  return miningToastLayer;
}

function showMiningToast(text, tone) {
  const node = miningEditorNode("div", "smce-toast");
  node.setAttribute("role", "status");
  node.setAttribute("aria-live", "polite");
  // Not a status dot: a send is a save, so the toast shows the save glyph the
  // whole way through and only the ring around it changes — spinning while the
  // card is on its way, a checkmark once it has landed. One icon in two states
  // reads as "this card" progressing, where a colour-changing dot only reads as
  // "something happened".
  const icon = miningEditorNode("span", "smce-toast__icon");
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = `${MINING_SAVE_SVG}<span class="smce-toast__spin"></span><span class="smce-toast__check">\u2705</span>`;
  const label = miningEditorNode("span", "smce-toast__text", text || "");
  node.append(icon, label);
  if (tone) node.classList.add(`-${tone}`);
  mountMiningToastLayer().appendChild(node);
  let closeTimer = null;
  let closed = false;
  // A send is short, but "press send, go fullscreen" is one gesture: the layer
  // is a child of whatever is on screen, so follow it.
  const onFullscreen = () => { if (!closed) mountMiningToastLayer(); };
  document.addEventListener("fullscreenchange", onFullscreen);
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(closeTimer);
    document.removeEventListener("fullscreenchange", onFullscreen);
    node.classList.add("-leaving");
    setTimeout(() => node.remove(), 200);
  };
  return {
    node,
    update(nextText, nextTone) {
      if (closed) return;
      label.textContent = nextText || "";
      node.classList.remove("-ok", "-error");
      if (nextTone) node.classList.add(`-${nextTone}`);
    },
    close(afterMs) {
      if (closed) return;
      if (!afterMs) { close(); return; }
      clearTimeout(closeTimer);
      closeTimer = setTimeout(close, afterMs);
    },
  };
}

// Finish a mined card without holding anyone up. `prepare` is whatever still has
// to happen to the card itself (the editor trims and stores its media there);
// `onResult` runs once delivery has settled, for the host's own bookkeeping.
// Returns the delivery promise for callers that want to chain, but nothing is
// expected to await it.
function sendMinedCardInBackground({ card, userId, prepare, onResult }) {
  const toast = showMiningToast("Sending to Anki…");
  return queueMineDelivery(async () => {
    // Queued first so a tab that dies mid-send leaves the card recoverable —
    // see the note above. Status is set explicitly: appendMineQueue overwrites
    // an existing row, and a card retried after a failed send would otherwise
    // keep the stale "queued" error from last time.
    const queueSnapshot = () =>
      appendMineQueue({ ...card, status: "queued", lastError: "" }).catch(() => {});
    await queueSnapshot();
    let result;
    try {
      if (prepare) {
        await prepare();
        // Re-snapshot: prepare rewrites the card's media names (a trimmed clip
        // is a .wav whatever it was cut from), and a safety copy that names
        // files the store no longer holds is not a safety copy.
        await queueSnapshot();
      }
      result = await deliverMinedCard(card, userId, (text) => toast.update(text));
    } catch (error) {
      // Only the prepare step can land here — deliverMinedCard reports a failed
      // send as a destination rather than throwing. The card is already queued,
      // so this is a report, not a loss.
      result = {
        ok: false,
        destination: "local",
        message: `Saved locally; ${error?.message || error}`,
      };
    }
    if (result.destination === "anki" || result.destination === "kazura") {
      // Landed somewhere durable, so the safety copy is no longer needed. The
      // media is already gone — deliverMinedCard discards it on success — and
      // removeMineQueueItems is a no-op on keys that are.
      await removeMineQueueItems([card.id]).catch(() => {});
    }
    const extra = [card.mediaWarning, ankiSetupNotice].filter(Boolean).join(" · ");
    toast.update(`${result.message}${extra ? " — " + extra : ""}`, result.ok ? "ok" : "error");
    // A send that simply worked is reported by the icon alone (see the CSS).
    // These two are the cases where words are the report: a failure, and a
    // success that still has something to warn about — a card that lost its
    // screenshot, or an Anki setup notice. `-detail` puts the panel and the
    // sentence back and holds them long enough to read.
    if (result.ok && extra) toast.node.classList.add("-detail");
    toast.close(result.ok ? (extra ? 7000 : 3200) : 7000);
    try { onResult?.(result); } catch (_) {}
    return result;
  });
}
