/* The Japanese and Korean analyzer, on the website.
 *
 * The web host for `extension/analyzer.js` — the same request end the two video
 * surfaces use, with the hop swapped out — and the web twin of the analyzer
 * half of `extension/offscreen.js`, which owns the engines in the extension.
 * `client/src/lib/lemma-index.ts` is the exact same arrangement one layer over:
 * shared file, shared format, host-specific plumbing.
 *
 * Why the website needs engines at all
 * ------------------------------------
 * The Quick Reader's cheap route tokenizes in the browser, and for Japanese and
 * Korean there is nothing else that can. `Intl.Segmenter` shatters 食べました
 * into 食/べ/ま/した — four fragments, none of them a word — and leaves 한국어를
 * glued so it never matches 한국어 in `user_words`, whose text array IS the
 * vocabulary identity. A lemma table cannot rescue either: both languages stack
 * endings productively, so the surface-form space is unbounded
 * (`docs/lemma-index-format.md`). The remaining nine study languages never
 * reach this file.
 *
 * What is different from the extension, and what is deliberately not
 * ------------------------------------------------------------------
 * Not different: the engines (kuromoji over IPADIC, Kiwi 0.21.0 as wasm), the
 * asset list, the Cache API store keyed by URL, the grouping and lemma rules,
 * and the whole-track-in-one-message contract. Those are the extension's files
 * imported and run here, because the tokenization the site paints has to be the
 * tokenization the extension paints and the server's parse agrees with — a
 * disagreement re-cuts a line under the reader as they click it.
 *
 * Different, and only this:
 *
 *   - **Kiwi runs in a module worker, not a sandboxed iframe.** The frame
 *     exists in the extension because MV3 gives extension pages
 *     `script-src 'self' 'wasm-unsafe-eval'` and embind builds its invokers
 *     with `new Function`. kazura.io sends no CSP, so the frame buys
 *     nothing here, while a worker buys what the frame could not: Kiwi's wasm
 *     heap and its Viterbi off the thread drawing the reader.
 *     `kiwi-sandbox.js` picks its channel from the host it finds itself in.
 *   - **The wasm arrives as a URL the bundler emitted**, rather than as bytes
 *     transferred past an opaque origin. A worker on this origin can fetch it,
 *     so it does, and `locateFile` is handed that URL directly.
 *   - **Progress is a local subscription**, not a `chrome.runtime` broadcast.
 *     Same frames, same wording — `describe()` in `analyzer-status.js` is
 *     imported rather than restated, so the site cannot drift from the three
 *     extension surfaces about whether a download has finished. Only
 *     `describe`/`percent` are used from that file; its `check`/`subscribe`/
 *     `warm` are the extension's transport and are replaced below.
 */

// The extension sources are plain browser scripts outside tsconfig's include,
// imported for their side effect (they hang themselves off `window`) and for
// the asset plumbing. Ignored by the type checker rather than duplicated.
// @ts-ignore -- untyped extension module
import { ANALYZER_ASSET_URLS } from "../../../extension/config.js";
import {
  ANALYZER_FILES,
  analyzerAssetFetch,
  analyzerAssetsReady,
  ensureAnalyzerAssets,
  pruneAnalyzerCache,
  // @ts-ignore -- untyped extension module
} from "../../../extension/analyzer-assets.js";
// @ts-ignore -- untyped extension module, defines window.KazuraAnalyzer
import "../../../extension/analyzer.js";
// @ts-ignore -- untyped extension module, defines window.KazuraAnalyzerStatus
import "../../../extension/analyzer-status.js";
// Emitted as an asset by the bundler; the worker fetches it from this origin.
// @ts-ignore -- Vite asset import
import kiwiWasmUrl from "../../../extension/vendor/kiwi/kiwi-wasm.wasm?url";

/** One token as the analyzer describes it. Mirrors `analyze()`'s contract in
 *  `analyzer-worker.js`: the spans tile the line exactly. */
export type AnalyzedToken = {
  surface: string;
  lemma: string;
  tag: string;
  /** Kana for Japanese, absent elsewhere. See `kanaReading` in the worker. */
  reading?: string;
};

