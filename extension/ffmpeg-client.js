// Kazura Local Player — ffmpeg.wasm client (main thread).
// ---------------------------------------------------------------------------
// Promise-based front end for ffmpeg-worker.js. Solves three things Chrome
// cannot do with a <video src="blob:...">:
//   * list a file's audio and subtitle tracks   (video.audioTracks is not
//     exposed in Chrome, and in-band subs from local files never surface)
//   * pull embedded subtitle tracks out as text
//   * play a non-default audio track, and play mkv/avi at all, by remuxing
//
// The worker is spawned lazily: it pulls in a ~31 MB wasm binary, so nothing
// happens until the user actually needs a track list.
"use strict";

// A remux writes its OUTPUT into wasm memory (only the input is streamed via
// WORKERFS), so a whole-file remux is bounded in a way probing and subtitle
// extraction are not. Past this we tell the user to pre-mux instead of dying
// with an out-of-memory that looks like a bug.
const FFMPEG_REMUX_MAX_BYTES = 1200 * 1024 * 1024;

let ffWorker = null;
let ffSeq = 0;
const ffPending = new Map();
// Which File is currently mounted, so repeated jobs on one video don't re-mount.
let ffMountedFile = null;
let ffMountedPath = "";

function ffmpegSupported() {
  return typeof Worker === "function" && typeof WebAssembly === "object";
}

function ffmpegWorker() {
  if (ffWorker) return ffWorker;
  ffWorker = new Worker(chrome.runtime.getURL("ffmpeg-worker.js"));
  ffWorker.onmessage = ({ data }) => {
    if (data.type === "log") {
      // Very chatty; useful when a remux fails for codec reasons.
      if (/error|invalid|unsupported|does not contain/i.test(data.line)) {
        console.warn("[Kazura ffmpeg]", data.line);
      }
      return;
    }
    if (data.type === "progress") {
      ffPending.get(data.id)?.onProgress?.(Math.max(0, Math.min(1, data.ratio)));
      return;
    }
    const entry = ffPending.get(data.id);
    if (!entry) return;
    ffPending.delete(data.id);
    if (data.ok) entry.resolve(data);
    else entry.reject(new Error(data.error || "ffmpeg failed"));
  };
  ffWorker.onerror = (e) => {
    const err = new Error(`ffmpeg worker failed: ${e.message || "unknown"}`);
    for (const [, entry] of ffPending) entry.reject(err);
    ffPending.clear();
    // A worker that died can't be reused.
    ffWorker = null;
    ffMountedFile = null;
  };
  return ffWorker;
}

function ffSend(msg, onProgress) {
  const id = ++ffSeq;
  return new Promise((resolve, reject) => {
    ffPending.set(id, { resolve, reject, onProgress });
    ffmpegWorker().postMessage({ ...msg, id });
  });
}

// Tear the worker down to give back the ~31 MB of wasm memory. Called when the
// user leaves a video.
function ffmpegRelease() {
  if (!ffWorker) return;
  try { ffWorker.terminate(); } catch (_) {}
  ffWorker = null;
  ffMountedFile = null;
  ffMountedPath = "";
  ffPending.clear();
}

async function ffmpegMount(file) {
  if (ffMountedFile === file && ffMountedPath) return ffMountedPath;
  const r = await ffSend({ type: "mount", file });
  ffMountedFile = file;
  ffMountedPath = r.path;
  return ffMountedPath;
}

// ---------- probe ----------

// Human label for a track, preferring the file's own title, then language.
function ffTrackLabel(s, fallbackPrefix) {
  const bits = [];
  if (s.title) bits.push(s.title);
  else if (s.language) bits.push(s.language);
  else bits.push(`${fallbackPrefix} ${s.typeIndex + 1}`);
  if (s.codec) bits.push(s.codec);
  return bits.join(" · ");
}

// List what's actually inside the file. Cheap at any size: with WORKERFS ffmpeg
// only reads the header, so a 10 GB mkv probes as fast as a 200 MB one.
async function ffmpegProbe(file) {
  const path = await ffmpegMount(file);
  const r = await ffSend({ type: "probe", path });
  const audio = r.streams.filter((s) => s.kind === "audio");
  const subtitle = r.streams.filter((s) => s.kind === "subtitle");
  const video = r.streams.filter((s) => s.kind === "video");
  return {
    duration: r.duration,
    video,
    audio: audio.map((s) => ({ ...s, label: ffTrackLabel(s, "Audio track") })),
    subtitle: subtitle.map((s) => ({ ...s, label: ffTrackLabel(s, "Subtitle") })),
    raw: r.raw,
  };
}

// ---------- embedded subtitles ----------

