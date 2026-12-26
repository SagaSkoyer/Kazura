/**
 * MSE audio wiretap.
 *
 * A verbatim copy of `hijack.js` from the `youtube-audio-downloader` project,
 * which is the reference implementation for this capture path. Keep it that
 * way. The reference is a tested, working implementation, and its
 * odd-looking details are workarounds for real YouTube behaviour.
 *
 * Every difference from the reference is marked `MIGAKU:`. There are two.
 *
 * 1. Worker-window gating. The reference is a dedicated extension and patches
 *    `MediaSource`/`SourceBuffer` on every page it runs on. This extension runs
 *    on every site, so patching `MediaSource.isTypeSupported` globally would push
 *    normal YouTube viewing off Opus and onto AAC. The patches are confined to
 *    the worker windows this feature opens, identified by the `audiodl` URL
 *    marker the reference already uses for its mute and ad-skip behaviour.
 *
 * 2. Ad detection is led by the media timeline rather than by YouTube's DOM.
 *    The reference's DOM-only approach was measured to produce silent stretches
 *    and workers that stopped the moment their ad was dismissed; see the block
 *    comment on `MGK_AD` for why, and what replaced it.
 *
 * Runs in the MAIN world at `document_start`, registered from the background
 * script via `chrome.scripting.registerContentScripts`. It has to be MAIN
 * world to see the page's own `MediaSource`/`SourceBuffer` prototypes, and it
 * has to be `document_start` to patch them before the player negotiates
 * codecs.
 */

