/* Relay between the extension's message bus, dictionary worker, and media capture.
 *
 * This document holds the only dictionary-worker.js instance. The SAH pool VFS
 * takes exclusive handles on its backing files, so a second worker elsewhere
 * would simply fail to open the pool — keeping ownership here means the popup,
 * the YouTube content script and the local player all share one connection
 * instead of fighting over it.
 *
 * Dictionary messages use target: 'offscreen-dictionary'; short tab-audio
 * recordings use target: 'offscreen-media'. The service worker's own listener
 * ignores addressed messages so the two listeners do not both answer.
 */

import { ensureAnalyzerAssets, analyzerAssetFetch } from './analyzer-assets.js';

/* Claim the store role before anything can ask for a table.
 *
 * `lemma-index.js` (loaded by offscreen.html ahead of this module) defaults to
 * the primed transport, which messages the service worker, which routes back
 * here — so without this line the store would prime off itself and deadlock.
 * Nulling `prime` selects the full build instead, which is exactly what this
 * document is for.
 *
 * Ordering is safe rather than lucky: the only route in is the message listener
 * registered further down THIS file, so nothing can be handled before this runs.
 */
window.KazuraLemmaIndex.configure({ prime: null });

const TARGET = 'offscreen-dictionary';
const MEDIA_TARGET = 'offscreen-media';
const LEMMA_TARGET = 'offscreen-lemma';

const worker = new Worker('dictionary-worker.js', { type: 'module' });

let nextId = 1;
const pending = new Map();

worker.addEventListener('message', (event) => {
  const message = event.data || {};

  // Progress has no id — it is a stream, not a reply. Broadcast it so whichever
  // surface opened the install can draw a bar; nobody listening is fine.
  if (message.type === 'progress') {
    chrome.runtime
      .sendMessage({ type: 'DICT_PROGRESS', ...message })
      .catch(() => {});
    return;
  }

  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  entry(message);
});

worker.addEventListener('error', (event) => {
  // A worker-level error (bad import, WASM refused to load) never resolves the
  // in-flight call, so fail them all rather than leaving callers hanging.
  const failure = {
    ok: false,
    error: `Dictionary worker crashed: ${event.message || 'unknown error'}`,
  };
  for (const [, resolve] of pending) resolve(failure);
  pending.clear();
});

function callWorker(type, payload) {
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    worker.postMessage({ id, type, payload });
  });
}

const CAPTURE_SAMPLE_RATE = 24000;
let mediaCapture = null;

function joinPcmChunks(chunks, total) {
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function encodePcmToWav(samples, sampleRate) {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const ascii = (offset, value) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0, offset = 44; i < samples.length; i++, offset += 2) {
    const sample = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function cancelMediaCapture() {
  const active = mediaCapture;
  mediaCapture = null;
  if (!active) return;
  try { active.tap.port.postMessage('stop'); } catch (_) {}
  try { active.source.disconnect(); } catch (_) {}
  try { active.tap.disconnect(); } catch (_) {}
  for (const track of active.stream.getTracks()) track.stop();
  await active.context.close().catch(() => {});
}

async function startMediaCapture(streamId) {
  await cancelMediaCapture();
  if (!streamId) throw new Error('Missing tab capture stream');
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
      },
    },
    video: false,
  });
  const context = new AudioContext({ sampleRate: CAPTURE_SAMPLE_RATE });
  await context.audioWorklet.addModule(chrome.runtime.getURL('pcm-worklet.js'));
  const source = context.createMediaStreamSource(stream);
  const tap = new AudioWorkletNode(context, 'kazura-pcm-tap', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
  });
  const chunks = [];
  let total = 0;
  tap.port.onmessage = (event) => {
    const frame = event.data;
    if (frame?.length) {
      chunks.push(frame);
      total += frame.length;
    }
  };
  // Tab capture suppresses the tab's normal output. Restore it while also
  // feeding the silent-output worklet that copies PCM for the mined clip.
  source.connect(context.destination);
  source.connect(tap);
  tap.connect(context.destination);
  if (context.state === 'suspended') await context.resume();
  mediaCapture = { stream, context, source, tap, chunks, get total() { return total; } };
  return { sampleRate: context.sampleRate };
}

