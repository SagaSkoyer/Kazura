// YouTube audio capture — background half.
//
// A port of the Migaku extension's audio-capture orchestration
// (WORKING_ADDON/1.31.0.14_0/assets/background-script.ts-171241f3.js, lines
// 56-915 once prettified, plus audio-capture.config-6d2298ea.js). The logic,
// constants and order of operations are Migaku's and are kept that way on
// purpose: this path is proven to work. Only identifiers were de-minified and
// Migaku's message router was replaced by chrome.runtime messages.
//
// Two things live here:
//
// 1. The "media buffer" tier. Opens WORKER_COUNT tiny popup windows on the
//    watch URL (marked `audiodl`), each playing one slice of the video muted at
//    16x while mgk-hijack.js records what the player appends to its audio
//    SourceBuffer. mgk-capture-worker.js drives each window and stores its
//    chunks in IndexedDB; mgk-stitch.js is then injected into the original tab
//    and hands the assembled MP4 back to content.js.
// 2. Registering mgk-sabr-early.js at document_start on youtube.com, which the
//    SABR-replay tier (sabr-replay.js) needs to see the player's first media
//    request.

// ---- audio-capture.config -------------------------------------------------
export const WORKER_URL_MARKER = "audiodl";
const EXPECTED_DURATION_PARAM = "mgk_dur";
const DB = { NAME: "AudioDLParallel", VERSION: 1, STORE: "chunks" };
const SCRIPTS = {
  WIRETAP: "mgk-hijack.js",
  CAPTURE_WORKER: "mgk-capture-worker.js",
  STITCH: "mgk-stitch.js",
};
const WIRETAP_REGISTRATION = {
  SCRIPT_ID: "mgk-audio-capture-wiretap",
  MATCHES: ["*://*.youtube.com/*"],
};
export const CAPTURE = {
  SPEED: 16,
  WORKER_COUNT: 4,
  MIN_SLICE_SEC: 45,
  WINDOW_CREATE_STAGGER_MS: 250,
  WINDOW_WIDTH: 1,
  WINDOW_HEIGHT: 1,
  WINDOW_OFFSET: 2,
  WINDOW_MARGIN: 4,
};
const TIMING = {
  PLAYER_READY_TIMEOUT_MS: 3e4,
  PLAYER_READY_POLL_MS: 1e3,
  PLAYER_READY_INITIAL_DELAY_MS: 2e3,
  PRIME_DWELL_MS: 300,
  FOCUS_CYCLE_MS: 5e3,
  FOCUS_CYCLE_DWELL_MS: 150,
  HEALTH_CHECK_MS: 1e3,
  SESSION_RELEASE_MS: 1e3,
  GLOBAL_STALL_MS: 6e4,
  FOCUS_LOST_CONFIRM_MS: 300,
  SELF_FOCUS_SETTLE_MS: 500,
  SESSION_TIMEOUT_MS: 20 * 6e4,
};

const SABR_EARLY_SCRIPT_ID = "mgk-sabr-early-capture";
const SABR_EARLY_SCRIPT = "mgk-sabr-early.js";
const SABR_EARLY_MATCHES = ["*://*.youtube.com/*"];

// Migaku's `l` logger from v4: debug commentary, not warnings.
const log = (...args) => console.debug("[Kazura]", ...args);

// ---- session state --------------------------------------------------------
let session;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isSessionActive = () =>
  !!session && session.phase !== "stitching" && session.phase !== "done";

const buildWorkerUrl = (url, startTime, durationSec) => {
  const workerUrl = new URL(url);
  workerUrl.searchParams.set(WORKER_URL_MARKER, "1");
  workerUrl.searchParams.set("t", String(startTime));
  workerUrl.searchParams.set("autoplay", "1");
  workerUrl.searchParams.set("list", "");
  workerUrl.searchParams.set(EXPECTED_DURATION_PARAM, durationSec.toFixed(1));
  return workerUrl.toString();
};