// MIGAKU: everything below is wrapped so that it does nothing outside a worker
// window. The marker is read from both the search and the hash because YouTube
// rewrites the address bar during player startup.
;(() => {
  const _mgkIsWorkerWindow =
    new URLSearchParams(location.search).has('audiodl') ||
    new URLSearchParams(location.hash.slice(1)).has('audiodl')
  if (!_mgkIsWorkerWindow) return

  // Deliberately `console.warn`, and deliberately unconditional: if a capture
  // window misbehaves, the first question is always whether this script ran at
  // all. Its absence otherwise presents as a video that is neither muted nor
  // sped up, which reads like a capture-loop bug rather than an injection one.
  console.warn('[Migaku] Audio capture wiretap active in this window.')

// MIGAKU: these scripts run inside the user's own YouTube page, so their
// running commentary is off unless it is asked for. Warnings and errors are
// never gated — those report something that cost audio. Set
// `MIGAKU_AUDIO_CAPTURE_DEBUG` in localStorage on youtube.com to turn the
// commentary back on; it is shared with the capture windows, which are the same
// origin, so one switch covers all of them.
const MGK_DEBUG = (() => {
  try {
    return !!localStorage.getItem('MIGAKU_AUDIO_CAPTURE_DEBUG');
  } catch (e) {
    return false;
  }
})();
const mgkLog = (...args) => {
  if (MGK_DEBUG) console.log(...args);
};

// ============================================================
// hijack.js — Injected into MAIN world at document_start
//
// Captures all audio data flowing through SourceBuffer.appendBuffer.
// Follows the proven Hotaudio approach: capture everything raw,
// no classification, no filtering. Just push all audio chunks.
//
// Works on any site using MSE (YouTube, Crunchyroll, iQIYI, Bilibili, Viki, Disney+, etc).
// We identify the audio SourceBuffer via addSourceBuffer and
// capture every appendBuffer call on it.
// ============================================================

mgkLog('[Audio DL] Hijack script loaded.');

// --- State ---
window.YT_AUDIO_CHUNKS = [];
window.YT_AUDIO_MIME = '';
window.YT_CAPTURE_IN_PROGRESS = false;
window.YT_AD_PLAYING = false;
// Init segments (ftyp/moov) are saved here and NEVER cleared by
// navigation resets.  Workers and stitch.js read this to ensure
// the MP4 header is always available even after yt-navigate-finish
// wipes YT_AUDIO_CHUNKS.
window.YT_AUDIO_INIT_SEGMENTS = [];
// MIGAKU: which init segment each captured chunk belongs to, in step with the
// arrays above. This is what lets the stitcher tell an ad's audio from the
// video's without having to have detected the ad while it was playing.
window.YT_AUDIO_CHUNK_INIT_IDS = [];
window.YT_AUDIO_INIT_SEGMENT_IDS = [];

const audioSourceBuffers = new WeakSet();

// --- Multi-site detection flags ---
const _isYouTube = location.hostname.includes('youtube.com');
const _isCrunchyroll = location.hostname.includes('crunchyroll.com');
const _isIqiyi =
  location.hostname.includes('iq.com') ||
  location.hostname.includes('iqiyi.com');
let _adCheckCache = false;
let _adCheckTime = 0;

// MIGAKU: ─── structural ad detection ──────────────────────────────────────
// The reference implementation decides whether an ad is playing purely from
// YouTube's DOM: the `ad-showing` class and the children of `.video-ads`. Both
// are names YouTube can rename at any time, and `.video-ads` also holds banner
// overlays that appear *during* the real video, so it reports ads that are not
// ads. Two observed failures came out of that, and they compound:
//
//   - A false positive blocks real audio at `appendBuffer`, leaving silent
//     stretches in the output.
//   - The ad-skip seek gets applied to the real video, which drives it to its
//     end and finishes the worker instantly with almost nothing recorded.
//
// Detection is therefore led by the media timeline, which is the thing that
// actually matters and which no CSS rename can break: a video ad plays through
// the same element with its own, much shorter duration. The real video's
// duration travels in the worker URL, measured in the tab that started the
// capture. The DOM checks are kept, demoted to a fallback for when the timeline
// cannot answer.
const MGK_AD = {
  // Slack when comparing durations. The value measured in the origin tab and the
  // one the worker's own element reports can differ slightly.
  DURATION_TOLERANCE_SEC: 2,
  // How long after an ad ends before the timeline is trusted again. The player
  // needs a moment to restore the real video, and readings taken inside that
  // window belong to neither stream.
  SETTLE_MS: 1500,
  // If the timeline insists "this is not the real video" for longer than any
  // plausible ad break, the expected duration is more likely to be wrong than a
  // three-minute ad is to be playing at 16x. Past that point the signal is
  // dropped and detection falls back to the DOM, so a bad duration degrades into
  // the reference's behaviour instead of blocking capture for the whole session.
  MISTRUST_AFTER_MS: 3 * 60 * 1000,
  expectedDurationSec: 0,
  lastAdEndedAt: 0,
  mismatchSince: 0,
  isDurationSignalTrusted: true,
};

/**
 * Read the real video's duration from the worker URL. YouTube rewrites the
 * address bar while the player boots, so the navigation entry is consulted too:
 * it keeps the URL the document was actually loaded with.
 */
function mgkReadExpectedDuration() {
  const read = (search) => {
    const raw = new URLSearchParams(search).get('mgk_dur');
    // Checked for presence separately: Number(null) is 0, which would read as a
    // valid duration of zero.
    if (raw === null) return 0;
    const parsed = Number(raw);
    return isFinite(parsed) && parsed > 0 ? parsed : 0;
  };

  const fromUrl = read(location.search) || read(location.hash.slice(1));
  if (fromUrl) return fromUrl;

  try {
    const entry = performance.getEntriesByType('navigation')[0];
    if (entry && entry.name) return read(new URL(entry.name).search);
  } catch (e) {
    /* no usable navigation entry */
  }
  return 0;
}
MGK_AD.expectedDurationSec = mgkReadExpectedDuration();
// Logged unconditionally: ad detection is led by this number, so it is the first
// thing to check if a window records silence or finishes instantly.
console.warn(
  `[Migaku] Audio capture expects a ${MGK_AD.expectedDurationSec}s video in this window.`,
);

/**
 * Whether the element is currently presenting the real video, judged by its
 * duration. Returns undefined when there is nothing to judge by — callers must
 * treat that as "unknown", not as either answer.
 */
function mgkGetIsOnMainTimeline() {
  if (!MGK_AD.expectedDurationSec || !MGK_AD.isDurationSignalTrusted) {
    return undefined;
  }
  const video = document.querySelector('video');
  if (!video || !isFinite(video.duration) || video.duration <= 0) {
    return undefined;
  }

  const isMain =
    Math.abs(video.duration - MGK_AD.expectedDurationSec) <=
    MGK_AD.DURATION_TOLERANCE_SEC;

  if (isMain) {
    MGK_AD.mismatchSince = 0;
    return true;
  }

  if (!MGK_AD.mismatchSince) {
    MGK_AD.mismatchSince = Date.now();
  } else if (Date.now() - MGK_AD.mismatchSince > MGK_AD.MISTRUST_AFTER_MS) {
    MGK_AD.isDurationSignalTrusted = false;
    // Not console.log: this disables the primary ad signal for the rest of the
    // session, and it means the expected duration handed to this window is wrong.
    console.warn(
      `[Audio DL] Expected duration ${MGK_AD.expectedDurationSec}s never matched the player (${video.duration}s) — ignoring the timeline signal and falling back to DOM ad detection.`,
    );
    return undefined;
  }

  return false;
}

/**
 * Whether the player is still restoring the real video after an ad.
 */
function mgkGetIsSettlingAfterAd() {
  if (!MGK_AD.lastAdEndedAt) return false;
  return Date.now() - MGK_AD.lastAdEndedAt < MGK_AD.SETTLE_MS;
}

/**
 * DOM evidence of a video ad, graded by how much it can be trusted on its own.
 *
 * Returns 'strong' for markers that only exist while an ad occupies the player,
 * 'weak' for the `.video-ads` container, and undefined for no evidence. The
 * grades exist because the two kinds of evidence fail differently: the strong
 * markers are safe to act on even when another signal disagrees, while
 * `.video-ads` is present on every watch page and routinely holds children for
 * banner slots that show *during* the real video — trusting it alone reports an
 * ad for the whole video, which is the false positive that used to cost audio.
 */
function mgkGetAdDomEvidence() {
  const player =
    document.querySelector('#movie_player') ||
    document.querySelector('.html5-video-player');
  if (
    player &&
    (player.classList.contains('ad-showing') ||
      player.classList.contains('ad-interrupting'))
  ) {
    return 'strong';
  }
  if (
    document.querySelector(
      [
        '.ytp-ad-player-overlay',
        '.ytp-ad-player-overlay-layout',
        '.ytp-ad-skip-button-modern',
        '.ytp-skip-ad-button',
        '.ytp-ad-preview-container',
      ].join(', '),
    )
  ) {
    return 'strong';
  }

  // The `.video-ads` container, checked the way Migaku's own YouTube video
  // interface checks it: present, non-empty AND *visible*. The visibility test is
  // the part the reference implementation was missing, and it is still only worth
  // 'weak' — a visible banner slot passes it.
  const container = document.querySelector('.video-ads');
  if (container && container.children.length && document.contains(container)) {
    const style = getComputedStyle(container);
    if (
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      (container.offsetWidth > 0 || container.offsetHeight > 0)
    ) {
      return 'weak';
    }
  }

  return undefined;
}

/**
 * Checks if an ad is currently playing. Used as the appendBuffer guard.
 * Currently only detects YouTube ads. For Crunchyroll/iQIYI we don't
 * do ad filtering — their ad systems are different and less intrusive.
 */
function isAdPlaying() {
  if (!_isYouTube) return false;
  // Cached — refreshed every 150 ms to avoid a per-append perf hit
  const now = Date.now();
  if (now - _adCheckTime < 150) return _adCheckCache;
  _adCheckTime = now;

  // MIGAKU: two signals, combined by how each one fails.
  //
  // A duration that does not match the expected video is conclusive on its own —
  // whatever is loaded, it is not the video being captured. A duration that
  // *matches* is not conclusive, because an ad can happen to be about as long as
  // a short video (a 30s ad in a 30s video is inside any usable tolerance), so it
  // only downgrades the DOM to its strong markers rather than silencing it. With
  // no duration to judge by, any DOM evidence counts.
  const isOnMainTimeline = mgkGetIsOnMainTimeline();
  const domEvidence = mgkGetAdDomEvidence();
  const isAdByDom =
    isOnMainTimeline === true ? domEvidence === 'strong' : !!domEvidence;

  // Self-correct a latched `YT_AD_PLAYING` only when both signals agree there is
  // no ad, instead of latching for the rest of the capture the way the reference
  // does. Routed through the ad handler so its speed enforcement is torn down and
  // the settle window is stamped, exactly as the observers would.
  if (isOnMainTimeline === true && !isAdByDom && window.YT_AD_PLAYING) {
    if (MGK_AD.onAdEnd) MGK_AD.onAdEnd();
    else window.YT_AD_PLAYING = false;
  }

  _adCheckCache =
    isOnMainTimeline === false || isAdByDom || !!window.YT_AD_PLAYING;

  if (_adCheckCache && !window.YT_AD_PLAYING) {
    mgkLog(
      `[Audio DL] Ad detected (timeline=${String(isOnMainTimeline)}, dom=${String(domEvidence)}).`,
    );
    if (MGK_AD.onAdStart) MGK_AD.onAdStart();
    else window.YT_AD_PLAYING = true;
  }
  return _adCheckCache;
}

// MIGAKU: one implementation of "is an ad playing", shared with the capture
// worker and the background health check so the three cannot disagree.
window.__MGK_AD = {
  isAdPlaying: () => isAdPlaying(),
  getIsOnMainTimeline: mgkGetIsOnMainTimeline,
  getIsSettlingAfterAd: mgkGetIsSettlingAfterAd,
  getExpectedDurationSec: () => MGK_AD.expectedDurationSec,
};

// --- Helper: deep-copy a buffer ---
function copyBuffer(data) {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data).slice();
  }
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
}

