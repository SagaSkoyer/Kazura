// ============================================================
// capture-worker.js — Parallel worker capture script
//
// A copy of `capture-worker.js` from the `youtube-audio-downloader` project.
// Differences from it are marked `MIGAKU:` and are all one change: every
// decision to stop capturing early reads `video.currentTime`, and an ad runs
// through the same element on its own short timeline, so those decisions are now
// gated on the shared detector knowing the clock belongs to the real video.
// Without that, a dismissed ad ended the worker instantly and its slice came
// back silent.
//
// Injected into worker windows opened by background.js.
// Each worker plays a specific time range at 16× and saves
// its captured chunks to IndexedDB when done.
//
// Reads window.__CAPTURE_RANGE = { startTime, endTime, workerId }
// set by background.js before injection.
//
// Uses volume=0 (NOT muted) to reduce Chrome background throttling.
// ============================================================

(async function () {
  'use strict';

  const range = window.__CAPTURE_RANGE;
  if (!range) {
    console.error('[Audio DL Worker] No capture range set');
    return;
  }

  const { startTime, endTime, workerId, captureSpeed: cfgSpeed } = range;
  const captureSpeed = cfgSpeed || 16;

  function updateStatus(message, progress = -1) {
    window.postMessage(
      { type: 'YT_AUDIO_STATUS', message, progress, workerId },
      '*',
    );
  }

  function fmt(s) {
    return new Date(Math.max(0, s) * 1000).toISOString().substring(11, 19);
  }

  // MIGAKU: ─── ad state, shared with the wiretap ─────────────────────────────
  // The wiretap owns ad detection and publishes it, so the worker, the wiretap
  // and the background health check cannot disagree about whether an ad is
  // playing. Falls back to the reference's raw flag if the wiretap is absent.
  const mgkAd = () => window.__MGK_AD;

  const getIsAd = () => {
    const ad = mgkAd();
    return ad ? ad.isAdPlaying() : !!window.YT_AD_PLAYING;
  };

  /**
   * Whether the element is presenting the real video: true, false, or undefined
   * when it cannot be told. Undefined must not be read as either answer.
   */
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

  const getIsOnMainTimeline = () => {
    const ad = mgkAd();
    return ad ? ad.getIsOnMainTimeline() : undefined;
  };

  const getIsSettlingAfterAd = () => {
    const ad = mgkAd();
    return ad ? ad.getIsSettlingAfterAd() : false;
  };

  /**
   * Whether the element's clock can be trusted to mean a position in the real
   * video. False during an ad and for a moment afterwards, while the player is
   * still restoring the real video. Every decision to stop capturing early is
   * gated on this, because an ad runs through the same element on its own short
   * timeline and every such decision reads that clock.
   */
  const getIsClockTrustworthy = () =>
    getIsOnMainTimeline() !== false && !getIsSettlingAfterAd() && !getIsAd();

  const video = document.querySelector('video');
  if (!video) {
    updateStatus(`Worker ${workerId}: No video element`, -1);
    return;
  }

  if (window.YT_CAPTURE_IN_PROGRESS) {
    mgkLog(`[Audio DL Worker ${workerId}] Already in progress`);
    return;
  }
  window.YT_CAPTURE_IN_PROGRESS = true;

  // Do NOT clear YT_AUDIO_CHUNKS here!
  // hijack.js has been capturing audio since page load — those pre-injection
  // chunks contain the earliest audio data (first ~30 s) that YouTube won't
  // re-deliver after a seek because the SourceBuffer already has them.
  // Stitch.js range filtering will select only the relevant time range.

  const duration = video.duration;
  mgkLog(
    `[Audio DL Worker ${workerId}] Range: ${startTime}s-${endTime}s, ` +
      `duration: ${duration}s, chunks so far: ${(window.YT_AUDIO_CHUNKS || []).length}`,
  );

  let done = false;
  let progressInterval = null;
  // MIGAKU: diagnostics + stall handling. With interruptions no longer stopping
  // the capture, lack of progress is what has to stop it, so it is tracked
  // explicitly rather than inferred.
  let _mgkFinishReason = 'unknown';
  let _mgkLastInterruption;
  let _mgkStallNudges = 0;
  let _mgkLastAdvanceAt = Date.now();
  let _mgkLastAdvanceTime = -1;
  // No progress for this long and the player gets nudged; for this long again and
  // the worker gives up rather than holding the whole session open.
  const MGK_STALL_NUDGE_MS = 6000;
  const MGK_STALL_GIVE_UP_MS = 45000;
  // How close to its end a worker has to be, and for how long it has to be stuck
  // there, before its range counts as covered. Three seconds because that is
  // where YouTube hangs on the closing fragment; five because a real buffering
  // pause recovers well inside that.
  // MIGAKU: whether the playhead has ever actually been inside this worker's
  // slice. Nothing may finish the capture before it has.
  //
  // YouTube restores a video the user already watched to its end, and does it
  // asynchronously as the player initialises — after the `&t=` in the URL and
  // after the seek below. A window would open, be dragged to the end of the
  // video, and finish on the spot as `video-ended` or `range-complete`: both of
  // which read as success, so the capture was reported good while holding almost
  // no audio.
  let _mgkHasEnteredRange = false;
  let _mgkRangeSeeks = 0;
  // How far before its start a worker may be and still count as inside its slice.
  const MGK_RANGE_ENTRY_TOLERANCE_SEC = 2;

  const MGK_NEAR_END_SEC = 3;
  const MGK_NEAR_END_STALL_MS = 5000;

  /**
   * Whether this worker covers the end of the video, rather than an interior
   * slice. Judged against the length handed to the window in the URL, falling
   * back to the element's own duration only while the clock is reading the real
   * video — during an ad it reports the ad's length, which would make every
   * worker look like the last one.
   */
  function getIsFinalRange() {
    const expected =
      (mgkAd() && mgkAd().getExpectedDurationSec()) ||
      (getIsOnMainTimeline() === true && isFinite(video.duration)
        ? video.duration
        : 0);
    if (!expected) return false;
    return endTime >= expected - 1;
  }
  const savedRate = video.playbackRate;
  const savedVolume = video.volume;
  const savedMuted = video.muted;


  // --- IndexedDB helper ---
  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('AudioDLParallel', 1);
      req.onupgradeneeded = (e) => {
        if (!e.target.result.objectStoreNames.contains('chunks')) {
          e.target.result.createObjectStore('chunks');
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (db.objectStoreNames.contains('chunks')) {
          resolve(db);
        } else {
          // Stale DB from a previous version — delete and recreate
          db.close();
          const del = indexedDB.deleteDatabase('AudioDLParallel');
          del.onsuccess = () => {
            const req2 = indexedDB.open('AudioDLParallel', 1);
            req2.onupgradeneeded = (e) => {
              e.target.result.createObjectStore('chunks');
            };
            req2.onsuccess = () => resolve(req2.result);
            req2.onerror = () => reject(req2.error);
          };
          del.onerror = () => reject(del.error);
        }
      };
      req.onerror = () => reject(req.error);
    });
  }

  // --- Finish & save ---
  async function finishCapture(reason = 'unknown') {
    if (done) return;
    done = true;
    // MIGAKU: why the worker stopped, carried through to the capture report.
    // Every early finish shows up as a hole in the audio, and without this the
    // only way to tell which of the several stop conditions fired is to guess.
    _mgkFinishReason = reason;
    console.warn(
      `[Audio DL Worker ${workerId}] Finishing: ${reason} at ` +
        `${video.currentTime.toFixed(1)}s of range ${startTime}-${endTime}s`,
    );

    if (progressInterval) clearInterval(progressInterval);
    // Read before restoring: this is the rate playback actually ran at, which is
    // the useful number. Reading it after the reset below only ever reports the
    // rate the page started with.
    const achievedRate = video.playbackRate;
    video.pause();
    video.playbackRate = savedRate;
    video.volume = savedVolume;
    video.muted = savedMuted;
    window.YT_CAPTURE_IN_PROGRESS = false;

    const initSegs = window.YT_AUDIO_INIT_SEGMENTS || [];
    const chunks = window.YT_AUDIO_CHUNKS || [];
    // MIGAKU: which stream each of the above belongs to, so the stitcher can keep
    // the video's audio and drop an ad's without having had to detect the ad.
    const initSegIds = window.YT_AUDIO_INIT_SEGMENT_IDS || [];
    const chunkIds = window.YT_AUDIO_CHUNK_INIT_IDS || [];
    mgkLog(
      `[Audio DL Worker ${workerId}] Done. ${initSegs.length} init seg(s) + ${chunks.length} data chunks ` +
        `across ${new Set(chunkIds).size} stream(s) → saving to IndexedDB`,
    );

    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('chunks', 'readwrite');
        const store = tx.objectStore('chunks');
        // Prepend init segments so each worker's IDB entry is a complete
        // stream (header + media fragments). stitch.js will dedup init later.
        const allChunks = [...initSegs, ...chunks];
        // Convert Uint8Array to ArrayBuffer for IDB storage
        const buffers = allChunks.map((c) => {
          if (c instanceof ArrayBuffer) return c;
          if (c.buffer) {
            return c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength);
          }
          return c;
        });
        // MIGAKU: an object rather than the bare array the reference stored, so
        // the per-chunk stream ids travel with the bytes. The stitcher reads both
        // shapes, since a window can still be running older code mid-rollout.
        store.put(
          { chunks: buffers, initIds: [...initSegIds, ...chunkIds] },
          `worker-${workerId}`,
        );
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      mgkLog(`[Audio DL Worker ${workerId}] Saved to IDB`);
    } catch (err) {
      console.error(`[Audio DL Worker ${workerId}] IDB write error:`, err);
    }

    updateStatus(`Worker ${workerId}: complete`, 100);
    window.postMessage(
      {
        type: 'YT_WORKER_DONE',
        workerId,
        chunkCount: chunks.length,
        // MIGAKU: diagnostics for the capture report.
        finishReason: _mgkFinishReason,
        lastTimeSec: Number(video.currentTime.toFixed(1)),
        rangeStartSec: startTime,
        rangeEndSec: endTime,
        streamCount: new Set(chunkIds).size,
        sawAd: !!window._adEverDetected,
        stallNudges: _mgkStallNudges,
        achievedRate,
      },
      '*',
    );
  }

  // --- Cancel handler ---
  window.YT_CANCEL_CAPTURE = () => {
    done = true;
    _mgkFinishReason = 'cancelled';
    if (progressInterval) clearInterval(progressInterval);
    // Read before restoring: this is the rate playback actually ran at, which is
    // the useful number. Reading it after the reset below only ever reports the
    // rate the page started with.
    const achievedRate = video.playbackRate;
    video.pause();
    video.playbackRate = savedRate;
    video.volume = savedVolume;
    video.muted = savedMuted;
    window.YT_CAPTURE_IN_PROGRESS = false;
    updateStatus(`Worker ${workerId}: cancelled`, -1);
  };

  // --- Wait for any pre-roll ad to finish ---
  // MIGAKU: uses the shared detector, so a pre-roll is recognised from the media
  // timeline rather than only from a DOM class that may not be set yet.
  if (getIsAd()) {
    updateStatus(`Worker ${workerId}: waiting for ad…`, 0);
    await new Promise((resolve) => {
      const id = setInterval(() => {
        if (!getIsAd()) {
          clearInterval(id);
          setTimeout(resolve, 500);
        }
      }, 300);
    });
  }

  // --- Playback setup ---
  // Note: the resolution is deliberately left alone. Capping it was measured to
  // make captures slower, not faster — YouTube already picks a sensible rendition
  // for these windows, and overriding it costs a buffer discard and refetch.
  video.volume = 0;
  video.muted = true;

  // Use the configured capture speed. Some sites (e.g. iQIYI ~8x) cap it.
  // We detect the actual rate after seeking and adapt.
  let targetRate = captureSpeed;
  video.playbackRate = targetRate;

  // --- Seeking strategy ---
  // YouTube uses &t= in the URL. For other sites we need to wait for the
  // video to be actually playable before seeking, otherwise the seek may
  // be silently ignored (iQIYI) or seek to the wrong position.
  const _isYT = location.hostname.includes('youtube.com');

  async function safeSeek(time) {
    // Wait until the video has enough data to seek
    if (video.readyState < 2) {
      await new Promise((resolve) => {
        const onReady = () => {
          video.removeEventListener('canplay', onReady);
          resolve();
        };
        video.addEventListener('canplay', onReady);
        // Timeout safety — don't wait forever
        setTimeout(resolve, 10000);
      });
    }

    video.currentTime = time;

    // Wait for the seek to actually complete
    if (video.seeking) {
      await new Promise((resolve) => {
        const onSeeked = () => {
          video.removeEventListener('seeked', onSeeked);
          resolve();
        };
        video.addEventListener('seeked', onSeeked);
        setTimeout(resolve, 5000);
      });
    }

    mgkLog(
      `[Audio DL Worker ${workerId}] Seeked to ${video.currentTime}s (requested ${time}s)`,
    );
  }

  /**
   * MIGAKU: move the playhead, through YouTube's player where possible.
   *
   * Setting `currentTime` on the element asks the browser; `movie_player.seekTo`
   * tells the player. They are not equivalent on a video YouTube is restoring to
   * a remembered position — the player's own state machine puts the playhead back
   * where it wants it, and an element-level seek loses that argument. Falls back
   * to the element when the player API is not exposed.
   */
  function mgkSeek(time) {
    const player =
      document.querySelector('#movie_player') ||
      document.querySelector('.html5-video-player');
    if (player && typeof player.seekTo === 'function') {
      try {
        player.seekTo(time, true);
        return;
      } catch (e) {
        // Fall through to the element.
      }
    }
    video.currentTime = time;
  }

  // For YouTube, the URL &t= already handles start time, so this only has to
  // correct it. For other sites, use the safer delayed seek.
  if (_isYT) {
    mgkSeek(startTime);
  } else {
    await safeSeek(startTime);
  }

  // After first seek, detect actual playback rate the site allows.
  // Some sites silently clamp playbackRate to their max.
  setTimeout(() => {
    const actual = video.playbackRate;
    if (actual > 0 && actual < targetRate) {
      targetRate = actual;
      mgkLog(
        `[Audio DL Worker ${workerId}] Site capped playback rate to ${actual}x`,
      );
    }
  }, 1000);

  // --- iQIYI / Crunchyroll: detect video swap and next-episode auto-advance ---
  const _wIsIqiyi =
    location.hostname.includes('iq.com') ||
    location.hostname.includes('iqiyi.com');
  const _wIsCrunchyroll = location.hostname.includes('crunchyroll.com');
  let _wPrevTime = 0;

  // --- Progress monitor ---
  progressInterval = setInterval(() => {
    if (done) return;

    // Skip during ads — don't track progress or falsely trigger endTime
    if (getIsAd()) {
      updateStatus(`Worker ${workerId}: ad playing, waiting…`, -1);
      // Keep enforcing speed on the ad
      if (video.playbackRate !== captureSpeed)
        video.playbackRate = captureSpeed;
      return;
    }

    // MIGAKU: the ad has gone but the player has not finished restoring the real
    // video. Positions read now belong to neither stream, so re-assert playback
    // and wait rather than measuring against them.
    if (getIsSettlingAfterAd()) {
      if (video.playbackRate !== targetRate) video.playbackRate = targetRate;
      if (video.paused) video.play().catch(() => {});
      return;
    }

    // MIGAKU: ─── interruptions are not reasons to stop ─────────────────────
    //
    // The reference stops the capture on any of: a new SourceBuffer appearing, the
    // video element being removed or replaced, `readyState` dropping to 0, or the
    // clock jumping backwards. Those detectors exist for other sites, where they
    // mean the player has moved on to the next episode.
    //
    // On YouTube they mean an ad. YouTube tears down and rebuilds the media
    // pipeline around every ad break, so all four fire routinely mid-capture — and
    // stopping then costs the whole rest of the worker's range. Measured: all four
    // workers stopped between 39% and 57% through their ranges, including one that
    // saw no ad at all, and the capture came back with three holes totalling 409s.
    //
    // So on YouTube these are logged and waited through. The backstop is progress
    // itself: a worker that genuinely cannot continue stops making progress, and
    // the stall handling below deals with that on a clock rather than on a guess.
    const isClockTrustworthy = getIsClockTrustworthy();
    const curVideo = document.querySelector('video');
    const interruption = window.YT_NAVIGATION_DETECTED
      ? 'navigation-signalled'
      : !document.contains(video)
      ? 'video-element-removed'
      : curVideo && curVideo !== video
      ? 'video-element-replaced'
      : video.readyState === 0 && _wPrevTime > 10 && isClockTrustworthy
      ? 'ready-state-zero'
      : isFinite(video.duration) &&
        video.duration > 0 &&
        _wPrevTime > startTime + 10 &&
        video.currentTime < startTime + 2 &&
        _wPrevTime - video.currentTime > 30 &&
        isClockTrustworthy
      ? 'time-regressed'
      : undefined;

    if (interruption) {
      if (_isYT) {
        // Logged once per transition rather than every 500ms.
        if (_mgkLastInterruption !== interruption) {
          _mgkLastInterruption = interruption;
          console.warn(
            `[Audio DL Worker ${workerId}] ${interruption} — waiting it out ` +
              `(an ad break does this on YouTube; stopping here would lose the ` +
              `rest of ${startTime}-${endTime}s)`,
          );
        }
        // `YT_NAVIGATION_DETECTED` latches, so clear it: on YouTube it is set by a
        // second audio SourceBuffer, which is an ad, not a navigation.
        if (window.YT_NAVIGATION_DETECTED) window.YT_NAVIGATION_DETECTED = false;
        if (video.paused) video.play().catch(() => {});
        return;
      }
      mgkLog(`[Audio DL Worker ${workerId}] ${interruption} — finishing`);
      finishCapture(interruption);
      return;
    }
    _mgkLastInterruption = undefined;

    if (isFinite(video.currentTime) && isClockTrustworthy) {
      _wPrevTime = video.currentTime;
    }

    // Re-enforce settings (site player JS can override them)
    video.volume = 0;
    video.muted = true;
    if (video.playbackRate !== targetRate) video.playbackRate = targetRate;
    if (video.paused && !done) video.play().catch(() => {});

    if (!video.duration || !isFinite(video.duration)) return;

    const rangeLen = endTime - startTime;
    const elapsed = video.currentTime - startTime;
    const pct = Math.max(0, Math.min(100, (elapsed / rangeLen) * 100));

    updateStatus(
      `Worker ${workerId}: ${fmt(video.currentTime)} / ${fmt(endTime)}`,
      pct,
    );

    // MIGAKU: ─── stall handling ────────────────────────────────────────────
    // At 16x the player drains its buffer faster than it fills, and after an ad
    // break it can come back stopped. Nudging it is what keeps a worker moving;
    // giving up on a clock is what stops it holding the session open forever.
    if (video.currentTime > _mgkLastAdvanceTime + 0.25) {
      _mgkLastAdvanceTime = video.currentTime;
      _mgkLastAdvanceAt = Date.now();
    } else {
      const stalledMs = Date.now() - _mgkLastAdvanceAt;

      // MIGAKU: the worker holding the end of the video, sitting a second or two
      // short of it and going nowhere, has recorded its range — provided it ever
      // reached that range, which a video restored to its end has not. YouTube routinely
      // hangs on the closing fragment rather than finishing cleanly, which left
      // the capture at 99% until the give-up clock ran out. Treated as complete
      // rather than as a stall, because it is: the wiretap records what is
      // appended to the buffer, and the buffer runs ahead of the playhead — the
      // same reason the range check below stops a second early on purpose.
      //
      // Restricted to the final range on purpose. Every other worker's end is an
      // interior boundary that the next worker starts from, so finishing short
      // there risks a hole nobody covers — and a worker stuck mid-video is stuck
      // for some other reason, where nudging is the right answer.
      if (
        _mgkHasEnteredRange &&
        getIsFinalRange() &&
        endTime - video.currentTime <= MGK_NEAR_END_SEC &&
        stalledMs > MGK_NEAR_END_STALL_MS &&
        getIsClockTrustworthy()
      ) {
        console.warn(
          `[Audio DL Worker ${workerId}] Stopped ${(
            endTime - video.currentTime
          ).toFixed(1)}s short of ${endTime}s for ${Math.round(
            stalledMs / 1000,
          )}s — treating the range as covered`,
        );
        finishCapture('near-end-stalled');
        return;
      }

      if (stalledMs > MGK_STALL_GIVE_UP_MS) {
        finishCapture('stalled');
        return;
      }
      if (stalledMs > MGK_STALL_NUDGE_MS) {
        _mgkStallNudges++;
        console.warn(
          `[Audio DL Worker ${workerId}] No progress for ${Math.round(
            stalledMs / 1000,
          )}s at ${video.currentTime.toFixed(1)}s — nudge ${_mgkStallNudges}`,
        );
        video.play().catch(() => {});
        // Every third nudge, seek a hair forward: SABR sometimes needs the seek
        // to re-request the segment it stopped delivering.
        if (_mgkStallNudges % 3 === 0) {
          video.currentTime = Math.min(video.currentTime + 0.1, endTime);
        }
      }
    }

    // MIGAKU: nothing below may run until the playhead is inside this worker's
    // slice. While it is not, put it back — the restore can land after our seek,
    // and re-seeking is the only way to win that race.
    if (!_mgkHasEnteredRange) {
      if (!getIsClockTrustworthy()) return;

      // MIGAKU: a slice that starts at or past the end of the video cannot be
      // seeked into, and every window would sit at the end being told to go back
      // to a position that does not exist. That means the duration the capture
      // was planned from is not this video's — reported as its own failure rather
      // than left to look like a stall, because no amount of retrying fixes it.
      if (
        isFinite(video.duration) &&
        video.duration > 0 &&
        startTime >= video.duration - 1
      ) {
        console.error(
          `[Audio DL Worker ${workerId}] Range ${startTime}-${endTime}s starts ` +
            `at or past the end of a ${video.duration.toFixed(1)}s video — the ` +
            `capture was planned from the wrong duration.`,
        );
        finishCapture('range-past-end');
        return;
      }

      const isInRange =
        video.currentTime >= startTime - MGK_RANGE_ENTRY_TOLERANCE_SEC &&
        video.currentTime < endTime - 1;

      if (isInRange) {
        _mgkHasEnteredRange = true;
      } else {
        _mgkRangeSeeks++;
        if (_mgkRangeSeeks === 1) {
          console.warn(
            `[Audio DL Worker ${workerId}] Player opened at ` +
              `${video.currentTime.toFixed(1)}s, outside ${startTime}-${endTime}s ` +
              `— seeking back (YouTube restoring a watched video).`,
          );
        }
        mgkSeek(startTime);
        if (video.paused) video.play().catch(() => {});
        return;
      }
    }

    // Reached our end time?
    // MIGAKU: only believe the clock when it is reading the real video. An ad
    // runs through the same element on its own short timeline, and the skip seek
    // deliberately drives that timeline to its end — measuring the range against
    // it finished workers the instant their ad was dismissed, with only the ad's
    // worth of audio recorded.
    if (video.currentTime >= endTime - 1 && getIsClockTrustworthy()) {
      finishCapture('range-complete');
    }
  }, 500);

  // Handle natural video end (ignore ad endings)
  function handleEnded() {
    // MIGAKU: `ended` fires when the ad-skip seek reaches the end of the ad, and
    // whether the ad flag has been cleared by then is a race. Checking the
    // timeline and the settle window instead of just the flag is what makes this
    // reliable: an ad's `ended` can never be mistaken for the video's.
    if (!getIsClockTrustworthy()) {
      video.addEventListener('ended', handleEnded, { once: true });
      return;
    }
    // MIGAKU: the video cannot have ended for us before it started. This fires
    // immediately on a video YouTube restored to its end, which would otherwise
    // finish the worker as a success holding nothing.
    if (!_mgkHasEnteredRange) {
      mgkSeek(startTime);
      if (video.paused) video.play().catch(() => {});
      video.addEventListener('ended', handleEnded, { once: true });
      return;
    }
    finishCapture('video-ended');
  }
  video.addEventListener('ended', handleEnded, { once: true });

  // Start playback
  video.play().catch((e) => {
    console.error(`[Audio DL Worker ${workerId}] Play failed:`, e);
    updateStatus(`Worker ${workerId}: play failed — click video`, -1);
  });
})();
