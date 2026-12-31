// Kazura Local Player — ffmpeg.wasm worker.
// ---------------------------------------------------------------------------
// Drives vendor/ffmpeg/ffmpeg-core.js directly rather than going through
// @ffmpeg/ffmpeg. That wrapper is only ~4 KB of convenience, but it contains a
// `new Function` (the usual UMD global-detection idiom), which MV3's
// `script-src 'self'` forbids. Working around it means running ffmpeg in a
// SANDBOXED extension page with 'unsafe-eval', exposing the whole vendor
// directory through web_accessible_resources, and booting the worker from a blob
// URL because a sandboxed page has an opaque origin. (That is exactly what the
// The core itself contains no eval at all, so talking to it
// directly avoids all of that: a plain extension worker plus
// 'wasm-unsafe-eval' in the manifest CSP.
//
// The core is the single-threaded build: no pthreads, no SharedArrayBuffer, so
// no cross-origin isolation headers are needed either.
//
// Protocol — every request carries an `id` and is answered with the same id:
//   { id, type: "load" }                  -> { ok: true }
//   { id, type: "mount", file }           -> { path }   File mounted read-only
//   { id, type: "unmount" }               -> { ok: true }
//   { id, type: "probe", path }           -> { streams, duration, raw }
//   { id, type: "run", args, read }       -> { code, files: { name: Uint8Array } }
// Plus unsolicited { type: "log", line } and { type: "progress", id, ratio }.
"use strict";

const MOUNT_POINT = "/mnt";

let core = null;
let loading = null;
// ffmpeg writes everything interesting to stderr; probe parses what it emits
// during a run, so log lines are captured per-run rather than globally.
let logSink = null;
// The request now running, so its progress reaches the job that asked for it.
// Jobs queue here: a track switch can wait behind the subtitle extraction.
let runningId = null;

function post(msg, transfer) { self.postMessage(msg, transfer || []); }

async function loadCore() {
  if (core) return core;
  if (loading) return loading;
  loading = (async () => {
    // Same-origin extension scripts, so importScripts is allowed under
    // script-src 'self'.
    self.importScripts("vendor/ffmpeg/ffmpeg-core.js");
    if (typeof self.createFFmpegCore !== "function") {
      throw new Error("ffmpeg-core.js did not define createFFmpegCore");
    }
    // The core locates its .wasm from a hash appended to its own script URL —
    // this is the contract @ffmpeg/ffmpeg uses, and the core has no other way
    // to be told where the binary lives.
    const coreURL = new URL("vendor/ffmpeg/ffmpeg-core.js", self.location.href).href;
    const wasmURL = new URL("vendor/ffmpeg/ffmpeg-core.wasm", self.location.href).href;
    const hash = btoa(JSON.stringify({ wasmURL, workerURL: "" }));
    core = await self.createFFmpegCore({ mainScriptUrlOrBlob: `${coreURL}#${hash}` });

    core.setLogger((e) => {
      const line = e && e.message != null ? String(e.message) : "";
      if (logSink) logSink.push(line);
      post({ type: "log", line });
    });
    core.setProgress((e) => {
      if (e && typeof e.progress === "number") post({ type: "progress", id: runningId, ratio: e.progress });
    });
    return core;
  })();
  try { return await loading; } finally { loading = null; }
}

// Mount the user's File read-only. WORKERFS reads through to the Blob on demand
// instead of copying it into wasm memory, which is the only reason a multi-GB
// video is workable at all — MEMFS would have to hold the whole thing.
function mountFile(file) {
  const fs = core.FS.filesystems.WORKERFS;
  if (!fs) throw new Error("this ffmpeg build has no WORKERFS");
  try { core.FS.unmount(MOUNT_POINT); } catch (_) {}
  try { core.FS.mkdir(MOUNT_POINT); } catch (_) {}
  core.FS.mount(fs, { files: [file] }, MOUNT_POINT);
  return `${MOUNT_POINT}/${file.name}`;
}