const waitForPlayerDuration = async (tabId, timeoutMs) => {
  await sleep(TIMING.PLAYER_READY_INITIAL_DELAY_MS);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!session || session.abortReason) return 0;
    try {
      const duration = (
        await chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          world: "MAIN",
          func: () => {
            const video = document.querySelector("video");
            return !video ||
              !isFinite(video.duration) ||
              video.duration <= 0 ||
              video.readyState < 2
              ? 0
              : video.duration;
          },
        })
      )
        ?.map((frame) => Number(frame.result) || 0)
        .find((value) => value > 0);
      if (duration) return duration;
    } catch {}
    await sleep(TIMING.PLAYER_READY_POLL_MS);
  }
  return 0;
};

const injectCaptureWorker = async (worker) => {
  if (!worker.tabId) return;
  await chrome.scripting.executeScript({
    target: { tabId: worker.tabId, allFrames: true },
    world: "MAIN",
    func: (startTime, endTime, workerId, captureSpeed) => {
      window.__CAPTURE_RANGE = { startTime, endTime, workerId, captureSpeed };
    },
    args: [worker.startTime, worker.endTime, worker.id, session?.captureSpeed ?? CAPTURE.SPEED],
  });
  await chrome.scripting.executeScript({
    target: { tabId: worker.tabId, allFrames: true },
    world: "MAIN",
    files: [SCRIPTS.CAPTURE_WORKER],
  });
};

const waitForWorkerReady = async (worker) => {
  if (!worker.tabId || !session) return 0;
  const duration = await waitForPlayerDuration(worker.tabId, TIMING.PLAYER_READY_TIMEOUT_MS);
  return (
    duration ||
    (console.warn(
      `[Migaku] Audio capture worker ${worker.id} never became ready; its range ${worker.startTime}-${worker.endTime}s will be missing`,
    ),
    (worker.done = true),
    (worker.diagnostics = {
      finishReason: "never-ready",
      rangeStartSec: worker.startTime,
      rangeEndSec: worker.endTime,
      sawAd: worker.sawAd,
    }),
    worker.windowId && closeWindows([worker.windowId]).catch(() => {}),
    maybeFinishCapture(),
    0)
  );
};

const getWindowPlacement = async (originWindowId) => {
  try {
    const displays = await chrome.system.display.getInfo();
    const originWindow = originWindowId ? await chrome.windows.get(originWindowId).catch(() => {}) : undefined;
    const center =
      originWindow?.left !== undefined && originWindow.width !== undefined
        ? { x: originWindow.left + originWindow.width / 2, y: (originWindow.top ?? 0) + (originWindow.height ?? 0) / 2 }
        : undefined;
    const display =
      (center &&
        displays.find(
          (d) =>
            center.x >= d.bounds.left &&
            center.x < d.bounds.left + d.bounds.width &&
            center.y >= d.bounds.top &&
            center.y < d.bounds.top + d.bounds.height,
        )) ??
      displays.find((d) => d.isPrimary) ??
      displays[0];
    const area = display?.workArea;
    if (area) {
      log(
        `Audio capture: placing windows at the top left of display ${display?.id}, work area ${area.width}x${area.height} at ${area.left},${area.top}`,
      );
      return { left: area.left, top: area.top, area };
    }
  } catch {}
  return { left: 0, top: 0, area: undefined };
};

const clampWindowOnScreen = async (windowId, workerId, area) => {
  try {
    const win = await chrome.windows.get(windowId);
    log(`Audio capture: worker ${workerId} window is ${win.width}x${win.height} at ${win.left},${win.top}`);
    if (!area || win.left === undefined || win.top === undefined) return;
    const { width, height } = win;
    if (width === undefined || height === undefined) return;
    const maxLeft = area.left + area.width - width - CAPTURE.WINDOW_MARGIN;
    const maxTop = area.top + area.height - height - CAPTURE.WINDOW_MARGIN;
    const left = Math.max(area.left, Math.min(win.left, maxLeft));
    const top = Math.max(area.top, Math.min(win.top, maxTop));
    if (left === win.left && top === win.top) return;
    console.warn(
      `[Migaku] Audio capture worker ${workerId} window overhung the screen at ${win.left},${win.top} (${width}x${height}) — moving to ${left},${top}`,
    );
    await chrome.windows.update(windowId, { left, top });
  } catch {}
};