// --- 0. Block audio/webm to force MP4 (AAC) audio ---
const originalIsTypeSupported = MediaSource.isTypeSupported;
MediaSource.isTypeSupported = function (mimeType) {
  if (typeof mimeType === 'string' && mimeType.startsWith('audio/webm')) {
    mgkLog(`[Audio DL] Blocked isTypeSupported: ${mimeType}`);
    return false;
  }
  return originalIsTypeSupported.call(MediaSource, mimeType);
};

// --- 1. Intercept addSourceBuffer to identify AUDIO SourceBuffers ---
// Also track MediaSource creation count — if a capture is in progress
// and a new audio SourceBuffer appears, the site likely loaded a new
// video (iQIYI / Crunchyroll next-episode auto-play).
let _audioSBCount = 0;

const originalAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
MediaSource.prototype.addSourceBuffer = function (mimeType) {
  const sb = originalAddSourceBuffer.apply(this, arguments);

  if (typeof mimeType === 'string' && mimeType.startsWith('audio/')) {
    audioSourceBuffers.add(sb);
    _audioSBCount++;

    // If a capture is in progress and this is NOT the first audio SB,
    // a new video started (next episode). Signal navigation.
    //
    // MIGAKU: not on YouTube. There, a second audio SourceBuffer mid-capture is
    // an ad break — YouTube rebuilds the media pipeline around every one — and
    // this signal stops the worker dead, costing the rest of its range. The
    // reference wrote it for sites that auto-advance to the next episode, which a
    // fixed watch URL with the playlist stripped does not do.
    if (_audioSBCount > 1 && window.YT_CAPTURE_IN_PROGRESS) {
      if (_isYouTube) {
        mgkLog(
          `[Audio DL] New audio SourceBuffer #${_audioSBCount} during capture — ad break, continuing.`,
        );
      } else {
        mgkLog(
          '[Audio DL] New audio SourceBuffer during capture — next video detected, signalling finish.',
        );
        window.YT_NAVIGATION_DETECTED = true;
      }
    }

    // If codec changed entirely, old chunks are incompatible
    if (window.YT_AUDIO_MIME && window.YT_AUDIO_MIME !== mimeType) {
      window.YT_AUDIO_CHUNKS = [];
      window.YT_AUDIO_INIT_SEGMENTS = [];
      // MIGAKU: the id arrays index the two above, so they reset together.
      window.YT_AUDIO_CHUNK_INIT_IDS = [];
      window.YT_AUDIO_INIT_SEGMENT_IDS = [];
      mgkLog('[Audio DL] Audio codec changed, chunks + init reset.');
    }
    window.YT_AUDIO_MIME = mimeType;
    mgkLog(
      `[Audio DL] Audio SourceBuffer detected: ${mimeType} (count: ${_audioSBCount})`,
    );
    window.postMessage({ type: 'YT_AUDIO_SB_DETECTED', mime: mimeType }, '*');
  }

  return sb;
};

