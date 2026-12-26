// ============================================================
// stitch.js — Combine parallel worker chunks and download
//
// Injected into the ORIGINAL tab after all workers finish.
// The ORIGINAL tab's hijack.js has window.YT_AUDIO_CHUNKS with
// init segments from this page's own audio stream.
// Worker data comes from IndexedDB (AudioDLParallel).
//
// Key insight: init segments (ftyp + moov) come from the
// ORIGINAL TAB's window.YT_AUDIO_CHUNKS — these are always
// available since hijack.js runs on the original tab too.
// Media fragments come from worker IDB data.
// ============================================================

(async function () {
  'use strict';

  // MIGAKU: the step-by-step commentary is off by default — 50-odd lines per
  // capture in the user's own page. `MIGAKU_AUDIO_CAPTURE_DEBUG` in localStorage
  // on youtube.com turns it on. Warnings and errors below are never gated.
  const MGK_DEBUG = (() => {
    try {
      return !!localStorage.getItem('MIGAKU_AUDIO_CAPTURE_DEBUG');
    } catch (e) {
      return false;
    }
  })();
  const L = (...args) => {
    if (MGK_DEBUG) console.log('[Stitch]', ...args);
  };
  const W = (...args) => console.warn('[Stitch]', ...args);
  const E = (...args) => console.error('[Stitch]', ...args);

  L('========================================');
  L('Starting stitch process');
  L('  __PARALLEL_NUM_WORKERS =', window.__PARALLEL_NUM_WORKERS);
  L('  __PARALLEL_TOTAL_DURATION =', window.__PARALLEL_TOTAL_DURATION);
  L(
    '  __PARALLEL_START_TIME =',
    window.__PARALLEL_START_TIME
      ? new Date(window.__PARALLEL_START_TIME).toLocaleTimeString()
      : 'N/A',
  );
  L('  YT_AUDIO_MIME =', window.YT_AUDIO_MIME);
  L(
    '  YT_AUDIO_CHUNKS on original tab =',
    (window.YT_AUDIO_CHUNKS || []).length,
    'chunks',
  );
  L('========================================');

  const numWorkers = window.__PARALLEL_NUM_WORKERS;
  if (!numWorkers) {
    E('ABORT: window.__PARALLEL_NUM_WORKERS is falsy');
    reportAbort('no-worker-count');
    return;
  }

  const mime = window.YT_AUDIO_MIME || 'audio/mp4';
  const totalDuration = window.__PARALLEL_TOTAL_DURATION || 0;

  function updateStatus(message, progress = -1) {
    window.postMessage({ type: 'YT_AUDIO_STATUS', message, progress }, '*');
  }

  /**
   * MIGAKU: say why this capture produced nothing, and drop what it captured.
   *
   * Every early exit below has to call this. Without it a failed stitch is
   * silent, and the page is left waiting on a result that is never coming — it
   * has no other way to learn the outcome.
   */
  function reportAbort(reason, extra) {
    clearChunkStore().catch(() => undefined);
    window.postMessage(
      {
        type: 'YT_AUDIO_CAPTURE_REPORT',
        report: { ok: false, abortReason: reason, ...(extra ?? {}) },
      },
      '*',
    );
    updateStatus(`Error: ${reason}`, -1);
  }

  /**
   * MIGAKU: drop the captured fragments.
   *
   * The reference clears this store only on the download path, which leaks the
   * whole raw capture of every video that does not reach it — an aborted stitch,
   * or a capture that hands its audio to the extension and returns early. The
   * fragments are the complete compressed audio of the video, so across a long
   * run the origin's IndexedDB grows without bound and every later capture reads
   * and writes around it. Every exit calls this now.
   */
  async function clearChunkStore() {
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction('chunks', 'readwrite');
        tx.objectStore('chunks').clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
      db.close();
      L('  Captured fragments cleared');
    } catch (e) {
      W('  Could not clear the captured fragments:', e);
    }
  }

  /**
   * MIGAKU: what the capture is holding on to, for leak diagnostics. Reported
   * with a capture report so unbounded growth is visible rather than showing up
   * as a slow machine much later.
   */
  async function measureRetention() {
    const retention = {};
    try {
      const memory = performance.memory;
      if (memory) {
        retention.jsHeapMb = +(memory.usedJSHeapSize / 1048576).toFixed(1);
        retention.jsHeapLimitMb = +(memory.jsHeapSizeLimit / 1048576).toFixed(1);
      }
    } catch (e) {
      // Not exposed outside Chromium.
    }
    try {
      const estimate = await navigator.storage?.estimate?.();
      if (estimate) {
        retention.originStorageMb = +(estimate.usage / 1048576).toFixed(1);
      }
    } catch (e) {
      // Not available.
    }
    try {
      const db = await openDB();
      const rows = await new Promise((resolve) => {
        const req = db
          .transaction('chunks', 'readonly')
          .objectStore('chunks')
          .count();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(-1);
      });
      db.close();
      retention.leftoverChunkRows = rows;
    } catch (e) {
      // The store may not exist yet.
    }
    return retention;
  }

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
            req2.onerror = () => {
              E('IDB reopen FAILED:', req2.error);
              reject(req2.error);
            };
          };
          del.onerror = () => {
            E('IDB delete FAILED:', del.error);
            reject(del.error);
          };
        }
      };
      req.onerror = () => {
        E('IDB open FAILED:', req.error);
        reject(req.error);
      };
    });
  }

  function idbGet(db, key) {
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction('chunks', 'readonly');
        const req = tx.objectStore('chunks').get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          E(`IDB get FAILED for "${key}":`, req.error);
          reject(req.error);
        };
      } catch (e) {
        E(`IDB tx FAILED for "${key}":`, e);
        reject(e);
      }
    });
  }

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
            req2.onerror = () => {
              E('IDB reopen FAILED:', req2.error);
              reject(req2.error);
            };
          };
          del.onerror = () => {
            E('IDB delete FAILED:', del.error);
            reject(del.error);
          };
        }
      };
      req.onerror = () => {
        E('IDB open FAILED:', req.error);
        reject(req.error);
      };
    });
  }

  function idbGet(db, key) {
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction('chunks', 'readonly');
        const req = tx.objectStore('chunks').get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          E(`IDB get FAILED for "${key}":`, req.error);
          reject(req.error);
        };
      } catch (e) {
        E(`IDB tx FAILED for "${key}":`, e);
        reject(e);
      }
    });
  }

  // ── MP4 box utilities ─────────────────────────────────────

  function toU8(buf) {
    if (buf instanceof Uint8Array) return buf;
    if (buf instanceof ArrayBuffer) return new Uint8Array(buf);
    if (buf && buf.buffer)
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    return new Uint8Array(0);
  }

  function toAB(buf) {
    if (buf instanceof ArrayBuffer) return buf;
    const u8 = toU8(buf);
    return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
  }

  function boxType(u8) {
    if (u8.byteLength < 8) return '????';
    return String.fromCharCode(u8[4], u8[5], u8[6], u8[7]);
  }

  function hexDump(u8, n) {
    const bytes = [];
    for (let i = 0; i < Math.min(n, u8.byteLength); i++) {
      bytes.push(u8[i].toString(16).padStart(2, '0'));
    }
    return bytes.join(' ');
  }

  function findBox(u8, view, start, end, type) {
    let pos = start;
    const c0 = type.charCodeAt(0),
      c1 = type.charCodeAt(1),
      c2 = type.charCodeAt(2),
      c3 = type.charCodeAt(3);
    while (pos + 8 <= end) {
      const size = view.getUint32(pos);
      if (size < 8 || pos + size > end) break;
      if (
        u8[pos + 4] === c0 &&
        u8[pos + 5] === c1 &&
        u8[pos + 6] === c2 &&
        u8[pos + 7] === c3
      ) {
        return { offset: pos, size, data: pos + 8 };
      }
      pos += size;
    }
    return null;
  }

  function isInitSegment(u8) {
    if (u8.byteLength < 8) return false;
    const t = boxType(u8);
    return t === 'ftyp' || t === 'moov';
  }

  function isMoofSegment(u8) {
    if (u8.byteLength < 8) return false;
    return boxType(u8) === 'moof';
  }

  // ── Reassembly helpers ──────────────────────────────────
  // YouTube's SABR streaming splits a single moof+mdat segment across
  // multiple appendBuffer calls.  The first call starts with a 'moof'
  // box; subsequent calls carry raw mdat payload that doesn't begin
  // with any recognised box.  We must concatenate them back together
  // so that getDecodeTime() can find the moof header.

  function concatBuffers(buffers) {
    if (buffers.length === 1) return buffers[0];
    let totalLen = 0;
    for (const b of buffers) totalLen += b.byteLength;
    const result = new Uint8Array(totalLen);
    let offset = 0;
    for (const b of buffers) {
      result.set(b, offset);
      offset += b.byteLength;
    }
    return result;
  }

  // MIGAKU: returns `{ data, initId }` rather than bare buffers, so each segment
  // stays attached to the stream that declared it. A segment's stream is that of
  // its first chunk.
  function reassembleChunks(rawChunks, initIds) {
    const segments = [];
    let currentGroup = [];
    let currentInitId = 0;

    const flush = () => {
      if (!currentGroup.length) return;
      segments.push({
        data: concatBuffers(currentGroup),
        initId: currentInitId,
      });
      currentGroup = [];
    };

    for (let i = 0; i < rawChunks.length; i++) {
      const raw = rawChunks[i];
      const initId = initIds ? initIds[i] ?? 0 : 0;
      const u8 = toU8(raw);
      if (u8.byteLength < 8) {
        // Too small to be a box header — append to current group
        if (currentGroup.length > 0) currentGroup.push(u8);
        continue;
      }

      const type = boxType(u8);
      // A new logical segment starts with moof, ftyp, or moov
      if (type === 'moof' || type === 'ftyp' || type === 'moov') {
        // Flush previous group
        flush();
        currentGroup = [u8];
        currentInitId = initId;
      } else {
        // Continuation data (mdat payload, etc.)
        if (currentGroup.length > 0) {
          currentGroup.push(u8);
        }
        // orphan data before first recognisable box → skip
      }
    }

    // Flush last group
    flush();

    return segments;
  }

  /**
   * Identify which of a worker's streams carry ad audio rather than the video's.
   *
   * MIGAKU: every stream initialisation gets its own id during capture, and an ad
   * always brings its own. The discriminator is what each stream's `moov`
   * declares as its track duration: the video's says the length of the video, an
   * ad's says a few seconds. That is a property of the data, so it holds no
   * matter how the ad was served or whether it was ever detected while playing.
   *
   * Size is deliberately not the discriminator. An ad splits the video's own
   * audio into several streams — one before the break, one after — and judging by
   * volume then drops whichever side happens to be smaller while keeping an ad
   * that happens to be larger. Duration keeps every stream that says it is the
   * video, however many times it re-initialises.
   *
   * Only streams that positively identify themselves as something else are
   * dropped. A stream whose `moov` was never seen is kept: dropping audio on a
   * guess is how holes get made.
   */
  function findAdStreamIds(segments, workerId, expectedDurationSec) {
    const declaredByStream = new Map();
    const bytesByStream = new Map();

    for (const segment of segments) {
      if (isInitSegment(segment.data)) {
        const { durationSec } = readMoovTiming(segment.data);
        if (durationSec && !declaredByStream.has(segment.initId)) {
          declaredByStream.set(segment.initId, durationSec);
        }
        continue;
      }
      bytesByStream.set(
        segment.initId,
        (bytesByStream.get(segment.initId) ?? 0) + segment.data.byteLength,
      );
    }

    if (bytesByStream.size < 2) return new Set();

    // Bytes held by streams that positively identify themselves as the video.
    let confirmedBytes = 0;
    for (const [streamId, bytes] of bytesByStream) {
      const declaredSec = declaredByStream.get(streamId);
      if (declaredSec && isDurationMatch(declaredSec, expectedDurationSec)) {
        confirmedBytes += bytes;
      }
    }

    const UNIDENTIFIED_MAX_SHARE = 0.2;
    const adStreamIds = new Set();
    for (const [streamId, bytes] of bytesByStream) {
      const declaredSec = declaredByStream.get(streamId);

      if (declaredSec) {
        // It said what it is. Believe it.
        if (!isDurationMatch(declaredSec, expectedDurationSec)) {
          adStreamIds.add(streamId);
        }
        continue;
      }

      // No moov was captured for this stream, so fall back to size — but only
      // against streams that did identify themselves as the video, and only to
      // reject something far too small to be a share of the range.
      if (
        confirmedBytes > 0 &&
        bytes < confirmedBytes * UNIDENTIFIED_MAX_SHARE
      ) {
        adStreamIds.add(streamId);
      }
    }

    const describe = [...bytesByStream]
      .map(([streamId, bytes]) => {
        const declaredSec = declaredByStream.get(streamId);
        return (
          `${streamId}:${(bytes / 1024).toFixed(0)}KB/` +
          `${declaredSec ? declaredSec.toFixed(0) + 's' : 'no-moov'}` +
          `${adStreamIds.has(streamId) ? '(ad)' : ''}`
        );
      })
      .join(' ');
    L(`  Worker ${workerId} streams — ${describe}`);

    return adStreamIds;
  }

  /**
   * Unpack a worker's IndexedDB entry into chunks plus their stream ids.
   *
   * MIGAKU: workers now store `{ chunks, initIds }`; the reference stored a bare
   * array. Both are accepted, since a worker window can be running older code.
   */
  function readWorkerEntry(entry) {
    if (Array.isArray(entry)) return { chunks: entry, initIds: undefined };
    if (entry && Array.isArray(entry.chunks)) {
      return { chunks: entry.chunks, initIds: entry.initIds };
    }
    return { chunks: [], initIds: undefined };
  }

  // MIGAKU: ─── fragment integrity ────────────────────────────────────────────
  // A fragment whose box sizes do not add up to its own length poisons the whole
  // output. Writers walk an MP4 by trusting each box header to say where the next
  // one begins, so a single `mdat` that declares more bytes than it carries makes
  // every later header be read from the middle of audio data, and nothing after
  // it can be played. Measured on a real capture: one short fragment stranded
  // 8 MB of good audio and playback stopped after two minutes.
  //
  // Dropping such a fragment costs a few seconds of audio. Keeping it costs
  // everything that follows, so it is never worth keeping.

  /**
   * Whether a reassembled segment is exactly a whole number of well-formed
   * boxes — no short final box, no trailing bytes.
   */
  function isWellFormedSegment(u8) {
    if (u8.byteLength < 8) return false;
    const view = new DataView(
      u8.buffer,
      u8.byteOffset,
      u8.byteLength,
    );
    let pos = 0;
    while (pos + 8 <= u8.byteLength) {
      const size = view.getUint32(pos);
      // A 64-bit or to-end-of-file box size has no place in a media fragment.
      if (size < 8) return false;
      if (pos + size > u8.byteLength) return false;
      pos += size;
    }
    return pos === u8.byteLength;
  }

  /**
   * Walk the finished file's top-level boxes end to end, the way a player will.
   *
   * MIGAKU: this is the health check that decides whether the capture is worth
   * handing over. A player follows each box header to find the next one, so one
   * bad size makes everything after it unreachable — and it looks like a file
   * that simply stops partway, with no error. Cheap to verify, so verify.
   */
  function validateOutput(u8) {
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const total = u8.byteLength;
    let pos = 0;
    let boxes = 0;
    let moofs = 0;
    let mdats = 0;

    while (pos + 8 <= total) {
      const size = view.getUint32(pos);
      const type = String.fromCharCode(
        u8[pos + 4],
        u8[pos + 5],
        u8[pos + 6],
        u8[pos + 7],
      );
      if (size < 8 || pos + size > total) {
        return {
          ok: false,
          boxes,
          moofs,
          mdats,
          breakOffset: pos,
          declaredSizeAtBreak: size,
          reachableBytes: pos,
          unreachableBytes: total - pos,
        };
      }
      if (type === 'moof') moofs++;
      else if (type === 'mdat') mdats++;
      boxes++;
      pos += size;
    }

    return {
      ok: pos === total,
      boxes,
      moofs,
      mdats,
      breakOffset: pos === total ? undefined : pos,
      reachableBytes: pos,
      unreachableBytes: total - pos,
    };
  }

  /**
   * Read the track timescale and declared duration out of a single moov box.
   * Returns zeros when the boxes it needs are not present.
   */
  function readMoovTiming(u8) {
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const len = u8.byteLength;
    const moov = findBox(u8, view, 0, len, 'moov');
    if (!moov) return { timescale: 0, durationSec: 0 };
    const trak = findBox(u8, view, moov.data, moov.offset + moov.size, 'trak');
    if (!trak) return { timescale: 0, durationSec: 0 };
    const mdia = findBox(u8, view, trak.data, trak.offset + trak.size, 'mdia');
    if (!mdia) return { timescale: 0, durationSec: 0 };
    const mdhd = findBox(u8, view, mdia.data, mdia.offset + mdia.size, 'mdhd');
    if (!mdhd) return { timescale: 0, durationSec: 0 };

    const ver = u8[mdhd.data];
    const timescale =
      ver === 0
        ? view.getUint32(mdhd.data + 12)
        : view.getUint32(mdhd.data + 20);
    // The high word of a v1 duration is ignored: a track long enough to need it
    // is not something this feature will ever capture.
    const duration =
      ver === 0
        ? view.getUint32(mdhd.data + 16)
        : view.getUint32(mdhd.data + 28);
    return {
      timescale,
      durationSec: timescale > 0 ? duration / timescale : 0,
    };
  }

  /**
   * How closely a stream's declared track duration has to match the video's to be
   * considered the video's own audio. Generous on purpose: an ad is seconds where
   * the video is minutes, so the two are never close.
   */
  function isDurationMatch(declaredSec, expectedSec) {
    if (!declaredSec || !expectedSec) return false;
    const tolerance = Math.max(5, expectedSec * 0.02);
    return Math.abs(declaredSec - expectedSec) <= tolerance;
  }

  /**
   * Pick the one init segment that describes the real audio track.
   *
   * MIGAKU: an fMP4 has exactly one `ftyp` and one `moov`, but the stream is
   * re-initialised several times per window — every ad brings its own init
   * segment, and so does the return to the video afterwards — and all of them
   * were being written to the head of the output.
   *
   * Note that YouTube usually delivers `ftyp` and `moov` in a *single* append, so
   * a chunk cannot be classified by its first box alone. Doing that is what made
   * this fall through to "keep everything" and report a declared duration of
   * zero. Each chunk is searched for a `moov` instead, and the one whose track
   * duration matches the video is chosen.
   */
  function chooseInitSegments(initBufs, expectedDurationSec) {
    let pendingFtyp;
    let best;

    for (const buf of initBufs) {
      const u8 = toU8(buf);
      const { durationSec } = readMoovTiming(u8);

      if (!durationSec) {
        // No readable moov: a bare ftyp, kept in case the chosen moov needs one.
        if (boxType(u8) === 'ftyp') pendingFtyp = u8;
        continue;
      }

      const hasFtyp = boxType(u8) === 'ftyp';
      const candidate = { chunk: u8, hasFtyp, declaredSec: durationSec };

      // Prefer an exact match with the video's duration; fall back to the longest
      // track, since an ad is always the shorter of the two.
      const isMatch = isDurationMatch(durationSec, expectedDurationSec);
      const bestIsMatch =
        best && isDurationMatch(best.declaredSec, expectedDurationSec);
      if (!best || (isMatch && !bestIsMatch)) best = candidate;
      else if (isMatch === bestIsMatch && durationSec > best.declaredSec) {
        best = candidate;
      }
    }

    if (!best) {
      W('No init segment carried a readable moov; keeping what was found.');
      return { chunks: initBufs.map(toU8), declaredSec: 0 };
    }

    return {
      chunks:
        best.hasFtyp || !pendingFtyp
          ? [best.chunk]
          : [pendingFtyp, best.chunk],
      declaredSec: best.declaredSec,
    };
  }

  function getTimescaleFromInit(initBufs) {
    let totalLen = 0;
    for (const b of initBufs) totalLen += b.byteLength;
    const combined = new Uint8Array(totalLen);
    let off = 0;
    for (const b of initBufs) {
      combined.set(b, off);
      off += b.byteLength;
    }
    const view = new DataView(combined.buffer);
    const moov = findBox(combined, view, 0, totalLen, 'moov');
    if (!moov) {
      W('No moov in init, default timescale 44100');
      return 44100;
    }
    const trak = findBox(
      combined,
      view,
      moov.data,
      moov.offset + moov.size,
      'trak',
    );
    if (!trak) return 44100;
    const mdia = findBox(
      combined,
      view,
      trak.data,
      trak.offset + trak.size,
      'mdia',
    );
    if (!mdia) return 44100;
    const mdhd = findBox(
      combined,
      view,
      mdia.data,
      mdia.offset + mdia.size,
      'mdhd',
    );
    if (!mdhd) return 44100;
    const ver = combined[mdhd.data];
    return ver === 0
      ? view.getUint32(mdhd.data + 12)
      : view.getUint32(mdhd.data + 20);
  }

  function getDecodeTime(u8) {
    const ab = toAB(u8);
    const view = new DataView(ab);
    const u = new Uint8Array(ab);
    const len = ab.byteLength;
    const moof = findBox(u, view, 0, len, 'moof');
    if (!moof) return null;
    const traf = findBox(u, view, moof.data, moof.offset + moof.size, 'traf');
    if (!traf) return null;
    const tfdt = findBox(u, view, traf.data, traf.offset + traf.size, 'tfdt');
    if (!tfdt) return null;
    const ver = u[tfdt.data];
    if (ver === 0) return view.getUint32(tfdt.data + 4);
    const hi = view.getUint32(tfdt.data + 4);
    const lo = view.getUint32(tfdt.data + 8);
    return hi * 0x100000000 + lo;
  }

  function patchMoovDuration(buf, durationSec) {
    const view = new DataView(buf);
    const u8 = new Uint8Array(buf);
    const len = buf.byteLength;
    const moov = findBox(u8, view, 0, len, 'moov');
    if (!moov) return;
    const moovEnd = moov.offset + moov.size;
    const mvhd = findBox(u8, view, moov.data, moovEnd, 'mvhd');
    let movieTS = 0;
    if (mvhd) {
      const v = u8[mvhd.data];
      if (v === 0) {
        movieTS = view.getUint32(mvhd.data + 12);
        view.setUint32(mvhd.data + 16, Math.round(durationSec * movieTS));
      } else {
        movieTS = view.getUint32(mvhd.data + 20);
        const d = Math.round(durationSec * movieTS);
        view.setUint32(mvhd.data + 24, Math.floor(d / 0x100000000));
        view.setUint32(mvhd.data + 28, d >>> 0);
      }
    }
    const trak = findBox(u8, view, moov.data, moovEnd, 'trak');
    if (!trak) return;
    const trakEnd = trak.offset + trak.size;
    if (movieTS > 0) {
      const tkhd = findBox(u8, view, trak.data, trakEnd, 'tkhd');
      if (tkhd) {
        const v = u8[tkhd.data];
        const d = Math.round(durationSec * movieTS);
        if (v === 0) view.setUint32(tkhd.data + 20, d);
        else {
          view.setUint32(tkhd.data + 28, Math.floor(d / 0x100000000));
          view.setUint32(tkhd.data + 32, d >>> 0);
        }
      }
    }
    const mdia = findBox(u8, view, trak.data, trakEnd, 'mdia');
    if (mdia) {
      const mdhd = findBox(
        u8,
        view,
        mdia.data,
        mdia.offset + mdia.size,
        'mdhd',
      );
      if (mdhd) {
        const v = u8[mdhd.data];
        let mediaTS;
        if (v === 0) {
          mediaTS = view.getUint32(mdhd.data + 12);
          view.setUint32(mdhd.data + 16, Math.round(durationSec * mediaTS));
        } else {
          mediaTS = view.getUint32(mdhd.data + 20);
          const d = Math.round(durationSec * mediaTS);
          view.setUint32(mdhd.data + 24, Math.floor(d / 0x100000000));
          view.setUint32(mdhd.data + 28, d >>> 0);
        }
      }
    }
  }

  // ── Main stitching ────────────────────────────────────────
  try {
    updateStatus('Stitching audio from workers…', 95);

    // ── Step 1: Get init segments from the ORIGINAL TAB ──
    // The original tab has hijack.js running, so window.YT_AUDIO_CHUNKS
    // contains all audio data that flowed through this tab's MSE.
    L('Step 1: Getting init segments from original tab YT_AUDIO_CHUNKS...');
    const origChunks = window.YT_AUDIO_CHUNKS || [];
    const initChunks = [];

    for (let i = 0; i < origChunks.length; i++) {
      try {
        const u8 = toU8(origChunks[i]);
        if (isInitSegment(u8)) {
          initChunks.push(u8);
          L(
            `  Found init chunk [${i}]: box="${boxType(u8)}", ${u8.byteLength} bytes, hex=${hexDump(u8, 12)}`,
          );
        }
      } catch (e) {
        W(`  Chunk [${i}] toU8 failed:`, e);
      }
    }

    L(
      `  Init segments from original tab: ${initChunks.length} (scanned ${origChunks.length} chunks)`,
    );

    // Fallback: check the persistent YT_AUDIO_INIT_SEGMENTS array
    // (hijack.js saves ftyp/moov here and never clears them on navigation)
    if (initChunks.length === 0) {
      const savedInit = window.YT_AUDIO_INIT_SEGMENTS || [];
      L(
        `  Checking YT_AUDIO_INIT_SEGMENTS (persistent): ${savedInit.length} entries`,
      );
      for (const buf of savedInit) {
        try {
          const u8 = toU8(buf);
          if (isInitSegment(u8)) {
            initChunks.push(u8);
            L(
              `  Found saved init: box="${boxType(u8)}", ${u8.byteLength} bytes, hex=${hexDump(u8, 12)}`,
            );
          }
        } catch (e) {
          W('  Saved init toU8 failed:', e);
        }
      }
      L(`  After checking saved init: ${initChunks.length} init segments`);
    }

    // If no init from original tab, try from IDB worker data
    if (initChunks.length === 0) {
      W('  No init from original tab! Trying IDB worker data...');
      const dbForInit = await openDB();
      for (let i = 0; i < numWorkers; i++) {
        try {
          const { chunks: wChunks } = readWorkerEntry(
            await idbGet(dbForInit, `worker-${i}`),
          );
          if (!wChunks.length) continue;
          for (const raw of wChunks) {
            const u8 = toU8(raw);
            if (isInitSegment(u8)) {
              initChunks.push(u8);
              L(
                `  Found init in worker-${i}: box="${boxType(u8)}", ${u8.byteLength} bytes`,
              );
            }
          }
          if (initChunks.length > 0) break;
        } catch (e) {
          W(`  Worker ${i} IDB read failed:`, e);
        }
      }
    }

    if (initChunks.length === 0) {
      E('ABORT: No init segments found anywhere!');
      E(
        'Original tab had',
        origChunks.length,
        'chunks. First 5 types:',
        origChunks.slice(0, 5).map((c) => {
          try {
            return boxType(toU8(c));
          } catch {
            return '?';
          }
        }),
      );
      updateStatus('Error: No audio init segments found!', -1);
      reportAbort('no-init-segments', {
        originTabChunks: origChunks.length,
        workerCount: numWorkers,
      });
      return;
    }

    // ── Step 2: Reduce to a single init segment, then get the timescale ──
    //
    // MIGAKU: an fMP4 has exactly one `ftyp` and one `moov`. The stream is
    // re-initialised more than once per window — an ad brings its own init
    // segment, and so does a format switch — and every one of them was being
    // written to the head of the output. A real capture came out with four,
    // declaring two different track durations, which leaves the file described by
    // whichever stream happened to initialise first, possibly an ad's.
    //
    // The pair whose `moov` declares the longest track is the real audio: an ad
    // is seconds long where the video is minutes.
    const chosenInit = chooseInitSegments(initChunks, totalDuration);
    if (initChunks.length > chosenInit.chunks.length) {
      L(
        `Step 2: ${initChunks.length} init box(es) found, keeping the pair declaring ` +
          `${chosenInit.declaredSec.toFixed(1)}s and discarding ${
            initChunks.length - chosenInit.chunks.length
          }`,
      );
    }
    const initOutput = chosenInit.chunks;

    const timescale = getTimescaleFromInit(initOutput);
    L(`Step 2: Timescale = ${timescale}`);

    // ── Step 3: Read worker fragments from IDB ──
    L('Step 3: Reading worker fragments from IndexedDB...');
    const db = await openDB();
    const rangeDuration = totalDuration / numWorkers;
    const allFragments = [];
    const workerStats = [];
    const workersWithNoData = [];

    for (let i = 0; i < numWorkers; i++) {
      const wStart = Math.floor(i * rangeDuration);
      const wEnd =
        i === numWorkers - 1
          ? Math.ceil(totalDuration)
          : Math.floor((i + 1) * rangeDuration);
      const rangeMinDT = Math.max(0, wStart - 10) * timescale;
      const rangeMaxDT = (wEnd + 5) * timescale;

      let entry;
      try {
        entry = await idbGet(db, `worker-${i}`);
      } catch (e) {
        E(`  Worker ${i}: IDB read failed:`, e);
        continue;
      }

      const { chunks: rawChunks, initIds } = readWorkerEntry(entry);

      if (!rawChunks.length) {
        W(`  Worker ${i}: no data in IDB (key=worker-${i})`);
        workersWithNoData.push(i);
        continue;
      }

      // Reassemble split appendBuffer chunks into complete segments.
      // YouTube's SABR may split a single moof+mdat across many calls.
      const reassembled = reassembleChunks(rawChunks, initIds);

      // MIGAKU: an ad's audio arrives as its own stream, with its own init
      // segment. Nothing is blocked during capture any more — blocking is what
      // used to lose real audio — so ad fragments are separated here instead, by
      // the stream they belong to. The video's stream is the one carrying most of
      // the bytes; an ad is seconds against a whole worker range.
      const adStreamIds = findAdStreamIds(reassembled, i, totalDuration);

      let added = 0,
        initSkip = 0,
        outRange = 0,
        noTS = 0,
        malformed = 0,
        adStream = 0,
        errs = 0;

      // Log first few reassembled segments for debugging
      for (let j = 0; j < Math.min(3, reassembled.length); j++) {
        try {
          const { data: u8, initId } = reassembled[j];
          L(
            `  Worker ${i} seg[${j}]: ${u8.byteLength} bytes, box="${boxType(u8)}", stream=${initId}, hex=${hexDump(u8, 12)}`,
          );
        } catch (e) {
          L(`  Worker ${i} seg[${j}]: can't read`);
        }
      }

      for (const segment of reassembled) {
        try {
          const u8 = segment.data;
          if (isInitSegment(u8)) {
            initSkip++;
            continue;
          }
          // MIGAKU: belongs to an ad's stream, not the video's.
          if (adStreamIds.has(segment.initId)) {
            adStream++;
            continue;
          }

          const dt = getDecodeTime(u8);
          if (dt === null) {
            noTS++;
            continue;
          }
          if (dt < rangeMinDT || dt > rangeMaxDT) {
            outRange++;
            continue;
          }
          // MIGAKU: refuse a fragment whose own box arithmetic does not close.
          // Including it would desynchronise every box header after it.
          if (!isWellFormedSegment(u8)) {
            malformed++;
            continue;
          }

          allFragments.push({ decodeTime: dt, data: u8 });
          added++;
        } catch (e) {
          errs++;
        }
      }

      L(
        `  Worker ${i} (${wStart}s–${wEnd}s): ${rawChunks.length} raw → ${reassembled.length} segments → ${added} kept, ${initSkip} init, ${adStream} ad-stream, ${outRange} out-of-range, ${noTS} no-ts, ${malformed} malformed, ${errs} errors`,
      );
      if (malformed > 0) {
        W(
          `  Worker ${i}: dropped ${malformed} malformed fragment(s) — audio was captured with bytes missing mid-fragment.`,
        );
      }

      // MIGAKU: kept for the structured report at the end, which is what a bulk
      // run over many videos can actually be judged on.
      workerStats.push({
        worker: i,
        rangeStartSec: wStart,
        rangeEndSec: wEnd,
        rawChunks: rawChunks.length,
        segments: reassembled.length,
        kept: added,
        initSkipped: initSkip,
        adStreamDropped: adStream,
        outOfRange: outRange,
        noTimestamp: noTS,
        malformed,
        errors: errs,
      });
    }

    if (allFragments.length === 0) {
      E('ABORT: No media fragments after range filtering!');
      updateStatus('Error: No audio fragments collected!', -1);
      // The per-worker accounting is the whole diagnosis here: it says whether
      // nothing was captured, or plenty was captured and then filtered away.
      reportAbort('no-fragments-after-filtering', {
        workers: workerStats,
        workersWithNoData,
        timescale,
        declaredVideoDurationSec: totalDuration,
      });
      return;
    }
    L(`  Total fragments: ${allFragments.length}`);

    // ── Step 4: Sort by decode timestamp ──
    L('Step 4: Sorting...');
    allFragments.sort((a, b) => a.decodeTime - b.decodeTime);

    // ── Step 5: Deduplicate ──
    L('Step 5: Deduplicating...');
    const deduped = [];
    let lastDT = -1;
    for (const frag of allFragments) {
      if (frag.decodeTime === lastDT) continue;
      deduped.push(frag);
      lastDT = frag.decodeTime;
    }
    L(`  ${deduped.length} unique (from ${allFragments.length})`);

    const firstSec = deduped[0].decodeTime / timescale;
    const lastSec = deduped[deduped.length - 1].decodeTime / timescale;
    L(`  Range: ${firstSec.toFixed(1)}s – ${lastSec.toFixed(1)}s`);

    // ── Step 6: Detect gaps ──
    L('Step 6: Detecting gaps...');
    let typFragDur = 0;
    if (deduped.length >= 2)
      typFragDur = deduped[1].decodeTime - deduped[0].decodeTime;
    const gapThreshold = typFragDur > 0 ? typFragDur * 3 : timescale * 5;
    // MIGAKU: kept rather than only counted, so a bulk run can see where the
    // audio is missing and how much of it, not just that something was missing.
    const gaps = [];
    for (let i = 1; i < deduped.length; i++) {
      const diff = deduped[i].decodeTime - deduped[i - 1].decodeTime;
      if (diff > gapThreshold) {
        const startSec = deduped[i - 1].decodeTime / timescale;
        const endSec = deduped[i].decodeTime / timescale;
        W(`  ⚠ GAP: ${startSec.toFixed(1)}s – ${endSec.toFixed(1)}s`);
        gaps.push({
          startSec: Number(startSec.toFixed(2)),
          endSec: Number(endSec.toFixed(2)),
        });
      }
    }
    const gapCount = gaps.length;
    const gapSecTotal = gaps.reduce(
      (sum, gap) => sum + (gap.endSec - gap.startSec),
      0,
    );
    L(
      gapCount > 0
        ? `  ${gapCount} gap(s), ${gapSecTotal.toFixed(1)}s missing`
        : '  No gaps ✓',
    );

    // Actual duration from fragments (not from declared totalDuration)
    const estFragSec = typFragDur > 0 ? typFragDur / timescale : 1.0;
    const actualDuration = lastSec + estFragSec;
    L(
      `  Actual duration: ${actualDuration.toFixed(1)}s (declared: ${totalDuration.toFixed(1)}s)`,
    );

    // ── Step 7: Build output ──
    L('Step 7: Building output...');
    let totalSize = 0;
    for (const c of initOutput) totalSize += c.byteLength;
    for (const f of deduped) totalSize += f.data.byteLength;
    L(`  Output size: ${(totalSize / 1048576).toFixed(2)} MB`);

    updateStatus('Building output file…', 97);
    const output = new Uint8Array(totalSize);
    let pos = 0;

    for (const c of initOutput) {
      output.set(c, pos);
      pos += c.byteLength;
    }

    let seqNum = 1;
    let patchedOK = 0;
    for (const frag of deduped) {
      const fragStart = pos;
      output.set(frag.data, pos);

      const fragSlice = output.subarray(
        fragStart,
        fragStart + frag.data.byteLength,
      );
      const fragView = new DataView(
        output.buffer,
        fragStart,
        frag.data.byteLength,
      );
      const moof = findBox(
        fragSlice,
        fragView,
        0,
        frag.data.byteLength,
        'moof',
      );
      if (moof) {
        const mfhd = findBox(
          fragSlice,
          fragView,
          moof.data,
          moof.offset + moof.size,
          'mfhd',
        );
        if (mfhd) {
          fragView.setUint32(mfhd.data + 4, seqNum);
          patchedOK++;
        }
      }
      seqNum++;
      pos += frag.data.byteLength;
    }
    L(
      `  Patched ${patchedOK}/${deduped.length} mfhd seq numbers (1–${seqNum - 1})`,
    );

    // ── Step 8: Patch moov duration ──
    L('Step 8: Patching moov duration...');
    try {
      patchMoovDuration(output.buffer, actualDuration);
      L(`  Duration set to ${actualDuration.toFixed(1)}s`);
    } catch (e) {
      W('  Duration patch failed:', e);
    }

    // ── Step 8.5: Health check, then report ──
    //
    // MIGAKU: nothing is offered for saving until the finished bytes have been
    // walked the way a player walks them. A capture that stops partway through
    // gives no error when played — it just ends — so the only way to know is to
    // check here.
    L('Step 8.5: Checking file health...');
    const health = validateOutput(output);
    const isFragmentCountIntact = health.moofs === deduped.length;
    const isHealthy = health.ok && isFragmentCountIntact;

    if (health.ok) {
      L(
        `  Box chain walks end to end: ${health.boxes} boxes, ${health.moofs} fragments ✓`,
      );
    } else {
      E(
        `  Box chain BREAKS at byte ${health.breakOffset} of ${output.byteLength}` +
          ` (declared size ${health.declaredSizeAtBreak} there); ` +
          `${health.moofs} of ${deduped.length} fragments reachable, ` +
          `${(health.unreachableBytes / 1048576).toFixed(2)} MB unreachable`,
      );
    }
    if (health.ok && !isFragmentCountIntact) {
      E(
        `  Box chain walks but only ${health.moofs} of ${deduped.length} fragments are reachable`,
      );
    }

    const elapsedSec = window.__PARALLEL_START_TIME
      ? (Date.now() - window.__PARALLEL_START_TIME) / 1000
      : undefined;

    // One structured record per capture, on a stable prefix, so a run over many
    // videos can be judged without reading any prose.
    const report = {
      ok: isHealthy,
      videoUrl: location.href,
      videoTitleLength: document.title.length,
      declaredVideoDurationSec: Number(totalDuration.toFixed(1)),
      capturedDurationSec: Number(actualDuration.toFixed(1)),
      coverageRatio: totalDuration
        ? Number((actualDuration / totalDuration).toFixed(3))
        : undefined,
      firstFragmentSec: Number(firstSec.toFixed(1)),
      lastFragmentSec: Number(lastSec.toFixed(1)),
      timescale,
      workerCount: numWorkers,
      workersWithNoData,
      initBoxesFound: initChunks.length,
      initBoxesUsed: initOutput.length,
      initDeclaredSec: Number(chosenInit.declaredSec.toFixed(1)),
      fragmentsKept: allFragments.length,
      fragmentsAfterDedup: deduped.length,
      duplicatesDropped: allFragments.length - deduped.length,
      malformedDropped: workerStats.reduce((sum, w) => sum + w.malformed, 0),
      gapCount,
      gapSecTotal: Number(gapSecTotal.toFixed(1)),
      gaps,
      outputBytes: output.byteLength,
      impliedKbps: actualDuration
        ? Math.round((output.byteLength * 8) / actualDuration / 1000)
        : undefined,
      health,
      elapsedSec: elapsedSec === undefined ? undefined : Number(elapsedSec.toFixed(1)),
      workers: workerStats,
    };

    // Prefixed and single-line on purpose: greppable out of a log, and parseable.
    MGK_DEBUG && console.log('[Migaku][audio-capture-report]', JSON.stringify(report));
    MGK_DEBUG && console.log('[Migaku] Audio capture report', report);
    window.postMessage({ type: 'YT_AUDIO_CAPTURE_REPORT', report }, '*');

    // MIGAKU: never hand a broken file on as if it were audio — the person asked
    // for subtitles, and subtitles made from a truncated capture look plausible
    // while being wrong.
    if (!isHealthy) {
      E('ABORT: not offering a broken file for saving.');
      updateStatus(
        `Error: capture produced an unplayable file (${health.moofs}/${deduped.length} fragments reachable)`,
        -1,
      );
      return;
    }

    // ── Step 9: Download ──
    L('Step 9: Downloading...');
    updateStatus('Downloading…', 99);

    let ext = 'mp4';
    if (
      output[0] === 0x1a &&
      output[1] === 0x45 &&
      output[2] === 0xdf &&
      output[3] === 0xa3
    )
      ext = 'webm';

    const title =
      document.title
        .replace(/ - YouTube$/, '')
        .replace(/_哔哩哔哩_bilibili$/, '')
        .replace(/-.*bilibili$/, '')
        .replace(/ - Watch on Crunchyroll$/, '')
        .replace(/ - Crunchyroll$/, '')
        .replace(/ Crunchyroll$/, '')
        .replace(/ - iQIYI \| iQ\.com$/, '')
        .replace(/ \| iQIYI$/, '')
        .replace(/ - 爱奇艺$/, '')
        .replace(/ - iQ\.com$/, '')
        .trim()
        .replace(/[\\/:*?"<>|]/g, '_') || 'audio';
    const filename = `${title}.${ext}`;
    const mimeType = mime.split(';')[0];

    L(`  File: ${filename}`);
    L(`  MIME: ${mimeType}`);
    L(`  Size: ${(output.byteLength / 1048576).toFixed(2)} MB`);

    // MIGAKU: hand the bytes to the extension instead of downloading them.
    //
    // This is what subtitle generation uses: the audio has to reach the isolated
    // world so it can be cached and transcribed like an API download, and the
    // user never sees a save dialog. Transferred as an ArrayBuffer rather than a
    // Blob — structured clone carries both, but a transferred buffer moves
    // without copying tens of megabytes, and the receiving side rebuilds the Blob
    // from it. The stitcher is finished with `output` by this point, so detaching
    // it costs nothing.
    if (window.__MGK_DELIVER_BLOB) {
      const bytes =
        output.byteOffset === 0 && output.byteLength === output.buffer.byteLength
          ? output.buffer
          : output.slice().buffer;

      await clearChunkStore();

      window.postMessage(
        {
          type: 'YT_AUDIO_CAPTURE_BLOB',
          bytes,
          mimeType,
          filename,
          report,
        },
        '*',
        [bytes],
      );
      updateStatus('Audio ready.', 100);
      L('Stitch COMPLETE — delivered to the extension');
      return;
    }

    const blob = new Blob([output], { type: mimeType });

    // Create blob and download via a.click()
    const blobUrl = URL.createObjectURL(blob);
    L(`  Blob URL: ${blobUrl}`);

    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);

    const startTime = window.__PARALLEL_START_TIME || 0;
    const elapsed = startTime
      ? ((Date.now() - startTime) / 1000).toFixed(1)
      : 'N/A';
    L(`  ⏱ Total time from button click to download: ${elapsed}s`);
    L('  Triggering a.click()...');
    a.click();

    // Small delay then clean up the anchor (but keep blob alive for download)
    setTimeout(() => {
      try {
        document.body.removeChild(a);
      } catch (e) {}
    }, 1000);

    // Revoke blob after 60 seconds (long enough for the save dialog)
    setTimeout(() => {
      URL.revokeObjectURL(blobUrl);
      L('  Blob URL revoked');
    }, 60000);

    L('  a.click() done!');

    // ── Step 10: Clean up IDB ──
    L('Step 10: Cleaning up IDB...');
    await clearChunkStore();

    updateStatus('Download complete!', 100);
    L('========================================');
    L('Stitch COMPLETE');
    L('========================================');
  } catch (err) {
    E('!! FATAL ERROR !!');
    E('Message:', err.message);
    E('Stack:', err.stack);
    updateStatus(`Error: ${err.message}`, -1);
    reportAbort('threw', { error: `${err && err.message}` });
  }
})();