const primeWorkerWindows = async () =>
  await withSelfFocus(async () => {
    if (session) {
      for (const windowId of session.windowIds) {
        try {
          await chrome.windows.update(windowId, { focused: true });
          await sleep(TIMING.PRIME_DWELL_MS);
        } catch {}
      }
      await focusOriginWindow();
    }
  });

const focusOriginWindow = async () => {
  if (!session) return;
  try {
    await chrome.windows.update(session.originWindowId, { focused: true });
    log(`Audio capture: focused the video window (${session.originWindowId})`);
  } catch {}
};

const startFocusCycle = () => {
  if (!session) return;
  const cycle = async () => {
    if (!session || session.phase !== "capturing") return;
    await withSelfFocus(async () => {
      const workers = Object.values(session?.workers ?? {}).filter((w) => !w.done && w.windowId);
      for (const worker of workers) {
        if (!session || session.phase !== "capturing") break;
        try {
          await chrome.windows.update(worker.windowId, { focused: true });
          await sleep(TIMING.FOCUS_CYCLE_DWELL_MS);
        } catch {}
      }
      await focusOriginWindow();
    });
    if (session?.phase === "capturing") session.focusTimer = setTimeout(cycle, TIMING.FOCUS_CYCLE_MS);
  };
  session.focusTimer = setTimeout(cycle, TIMING.FOCUS_CYCLE_MS);
};

const startHealthCheck = () => {
  if (!session) return;
  const check = async () => {
    if (!isSessionActive()) return;
    if (getIsGloballyStalled()) {
      abandonCapture("captureStalled");
      return;
    }
    const windowProblem = await findWorkerWindowProblem();
    if (windowProblem) {
      abandonCapture(windowProblem);
      return;
    }
    const workers = Object.values(session?.workers ?? {}).filter((w) => w.tabId && !w.done);
    await Promise.allSettled(
      workers.map((worker) =>
        chrome.scripting
          .executeScript({
            target: { tabId: worker.tabId, allFrames: true },
            world: "MAIN",
            func: (captureSpeed) => {
              const video = document.querySelector("video");
              if (!video) return;
              const win = window;
              const ad = win.__MGK_AD;
              const isOnMainTimeline = ad?.getIsOnMainTimeline();
              const isAd = ad
                ? ad.isAdPlaying()
                : !!document.querySelector(".html5-video-player")?.classList.contains("ad-showing");
              if (isAd) {
                win.YT_AD_PLAYING = true;
                if (video.playbackRate !== captureSpeed) video.playbackRate = captureSpeed;
                if (video.paused) video.play().catch(() => {});
                if (isOnMainTimeline !== true && isFinite(video.duration) && video.duration > 0) {
                  video.currentTime = video.duration;
                }
                return;
              }
              if (win.YT_AD_PLAYING) win.YT_AD_PLAYING = false;
              if (win.YT_CAPTURE_IN_PROGRESS) {
                if (video.playbackRate !== captureSpeed) video.playbackRate = captureSpeed;
                if (!video.muted) video.muted = true;
                if (video.volume !== 0) video.volume = 0;
                if (video.paused) video.play().catch(() => {});
              }
              return {
                currentTime: video.currentTime,
                isOnMainTimeline: isOnMainTimeline !== false,
                isAd,
              };
            },
            args: [session?.captureSpeed ?? CAPTURE.SPEED],
          })
          .then(([frame]) => {
            const result = frame?.result;
            if (!result) return;
            if (result.isAd) worker.sawAd = true;
            if (!result.isOnMainTimeline || typeof result.currentTime !== "number") return;
            const rangeLen = worker.endTime - worker.startTime;
            if (rangeLen <= 0) return;
            updateWorkerProgress(worker.id, ((result.currentTime - worker.startTime) / rangeLen) * 100);
          })
          .catch(() => {}),
      ),
    );
    if (isSessionActive() && session) session.healthTimer = setTimeout(check, TIMING.HEALTH_CHECK_MS);
  };
  session.healthTimer = setTimeout(check, TIMING.HEALTH_CHECK_MS);
};