// --- 2. Intercept appendBuffer — capture ALL audio data, no filtering ---

// MIGAKU: ─── capture everything, separate the streams later ────────────────
//
// The reference drops appends while it thinks an ad is playing. Measured against
// a real capture, that is where the silence comes from: whenever the ad flag
// lingers after an ad actually ends — a DOM observer firing late is enough — the
// main video keeps playing at 16x with its audio being thrown away. Ten seconds
// of a stale flag costs 160 seconds of audio. Two ads produced two holes of
// 170s and 160s, 47 fragments missing in total, while the same video captured in
// a browser that blocks ads came back complete: 112 fragments, no gaps.
//
// Blocking is the wrong tool anyway. Ad audio is a *different stream*, and
// streams are distinguishable in the data itself: each one begins with its own
// init segment. So every append is captured, tagged with the init segment it
// belongs to, and the stitcher keeps only the stream that carries the video. Ad
// detection is then only needed to skip ads, not to keep them out of the output,
// which means a late or wrong detection can no longer cost any audio at all.
//
// Fragments must still be captured whole: YouTube's SABR streaming splits one
// `moof`+`mdat` across several appends, and half a fragment leaves an `mdat`
// header declaring more bytes than are present, which desynchronises every box
// header after it and strands the rest of the file. Since nothing is dropped
// mid-stream any more, that cannot happen here — but the stitcher still verifies
// it, because a throttled or dying window can truncate an append too.