/** A progress frame, as `analyzer-assets.js` reports it. */
export type AnalyzerProgress = {
  language?: string;
  phase: "downloading" | "stored" | "building" | "ready" | "error";
  loaded?: number;
  total?: number;
  files?: number;
  filesDone?: number;
  done?: boolean;
  error?: string;
};

/** What a surface shows for a frame — the extension's own wording. */
export type AnalyzerStatusText = {
  title: string;
  detail: string;
  percent: number | null;
  done: boolean;
  error: boolean;
};

type AnalyzerApi = {
  configure(overrides: { send: (message: unknown) => unknown }): void;
  load(language: string): Promise<boolean>;
  supports(language: string): boolean;
  analyzeTrack(language: string, lines: string[]): Promise<(AnalyzedToken[] | null)[] | null>;
  analyzed(language: string, line: string): AnalyzedToken[] | null;
};

type AnalyzerStatusApi = {
  describe(frame: AnalyzerProgress | null, language?: string): AnalyzerStatusText | null;
  percent(frame: AnalyzerProgress | null): number | null;
};

declare global {
  interface Window {
    KazuraAnalyzer?: AnalyzerApi;
    KazuraAnalyzerStatus?: AnalyzerStatusApi;
  }
}

const ASSET_BASES = ANALYZER_ASSET_URLS as Record<string, string>;

/** Which languages this file can serve. The nine others are a normal state. */
export function analyzerLanguage(language: string | undefined | null): boolean {
  return !!language && !!ASSET_BASES[language];
}

// ---------------------------------------------------------------- progress

const watchers = new Set<(frame: AnalyzerProgress) => void>();
/* The last frame per language, so a component that mounts mid-download has
 * something to render immediately. Same reason background.js keeps one for the
 * extension popup. */
const lastFrame = new Map<string, AnalyzerProgress>();

function report(language: string, progress: Omit<AnalyzerProgress, "language">) {
  const frame: AnalyzerProgress = { language, ...progress };
  lastFrame.set(language, frame);
  // forEach rather than for..of: this project's TS target predates downlevel
  // Set iteration.
  watchers.forEach((watcher) => {
    try {
      watcher(frame);
    } catch {
      // A broken listener must not stop the download or the other listeners.
    }
  });
}

/** Watch the download. Returns an unsubscribe, and replays the latest frame. */
export function subscribeToAnalyzerProgress(
  language: string,
  handler: (frame: AnalyzerProgress) => void,
): () => void {
  const listener = (frame: AnalyzerProgress) => {
    if (!frame.language || frame.language === language) handler(frame);
  };
  watchers.add(listener);
  const latest = lastFrame.get(language);
  if (latest) handler(latest);
  return () => watchers.delete(listener);
}

/** The frame described in the words all four surfaces now use. */
export function describeAnalyzerProgress(
  frame: AnalyzerProgress | null,
  language?: string,
): AnalyzerStatusText | null {
  return window.KazuraAnalyzerStatus?.describe(frame, language) ?? null;
}

// ---------------------------------------------------------------- the engines

/* Both workers are created on first use, not on import.
 *
 * A reader studying Spanish never needs either, and spawning a module worker
 * per page load to find that out is work for nothing. */
let jaWorkerHandle: Worker | null = null;
let kiwiWorkerHandle: Worker | null = null;

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };

const analyzerPending = new Map<number, Pending>();
let analyzerId = 1;

function analyzerWorker(): Worker {
  if (!jaWorkerHandle) {
    jaWorkerHandle = new Worker(
      new URL("../../../extension/analyzer-worker.js", import.meta.url),
      { type: "module" },
    );
    jaWorkerHandle.addEventListener("message", (event: MessageEvent) => {
      const { id, ...rest } = event.data || {};
      const entry = analyzerPending.get(id);
      if (!entry) return;
      analyzerPending.delete(id);
      if (rest.ok) entry.resolve(rest);
      else entry.reject(new Error(rest.error || "analyzer failed"));
    });
  }
  return jaWorkerHandle;
}