// Text-based subtitle codecs we can convert and parse. Bitmap subs (PGS/VobSub
// from Blu-ray and DVD rips) are images, so there is no text to extract without
// OCR — the caller shows that as unavailable rather than failing.
const FF_TEXT_SUB_CODECS = ["subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text", "dvb_teletext"];

function ffmpegSubtitleIsText(codec) {
  const c = (codec || "").toLowerCase();
  return FF_TEXT_SUB_CODECS.some((k) => c.includes(k));
}

// Pull every extractable embedded subtitle track out as SRT text, in ONE
// ffmpeg invocation — this is the Working Addon's own approach (its ffmpeg
// sandbox builds one `-i input -map 0:IDX -c:s srt subIDX.srt` command per
// subtitle stream and runs them together), and the reason is not merely
// convenience: pulling even one stream out of an interleaved container is a
// full linear read of the file, so extracting tracks one at a time — the
// previous per-track approach here — paid that same multi-minute cost again
// for every track a user tried. Output is tiny (tens of KB per track)
// regardless of how big the video is, so mapping all of them in one pass
// costs about what mapping just one used to.
async function ffmpegExtractAllSubtitles(file, typeIndexes, onProgress) {
  const path = await ffmpegMount(file);
  const outputs = typeIndexes.map((typeIndex) => ({ typeIndex, out: `sub_${typeIndex}.srt` }));
  const args = ["-hide_banner", "-y", "-i", path];
  // -map 0:s:N selects the Nth SUBTITLE stream. Converting to srt gives one
  // format for the existing parser to handle, whatever went in.
  for (const { typeIndex, out } of outputs) {
    args.push("-map", `0:s:${typeIndex}`, "-c:s", "srt", out);
  }
  const r = await ffSend({ type: "run", args, read: outputs.map((o) => o.out), timeoutMs: 300000 }, onProgress);
  const result = {};
  for (const { typeIndex, out } of outputs) {
    const bytes = r.files[out];
    // One stream failing to produce output (a codec quirk ffmpeg accepted at
    // probe time but chokes on here) must not lose the others — the caller
    // marks that one track's extraction as failed and moves on.
    result[typeIndex] = bytes && bytes.length ? new TextDecoder("utf-8").decode(bytes) : null;
  }
  return result;
}

// Longest clip we will cut. mining.js caps a cue at MINE_AUDIO_MAX (20s) and may
// ask for MINE_AUDIO_EDIT_HEADROOM (0.5s) more on each side when the clip is
// headed for the card editor, so the ceiling has to clear 21s or a maximum-length
// cue would come back silently truncated.
const FFMPEG_CLIP_MAX_SECONDS = 24;

// Cut a short, Anki-friendly audio clip from a compressed media file. This is the
// primary way both surfaces get cue audio: ffmpeg seeks inside the compressed
// file and decodes only this cue, so it costs the same whether the source is a
// three-minute clip or a two-hour film — and, unlike playing the cue through a
// media element, it does not cost the cue's own duration in wall-clock time.
//
// `audioTypeIndex` is ffmpeg's per-kind ordinal, i.e. the Nth AUDIO stream. It
// matters for local files with more than one audio track: the local player lets
// the viewer pick one (state.audioTypeIndex), and mining has to follow that
// choice rather than always taking the container's first track.
async function ffmpegClipAudio(file, start, end, onProgress, audioTypeIndex = 0) {
  const from = Math.max(0, Number(start) || 0);
  const duration = Math.max(0.2, Math.min(FFMPEG_CLIP_MAX_SECONDS, (Number(end) || from) - from));
  const track = Math.max(0, Number(audioTypeIndex) || 0);
  const path = await ffmpegMount(file);
  const out = "mined-audio.wav";
  const r = await ffSend({
    type: "run",
    args: [
      "-hide_banner", "-y",
      "-ss", from.toFixed(3),
      "-i", path,
      "-t", duration.toFixed(3),
      "-map", `0:a:${track}`,
      "-vn", "-ac", "1", "-ar", "24000",
      "-c:a", "pcm_s16le", out,
    ],
    read: [out],
    timeoutMs: 120000,
  }, onProgress);
  const bytes = r.files[out];
  if (!bytes || !bytes.length) {
    throw new Error(`audio clip produced no output (ffmpeg exit ${r.code})`);
  }
  return new Blob([bytes], { type: "audio/wav" });
}