// Which init segment the appends now arriving belong to. Bumped on each new init
// run, so a fragment can be traced back to the stream that declared it.
let _mgkInitId = 0;
let _mgkPrevChunkWasInit = false;

/**
 * The box type at the head of an appendBuffer payload, or undefined when the
 * chunk does not start on a box boundary — which is what a continuation chunk
 * of a split fragment looks like.
 */
function mgkReadBoxType(copy) {
  if (copy.byteLength < 8) return undefined;
  const type = String.fromCharCode(copy[4], copy[5], copy[6], copy[7]);
  return type === 'moof' || type === 'ftyp' || type === 'moov'
    ? type
    : undefined;
}

const originalAppendBuffer = SourceBuffer.prototype.appendBuffer;
SourceBuffer.prototype.appendBuffer = function (data) {
  if (audioSourceBuffers.has(this)) {
    const copy = copyBuffer(data);
    const boxType = mgkReadBoxType(copy);
    const isInitBox = boxType === 'ftyp' || boxType === 'moov';

    // MIGAKU: an init segment arriving after media data means a new stream has
    // started — a switch to an ad, or back again. `ftyp` and `moov` may arrive in
    // one append or two, so the run is what counts, not each box.
    if (isInitBox && !_mgkPrevChunkWasInit) {
      _mgkInitId++;
      mgkLog(
        `[Audio DL] Stream ${_mgkInitId} initialising (${boxType}) after ${window.YT_AUDIO_CHUNKS.length} chunks.`,
      );
    }
    if (boxType) _mgkPrevChunkWasInit = isInitBox;

    window.YT_AUDIO_CHUNKS.push(copy);
    window.YT_AUDIO_CHUNK_INIT_IDS.push(_mgkInitId);

    // Preserve init segments (ftyp / moov) — these survive resetState()
    // so parallel workers and stitch.js always have the MP4 header.
    if (isInitBox) {
      window.YT_AUDIO_INIT_SEGMENTS.push(copy);
      window.YT_AUDIO_INIT_SEGMENT_IDS.push(_mgkInitId);
    }

    const totalSize = window.YT_AUDIO_CHUNKS.reduce(
      (s, c) => s + c.byteLength,
      0,
    );
    window.postMessage(
      {
        type: 'YT_AUDIO_CHUNK',
        chunkCount: window.YT_AUDIO_CHUNKS.length,
        totalSize,
      },
      '*',
    );
  }

  return originalAppendBuffer.apply(this, arguments);
};