// Migaku's `M`: evaluates the diagnostics for its analytics, and has no effect.
const collectDiagnostics = () => {
  if (session) Object.values(session.workers).map((w) => w.diagnostics);
};

const videoIdFromUrl = (url) => {
  try {
    return new URL(url).searchParams.get("v") ?? undefined;
  } catch {
    return;
  }
};

const abandonCapture = (reason) => {
  if (!session || session.abortReason || session.phase === "stitching" || session.phase === "done") return;
  session.abortReason = reason;
  sessionLog(`abandoning: ${reason} (phase=${session.phase})`);
  clearSessionTimers();
  collectDiagnostics();
  chrome.windows.update(session.originWindowId, { focused: true, drawAttention: true }).catch(() => {});
  session.onSettled?.();
  session.onSettled = undefined;
};

let removeInterferenceListeners;
const watchForInterference = () => {
  stopWatchingForInterference();
  const onWindowRemoved = (windowId) => {
    if (!session || !session.windowIds.includes(windowId)) return;
    if (closingWindowIds.has(windowId)) return;
    console.warn(`[Migaku] Audio capture window ${windowId} was closed from outside`);
    abandonCapture("captureWindowClosed");
  };
  const onTabRemoved = (tabId) => {
    if (!session) return;
    if (tabId === session.originTabId) {
      abandonCapture("originTabClosed");
      return;
    }
    const worker = Object.values(session.workers).find((w) => w.tabId === tabId);
    if (!worker || worker.done || (worker.windowId !== undefined && closingWindowIds.has(worker.windowId))) return;
    console.warn(`[Migaku] Audio capture worker ${worker.id} was closed before it finished`);
    abandonCapture("captureWindowClosed");
  };
  const onTabUpdated = (tabId, changeInfo) => {
    if (!session || tabId !== session.originTabId || !changeInfo.url) return;
    const videoId = videoIdFromUrl(changeInfo.url);
    if (!session.videoId || !videoId) return;
    if (videoId !== session.videoId) abandonCapture("originTabNavigated");
  };
  let focusLostTimer;
  const onFocusChanged = (windowId) => {
    if (!session || session.phase !== "capturing" || selfFocusDepth > 0) return;
    if (windowId !== chrome.windows.WINDOW_ID_NONE) {
      clearTimeout(focusLostTimer);
      focusLostTimer = undefined;
      return;
    }
    if (focusLostTimer) return;
    focusLostTimer = setTimeout(() => {
      focusLostTimer = undefined;
      if (!session || session.phase !== "capturing") return;
      abandonCapture("browserLostFocus");
    }, TIMING.FOCUS_LOST_CONFIRM_MS);
  };
  chrome.windows.onRemoved.addListener(onWindowRemoved);
  chrome.tabs.onRemoved.addListener(onTabRemoved);
  chrome.tabs.onUpdated.addListener(onTabUpdated);
  chrome.windows.onFocusChanged.addListener(onFocusChanged);
  removeInterferenceListeners = () => {
    clearTimeout(focusLostTimer);
    chrome.windows.onRemoved.removeListener(onWindowRemoved);
    chrome.tabs.onRemoved.removeListener(onTabRemoved);
    chrome.tabs.onUpdated.removeListener(onTabUpdated);
    chrome.windows.onFocusChanged.removeListener(onFocusChanged);
  };
};

const stopWatchingForInterference = () => {
  removeInterferenceListeners?.();
  removeInterferenceListeners = undefined;
};

const getIsGloballyStalled = () => {
  if (!session || session.phase !== "capturing") return false;
  const workers = Object.values(session.workers);
  if (!workers.length) return false;
  const percent = Math.round(workers.reduce((sum, w) => sum + w.progress, 0) / workers.length);
  if (percent !== session.lastOverallPercent) {
    session.lastOverallPercent = percent;
    session.lastOverallPercentAt = Date.now();
    return false;
  }
  const since = session.lastOverallPercentAt ?? session.startedAt;
  return Date.now() - since > TIMING.GLOBAL_STALL_MS;
};