async function stopMediaCapture() {
  const active = mediaCapture;
  if (!active) throw new Error('No tab audio capture is active');
  mediaCapture = null;
  active.tap.port.postMessage('stop');
  await new Promise((resolve) => setTimeout(resolve, 60));
  const total = active.total;
  const samples = total ? joinPcmChunks(active.chunks, total) : null;
  const sampleRate = active.context.sampleRate;
  try { active.source.disconnect(); } catch (_) {}
  try { active.tap.disconnect(); } catch (_) {}
  for (const track of active.stream.getTracks()) track.stop();
  await active.context.close().catch(() => {});
  if (!samples?.length) throw new Error('No tab audio was captured');
  const blob = encodePcmToWav(samples, sampleRate);
  return {
    audioBase64: await blobToBase64(blob),
    mimeType: blob.type,
    bytes: blob.size,
  };
}

// Netflix mining's recorder: a port of the Migaku extension's TabRecorder
// (WORKING_ADDON app-window-d37670ea.js, prettified lines 6067-6282). Capture
// the tab stream once, connect it back to the AudioContext destination so the
// viewer still hears it, and keep one MediaRecorder on that stream for every
// card from the same tab. Logic and order are Migaku's; the screenshot and the
// seek-then-play half live in mining.js and injected.js.
class NetflixTabRecorder {
  tabId = null;
  stream = null;
  streamId = null;
  mediaRecorder = null;
  capturedStream = null;
  audioContext = new AudioContext();

  getTabBeingRecorded() {
    return this.tabId;
  }

  async enableRecording(tabId, streamId) {
    try {
      if (tabId !== this.tabId && streamId !== this.streamId) {
        await this.captureStream(streamId);
        this.tabId = tabId;
        this.streamId = streamId;
      }
    } catch (error) {
      // Migaku swallows this and still reports the tab as enabled; the next
      // card retries, because the tab was never recorded as captured.
      console.error("error enabling recording", error);
    }
  }

  async captureStream(streamId) {
    if (this.capturedStream) this.disableRecording();
    const capturedStream = await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: streamId,
        },
      },
    });
    this.stream = this.audioContext.createMediaStreamSource(capturedStream);
    this.stream.connect(this.audioContext.destination);
    // Migaku's host is a visible extension window; in an offscreen document the
    // AudioContext can start suspended, which would leave the tab silent.
    if (this.audioContext.state === "suspended") await this.audioContext.resume();
    this.capturedStream = capturedStream;
    this.initMediaRecorder(capturedStream);
  }

  // Migaku's options object, `mimetype` in lower case included. MediaRecorder
  // ignores that key, so the recording is Chrome's default WebM/Opus — and the
  // blob below is labelled with what was actually negotiated, never "audio/wav"
  // (see the MediaRecorder trap in docs/project-overview.md).
  initMediaRecorder(stream) {
    this.mediaRecorder = new MediaRecorder(stream, { mimetype: "audio/wav" });
  }

  async startRecording() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        clearInterval(interval);
        reject(new Error("[TabRecorder] Failed to start recording: timeout"));
      }, 5000);
      const interval = setInterval(() => {
        if (settled || this.mediaRecorder?.state !== "inactive") return;
        settled = true;
        clearInterval(interval);
        clearTimeout(timeout);
        this.mediaRecorder.start();
        resolve();
      }, 10);
    });
  }

  // Migaku's getAudioRecordingURL, returning the Blob rather than a URL to it.
  getAudioRecordingBlob() {
    return new Promise((resolve) => {
      this.setOnDataAvailableMethod(async (event) => {
        const negotiated = this.mediaRecorder?.mimeType || event.data?.type || "audio/webm";
        const seekable = await this.convertToSeekableBlob(event.data);
        resolve(new Blob([seekable], { type: negotiated.split(";")[0] }));
      });
      this.stopRecording();
    });
  }

  setOnDataAvailableMethod(handler) {
    if (!this.mediaRecorder) {
      console.error("could not set data available method, no media recorder");
      return;
    }
    this.mediaRecorder.ondataavailable = handler;
  }

  stopRecording() {
    if (!this.mediaRecorder || this.mediaRecorder.state === "inactive") return false;
    this.mediaRecorder.stop();
    return true;
  }

  // Migaku's fixWebmDuration (webm-duration-fix). Loaded on demand so a problem
  // with the library can never take the rest of this document down with it.
  async convertToSeekableBlob(blob) {
    try {
      const { default: fixWebmDuration } = await import("./vendor/webm-duration-fix.js");
      return await fixWebmDuration(blob);
    } catch (_) {
      return blob;
    }
  }

  disableRecording() {
    this.capturedStream?.getTracks().forEach((track) => track.stop());
    this.tabId = null;
    this.streamId = null;
    this.capturedStream = null;
    this.mediaRecorder = null;
    this.stopRecording();
  }
}