function runFfmpeg(args, timeoutMs) {
  logSink = [];
  try {
    core.setTimeout(typeof timeoutMs === "number" ? timeoutMs : -1);
    core.exec(...args);
    const code = core.ret;
    core.reset();
    return { code, log: logSink };
  } finally {
    logSink = null;
  }
}

// ---------- probe ----------
// `ffmpeg -i <file>` with no output is the standard probe: it prints the stream
// table to stderr and exits non-zero with "At least one output file must be
// specified". A non-zero code here is expected, not a failure.
const STREAM_RE = /^\s*Stream #(\d+):(\d+)(?:\[0x[0-9a-f]+\])?(?:\(([^)]+)\))?:\s*(Video|Audio|Subtitle|Data|Attachment):\s*(.*)$/i;
const DURATION_RE = /^\s*Duration:\s*(\d+):(\d\d):(\d\d(?:\.\d+)?)/;
const TITLE_RE = /^\s*title\s*:\s*(.+)$/i;

function parseProbe(lines) {
  const streams = [];
  let duration = 0;
  // Per-kind ordinals, because ffmpeg's -map uses "0:a:1" (the 2nd AUDIO
  // stream), not the absolute stream index.
  const ordinal = { audio: 0, subtitle: 0, video: 0 };
  let last = null;

  for (const line of lines) {
    const d = line.match(DURATION_RE);
    if (d && !duration) {
      duration = (+d[1]) * 3600 + (+d[2]) * 60 + parseFloat(d[3]);
    }
    const m = line.match(STREAM_RE);
    if (m) {
      const kind = m[4].toLowerCase();
      const detail = (m[5] || "").trim();
      const stream = {
        streamIndex: parseInt(m[2], 10),
        kind,
        language: (m[3] || "").split(",")[0].trim(),
        codec: (detail.split(/[,(]/)[0] || "").trim(),
        detail,
        title: "",
        typeIndex: kind in ordinal ? ordinal[kind]++ : -1,
      };
      streams.push(stream);
      last = stream;
      continue;
    }
    // A Metadata block follows its stream; pick up the human title if present.
    if (last) {
      const t = line.match(TITLE_RE);
      if (t) { last.title = t[1].trim(); continue; }
      // Any new non-indented section ends the metadata run.
      if (/^\S/.test(line)) last = null;
    }
  }
  return { streams, duration };
}

// ---------- message loop ----------
self.onmessage = async ({ data }) => {
  const { id, type } = data || {};
  try {
    switch (type) {
      case "load": {
        await loadCore();
        post({ id, ok: true });
        break;
      }
      case "mount": {
        await loadCore();
        const path = mountFile(data.file);
        post({ id, ok: true, path });
        break;
      }
      case "unmount": {
        if (core) { try { core.FS.unmount(MOUNT_POINT); } catch (_) {} }
        post({ id, ok: true });
        break;
      }
      case "probe": {
        await loadCore();
        const { log } = runFfmpeg(["-hide_banner", "-i", data.path], 120000);
        const parsed = parseProbe(log);
        post({ id, ok: true, ...parsed, raw: log.join("\n") });
        break;
      }
      case "run": {
        await loadCore();
        runningId = id;
        const { code, log } = runFfmpeg(data.args, data.timeoutMs);
        const files = {};
        const transfer = [];
        for (const p of data.read || []) {
          try {
            const bytes = core.FS.readFile(p);
            files[p] = bytes;
            transfer.push(bytes.buffer);
          } catch (_) {
            // Missing output is reported via `code` + log; don't mask it.
          }
        }
        // Clean up so repeated jobs don't accumulate in wasm memory.
        for (const p of data.read || []) { try { core.FS.unlink(p); } catch (_) {} }
        post({ id, ok: true, code, files, log: log.join("\n") }, transfer);
        break;
      }
      default:
        post({ id, ok: false, error: `unknown message type: ${type}` });
    }
  } catch (e) {
    post({ id, ok: false, error: (e && e.message) || String(e) });
  }
};