const findWorkerWindowProblem = async () => {
  if (!session || (session.phase !== "waiting" && session.phase !== "capturing")) return;
  const workers = Object.values(session.workers).filter(
    (w) => !w.done && w.tabId !== undefined && !(w.windowId !== undefined && closingWindowIds.has(w.windowId)),
  );
  for (const worker of workers) {
    try {
      await chrome.tabs.get(worker.tabId);
    } catch {
      console.warn(`[Migaku] Audio capture worker ${worker.id} has no tab left; it was closed before it finished`);
      return "captureWindowClosed";
    }
    if (session.phase !== "capturing" || worker.windowId === undefined) continue;
    try {
      if ((await chrome.windows.get(worker.windowId)).state === "minimized") return "captureWindowMinimized";
    } catch {
      console.warn(`[Migaku] Audio capture worker ${worker.id} has no window left`);
      return "captureWindowClosed";
    }
  }
};

const clearSessionTimers = () => {
  if (!session) return;
  clearTimeout(session.focusTimer);
  clearTimeout(session.healthTimer);
  clearTimeout(session.deadlineTimer);
  session.focusTimer = undefined;
  session.healthTimer = undefined;
  session.deadlineTimer = undefined;
};

const maybeFinishCapture = () => {
  if (!session || session.phase === "stitching" || session.phase === "done") return;
  const workers = Object.values(session.workers);
  if (!workers.every((w) => w.done)) return;
  const summary = workers.map((w) => `W${w.id}:${w.done ? "done" : "active"}`).join(" ");
  log(`Audio capture: all workers done (${summary})`);
  session.phase = "stitching";
  clearSessionTimers();
  collectDiagnostics();
  session.onSettled?.();
  session.onSettled = undefined;
};

const injectStitcher = async () => {
  if (!session) return;
  const { originTabId, workerCount, durationSec, startedAt } = session;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: originTabId },
      world: "MAIN",
      func: (numWorkers, totalDuration, startTime, deliverBlob) => {
        const win = window;
        win.__PARALLEL_NUM_WORKERS = numWorkers;
        win.__PARALLEL_TOTAL_DURATION = totalDuration;
        win.__PARALLEL_START_TIME = startTime;
        win.__MGK_DELIVER_BLOB = deliverBlob;
      },
      args: [workerCount, durationSec, startedAt, true],
    });
    await chrome.scripting.executeScript({
      target: { tabId: originTabId },
      world: "MAIN",
      files: [SCRIPTS.STITCH],
    });
    log("Audio capture: stitcher injected");
  } catch (error) {
    console.error("[Migaku] Audio capture could not inject the stitcher:", error);
    throw error;
  } finally {
    await closeWindows(session?.windowIds ?? []);
  }
};

// While this is above zero, focus changes are the extension's own doing and
// must not be read as the user leaving the browser.
let selfFocusDepth = 0;
const withSelfFocus = async (fn) => {
  selfFocusDepth++;
  try {
    return await fn();
  } finally {
    setTimeout(() => {
      selfFocusDepth = Math.max(0, selfFocusDepth - 1);
    }, TIMING.SELF_FOCUS_SETTLE_MS);
  }
};

const closingWindowIds = new Set();
const closeWindows = async (windowIds) =>
  await withSelfFocus(async () => {
    windowIds.forEach((id) => closingWindowIds.add(id));
    await Promise.all(
      windowIds.map(async (id) => {
        try {
          await chrome.windows.remove(id);
        } catch {}
      }),
    );
  });

const findLeftoverCaptureWindows = async () => {
  try {
    return (await chrome.windows.getAll({ populate: true })).filter(
      (win) =>
        win.type === "popup" &&
        win.id !== undefined &&
        (win.tabs ?? []).some((tab) => (tab.url ?? "").includes(WORKER_URL_MARKER)),
    );
  } catch {
    return [];
  }
};

const closeLeftoverCaptureWindows = async () => {
  const leftovers = await findLeftoverCaptureWindows();
  if (!leftovers.length) return;
  console.warn(`[Migaku] Audio capture closing ${leftovers.length} leftover capture window(s) from an earlier session`);
  await closeWindows(leftovers.map((win) => win.id));
};