let netflixTabRecorder = null;

function getNetflixRecordingTab() {
  return { tabId: netflixTabRecorder?.getTabBeingRecorded() ?? null };
}

async function enableNetflixMediaCapture(tabId, streamId) {
  await cancelMediaCapture();
  if (!netflixTabRecorder) netflixTabRecorder = new NetflixTabRecorder();
  await netflixTabRecorder.enableRecording(tabId, streamId);
  return { ready: true };
}

async function startNetflixMediaRecording() {
  if (!netflixTabRecorder) throw new Error("Netflix tab audio capture is not enabled");
  await netflixTabRecorder.startRecording();
  return { recording: true };
}

async function stopNetflixMediaCapture() {
  const recorder = netflixTabRecorder;
  if (!recorder?.mediaRecorder || recorder.mediaRecorder.state === "inactive") {
    throw new Error("No Netflix tab audio capture is active");
  }
  const blob = await recorder.getAudioRecordingBlob();
  if (!blob.size) throw new Error("No Netflix tab audio was captured");
  return {
    audioBase64: await blobToBase64(blob),
    mimeType: blob.type,
    bytes: blob.size,
  };
}

function stopNetflixMediaRecording() {
  netflixTabRecorder?.stopRecording();
  return { stopped: true };
}

async function cancelNetflixMediaCapture() {
  netflixTabRecorder?.disableRecording();
  netflixTabRecorder = null;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target === MEDIA_TARGET) {
    (async () => {
      try {
        if (message.op === 'start') {
          sendResponse({ ok: true, ...(await startMediaCapture(message.payload?.streamId)) });
        } else if (message.op === 'stop') {
          sendResponse({ ok: true, ...(await stopMediaCapture()) });
        } else if (message.op === 'cancel') {
          await cancelMediaCapture();
          sendResponse({ ok: true });
        } else if (message.op === 'netflix-enable') {
          sendResponse({
            ok: true,
            ...(await enableNetflixMediaCapture(message.payload?.tabId, message.payload?.streamId)),
          });
        } else if (message.op === 'netflix-start') {
          sendResponse({ ok: true, ...(await startNetflixMediaRecording()) });
        } else if (message.op === 'netflix-stop') {
          sendResponse({ ok: true, ...(await stopNetflixMediaCapture()) });
        } else if (message.op === 'netflix-status') {
          sendResponse({ ok: true, ...getNetflixRecordingTab() });
        } else if (message.op === 'netflix-stop-recording') {
          sendResponse({ ok: true, ...stopNetflixMediaRecording() });
        } else if (message.op === 'netflix-cancel') {
          await cancelNetflixMediaCapture();
          sendResponse({ ok: true });
        } else {
          sendResponse({ ok: false, error: `Unknown media operation: ${message.op}` });
        }
      } catch (error) {
        if (String(message.op).startsWith('netflix-')) {
          // Migaku keeps the tab's stream through a failed segment and only
          // stops the recorder.
          netflixTabRecorder?.stopRecording();
        } else {
          await cancelMediaCapture().catch(() => {});
          await cancelNetflixMediaCapture().catch(() => {});
        }
        sendResponse({ ok: false, error: error?.message || String(error) });
      }
    })();
    return true;
  }
  if (message?.target !== TARGET) return false;
  callWorker(message.op, message.payload).then((result) => {
    sendResponse(result);
  });
  return true; // async sendResponse
});

/* ---------------------------------------------------------------------------
 * Japanese and Korean morphological analysis.
 *
 * Two engines, two homes, for one platform reason. kuromoji is plain JS with no
 * eval, so Japanese runs in a worker here — a Viterbi over a subtitle track is
 * real work and belongs off this document's thread. Kiwi is an Emscripten embind
 * build whose invokers are built with `new Function`, which the extension-page
 * CSP forbids, so Korean runs in the sandboxed iframe below (see
 * kiwi-sandbox.js). The sandbox has no chrome APIs and a null origin, so it
 * cannot fetch its own models — that happens here, under the extension's host
 * permissions, and the buffers are transferred in.
 *
 * The grouping and lemma rules live in the worker for BOTH languages: the
 * sandbox returns raw morphemes and `adoptKorean` runs them through the same
 * code Japanese uses, so there is one implementation of the tiling contract
 * rather than two that can drift.
 * ------------------------------------------------------------------------- */

