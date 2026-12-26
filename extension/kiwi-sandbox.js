/* Kiwi, in the one place MV3 lets it run — and in a worker where it may.
 *
 * The Kiwi wasm module is an Emscripten embind build, and embind constructs its
 * method invokers with `new Function(...args, invokerFnBody)` at registration
 * time — unconditionally, since this build was not compiled with
 * DYNAMIC_EXECUTION=0. MV3 gives extension pages
 * `script-src 'self' 'wasm-unsafe-eval'`, which allows compiling wasm but not
 * `new Function`, so Kiwi throws on init in the offscreen document, in a worker,
 * and in the service worker alike. A sandboxed page is the documented exception:
 * it gets its own CSP that may include 'unsafe-eval'.
 *
 * What that costs, and why it is contained:
 *
 * - A sandboxed page has NO chrome.* APIs and a null origin, so it cannot fetch
 *   the model files itself — a cross-origin request from a null origin is a CORS
 *   request, and the bucket sends no CORS headers. `offscreen.js` fetches them
 *   with the extension's host permissions and transfers the ArrayBuffers in.
 * - It therefore never holds a credential, a host permission, or a message port
 *   to anything but its embedder. The only thing crossing the boundary is
 *   subtitle text going in and morphemes coming back.
 *
 * Japanese does NOT come through here. kuromoji is plain JS with no eval, so it
 * runs in the offscreen worker where it belongs — a worker keeps the Viterbi off
 * the document's thread, which this iframe cannot do.
 *
 * The website runs this same file as a module worker
 * --------------------------------------------------
 * Everything above is about MV3's CSP, and kazura.io does not have one, so
 * there `new Function` is simply allowed and the frame buys nothing — while a
 * worker buys the thing the iframe cannot, which is keeping Kiwi's wasm heap
 * and its Viterbi off the thread drawing the Quick Reader. The vendored
 * Emscripten glue carries ENVIRONMENT_IS_WORKER and touches no DOM, so the
 * only host-specific thing in this file is how a reply LEAVES: `post` below
 * picks between the worker's `self.postMessage` and the frame's
 * `parent.postMessage` once, and nothing else in here knows which it got.
 * Messages arriving need no such split — `self` is the window in a document
 * and the worker scope in a worker, so one listener serves both. Do not fork a
 * web copy — the
 * tokenization the site paints has to be the tokenization the extension
 * paints, or the same line cuts two ways across two surfaces.
 */

import { KiwiBuilder } from "./vendor/kiwi/index.js";

let kiwi = null;
let building = null;

async function build(modelFiles, wasmBinary) {
  /* The wasm arrives as bytes, not as a path.
   *
   * This page has an opaque origin, so `fetch("vendor/kiwi/kiwi-wasm.wasm")`
   * from here is a cross-origin request to a chrome-extension:// URL rather
   * than a same-package read. `<script src>` still resolves — that is how this
   * file and the Kiwi glue loaded — but fetch/XHR is not guaranteed to, and a
   * failure would look exactly like a missing model. So offscreen.js reads the
   * wasm with the extension's own origin and transfers it in, and a blob URL
   * hands it to Emscripten's locateFile without any network at all.
   */
  const blobUrl = URL.createObjectURL(
    new Blob([wasmBinary], { type: "application/wasm" }));
  let builder;
  try {
    builder = await KiwiBuilder.create(blobUrl);
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
  return builder.build({
    modelFiles,
    // Proper nouns from Wikipedia/Namuwiki. `default.dict` is loaded; the 12 MB
    // `multi.dict` is not shipped, so this must stay off or the build throws
    // looking for a file that is not there.
    loadMultiDict: false,
    // KNLM is the model `sj.knlm` is: fast, and the only one in the 0.21 model
    // set once `cong.mdl` is excluded. Leaving this on 'none' lets Kiwi pick,
    // which is the same thing here but silent if the file set ever changes.
    modelType: "knlm",
    // 았/었 and 아/어 collapse to one form. This is what makes 했 analyse as
    // 하 + 었 rather than 하 + 았, and it is why a surface can never be rebuilt
    // from the morpheme strings — see analyzer-worker.js.
    integrateAllomorph: true,
  });
}

/* Which host this is. A worker has no `window`; the sandboxed frame has both a
 * window and a parent. Decided once, because a build that answered down the
 * wrong channel would look exactly like a model that failed to load. */
const IN_WORKER = typeof window === "undefined";

function post(body) {
  // In the frame: the embedder's origin is the extension, but a sandboxed
  // frame's parent reference is all we have and all we need; '*' is safe
  // because the payload is subtitle text the page already had.
  // In the worker: the owner is the only possible recipient.
  if (IN_WORKER) self.postMessage(body);
  else parent.postMessage(body, "*");
}

function reply(id, body) {
  post({ id, ...body });
}

self.addEventListener("message", async (event) => {
  const message = event.data || {};
  if (message.channel !== "kiwi-sandbox") return;
  const { id, op } = message;

  try {
    if (op === "build") {
      // Rebuilding would leak the previous instance's wasm heap; one per frame.
      if (!building) {
        building = build(message.modelFiles, message.wasmBinary).then((k) => { kiwi = k; });
      }
      await building;
      reply(id, { ok: true });
      return;
    }
    if (op === "tokenize") {
      if (!kiwi) throw new Error("kiwi not built");
      // A whole track in one message. The structured clone of a few hundred
      // short arrays costs far less than a round trip per cue.
      reply(id, {
        ok: true,
        results: message.lines.map((line) => {
          try {
            return kiwi.tokenize(line).map((t) => ({
              str: t.str, tag: t.tag, position: t.position, length: t.length,
            }));
          } catch (_) {
            return null;   // one bad cue must not fail the track
          }
        }),
      });
      return;
    }
    throw new Error(`unknown op: ${op}`);
  } catch (error) {
    reply(id, { ok: false, error: error?.message || String(error) });
  }
});

post({ channel: "kiwi-sandbox", op: "ready" });