// --- 3. Handle navigation (reset state on new video) ---
const _isWorkerWindow =
  new URLSearchParams(location.search).has('audiodl') ||
  new URLSearchParams(location.hash.slice(1)).has('audiodl');

function resetState() {
  if (window.YT_CAPTURE_IN_PROGRESS) {
    // Signal the running capture to finish immediately and download
    window.YT_NAVIGATION_DETECTED = true;
    mgkLog('[Audio DL] Navigation during capture — signalling finish.');
  } else if (_isWorkerWindow) {
    // Worker windows are single-use — NEVER clear chunks.
    // yt-navigate-finish fires on initial load too, wiping audio data
    // that YouTube already sent to the SourceBuffer (first ~30 s).
    // Seeking back won't re-deliver it, so we must keep it.
    mgkLog(
      '[Audio DL] Navigation on worker window — keeping chunks (' +
        (window.YT_AUDIO_CHUNKS || []).length +
        ' chunks preserved).',
    );
  } else {
    window.YT_AUDIO_CHUNKS = [];
    window.YT_AUDIO_CHUNK_INIT_IDS = [];
    window.YT_AUDIO_MIME = '';
    mgkLog('[Audio DL] Navigation detected, state reset.');
  }
}

// YouTube SPA navigation
document.addEventListener('yt-navigate-finish', resetState);

// Generic SPA navigation via URL monitoring
let _lastUrl = location.href;

// Crunchyroll SPA navigation (React Router — uses popstate + pushState)
// iQIYI SPA navigation (also pushState-based)
if (_isCrunchyroll || _isIqiyi) {
  // Intercept pushState and replaceState for SPA navigation detection
  const _origPushState = history.pushState;
  const _origReplaceState = history.replaceState;
  history.pushState = function () {
    _origPushState.apply(this, arguments);
    window.dispatchEvent(new Event('audiodl-navigate'));
  };
  history.replaceState = function () {
    _origReplaceState.apply(this, arguments);
    window.dispatchEvent(new Event('audiodl-navigate'));
  };
  window.addEventListener('popstate', () => {
    window.dispatchEvent(new Event('audiodl-navigate'));
  });
  window.addEventListener('audiodl-navigate', () => {
    if (location.href !== _lastUrl) {
      _lastUrl = location.href;
      resetState();
    }
  });
}

new MutationObserver(() => {
  if (location.href !== _lastUrl) {
    _lastUrl = location.href;
    resetState();
  }
}).observe(document.documentElement, { childList: true, subtree: true });

