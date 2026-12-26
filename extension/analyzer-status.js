/* The one-time analyzer download, described in words. One component, three
 * surfaces.
 *
 * Japanese and Korean need 17 MB and 41.6 MB of dictionary before a subtitle
 * can be segmented at all (see `analyzer-assets.js`). That download is normally
 * invisible — background.js warms it on install, on browser startup and when
 * the study language changes — but when it has not finished, three surfaces
 * have to say the same thing about it:
 *
 *   - the extension popup, which draws the full banner and progress bar
 *   - the streaming card (content.js), in its toolbar status line
 *   - the local player (player.js), as a pill on the stage
 *
 * They render it differently, because a subtitle overlay is not a settings
 * panel and neither is a toolbar. What they must NOT differ on is the wording
 * or the arithmetic, which is what this file owns — the same reasoning as
 * `word-popup.js` and `video-settings.js`, and the same failure mode if it is
 * split again: three descriptions of one download that disagree about whether
 * it has finished.
 *
 * Loaded as a classic script by all three (a content-script entry, a
 * player.html <script>, and a popup.html <script>), so it takes no imports and
 * hangs itself off `window`.
 */
(() => {
  "use strict";

  if (window.KazuraAnalyzerStatus) return;

  function send(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          void chrome.runtime.lastError;
          resolve(response);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  /* Does this language need an analyzer, and are its assets already stored?
   *
   * `needed` is false for nine of the eleven study languages, and that is the
   * expected state rather than a failure — they are served by a lemma table or
   * by nothing. Every caller uses it to stay quiet: there is no download to
   * report, so no surface should say there is one.
   */
  async function check(language) {
    const r = await send({ type: "GET_ANALYZER_STATUS", payload: { language } });
    if (!r?.ok) return { needed: false, ready: true, progress: null };
    return { needed: !!r.needed, ready: !!r.ready, progress: r.progress || null };
  }

  // A content script is not an extension page, and that difference decides how
  // progress reaches it. See subscribe(). Compared by origin rather than by the
  // "chrome-extension:" protocol, because Kazura Desktop serves these same
  // pages over kazura-ext:// — and a protocol test there sent the popup down
  // the polling path, which re-delivered the last "ready" frame every second and
  // made the banner flash on and off for as long as the popup was open.
  const IN_PAGE = (() => {
    try {
      return location.origin !== new URL(chrome.runtime.getURL("")).origin;
    } catch (_) {
      return location.protocol !== "chrome-extension:";
    }
  })();
  const POLL_MS = 1000;

  /* Listen for progress. Returns an unsubscribe function.
   *
   * Two transports, because the three surfaces do not live in the same place:
   *
   *   - The popup and the local player are extension pages, so the offscreen
   *     document's `chrome.runtime.sendMessage` broadcast reaches them directly.
   *   - The streaming card is a CONTENT SCRIPT, and a runtime broadcast does not
   *     reach content scripts at all — only `chrome.tabs.sendMessage` does, which
   *     would mean the service worker enumerating tabs on every chunk. So in a
   *     page, this polls the service worker for the last frame it saw instead.
   *     One message a second for the tens of seconds a first-ever download takes
   *     is cheaper than the relay, and needs no tab enumeration.
   *
   * Either way, frames only exist while something is downloading — a surface
   * that starts listening late has missed everything so far, which is what
   * `check()`'s `progress` field is for: paint the last known frame, then
   * subscribe.
   */
  function subscribe(handler) {
    if (!IN_PAGE) {
      const listener = (msg) => {
        if (msg?.type !== "ANALYZER_PROGRESS") return;
        const { type, ...frame } = msg;
        handler(frame);
      };
      chrome.runtime.onMessage.addListener(listener);
      return () => {
        try { chrome.runtime.onMessage.removeListener(listener); } catch (_) {}
      };
    }

    let stopped = false;
    let timer = null;
    let lastKey = null;
    const poll = async () => {
      const r = await send({ type: "GET_ANALYZER_PROGRESS" });
      if (stopped) return;
      // "idle" is what a service worker that has been torn down and restarted
      // reports. Skip it rather than repaint over a real frame with nothing.
      // The service worker keeps answering with its LAST frame long after the
      // download ends, so only a changed frame is news — handing the same
      // terminal "ready" to the handler every second re-raises a confirmation
      // the surface has already dismissed.
      if (r?.ok && r.progress && r.progress.phase !== "idle") {
        const key = JSON.stringify(r.progress);
        if (key !== lastKey) {
          lastKey = key;
          handler(r.progress);
        }
      }
      timer = setTimeout(poll, POLL_MS);
    };
    timer = setTimeout(poll, POLL_MS);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }

  /* Ask for the download now, rather than waiting for the next startup. */
  function warm(language) {
    return send({ type: "WARM_ANALYZER", payload: { language } });
  }

  /* Percent complete, or null when there is no meaningful denominator yet.
   *
   * Null is a real answer and not zero: the first frame arrives before any
   * response headers do, and a bar pinned at 0% for a second reads as stuck.
   * The surfaces show an indeterminate message until this returns a number.
   */
  function percent(frame) {
    const total = Number(frame?.total) || 0;
    const loaded = Number(frame?.loaded) || 0;
    if (total <= 0) return null;
    return Math.max(0, Math.min(100, Math.round((loaded / total) * 100)));
  }

  /* One progress frame turned into the text every surface shows.
   *
   * `title` is the whole message for the two video surfaces, which have room
   * for one line. The popup shows `title` and `detail` together.
   */
  function describe(frame, language) {
    const name = frame?.language || language || "";
    const pct = percent(frame);
    switch (frame?.phase) {
      case "downloading":
        return {
          title: pct === null
            ? `Downloading ${name} language files…`
            : `Downloading ${name} language files… ${pct}%`,
          detail: "One-time setup. This only happens once per language.",
          percent: pct,
          done: false,
          error: false,
        };
      case "stored":
      case "building":
        // Not a fraction — one opaque wasm/Viterbi construction — so it gets a
        // full bar and a different verb rather than a percentage that stalls.
        // "stored" is the same moment seen from the download's side: the bytes
        // are down, nothing is left to measure, and either a build or a "ready"
        // follows within the second.
        return {
          title: `Preparing ${name} word analysis…`,
          detail: "Almost there.",
          percent: 100,
          done: false,
          error: false,
        };
      case "ready":
        return {
          title: `${name} language files ready ✓`,
          detail: "",
          percent: 100,
          done: true,
          error: false,
        };
      case "error":
        return {
          title: `Couldn't download the ${name} language files.`,
          // Was "words will still be clickable" — no longer true, and the
          // reason is worth knowing: without the analyzer this language cannot
          // be cut into words at all (ICU gives 食/べ/ま/した), so the line is
          // shown as plain text rather than as fragments that would write
          // nonsense into the user's vocabulary if clicked. Retried on the
          // next track.
          detail: "Subtitles stay as plain text until this succeeds — this language can't be split into words without them.",
          percent: null,
          done: true,
          error: true,
        };
      default:
        return null;
    }
  }

  window.KazuraAnalyzerStatus = { check, subscribe, warm, describe, percent };
})();