function callAnalyzerWorker(op: string, payload: unknown): Promise<any> {
  const id = analyzerId++;
  return new Promise((resolve, reject) => {
    analyzerPending.set(id, { resolve, reject });
    analyzerWorker().postMessage({ id, op, payload });
  });
}

const kiwiPending = new Map<number, Pending>();
let kiwiId = 1;

function kiwiWorker(): Worker {
  if (!kiwiWorkerHandle) {
    kiwiWorkerHandle = new Worker(
      new URL("../../../extension/kiwi-sandbox.js", import.meta.url),
      { type: "module" },
    );
    kiwiWorkerHandle.addEventListener("message", (event: MessageEvent) => {
      const message = event.data || {};
      // Its hello. Nothing waits on it — the worker queues our messages
      // whether or not it has finished evaluating.
      if (message.channel === "kiwi-sandbox" && message.op === "ready") return;
      const entry = kiwiPending.get(message.id);
      if (!entry) return;
      kiwiPending.delete(message.id);
      if (message.ok) entry.resolve(message);
      else entry.reject(new Error(message.error || "kiwi failed"));
    });
  }
  return kiwiWorkerHandle;
}

function callKiwi(op: string, body: Record<string, unknown>): Promise<any> {
  const id = kiwiId++;
  return new Promise((resolve, reject) => {
    kiwiPending.set(id, { resolve, reject });
    kiwiWorker().postMessage({ channel: "kiwi-sandbox", id, op, ...body });
  });
}

/* Korean: the model files in, the engine built in the worker.
 *
 * Read through `analyzerAssetFetch` rather than with a plain `fetch`, because
 * the bytes are in the Cache API by the time a build starts and `fetch()` is
 * not what consults it — the same rule, and the same trap, as `loadKorean` in
 * offscreen.js. The wasm is the one thing that does go over the network here,
 * from this origin, as a bundler-emitted asset.
 */
async function buildKorean(base: string) {
  const names: string[] = ANALYZER_FILES.Korean;
  const entries = await Promise.all(
    names.map(async (name) => {
      const response = await analyzerAssetFetch(`${base}/${name}`);
      if (!response.ok) throw new Error(`${name}: ${response.status}`);
      return [name, new Uint8Array(await response.arrayBuffer())] as const;
    }),
  );
  const wasmBinary = await fetch(kiwiWasmUrl).then((r) => {
    if (!r.ok) throw new Error(`kiwi-wasm.wasm: ${r.status}`);
    return r.arrayBuffer();
  });
  await callKiwi("build", { modelFiles: Object.fromEntries(entries), wasmBinary });
}

/* One in-flight load per language, shared, and NOT cached on failure.
 *
 * A reader can paste twice while the 41.6 MB Korean model is still arriving;
 * two builds would mean two wasm heaps for one answer. A failure that stuck
 * would leave the language permanently unanalyzed for the tab, so the next
 * paste retries — the same rule as `analyzerLoads` in offscreen.js and as a
 * failed prime in `lemma-index.js`.
 */
const loads = new Map<string, Promise<boolean>>();