// --- Ad handling (YouTube only) ————————————————————————————————————
// Detect ads via the .video-ads container, speed them up to 16×,
// click the skip button when it appears, and block ad audio from
// being captured (the appendBuffer guard above uses YT_AD_PLAYING).
// For Crunchyroll/iQIYI we don't do ad filtering.
(function initAdHandling() {
  if (!_isYouTube) return;

  const AD_CONTAINER_SELECTOR = _isYouTube ? '.video-ads' : null;
  let adSpeedInterval = null;

  // Skip the ad by seeking the video to the end of its duration.
  // YouTube requires a real user gesture on skip buttons — it checks
  // event.isTrusted — so a programmatic click does nothing at all and is not
  // worth attempting.  Seeking to the end forces the ad to finish.
  function trySkipAd() {
    // MIGAKU: seeking to `duration` is only safe once the timeline has confirmed
    // this is not the real video. Doing it on the real video drives the capture
    // straight to the end of its range and finishes the worker with almost
    // nothing recorded, which is how a single false positive became a silent
    // slice. Unknown counts as unsafe.
    if (mgkGetIsOnMainTimeline() !== false) return false;

    const v = document.querySelector('video');
    if (v && isFinite(v.duration) && v.duration > 0) {
      mgkLog(`[Audio DL] Skipping ad by seeking to end (${v.duration}s).`);
      v.currentTime = v.duration;
      return true;
    }
    return false;
  }

  function onAdStart() {
    // MIGAKU: the reference clears everything captured so far on the first ad,
    // to discard ad audio that slipped through before its observers were ready.
    // That is gone: nothing is discarded on suspicion any more, because a
    // mis-timed clear throws away real audio and there is no way to get it back.
    // Ad audio is separated from the video's by init segment at stitch time
    // instead, which does not depend on having noticed the ad at all.
    window._adEverDetected = true;
    window.YT_AD_PLAYING = true;
    mgkLog('[Audio DL] Ad detected — will skip it; capture continues.');
    // Only speed up / skip ads in worker windows — don't disrupt the
    // user's viewing experience in the root window.
    if (_isWorkerWindow) {
      mgkLog('[Audio DL] Worker window — speeding up & skipping ad.');
      enforceAdSpeed();
      startAdSkipper();
    }
  }

  function onAdEnd() {
    window.YT_AD_PLAYING = false;
    // MIGAKU: stamp the settle window. The player needs a moment to restore the
    // real video, and anything read from the element inside that window belongs
    // to neither stream — including the `ended` event that the skip seek above
    // just caused, which must not be mistaken for the video finishing.
    MGK_AD.lastAdEndedAt = Date.now();
    mgkLog('[Audio DL] Ad ended — resuming audio capture.');
    if (adSpeedInterval) {
      clearInterval(adSpeedInterval);
      adSpeedInterval = null;
    }
  }

  // MIGAKU: published so the inline timeline check can drive the same handlers
  // the observers do, instead of poking `YT_AD_PLAYING` behind their backs.
  MGK_AD.onAdStart = onAdStart;
  MGK_AD.onAdEnd = onAdEnd;

  // Keep re-enforcing 16× on the ad because YouTube's player JS may reset it
  function enforceAdSpeed() {
    // Set immediately
    const v = document.querySelector('video');
    if (v) v.playbackRate = 16;
    // Then keep enforcing
    if (adSpeedInterval) clearInterval(adSpeedInterval);
    adSpeedInterval = setInterval(() => {
      if (!window.YT_AD_PLAYING) {
        clearInterval(adSpeedInterval);
        adSpeedInterval = null;
        return;
      }
      const v = document.querySelector('video');
      if (v && v.playbackRate !== 16) v.playbackRate = 16;
    }, 200);
  }

  // Poll to skip the ad by seeking to end of its duration
  function startAdSkipper() {
    const id = setInterval(() => {
      if (!window.YT_AD_PLAYING) {
        clearInterval(id);
        return;
      }
      trySkipAd();
    }, 500);
  }

  // --- Observer 1: .video-ads container children (YouTube only) ---
  //
  // MIGAKU: this container also holds the banner overlays that show *during* the
  // real video, so on its own it reports ads that are not ads. Every signal it
  // raises is now confirmed against the timeline, and ignored when the timeline
  // says the real video is playing. It is kept because it is the earliest signal
  // available — it can fire before the element has a duration to judge at all.
  const mgkGetIsContradictedByTimeline = () =>
    mgkGetIsOnMainTimeline() === true;

  if (AD_CONTAINER_SELECTOR) {
    const waitForContainer = setInterval(() => {
      const container = document.querySelector(AD_CONTAINER_SELECTOR);
      if (!container) return;
      clearInterval(waitForContainer);

      // Check initial state (page may have loaded with an ad already playing)
      if (container.children.length > 0 && !mgkGetIsContradictedByTimeline()) {
        onAdStart();
      }

      new MutationObserver((mutations) => {
        const hasAdded = mutations.some((m) => m.addedNodes.length > 0);
        const hasRemoved = mutations.some((m) => m.removedNodes.length > 0);
        if (
          hasAdded &&
          !window.YT_AD_PLAYING &&
          !mgkGetIsContradictedByTimeline()
        ) {
          onAdStart();
        } else if (hasRemoved && !container.children.length) onAdEnd();
      }).observe(container, { childList: true });
    }, 100); // fast poll — we need this before the first appendBuffer
  }

  // --- YouTube: watch .ad-showing class on the player element ---
  if (_isYouTube) {
    function watchPlayerClass() {
      const player =
        document.querySelector('#movie_player') ||
        document.querySelector('.html5-video-player');
      if (!player) {
        setTimeout(watchPlayerClass, 100);
        return;
      }

      // Check initial state
      // MIGAKU: confirmed against the timeline, like the container observer.
      if (
        player.classList.contains('ad-showing') &&
        !window.YT_AD_PLAYING &&
        !mgkGetIsContradictedByTimeline()
      ) {
        onAdStart();
      }

      new MutationObserver(() => {
        const showing = player.classList.contains('ad-showing');
        if (showing && !window.YT_AD_PLAYING) {
          if (!mgkGetIsContradictedByTimeline()) onAdStart();
        } else if (!showing && window.YT_AD_PLAYING) onAdEnd();
      }).observe(player, { attributes: true, attributeFilter: ['class'] });
    }
    watchPlayerClass();
  }
})();