const resetSession = async () => {
  clearSessionTimers();
  stopWatchingForInterference();
  closingWindowIds.clear();
  collectDiagnostics();
  const windowIds = session?.windowIds ?? [];
  session?.onSettled?.();
  session = undefined;
  await closeWindows(windowIds);
};

const cancelWorkers = async () => {
  const workers = Object.values(session?.workers ?? {}).filter((w) => w.tabId && !w.done);
  await Promise.allSettled(
    workers.map((worker) =>
      chrome.scripting
        .executeScript({
          target: { tabId: worker.tabId, allFrames: true },
          world: "MAIN",
          func: () => {
            window.YT_CANCEL_CAPTURE?.();
          },
        })
        .catch(() => {}),
    ),
  );
};

const resolveYoutubeTabId = async (tabId) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab?.id !== undefined) return tab.id;
  } catch {}
  try {
    return (await chrome.tabs.query({ url: "*://*.youtube.com/*" })).find((tab) => tab.id !== undefined)?.id;
  } catch {
    return;
  }
};

const clearChunkStore = async (tabId) => {
  const targetTabId = await resolveYoutubeTabId(tabId);
  if (targetTabId === undefined) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      world: "MAIN",
      func: (dbName, storeName) => {
        const req = indexedDB.open(dbName, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
        };
        req.onsuccess = () => {
          try {
            const db = req.result;
            if (db.objectStoreNames.contains(storeName)) {
              db.transaction(storeName, "readwrite").objectStore(storeName).clear();
            }
          } catch {}
        };
      },
      args: [DB.NAME, DB.STORE],
    });
  } catch {}
};

const chooseWorkerCount = (durationSec, requested) => {
  const bySlice = Math.floor(durationSec / CAPTURE.MIN_SLICE_SEC);
  return Math.max(1, Math.min(requested, bySlice));
};

const reslicePlannedRanges = (measuredDurations) => {
  if (!session) return;
  const durations = measuredDurations.filter((d) => d > 0).sort((a, b) => a - b);
  if (!durations.length) return;
  const median = durations[Math.floor(durations.length / 2)];
  if (Math.abs(median - session.durationSec) <= Math.max(2, session.durationSec * 0.02)) return;
  console.warn(
    `[Migaku] Audio capture was planned for ${session.durationSec.toFixed(1)}s but the video is ${median.toFixed(1)}s — re-slicing.`,
  );
  session.durationSec = median;
  const workers = Object.values(session.workers).filter((w) => !w.done);
  const slice = median / workers.length;
  workers.forEach((worker, index) => {
    worker.startTime = Math.floor(index * slice);
    worker.endTime = index === workers.length - 1 ? Math.ceil(median) : Math.floor((index + 1) * slice);
  });
};

const tearDownAfterAbort = async (reason) => {
  sessionLog(`tearing down after ${reason}`);
  const originTabId = session?.originTabId;
  await resetSession();
  if (originTabId !== undefined) await clearChunkStore(originTabId);
  return { ok: false, abortReason: reason };
};

let sessionSeq = 0;
const sessionLog = (message) => console.warn(`[Migaku][capture#${session?.seq ?? "-"}] ${message}`);