const ANALYZER_TARGET = 'offscreen-analyzer';
const SANDBOX_URL = 'kiwi-sandbox.html';

const analyzerWorker = new Worker('analyzer-worker.js', { type: 'module' });
const analyzerPending = new Map();
let analyzerId = 1;

analyzerWorker.addEventListener('message', (event) => {
  const { id, ...rest } = event.data || {};
  const entry = analyzerPending.get(id);
  if (!entry) return;
  analyzerPending.delete(id);
  rest.ok ? entry.resolve(rest) : entry.reject(new Error(rest.error || 'analyzer failed'));
});

function callAnalyzerWorker(op, payload) {
  const id = analyzerId++;
  return new Promise((resolve, reject) => {
    analyzerPending.set(id, { resolve, reject });
    analyzerWorker.postMessage({ id, op, payload });
  });
}

let sandboxFrame = null;
const sandboxPending = new Map();
let sandboxId = 1;

window.addEventListener('message', (event) => {
  const message = event.data || {};
  if (message.channel === 'kiwi-sandbox' && message.op === 'ready') return;
  const entry = sandboxPending.get(message.id);
  if (!entry) return;
  sandboxPending.delete(message.id);
  message.ok ? entry.resolve(message) : entry.reject(new Error(message.error || 'kiwi failed'));
});

function ensureSandbox() {
  if (sandboxFrame) return sandboxFrame;
  sandboxFrame = new Promise((resolve) => {
    const frame = document.createElement('iframe');
    frame.src = SANDBOX_URL;
    frame.style.display = 'none';
    // The frame's script announces itself, but the load event is enough to know
    // the window exists and will queue our postMessage.
    frame.addEventListener('load', () => resolve(frame), { once: true });
    document.body.appendChild(frame);
  });
  return sandboxFrame;
}

function callSandbox(op, body) {
  const id = sandboxId++;
  return ensureSandbox().then((frame) => new Promise((resolve, reject) => {
    sandboxPending.set(id, { resolve, reject });
    frame.contentWindow.postMessage({ channel: 'kiwi-sandbox', id, op, ...body }, '*');
  }));
}

// One in-flight load per language, shared. A track and its player can both ask
// while the 41 MB Korean model is still arriving; two builds would mean two wasm
// heaps for one answer.
const analyzerLoads = new Map();

async function loadKorean(base) {
  const names = await callAnalyzerWorker('kiwiModelFiles', {}).then((r) => r.files);
  const [wasmBinary, entries] = await Promise.all([
    // Read here, not in the sandbox: that frame has an opaque origin and cannot
    // be relied on to fetch a chrome-extension:// resource. See kiwi-sandbox.js.
    fetch('vendor/kiwi/kiwi-wasm.wasm').then((r) => r.arrayBuffer()),
    // Through the store, not the network: `ensureAnalyzerAssets` has already
    // put these six objects in the cache by the time a build starts, so on
    // every session after the first this is a disk read. A plain fetch() would
    // not see them — the Cache API is not what fetch consults.
    Promise.all(names.map(async (name) => {
      const response = await analyzerAssetFetch(`${base}/${name}`);
      if (!response.ok) throw new Error(`${name}: ${response.status}`);
      return [name, new Uint8Array(await response.arrayBuffer())];
    })),
  ]);
  await callSandbox('build', { modelFiles: Object.fromEntries(entries), wasmBinary });
}

/* Progress, for whoever is watching.
 *
 * Same shape as DICT_PROGRESS above and for the same reason: the download has
 * no idea which surface asked for it, so it broadcasts and nobody listening is
 * fine. The popup draws a bar, the two video surfaces say what they are waiting
 * for, and background.js keeps the last frame so a popup opened halfway through
 * has something to render immediately.
 */
function reportAnalyzerProgress(language, progress) {
  chrome.runtime
    .sendMessage({ type: 'ANALYZER_PROGRESS', language, ...progress })
    .catch(() => {});
}

/* Download the assets, without building anything.
 *
 * This is the warm-up path (background.js on install, on browser startup, and
 * when the study language changes). It lives here rather than in the service
 * worker because a 41.6 MB download outlasts an MV3 worker's idle timeout,
 * while this document is created with reason WORKERS and stays until it is
 * closed — which nothing does. Sharing the realm with `loadAnalyzer` also means
 * the two share `ensureAnalyzerAssets`'s in-flight map, so a video opened
 * mid-warm-up joins the download already running instead of starting a second.
 */