function loadAnalyzer(language: string): Promise<boolean> {
  const base = ASSET_BASES[language];
  if (!base) return Promise.resolve(false);
  if (!loads.has(language)) {
    const job = (async () => {
      await ensureAnalyzerAssets(language, base, (p: AnalyzerProgress) =>
        report(language, p));
      // Building is one opaque wasm/Viterbi construction and cannot be
      // reported as a fraction, so it gets a phase rather than a bar.
      report(language, { phase: "building", done: false });
      if (language === "Korean") await buildKorean(base);
      else await callAnalyzerWorker("loadJapanese", { dicPath: base });
      report(language, { phase: "ready", done: true });
      // Only once an engine actually built: a model version bump changes the
      // URL prefix, and the superseded set would otherwise sit in the cache
      // forever as tens of megabytes the reader cannot see or clear.
      pruneAnalyzerCache(ASSET_BASES).catch(() => {});
      return true;
    })();
    loads.set(
      language,
      job.catch((error: unknown) => {
        loads.delete(language);
        report(language, {
          phase: "error",
          done: true,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }),
    );
  }
  return loads.get(language) as Promise<boolean>;
}

async function analyzeLines(language: string, lines: string[]) {
  if (language === "Korean") {
    const { results } = await callKiwi("tokenize", { lines });
    // The grouping and lemma rules live in the worker whichever side the
    // engine is on — one implementation, as in the extension.
    return (await callAnalyzerWorker("adoptKorean", { lines, results })).results;
  }
  return (await callAnalyzerWorker("analyzeJapanese", { lines })).results;
}

// ---------------------------------------------------------------- wiring

let configured = false;

/* Point the shared request end at the engines above.
 *
 * `analyzer.js` holds the per-(language, line) cache and the one-track-per-
 * message rule; all this supplies is the hop. The message types are the ones
 * the extension's service worker answers, so neither side has a second
 * protocol to keep in step.
 */
function configureOnce(): AnalyzerApi | null {
  const analyzer = window.KazuraAnalyzer;
  if (!analyzer) return null;
  if (configured) return analyzer;
  configured = true;

  analyzer.configure({
    send: async (message: any) => {
      try {
        if (message?.type === "LOAD_ANALYZER") {
          const available = await loadAnalyzer(message.payload.language);
          return { ok: true, available };
        }
        if (message?.type === "ANALYZE_TRACK") {
          const { language, lines } = message.payload;
          return { ok: true, results: await analyzeLines(language, lines) };
        }
        return { ok: false, error: `Unknown analyzer message: ${message?.type}` };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });
  return analyzer;
}

/** Whether this language's assets are already stored — a Cache read, no
 *  network and no engine. */
export function analyzerReady(language: string): Promise<boolean> {
  const base = ASSET_BASES[language];
  if (!base) return Promise.resolve(false);
  return analyzerAssetsReady(language, base);
}

/* Download the assets without building an engine.
 *
 * The warm path, called when the site loads for a reader studying Japanese or
 * Korean (`useAnalyzerWarm`). It mirrors `warmAnalyzerAssets` in
 * background.js, including the separation: the bytes belong on disk long before
 * anything is pasted, while a 41.6 MB wasm heap built for a Quick Reader nobody
 * opened would cost memory for nothing.
 *
 * Swallows everything. A failed warm costs the first paste a download; it must
 * never surface as an error on a page the reader did not ask anything of.
 */
export async function warmAnalyzer(language: string): Promise<boolean> {
  const base = ASSET_BASES[language];
  if (!base) return false;
  try {
    await ensureAnalyzerAssets(language, base, (p: AnalyzerProgress) =>
      report(language, p));
    // "stored" is the download's own terminal frame; the engine is not built on
    // this path, so storing the files IS being ready. Same handoff as
    // `ensureAnalyzer` in offscreen.js.
    report(language, { phase: "ready", done: true });
    pruneAnalyzerCache(ASSET_BASES).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/* Analyze a whole passage, once, before anything is painted.
 *
 * Resolves false when this language has no analyzer (nine of eleven) or when
 * the engine could not be loaded. The caller paints either way: a line the
 * analyzer never saw falls back to ICU, which is degraded but never blank —
 * and `tokenize-local.js` is what refuses to CACHE such a line, so the
 * fragments are not kept for the life of the passage.
 */
export async function analyzePassage(
  language: string,
  lines: string[],
): Promise<boolean> {
  const analyzer = configureOnce();
  if (!analyzer || !analyzer.supports(language) || !lines.length) return false;
  const results = await analyzer.analyzeTrack(language, lines);
  return Array.isArray(results);
}

/** The analyzer's answer for one line, from the cache `analyzePassage` filled.
 *  Synchronous, because the painter cannot await. */
export function analyzedLine(language: string, line: string): AnalyzedToken[] | null {
  const analyzer = configureOnce();
  return analyzer ? analyzer.analyzed(language, line) : null;
}