const startCapture = async ({ url, durationSec, workerCount, originTabId, originWindowId }) => {
  if (session && session.phase !== "done") {
    sessionLog(`refusing a second capture while phase=${session.phase}`);
    return { ok: false, abortReason: "superseded" };
  }
  if (session) await resetSession();
  await closeLeftoverCaptureWindows();
  await chrome.tabs.get(originTabId);
  const count = chooseWorkerCount(durationSec, workerCount);
  if (count !== workerCount) {
    log(`Audio capture: ${workerCount} workers would slice ${durationSec.toFixed(0)}s too finely; using ${count}`);
  }
  session = {
    originTabId,
    originWindowId,
    workerCount: count,
    durationSec,
    captureSpeed: CAPTURE.SPEED,
    phase: "opening",
    workers: {},
    windowIds: [],
    startedAt: Date.now(),
    videoId: videoIdFromUrl(url),
    seq: ++sessionSeq,
  };
  sessionLog(`starting: ${count} windows over ${durationSec.toFixed(1)}s`);
  closingWindowIds.clear();

  const slice = durationSec / count;
  const placement = await getWindowPlacement(originWindowId);
  log(`Audio capture: planning ${count} workers over ${durationSec.toFixed(1)}s (${slice.toFixed(1)}s each)`);
  for (let i = 0; i < count; i++) {
    const startTime = Math.floor(i * slice);
    const endTime = i === count - 1 ? Math.ceil(durationSec) : Math.floor((i + 1) * slice);
    const worker = { id: i, startTime, endTime, progress: 0, done: false };
    session.workers[i] = worker;
    try {
      const left = placement.left + i * CAPTURE.WINDOW_OFFSET;
      const top = placement.top + i * CAPTURE.WINDOW_OFFSET;
      const win = await chrome.windows.create({
        url: buildWorkerUrl(url, startTime, durationSec),
        type: "popup",
        left,
        top,
        width: CAPTURE.WINDOW_WIDTH,
        height: CAPTURE.WINDOW_HEIGHT,
        focused: false,
      });
      worker.tabId = win?.tabs?.[0]?.id;
      worker.windowId = win?.id;
      if (win?.id) {
        session.windowIds.push(win.id);
        await clampWindowOnScreen(win.id, i, placement.area);
      }
      if (i < count - 1) await sleep(CAPTURE.WINDOW_CREATE_STAGGER_MS);
    } catch (error) {
      console.error(`[Migaku] Audio capture could not open worker window ${i}:`, error);
      worker.done = true;
    }
  }
  if (!session.windowIds.length) {
    await resetSession();
    throw new Error("No capture windows could be opened");
  }

  session.phase = "waiting";
  watchForInterference();
  await primeWorkerWindows();

  const settled = new Promise((resolve) => {
    if (!session) {
      resolve();
      return;
    }
    session.onSettled = resolve;
    session.deadlineTimer = setTimeout(() => {
      console.warn("[Migaku] Audio capture hit its deadline; stitching what was captured");
      if (session) session.phase = "stitching";
      clearSessionTimers();
      collectDiagnostics();
      resolve();
    }, TIMING.SESSION_TIMEOUT_MS);
  });

  startHealthCheck();
  const measured = await Promise.all(
    Object.values(session.workers)
      .filter((w) => !w.done)
      .map((w) => waitForWorkerReady(w)),
  );
  reslicePlannedRanges(measured);
  if (session?.abortReason) {
    stopWatchingForInterference();
    return await tearDownAfterAbort(session.abortReason);
  }

  await Promise.all(
    Object.values(session?.workers ?? {})
      .filter((w) => !w.done && w.tabId)
      .map(async (worker) => {
        await injectCaptureWorker(worker);
        log(`Audio capture: worker ${worker.id} capturing`);
      }),
  );
  if (session?.phase === "waiting") {
    session.phase = "capturing";
    startFocusCycle();
  }
  maybeFinishCapture();
  await settled;
  stopWatchingForInterference();
  sessionLog(`settled: phase=${session?.phase} abort=${session?.abortReason ?? "none"}`);

  const abortReason = session?.abortReason;
  if (abortReason) return await tearDownAfterAbort(abortReason);

  sessionLog("stitching");
  await injectStitcher();
  if (!session) return { ok: true };
  session.phase = "done";
  const finished = session;
  setTimeout(() => {
    if (session === finished) session = undefined;
  }, TIMING.SESSION_RELEASE_MS);
  return { ok: true };
};

const updateWorkerProgress = (workerId, progress) => {
  const worker = session?.workers[workerId];
  if (!worker || worker.done) return;
  worker.progress = Math.max(worker.progress, Math.max(0, Math.min(100, progress)));
};

const markWorkerDone = (workerId, chunkCount, diagnostics) => {
  const worker = session?.workers[workerId];
  if (!worker || worker.done) return;
  log(
    `Audio capture: worker ${workerId} stored ${chunkCount} chunks (${diagnostics?.finishReason ?? "no reason reported"} at ${diagnostics?.lastTimeSec ?? "?"}s of ${worker.startTime}-${worker.endTime}s)`,
  );
  worker.diagnostics = { ...diagnostics, sawAd: diagnostics?.sawAd || worker.sawAd };
  worker.done = true;
  worker.progress = 100;
  if (worker.windowId) closeWindows([worker.windowId]).catch(() => {});
  maybeFinishCapture();
};