// --- 4. Auto-mute worker windows from the very first frame ---
// Worker windows have ?audiodl=1 in the URL. We intercept
// HTMLMediaElement.prototype.play to mute before any audio plays,
// and also observe for video elements to mute them on creation.
if (
  new URLSearchParams(location.search).has('audiodl') ||
  new URLSearchParams(location.hash.slice(1)).has('audiodl')
) {
  mgkLog('[Audio DL] Worker window detected — auto-muting.');

  // Intercept play() to ensure muted before any playback
  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    this.volume = 0;
    this.muted = true;
    return origPlay.apply(this, arguments);
  };

  // Lock the volume property to 0 and muted to true
  // so YouTube's player JS can never unmute
  const volumeDesc = Object.getOwnPropertyDescriptor(
    HTMLMediaElement.prototype,
    'volume',
  );
  const mutedDesc = Object.getOwnPropertyDescriptor(
    HTMLMediaElement.prototype,
    'muted',
  );
  if (volumeDesc && volumeDesc.set) {
    Object.defineProperty(HTMLMediaElement.prototype, 'volume', {
      get: volumeDesc.get,
      set(val) {
        // Force 0 on worker windows
        volumeDesc.set.call(this, 0);
      },
      configurable: true,
    });
  }
  if (mutedDesc && mutedDesc.set) {
    Object.defineProperty(HTMLMediaElement.prototype, 'muted', {
      get: mutedDesc.get,
      set(val) {
        // Force true on worker windows
        mutedDesc.set.call(this, true);
      },
      configurable: true,
    });
  }

  // Also mute any existing or future video elements
  const muteAll = () => {
    document.querySelectorAll('video, audio').forEach((el) => {
      // Use the original setters to bypass our lock for initial set
      if (volumeDesc?.set) volumeDesc.set.call(el, 0);
      if (mutedDesc?.set) mutedDesc.set.call(el, true);
    });
  };
  muteAll();
  new MutationObserver(muteAll).observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
}

// MIGAKU: closes the worker-window guard opened at the top of this file.
})()
