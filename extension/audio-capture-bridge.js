// YouTube audio capture — worker-window bridge.
//
// A port of the Migaku extension's content-script.capture.ts
// (WORKING_ADDON/1.31.0.14_0/assets/content-script.capture.ts-46005580.js).
// Runs in the isolated world at document_start on youtube.com. In the small
// capture windows audio-capture-background.js opens (marked `audiodl`), it
// relays mgk-capture-worker.js's page messages to the background; everywhere
// else it does nothing.
"use strict";

(() => {
  const WORKER_URL_MARKER = "audiodl";
  // Migaku's getHasUrlMarker. YouTube strips unknown params from the address
  // bar while the player starts, so the navigation entry is checked too.
  const hasUrlMarker = (marker) => {
    if (new URLSearchParams(window.location.search).has(marker) || new URLSearchParams(window.location.hash.slice(1)).has(marker)) {
      return true;
    }
    try {
      const [navigation] = performance.getEntriesByType("navigation");
      const name = navigation?.name;
      return name ? new URL(name).searchParams.has(marker) : false;
    } catch {
      return false;
    }
  };
  if (!hasUrlMarker(WORKER_URL_MARKER)) return;

  // Read by content.js so the caption card never mounts in a capture window.
  window.__kazuraIsCaptureWorker = true;
  console.warn("[Kazura] Audio capture bridge active in this window.");

  const send = (message) => {
    try {
      chrome.runtime.sendMessage(message).catch(() => {});
    } catch {}
  };

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (data?.type === "YT_WORKER_DONE") {
      send({
        type: "AUDIO_CAPTURE_WORKER_DONE",
        payload: {
          workerId: data.workerId ?? 0,
          chunkCount: data.chunkCount ?? 0,
          diagnostics: {
            finishReason: data.finishReason,
            lastTimeSec: data.lastTimeSec,
            rangeStartSec: data.rangeStartSec,
            rangeEndSec: data.rangeEndSec,
            streamCount: data.streamCount,
            sawAd: data.sawAd,
            stallNudges: data.stallNudges,
            achievedRate: data.achievedRate,
          },
        },
      });
      return;
    }
    if (data?.type === "YT_AUDIO_STATUS" && typeof data.workerId === "number" && typeof data.progress === "number" && data.progress >= 0) {
      send({ type: "AUDIO_CAPTURE_WORKER_STATUS", payload: { workerId: data.workerId, progress: data.progress } });
    }
  });
})();