const getCaptureProgress = () => {
  if (!session) return;
  const workers = Object.values(session.workers);
  const total = workers.reduce((sum, w) => sum + w.progress, 0);
  return {
    phase: session.phase,
    percent: workers.length ? Math.round(total / workers.length) : 0,
    workerCount: workers.length,
    doneCount: workers.filter((w) => w.done).length,
    workerDiagnostics: workers.map((w) => w.diagnostics),
  };
};

const registerMainWorldScript = async (script, label) => {
  try {
    if ((await chrome.scripting.getRegisteredContentScripts({ ids: [script.id] })).length) {
      await chrome.scripting.updateContentScripts([script]);
    } else {
      await chrome.scripting.registerContentScripts([script]);
    }
    log(`${label} registered`);
  } catch (error) {
    console.error(`[Migaku] Failed to register ${label}:`, error);
  }
};

const registerWiretap = () =>
  registerMainWorldScript(
    {
      id: WIRETAP_REGISTRATION.SCRIPT_ID,
      js: [SCRIPTS.WIRETAP],
      matches: [...WIRETAP_REGISTRATION.MATCHES],
      runAt: "document_start",
      world: "MAIN",
      allFrames: true,
      persistAcrossSessions: true,
    },
    "the audio capture wiretap",
  );

const registerSabrEarlyCapture = () =>
  registerMainWorldScript(
    {
      id: SABR_EARLY_SCRIPT_ID,
      js: [SABR_EARLY_SCRIPT],
      matches: [...SABR_EARLY_MATCHES],
      runAt: "document_start",
      world: "MAIN",
      allFrames: false,
      persistAcrossSessions: true,
    },
    "the early SABR capture",
  );

// Message types handled here. Every other message falls through to
// background.js's own listener.
const MESSAGE_TYPES = new Set([
  "AUDIO_CAPTURE_START",
  "AUDIO_CAPTURE_CANCEL",
  "AUDIO_CAPTURE_PROGRESS",
  "AUDIO_CAPTURE_WORKER_STATUS",
  "AUDIO_CAPTURE_WORKER_DONE",
]);

export function initAudioCapture() {
  registerWiretap();
  registerSabrEarlyCapture();

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!MESSAGE_TYPES.has(msg?.type)) return false;
    const payload = msg.payload || {};
    switch (msg.type) {
      case "AUDIO_CAPTURE_START": {
        // Migaku's content script asks for its own tab first (window.methods
        // `m1`); the sender already carries it.
        const request = {
          ...payload,
          originTabId: payload.originTabId ?? sender.tab?.id,
          originWindowId: payload.originWindowId ?? sender.tab?.windowId,
        };
        (async () => {
          try {
            if (request.originTabId === undefined || request.originWindowId === undefined) {
              throw new Error("Could not identify the tab to capture from");
            }
            sendResponse(await startCapture(request));
          } catch (error) {
            await resetSession();
            sendResponse({ ok: false, error: `${error}` });
          }
        })();
        return true;
      }
      case "AUDIO_CAPTURE_CANCEL": {
        (async () => {
          const originTabId = session?.originTabId;
          await cancelWorkers();
          await resetSession();
          if (originTabId !== undefined) await clearChunkStore(originTabId);
          sendResponse({ ok: true });
        })();
        return true;
      }
      case "AUDIO_CAPTURE_PROGRESS":
        sendResponse(getCaptureProgress());
        return false;
      case "AUDIO_CAPTURE_WORKER_STATUS":
        updateWorkerProgress(payload.workerId, payload.progress);
        sendResponse({ ok: true });
        return false;
      case "AUDIO_CAPTURE_WORKER_DONE":
        markWorkerDone(payload.workerId, payload.chunkCount, payload.diagnostics);
        sendResponse({ ok: true });
        return false;
    }
    return false;
  });
}