function ensureAnalyzer(language, base) {
  return ensureAnalyzerAssets(language, base, (p) => reportAnalyzerProgress(language, p))
    // The terminal frame belongs to the caller, not to the download (see the
    // note on "stored" in analyzer-assets.js). On this path there is no engine
    // to build afterwards, so storing the files IS being ready.
    .then((stored) => {
      reportAnalyzerProgress(language, { phase: 'ready', done: true });
      return stored;
    });
}

function loadAnalyzer(language, base) {
  if (!analyzerLoads.has(language)) {
    // Assets first, engine second. Before this the build did its own fetching
    // with no store behind it, so every session paid the full download again.
    const job = ensureAnalyzerAssets(
      language, base, (p) => reportAnalyzerProgress(language, p),
    ).then(() => {
      // Building is the part that cannot be reported as a fraction — it is one
      // opaque wasm/Viterbi construction — so it gets a phase rather than a
      // bar, and the surfaces say "Preparing" instead of a percentage.
      reportAnalyzerProgress(language, { phase: 'building', done: false });
      return language === 'Korean'
        ? loadKorean(base)
        : callAnalyzerWorker('loadJapanese', { dicPath: base });
    }).then((result) => {
      reportAnalyzerProgress(language, { phase: 'ready', done: true });
      return result;
    });
    // A failed load must not be cached as done: the next track should retry
    // rather than paint unanalysed forever.
    analyzerLoads.set(language, job.catch((error) => {
      analyzerLoads.delete(language);
      reportAnalyzerProgress(language, {
        phase: 'error', done: true, error: error?.message || String(error),
      });
      throw error;
    }));
  }
  return analyzerLoads.get(language);
}

async function analyzeTrack(language, lines) {
  if (language === 'Korean') {
    const { results } = await callSandbox('tokenize', { lines });
    return (await callAnalyzerWorker('adoptKorean', { lines, results })).results;
  }
  return (await callAnalyzerWorker('analyzeJapanese', { lines })).results;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== ANALYZER_TARGET) return false;
  (async () => {
    try {
      if (message.op === 'load') {
        await loadAnalyzer(message.payload.language, message.payload.base);
        sendResponse({ ok: true });
        return;
      }
      if (message.op === 'ensure') {
        const stored = await ensureAnalyzer(message.payload.language, message.payload.base);
        sendResponse({ ok: true, stored: !!stored });
        return;
      }
      if (message.op === 'analyze') {
        sendResponse({
          ok: true,
          results: await analyzeTrack(message.payload.language, message.payload.lines),
        });
        return;
      }
      sendResponse({ ok: false, error: `Unknown analyzer operation: ${message.op}` });
    } catch (error) {
      sendResponse({ ok: false, error: error?.message || String(error) });
    }
  })();
  return true; // async sendResponse
});

/* ---------------------------------------------------------------------------
 * The lemma table store.
 *
 * `lemma-index.js` is loaded into this document (see offscreen.html) and built
 * in full here, once per browser session. Everywhere else it runs primed: a
 * surface sends the strings its track will look up and gets back only those
 * entries.
 *
 * The asymmetry is the point. The Spanish table is 5.18 million keys — 148 MB
 * of JSON that costs about 25 seconds and 2.3 GB of heap to turn into a Map.
 * Paid once, in a document that outlives every tab, it is invisible; paid on
 * the main thread of a YouTube page on every page load, which is what this
 * replaced, it WAS the ten seconds before a subtitle track became clickable.
 * A track touches a few thousand of those keys, so what crosses the boundary is
 * three orders of magnitude smaller than what is behind it.
 *
 * The build is per language and shared, so the first track of a session waits
 * for it and every track after that — in any tab — waits for nothing.
 * ------------------------------------------------------------------------- */

async function primeLemmas({ language, probes, scanLines }) {
  if (!language) return { hasTable: false, entries: [] };
  await window.KazuraLemmaIndex.load(language);
  return window.KazuraLemmaIndex.probe(language, { probes, scanLines });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== LEMMA_TARGET) return false;
  (async () => {
    try {
      if (message.op === 'prime') {
        sendResponse({ ok: true, ...(await primeLemmas(message.payload || {})) });
        return;
      }
      sendResponse({ ok: false, error: `Unknown lemma operation: ${message.op}` });
    } catch (error) {
      sendResponse({ ok: false, error: error?.message || String(error) });
    }
  })();
  return true; // async sendResponse
});