// Extract the full audio track as low-bitrate mono AAC, for local-video "Create
// Captions". `aac` (not mp3) is used because it's the encoder this build's ffmpeg-core actually ships —
// see ffmpegRemuxWithAudio, which already relies on it being present.
async function ffmpegExtractAudioForTranscription(file, audioTypeIndex, onProgress) {
  const track = Math.max(0, Number(audioTypeIndex) || 0);
  const path = await ffmpegMount(file);
  const out = "speech.m4a";
  const args = [
    "-hide_banner", "-y", "-i", path,
    "-map", `0:a:${track}`,
    "-vn", "-ac", "1", "-ar", "16000", "-b:a", "32k", "-c:a", "aac",
    out,
  ];
  const r = await ffSend({ type: "run", args, read: [out], timeoutMs: 20 * 60 * 1000 }, onProgress);
  const bytes = r.files[out];
  if (!bytes || !bytes.length) {
    throw new Error(`audio extraction produced no output (ffmpeg exit ${r.code})`);
  }
  return new Blob([bytes], { type: "audio/mp4" });
}

// ---------- audio track selection / container fixing ----------

// Codecs an .mp4 can carry without re-encoding. Anything else has to be
// transcoded, which is far slower, so the caller is told which it's in for.
const MP4_OK_VIDEO = ["h264", "avc", "hevc", "h265", "mpeg4", "av1"];
const MP4_OK_AUDIO = ["aac", "mp3", "ac3", "eac3", "alac"];

// Whether this browser can decode an audio codec, by ffmpeg's name for it.
// Chrome and Electron ship no Dolby, DTS or ALAC decoder: such a track is absent
// from `video.audioTracks`, and copied into an mp4 it plays as silence.
const FF_AUDIO_MP4_IDS = { ac3: "ac-3", eac3: "ec-3", alac: "alac" };
const FF_AUDIO_ALWAYS = /^(aac|mp3|flac|opus|vorbis|pcm_)/;

function ffmpegBrowserPlaysAudio(codec) {
  const c = (codec || "").toLowerCase();
  if (FF_AUDIO_ALWAYS.test(c)) return true;
  const mp4Id = FF_AUDIO_MP4_IDS[c.match(/^\w+/)?.[0]];
  return !!mp4Id && document.createElement("video").canPlayType(`audio/mp4; codecs="${mp4Id}"`) !== "";
}

function ffCodecAllowed(codec, list) {
  const c = (codec || "").toLowerCase();
  return list.some((k) => c.includes(k));
}

// Plan a remux without doing it, so the UI can warn before a long job.
function ffmpegPlanRemux(file, probe, audioTypeIndex) {
  const v = probe.video[0];
  const a = probe.audio[audioTypeIndex];
  const copyVideo = v ? ffCodecAllowed(v.codec, MP4_OK_VIDEO) : false;
  const copyAudio = a ? ffCodecAllowed(a.codec, MP4_OK_AUDIO) && ffmpegBrowserPlaysAudio(a.codec) : false;
  return {
    tooLarge: file.size > FFMPEG_REMUX_MAX_BYTES,
    copyVideo,
    copyAudio,
    // Audio-only transcode is quick; video transcode in wasm is not realistic
    // for a feature-length file and is flagged so the UI can say so.
    slow: !copyVideo,
    videoCodec: v ? v.codec : "",
    audioCodec: a ? a.codec : "",
  };
}

// Remux the video with ONE chosen audio track into an mp4 the browser can play.
// This is what makes audio-track selection real, and it is also what makes mkv
// playable at all. Streams are copied where possible, so it's I/O bound rather
// than CPU bound.
async function ffmpegRemuxWithAudio(file, probe, audioTypeIndex, onProgress) {
  const plan = ffmpegPlanRemux(file, probe, audioTypeIndex);
  if (plan.tooLarge) {
    throw new Error(
      `This file is ${(file.size / 1073741824).toFixed(1)} GB. Remuxing happens in ` +
      `memory, so it's capped at ${Math.round(FFMPEG_REMUX_MAX_BYTES / 1048576)} MB — ` +
      `pre-mux this one with MKVToolNix or ffmpeg instead.`
    );
  }

  const path = await ffmpegMount(file);
  const out = "remux.mp4";
  const args = [
    "-hide_banner", "-y", "-i", path,
    "-map", "0:v:0",
    "-map", `0:a:${audioTypeIndex}`,
    "-c:v", plan.copyVideo ? "copy" : "libx264",
    "-c:a", plan.copyAudio ? "copy" : "aac",
    // Needed for mp4 to be seekable from a blob URL without a full download.
    "-movflags", "+faststart",
    out,
  ];
  const r = await ffSend({ type: "run", args, read: [out], timeoutMs: 30 * 60 * 1000 }, onProgress);
  const bytes = r.files[out];
  if (!bytes || !bytes.length) {
    throw new Error(`remux produced no output (ffmpeg exit ${r.code})`);
  }
  return new Blob([bytes], { type: "video/mp4" });
}
