// Source audio for "Generate captions" on YouTube. Netflix and Bilibili are in
// site-audio.js.
//
// A port of the Migaku extension's audio download for subtitle generation
// (WORKING_ADDON/1.31.0.14_0/assets/main-baf8a551.js, prettified lines
// 46831-47430, and app-router.config-7dc50b06.js 15752-15957). Tiers, logic,
// constants and order of operations are Migaku's and are kept that way on
// purpose: this path is proven to work. Identifiers were de-minified, Migaku's
// toasts became the `onStatus` text, and its confirm modal became
// window.confirm with the same wording.
//
// YouTube, in Migaku's order:
//   1. SABR replay (sabr-replay.js in the page) — replays the player's own
//      media requests audio-only.
//   2. Migaku's youtubei.js tier is deliberately NOT ported: it evaluates
//      YouTube's player JS, which this extension does not do.
//   3. Media buffer capture (audio-capture-background.js + mgk-*.js) — plays
//      the video muted at 16x in small windows and records the MSE buffer.
//
// Loaded as a plain content script before content.js; uses its `bg` and
// `pageCall` at call time.
"use strict";

const KazuraSourceAudio = (() => {
  // ── SABR replay, content-script half ───────────────────────────────────────
  const SABR_SEND_EVENT = "KazuraSabrSend";
  const SABR_RESPONSE_EVENT = "KazuraSabrResponse";
  const INTERFACE_RESPONSE_TIMEOUT_MS = 20 * 1e3;
  const SABR_CAPTURE_STATE_TIMEOUT_MS = 2 * 1e3;
  const COVERAGE_OK_FOR_CORRUPT_CHECK = 0.98;
  const COMPLETENESS_MIN = 0.98;
  const PLAYER_RATIO_CORRUPT_BELOW = 0.9;
  const DOWNLOAD_ATTEMPTS = 2;
  const PROBE_TIMEOUT_MS = 2e4;
  const SEEK_TO_END = 1e101;
  const NOT_AVAILABLE = "SABR replay is not available on this page";

  let messageSeq = 0;
  const sendToPage = (msgKey, payload, { noTimeout = false, timeoutMs } = {}) => {
    const msgId = `${Date.now()}-${++messageSeq}`;
    const event = new CustomEvent(SABR_SEND_EVENT, { detail: { msgId, msgKey, payload } });
    const response = new Promise((resolve, reject) => {
      const timer = {};
      const onResponse = (e) => {
        const { msgId: id, payload: result, error } = e?.detail ?? {};
        if (id !== msgId) return;
        document.removeEventListener(SABR_RESPONSE_EVENT, onResponse);
        clearTimeout(timer.id);
        if (error) {
          reject(new Error(error));
          return;
        }
        resolve(result);
      };
      document.addEventListener(SABR_RESPONSE_EVENT, onResponse);
      if (!noTimeout) {
        timer.id = setTimeout(() => {
          document.removeEventListener(SABR_RESPONSE_EVENT, onResponse);
          reject(new Error(`Timed out waiting for response, for:\n\n${msgKey}: ${JSON.stringify(payload, null, 2)}`));
        }, timeoutMs ?? INTERFACE_RESPONSE_TIMEOUT_MS);
      }
    });
    document.dispatchEvent(event);
    return response;
  };
  const requestCaptureState = () =>
    sendToPage("kazura--GetSabrCaptureState", undefined, { timeoutMs: SABR_CAPTURE_STATE_TIMEOUT_MS });
  const requestDownload = (payload) => sendToPage("kazura--DownloadSabrAudio", payload, { noTimeout: true });
  const requestCancel = (payload) => sendToPage("kazura--CancelSabrAudio", payload);

  class SabrAudioError extends Error {
    constructor(message, extra) {
      super(message);
      this.name = "SabrAudioError";
      this.meta = extra?.meta;
      this.validation = extra?.validation;
      this.captureState = extra?.captureState;
      this.readiness = extra?.readiness;
    }
  }

  const probeBlobDuration = (blob) =>
    new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const audio = new Audio();
      let done = false;
      let gotMetadata = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        audio.removeAttribute("src");
        audio.load();
        URL.revokeObjectURL(url);
        resolve(result);
      };
      const timer = setTimeout(
        () =>
          finish({
            playable: gotMetadata,
            error: gotMetadata ? undefined : "timed out before the media element reported metadata",
          }),
        PROBE_TIMEOUT_MS,
      );
      audio.addEventListener("error", () => {
        const err = audio.error;
        const suffix = err?.message ? `: ${err.message}` : "";
        finish({ playable: false, error: err ? `MediaError ${err.code}${suffix}` : "media element failed with no error detail" });
      });
      audio.addEventListener("loadedmetadata", () => {
        gotMetadata = true;
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          finish({ playable: true, durationMs: Math.round(audio.duration * 1e3) });
          return;
        }
        audio.addEventListener("durationchange", () => {
          if (Number.isFinite(audio.duration) && audio.duration > 0) {
            finish({ playable: true, durationMs: Math.round(audio.duration * 1e3) });
          }
        });
        try {
          audio.currentTime = SEEK_TO_END;
        } catch {
          finish({ playable: true });
        }
      });
      audio.preload = "metadata";
      audio.src = url;
    });

  const validateAudio = async (input, meta, expectedMs) => {
    const { fileSizeBytes } = input;
    const coverageRatio = meta.coveredMs != null && expectedMs ? meta.coveredMs / expectedMs : undefined;
    if (!fileSizeBytes) {
      return { verdict: "empty", fileSizeBytes, playable: false, coverageRatio, corruptAssembly: false, durationSource: "none" };
    }
    if (!meta.hasInitSegment) {
      return {
        verdict: "unplayable",
        fileSizeBytes,
        playable: false,
        coverageRatio,
        corruptAssembly: false,
        durationSource: coverageRatio === undefined ? "none" : "capture-coverage",
        mediaElementError: "no init segment captured — the file has no codec or track metadata",
      };
    }
    const probe = await input.probe();
    const playerRatio = expectedMs && probe.durationMs != null ? probe.durationMs / expectedMs : undefined;
    const completenessRatio = coverageRatio ?? playerRatio;
    const durationSource = coverageRatio !== undefined ? "capture-coverage" : playerRatio !== undefined ? "media-element" : "none";
    const corruptAssembly =
      coverageRatio !== undefined &&
      coverageRatio >= COVERAGE_OK_FOR_CORRUPT_CHECK &&
      playerRatio !== undefined &&
      playerRatio < PLAYER_RATIO_CORRUPT_BELOW;
    let verdict;
    if (probe.playable) {
      if (corruptAssembly) verdict = "corrupt-assembly";
      else if (completenessRatio === undefined) verdict = "ok";
      else if (completenessRatio < COMPLETENESS_MIN) verdict = "truncated";
      else verdict = "ok";
    } else verdict = "unplayable";
    return {
      verdict,
      fileSizeBytes,
      playable: probe.playable,
      actualDurationMs: probe.durationMs,
      completenessRatio,
      coverageRatio,
      playerRatio,
      corruptAssembly,
      durationSource,
      mediaElementError: probe.error,
    };
  };
  const validateBlob = async (blob, meta, expectedMs) =>
    validateAudio({ fileSizeBytes: blob.size, probe: () => probeBlobDuration(blob) }, meta, expectedMs);
  const describeVerdict = (validation) => {
    const pct = (n) => (n === undefined ? "unknown" : `${Math.round(n * 100)}%`);
    switch (validation.verdict) {
      case "ok":
        return "ok";
      case "empty":
        return "the download produced no bytes";
      case "unplayable":
        return `the audio will not play (${validation.mediaElementError ?? "no detail"})`;
      case "corrupt-assembly":
        return `the audio does not assemble — covered ${pct(validation.coverageRatio)} but only ${pct(validation.playerRatio)} is playable`;
      case "truncated":
        return `the audio is truncated at ${pct(validation.completenessRatio)} of the video`;
    }
  };
  const requireCaptureState = async () => {
    const state = await requestCaptureState().catch((e) => {
      throw new SabrAudioError(`SABR replay is unavailable — ${e instanceof Error ? e.message : e}`);
    });
    if (!state) throw new SabrAudioError(NOT_AVAILABLE);
    return state;
  };
  const rethrowWithState = async (err, state) => {
    const readiness =
      err instanceof SabrAudioError && err.meta
        ? err.meta.readiness
        : (await requestCaptureState().catch(() => {}))?.lastReadiness;
    if (err instanceof SabrAudioError) {
      err.captureState = state;
      err.readiness = readiness;
      throw err;
    }
    throw new SabrAudioError(err instanceof Error ? err.message : String(err), { captureState: state, readiness });
  };
  const withAttempts = async (args, fn) => {
    let previousError;
    for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
      try {
        return await fn({ ...args, attempt, previousAttemptError: previousError });
      } catch (e) {
        if (attempt === DOWNLOAD_ATTEMPTS) throw e;
        previousError = e instanceof Error ? e.message : String(e);
      }
    }
    throw new SabrAudioError(NOT_AVAILABLE);
  };
  const downloadAndValidate = async (args, state) => {
    const response = await requestDownload(args);
    if (!response) throw new SabrAudioError(NOT_AVAILABLE);
    const { blob, meta } = response;
    if (!(blob instanceof Blob)) throw new SabrAudioError("SABR replay audio did not survive the page boundary", { meta });
    const validation = await validateBlob(blob, meta, meta.expectedDurationMs);
    if (validation.verdict !== "ok") {
      throw new SabrAudioError(`SABR replay produced unusable audio — ${describeVerdict(validation)}`, { meta, validation });
    }
    return { blob, meta, validation, captureState: state };
  };
  const downloadSabrReplay = async (args) => {
    const state = await requireCaptureState();
    try {
      return await withAttempts(args, async (attemptArgs) => downloadAndValidate(attemptArgs, state));
    } catch (e) {
      return rethrowWithState(e, state);
    }
  };

  // Migaku's tP: any failure falls through to the next tier.
  const runSabrReplayTier = async ({ videoId }) => {
    try {
      const { blob } = await downloadSabrReplay({ videoId });
      return blob;
    } catch (e) {
      console.debug("[Kazura] sabr replay failed, falling back", e);
    }
  };

  // ── media buffer capture, content-script half ──────────────────────────────
  const CAPTURE_WORKER_COUNT = 4;
  const CAPTURE_SPEED = 16;
  const PROGRESS_POLL_MS = 500;
  const STITCH_TIMEOUT_MS = 3 * 6e4;
  const DEADLINE = {
    OVERRUN_FACTOR: 8,
    OVERHEAD_MS: 3 * 6e4,
    MIN_MS: 4 * 6e4,
    MAX_MS: 20 * 6e4,
    PROGRESS_STALL_MS: 9e4,
  };
  const HANDLED_PREFIX = "kazura-audio-capture-handled";
  const RETRY_CONSENT_WINDOW_MS = 2 * 6e4;
  const CONSENT = {
    title: "Alternate Generation Method",
    body: "Due to an error, we’re using an alternate method to generate subs. You’ll see several small screens open. They’ll close on their own. Please don’t click anything until then.",
  };
  const ABORTED_MESSAGES = {
    captureWindowClosed: "Subtitle generation failed due to browser interference. Do not click the browser window/s during subtitle generation.",
    captureWindowMinimized: "Subtitle generation failed due to browser interference. Do not click the browser window/s during subtitle generation.",
    originTabNavigated: "Subtitle generation failed due to browser interference. Do not click the browser window/s during subtitle generation.",
    browserLostFocus: "Subtitle generation failed when you left the browser. Keep this window active.",
    captureStalled: "Subtitle generation stalled. Check your network/connection.",
    superseded: "Subtitles are already being generated for another video. Please wait for them to complete.",
  };
  const progressText = (percent) => `Generating subtitles… ${percent}%`;
  const failedText = (reason) => (reason ? `Could not generate subtitles: ${reason}` : "Could not generate subtitles.");

  let lastRetryAt;
  const askConsent = async () => {
    const wasRetry = !!lastRetryAt && Date.now() - lastRetryAt < RETRY_CONSENT_WINDOW_MS;
    lastRetryAt = undefined;
    if (wasRetry) return { hasConsented: true, wasRetry: true };
    return { hasConsented: window.confirm(`${CONSENT.title}\n\n${CONSENT.body}`), wasRetry: false };
  };

  let captureActive = false;
  let captureCancelled = false;
  let progressTimer;

  const getVideoDurationSec = () =>
    [
      document.querySelector(".html5-main-video")?.duration,
      document.querySelector("video")?.duration,
    ].find((d) => typeof d === "number" && isFinite(d) && d > 0);

  const computeDeadlineMs = (durationSec, workerCount) => {
    const ms = (durationSec / workerCount / CAPTURE_SPEED) * 1e3 * DEADLINE.OVERRUN_FACTOR + DEADLINE.OVERHEAD_MS;
    return Math.min(Math.max(ms, DEADLINE.MIN_MS), DEADLINE.MAX_MS);
  };

  const createWatchdog = (deadlineMs) => {
    const startedAt = Date.now();
    let lastAdvanceAt = Date.now();
    let lastPercent = -1;
    let expire;
    return {
      expired: new Promise((resolve) => {
        expire = resolve;
      }),
      check: (progress) => {
        if (Date.now() - startedAt > deadlineMs) {
          expire?.(`no result within ${Math.round(deadlineMs / 6e4)} minutes`);
          return;
        }
        if (progress?.phase !== "capturing") {
          lastAdvanceAt = Date.now();
          return;
        }
        if ((progress.percent ?? 0) > lastPercent) {
          lastPercent = progress.percent ?? 0;
          lastAdvanceAt = Date.now();
          return;
        }
        if (Date.now() - lastAdvanceAt > DEADLINE.PROGRESS_STALL_MS) {
          expire?.(`stopped at ${lastPercent}% for ${Math.round(DEADLINE.PROGRESS_STALL_MS / 1e3)}s`);
        }
      },
    };
  };

  const stopProgressPolling = () => {
    if (progressTimer) clearInterval(progressTimer);
    progressTimer = undefined;
  };

  const startProgressPolling = (setText, watchdog) => {
    progressTimer = setInterval(() => {
      bg({ type: "AUDIO_CAPTURE_PROGRESS" })
        .then((progress) => {
          watchdog.check(progress);
          if (!progress || progress.ok === false) return;
          if (progress.phase === "stitching" || progress.phase === "done") {
            setText(progressText(100));
            return;
          }
          setText(progressText(progress.percent));
        })
        .catch(() => watchdog.check());
    }, PROGRESS_POLL_MS);
  };

  const listenForStitchedAudio = () => {
    let settle;
    let report;
    let audio;
    const onMessage = (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (data?.type === "YT_AUDIO_CAPTURE_REPORT") {
        report = data.report;
        return;
      }
      if (data?.type === "YT_AUDIO_CAPTURE_BLOB" && data.bytes) {
        audio = new Blob([data.bytes], { type: data.mimeType || "audio/mp4" });
        if (data.report) report = data.report;
        settle?.({ ok: true, audio });
        return;
      }
      if (data?.type === "YT_AUDIO_STATUS" && typeof data.workerId !== "number") {
        if (data.progress === 100) {
          if (audio) settle?.({ ok: true, audio });
        } else if (data.progress === -1 && data.message?.startsWith("Error")) {
          settle?.({ ok: false, message: data.message });
        }
      }
    };
    window.addEventListener("message", onMessage);
    return {
      result: new Promise((resolve) => {
        settle = resolve;
      }),
      getReport: () => report,
      stop: () => window.removeEventListener("message", onMessage),
      abandon: (message) => settle?.({ ok: false, message }),
    };
  };

  let abandonStitch;
  const cancelCapture = () => {
    if (!captureActive) return;
    captureActive = false;
    stopProgressPolling();
    bg({ type: "AUDIO_CAPTURE_CANCEL" }).catch(() => {});
  };

  // Migaku's Qx.
  const runMediaBufferTier = async ({ url, apiFailureMsg, onStatus }) => {
    const durationSec = getVideoDurationSec();
    if (!durationSec) throw new Error("Video duration is unknown");
    const workerCount = CAPTURE_WORKER_COUNT;
    const { hasConsented, wasRetry } = await askConsent();
    console.warn(`[Kazura][capture] consent: allowed=${hasConsented} retry=${wasRetry}`);
    if (!hasConsented) throw new Error(apiFailureMsg);

    console.debug(`[Kazura] Audio capture: falling back after API failure — ${apiFailureMsg.slice(0, 200)}`);
    const startedAt = Date.now();
    captureActive = true;
    captureCancelled = false;
    const stitched = listenForStitchedAudio();
    const setText = (text) => onStatus?.(text);
    setText(progressText(0));
    const watchdog = createWatchdog(computeDeadlineMs(durationSec, workerCount));
    startProgressPolling(setText, watchdog);
    abandonStitch = (message) => {
      stitched.abandon(message);
      cancelCapture();
    };
    // Migaku builds the watchdog's `expired` promise but never acts on it; the
    // background's own session deadline and stall checks are what end a capture.

    try {
      const started = await bg({
        type: "AUDIO_CAPTURE_START",
        payload: { url, durationSec, workerCount },
      });
      console.warn(
        `[Kazura][capture] background said ok=${started?.ok} abort=${started?.abortReason ?? "none"} error=${started?.error ?? "none"}`,
      );
      if (!started) throw new Error("The background script did not respond");
      if (!started.ok) {
        cancelCapture();
        const message = started.abortReason ? ABORTED_MESSAGES[started.abortReason] : undefined;
        if (!captureCancelled) setText(message || failedText(started.error));
        const error = new Error(`${HANDLED_PREFIX} ${started.abortReason ?? started.error ?? "The capture failed"}`);
        error.userMessage = captureCancelled ? "Cancelled" : message || failedText(started.error);
        throw error;
      }
      setText(progressText(100));
      const workerDiagnostics = await bg({ type: "AUDIO_CAPTURE_PROGRESS" }).then((p) => p?.workerDiagnostics);
      const stitchTimer = setTimeout(() => stitched.abandon("Assembling the audio timed out"), STITCH_TIMEOUT_MS);
      const result = await stitched.result;
      clearTimeout(stitchTimer);
      const report = stitched.getReport();
      if (report) console.warn("[Kazura] Audio capture report", { ...report, workerRuns: workerDiagnostics });
      if (!result.ok || !result.audio) {
        cancelCapture();
        const error = new Error(`${HANDLED_PREFIX} ${result.message ?? "Assembling the audio failed"}`);
        error.userMessage = captureCancelled ? "Cancelled" : failedText(result.message);
        throw error;
      }
      console.debug(`[Kazura] Audio capture finished in ${Math.round((Date.now() - startedAt) / 1e3)}s`);
      cancelCapture();
      return result.audio;
    } finally {
      stitched.stop();
      abandonStitch = undefined;
      cancelCapture();
    }
  };

  // Migaku's iP + c_, minus the youtubei.js tier.
  const downloadYoutubeAudio = async ({ videoId, url, onStatus }) => {
    const sabrBlob = await runSabrReplayTier({ videoId });
    if (sabrBlob) return sabrBlob;
    const apiFailureMsg = "SABR replay could not download this video's audio";
    try {
      return await runMediaBufferTier({ url, apiFailureMsg, onStatus });
    } catch (error) {
      if (error?.userMessage) throw new Error(error.userMessage);
      throw error;
    }
  };

  // Migaku's cancelDownloadingAudio: stops whichever YouTube tier is running.
  const cancel = (videoId) => {
    captureCancelled = true;
    abandonStitch?.("Cancelled");
    cancelCapture();
    if (videoId) requestCancel({ videoId }).catch(() => {});
  };

  return { downloadYoutubeAudio, cancel };
})();
