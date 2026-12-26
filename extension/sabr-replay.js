// YouTube audio — SABR replay tier, page (MAIN) world half.
//
// A port of the Migaku extension's SABR_REPLAY tier, from its page-world
// injectable (WORKING_ADDON/1.31.0.14_0/assets/jFNkW8z65JGnFf4B1nUyDtUkUFW.umd.cjs,
// lines 40477-41684 once prettified, wired up at 41727-41771 and 47210-47217).
// The algorithm, constants and order of operations are Migaku's and are kept
// that way on purpose: this path is proven to work. Only identifiers were
// de-minified, and the page<->content-script event names were renamed so they
// cannot collide with a Migaku install in the same browser.
//
// How it works: mgk-sabr-early.js (registered by audio-capture-background.js at
// document_start) records the YouTube player's own `videoplayback` POSTs. This
// script adopts those as templates and, when asked, replays one with the
// player position rewritten and the track types set to audio only, walking the
// whole video request by request and assembling the returned UMP media
// segments into one audio file. No player JS is evaluated.
//
// The content-script half (validation and retries) is in source-audio.js.
(() => {
  if (window.__kazuraSabrReplay) return;
  window.__kazuraSabrReplay = true;
  if (!location.hostname.includes("youtube.com")) return;

  // Migaku skips its injectable in the 16x capture windows.
  const hasUrlMarker = (marker) => {
    if (new URLSearchParams(location.search).has(marker) || new URLSearchParams(location.hash.slice(1)).has(marker)) return true;
    try {
      const [navigation] = performance.getEntriesByType("navigation");
      const name = navigation?.name;
      return name ? new URL(name).searchParams.has(marker) : false;
    } catch {
      return false;
    }
  };
  if (hasUrlMarker("audiodl")) return;

  // Migaku's logger `m`, gated by localStorage and silent by default.
  const log = (...args) => {
    try {
      if (localStorage.getItem("MIGAKU_AUDIO_CAPTURE_DEBUG")) console.log(...args);
    } catch {}
  };

  // ── constants ──────────────────────────────────────────────────────────────
  const AUDIO_ITAGS_PREFERENCE = [140, 141, 251, 250, 249, 139];
  const FIRST_WEBM_ITAG = 200;
  const F_CLIENT_ABR_STATE = 1;
  const F_SELECTED_FORMAT_IDS = 3;
  const F_PLAYER_TIME_MS_OUTER = 4;
  const F_CAS_PLAYER_TIME_MS = 28;
  const F_CAS_ENABLED_TRACK_TYPES = 40;
  const V_AUDIO_ONLY = 1;
  const F_CAS_AUDIO_TRACK_ID = 69;
  const F_MH_HEADER_ID = 1;
  const F_MH_VIDEO_ID = 2;
  const F_MH_ITAG = 3;
  const F_MH_LMT = 4;
  const F_MH_IS_INIT_SEG = 8;
  const F_MH_START_MS = 11;
  const F_MH_DURATION_MS = 12;
  const F_MH_CONTENT_LENGTH = 14;
  const UMP_MEDIA_HEADER = 20;
  const UMP_MEDIA = 21;
  const UMP_MEDIA_END = 22;
  const UMP_SABR_REDIRECT = 43;
  const UMP_NEXT_REQUEST_POLICY = 35;
  const UMP_SNACKBAR_MESSAGE = 67;
  const UMP_SABR_CONTEXT_UPDATE = 57;
  const UMP_SABR_ERROR = 44;
  const UMP_RELOAD_PLAYER_RESPONSE = 46;
  const UMP_STREAM_PROTECTION_STATUS = 58;
  const MAX_REDIRECTS = 3;
  const CONTEXT_SCOPE_NAMES = { 0: "unknown", 1: "playback", 2: "request", 3: "watch-endpoint", 4: "content-ads" };
  const F_SNACKBAR_ID = 1;
  const F_CTX_TYPE = 1;
  const F_CTX_SCOPE = 2;
  const REQUEST_ATTEMPTS = 3;
  const REQUEST_TIMEOUT_MS = 3e4;
  const REQUEST_RETRY_DELAY_MS = 300;
  const MAX_TEMPLATES_PER_VIDEO = 6;
  const WALK_STALL_MS = 45e3;
  const WALK_CEILING_MIN_MS = 12e4;
  const WALK_CEILING_MAX_MS = 9e5;
  const MAX_SEGMENT_GAP_MS = 3e3;
  const F_NRP_BACKOFF_MS = 4;
  const MAX_BACKOFF_MS = 5e3;
  const SINK_FLUSH_BYTES = 1024 * 1024;
  const WAIT_FOR_REQUEST_MS = 5e3;
  const PLAY_WAIT_FOR_REQUEST_MS = 8e3;
  const AD_CLEAR_TIMEOUT_MS = 45e3;
  const AD_BRIEF_WAIT_MS = 5e3;
  const AD_CLEARED_SETTLE_MS = 1200;
  const WAIT_POLL_MS = 200;
  const LRU_MAX_VIDEOS = 8;
  const TEMPLATE_TTL_NO_EXPIRE_MS = 1800 * 1e3;
  const TEMPLATE_EXPIRY_MARGIN_MS = 300 * 1e3;
  const TEMPLATE_MAX_AGE_MS = 360 * 60 * 1e3;
  const MEDIA_VIDEO_ID_FRESH_MS = 4e3;
  const PLAYER_SELECTOR = "#movie_player, .html5-video-player";
  const SKIP_AD_SELECTOR = [
    ".ytp-skip-ad-button",
    ".ytp-ad-skip-button",
    ".ytp-ad-skip-button-modern",
    ".videoAdUiSkipButton",
  ].join(", ");
  const AD_POLL_MS = 250;

  // ── protobuf helpers ───────────────────────────────────────────────────────
  const readVarint = (bytes, offset) => {
    let value = 0;
    let shift = 0;
    let pos = offset;
    for (;;) {
      const b = bytes[pos];
      value += (b & 127) * Math.pow(2, shift);
      pos++;
      if ((b & 128) === 0) break;
      shift += 7;
    }
    return [value, pos - offset];
  };
  const varintLength = (bytes, offset) => {
    let pos = offset;
    while (bytes[pos] & 128) pos++;
    return pos - offset + 1;
  };
  const encodeVarint = (value) => {
    const out = [];
    let v = value;
    while (v >= 128) {
      out.push((v % 128) + 128);
      v = Math.floor(v / 128);
    }
    out.push(v);
    return new Uint8Array(out);
  };
  const concatBytes = (parts) => {
    const total = parts.reduce((sum, p) => sum + p.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.length;
    }
    return out;
  };
  const parseProtoFields = (bytes) => {
    const fields = [];
    let pos = 0;
    while (pos < bytes.length) {
      const fieldStart = pos;
      const [tag, tagLen] = readVarint(bytes, pos);
      pos += tagLen;
      const tagEnd = pos;
      const fieldNum = Math.floor(tag / 8);
      const wireType = tag % 8;
      let valueStart;
      let valueEnd;
      if (wireType === 0) {
        valueStart = pos;
        pos += varintLength(bytes, pos);
        valueEnd = pos;
      } else if (wireType === 1) {
        valueStart = pos;
        pos += 8;
        valueEnd = pos;
      } else if (wireType === 2) {
        const [len, lenLen] = readVarint(bytes, pos);
        pos += lenLen;
        valueStart = pos;
        pos += len;
        valueEnd = pos;
      } else if (wireType === 5) {
        valueStart = pos;
        pos += 4;
        valueEnd = pos;
      } else throw new Error(`Unsupported wire type ${wireType} on field ${fieldNum}`);
      fields.push({ fieldNum, wireType, fieldStart, tagEnd, valueStart, valueEnd });
    }
    return fields;
  };
  const getNestedField = (bytes, path) => {
    const [head, ...rest] = path;
    const field = parseProtoFields(bytes).find((f) => f.fieldNum === head);
    if (!field) return;
    const sub = bytes.subarray(field.valueStart, field.valueEnd);
    return rest.length ? getNestedField(sub, rest) : sub;
  };
  const getVarintField = (bytes, num) => {
    const field = parseProtoFields(bytes).find((f) => f.fieldNum === num);
    if (field) return readVarint(bytes, field.valueStart)[0];
  };
  const getStringField = (bytes, num) => {
    const field = parseProtoFields(bytes).find((f) => f.fieldNum === num);
    if (!(!field || field.wireType !== 2)) {
      return new TextDecoder().decode(bytes.subarray(field.valueStart, field.valueEnd));
    }
  };
  const replaceNestedField = (bytes, path, newValue) => {
    const [head, ...rest] = path;
    const field = parseProtoFields(bytes).find((f) => f.fieldNum === head);
    if (!field) throw new Error(`Field ${head} not found while patching`);
    const value = rest.length ? replaceNestedField(bytes.subarray(field.valueStart, field.valueEnd), rest, newValue) : newValue;
    const tag = bytes.subarray(field.fieldStart, field.tagEnd);
    const len = field.wireType === 2 ? encodeVarint(value.length) : new Uint8Array(0);
    return concatBytes([bytes.subarray(0, field.fieldStart), tag, len, value, bytes.subarray(field.valueEnd)]);
  };
  const tryReplaceNestedField = (bytes, path, newValue) => {
    try {
      return replaceNestedField(bytes, path, newValue);
    } catch {
      return bytes;
    }
  };
  const removeField = (bytes, num) => {
    const all = parseProtoFields(bytes);
    const kept = all.filter((f) => f.fieldNum !== num);
    return kept.length === all.length ? bytes : concatBytes(kept.map((f) => bytes.subarray(f.fieldStart, f.valueEnd)));
  };
  const setVarintField = (bytes, num, value) => {
    const tag = encodeVarint(num * 8);
    const val = encodeVarint(value);
    const field = parseProtoFields(bytes).find((f) => f.fieldNum === num);
    return concatBytes(field ? [bytes.subarray(0, field.fieldStart), tag, val, bytes.subarray(field.valueEnd)] : [bytes, tag, val]);
  };
  const setStringField = (bytes, num, str) => {
    const encoded = new TextEncoder().encode(str);
    const tag = encodeVarint(num * 8 + 2);
    const len = encodeVarint(encoded.length);
    const field = parseProtoFields(bytes).find((f) => f.fieldNum === num);
    return concatBytes(
      field ? [bytes.subarray(0, field.fieldStart), tag, len, encoded, bytes.subarray(field.valueEnd)] : [bytes, tag, len, encoded],
    );
  };

  // ── UMP ────────────────────────────────────────────────────────────────────
  const readUmpVarint = (bytes, offset) => {
    if (offset >= bytes.length) return [-1, offset];
    const first = bytes[offset];
    const size = first < 128 ? 1 : first < 192 ? 2 : first < 224 ? 3 : first < 240 ? 4 : 5;
    if (offset + size > bytes.length) return [-1, offset];
    let value;
    let pos = offset;
    if (size === 1) value = bytes[pos++];
    else if (size === 2) {
      value = (bytes[pos] & 63) + 64 * bytes[pos + 1];
      pos += 2;
    } else if (size === 3) {
      value = (bytes[pos] & 31) + 32 * (bytes[pos + 1] + 256 * bytes[pos + 2]);
      pos += 3;
    } else if (size === 4) {
      value = (bytes[pos] & 15) + 16 * (bytes[pos + 1] + 256 * (bytes[pos + 2] + 256 * bytes[pos + 3]));
      pos += 4;
    } else {
      value = bytes[pos + 1] + 256 * (bytes[pos + 2] + 256 * (bytes[pos + 3] + 256 * bytes[pos + 4]));
      pos += 5;
    }
    return [value, pos];
  };
  const forEachUmpPart = (bytes, callback) => {
    let pos = 0;
    while (pos < bytes.length) {
      const [type, afterType] = readUmpVarint(bytes, pos);
      if (type < 0) break;
      const [size, afterSize] = readUmpVarint(bytes, afterType);
      if (size < 0 || afterSize + size > bytes.length) break;
      callback({ type, bytes: bytes.subarray(afterSize, afterSize + size) });
      pos = afterSize + size;
    }
  };
  const parseMediaHeader = (bytes) => ({
    headerId: getVarintField(bytes, F_MH_HEADER_ID),
    videoId: getStringField(bytes, F_MH_VIDEO_ID),
    itag: getVarintField(bytes, F_MH_ITAG),
    lmt: getVarintField(bytes, F_MH_LMT),
    isInitSeg: !!getVarintField(bytes, F_MH_IS_INIT_SEG),
    startMs: getVarintField(bytes, F_MH_START_MS) ?? 0,
    durationMs: getVarintField(bytes, F_MH_DURATION_MS) ?? 0,
    contentLength: getVarintField(bytes, F_MH_CONTENT_LENGTH) ?? 0,
  });
  const readHeaderIdPrefix = (bytes) => readVarint(bytes, 0);

  // ── capture state ──────────────────────────────────────────────────────────
  const templatesByVideo = new Map();
  const initSegmentsByVideo = new Map();
  let originalFetch;
  let hookInstalled = false;
  const localStats = { hookInstalledAtMs: 0, firstRequestSeenAtMs: undefined, requestsSeen: 0, requestsSkippedDuringAd: 0 };
  let earlyStats;

  const nowMs = () => Math.round(performance.now());
  const getFetch = () => originalFetch ?? window.fetch.bind(window);
  const getVideoIdFromLocation = () => {
    const v = new URLSearchParams(location.search).get("v");
    if (v) return v;
    const live = location.pathname.match(/\/live\/([^/?#]+)/);
    return live ? live[1] : undefined;
  };
  const isGoogleVideoUrl = (url) => /googlevideo\.com\/(videoplayback|initplayback)/i.test(url);
  const isAdClassShowing = () => !!document.querySelector(PLAYER_SELECTOR)?.classList.contains("ad-showing");
  const getInitialPlayerDurationMs = () => {
    try {
      const details = window.ytInitialPlayerResponse?.videoDetails;
      if (!details?.videoId || details.videoId !== getVideoIdFromLocation()) return;
      const secs = Number(details.lengthSeconds);
      return !Number.isFinite(secs) || secs <= 0 ? undefined : secs * 1e3;
    } catch {}
  };

  let lastMediaVideoId;
  const noteMediaVideoId = (bytes) => {
    let id;
    forEachUmpPart(bytes, ({ type, bytes: part }) => {
      if (id || type !== UMP_MEDIA_HEADER) return;
      const videoId = parseMediaHeader(part).videoId;
      if (videoId) id = videoId;
    });
    if (id) lastMediaVideoId = { id, at: Date.now() };
  };
  const isAdLikely = () => {
    if (isAdClassShowing()) return true;
    const last = lastMediaVideoId;
    if (!last || Date.now() - last.at > MEDIA_VIDEO_ID_FRESH_MS) return false;
    const current = getVideoIdFromLocation();
    return !!current && last.id !== current;
  };

  let downloadInProgress = false;
  const setDownloadInProgress = (value) => {
    downloadInProgress = value;
  };

  const touchLru = (map, key) => {
    const value = map.get(key);
    if (value !== undefined) {
      map.delete(key);
      map.set(key, value);
    }
    while (map.size > LRU_MAX_VIDEOS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };
  const initKey = (itag, lmt) => `${itag}:${lmt ?? "?"}`;
  const storeInitSegment = (videoId, itag, lmt, bytes, mediaVideoId) => {
    let byKey = initSegmentsByVideo.get(videoId);
    if (!byKey) {
      byKey = new Map();
      initSegmentsByVideo.set(videoId, byKey);
    }
    const key = initKey(itag, lmt);
    if (!byKey.has(key)) {
      byKey.set(key, { itag, lmt, bytes, mediaVideoId });
      touchLru(initSegmentsByVideo, videoId);
      log(`[sabr] captured init segment for ${videoId} itag ${itag} lmt ${lmt} (${bytes.length}B)`);
    }
  };
  const findInitSegment = (videoId, itag, lmt) => {
    const byKey = initSegmentsByVideo.get(videoId);
    if (!byKey) return;
    const exact = byKey.get(initKey(itag, lmt));
    if (exact) return { bytes: exact.bytes, match: "exact" };
    const sameItag = [...byKey.values()].filter((s) => s.itag === itag);
    if (sameItag.length === 1) return { bytes: sameItag[0].bytes, match: "itag-only" };
    if (sameItag.length > 1) return { bytes: sameItag[0].bytes, match: "ambiguous" };
  };
  const harvestInitSegments = (bytes, videoId) => {
    const pending = new Map();
    forEachUmpPart(bytes, ({ type, bytes: part }) => {
      try {
        if (type === UMP_MEDIA_HEADER) {
          const header = parseMediaHeader(part);
          if (
            !header.isInitSeg ||
            (header.videoId && header.videoId !== videoId) ||
            header.itag === undefined ||
            !AUDIO_ITAGS_PREFERENCE.includes(header.itag) ||
            header.headerId === undefined
          ) return;
          pending.set(header.headerId, { itag: header.itag, lmt: header.lmt, mediaVideoId: header.videoId, chunks: [] });
        } else if (type === UMP_MEDIA) {
          const [id, len] = readHeaderIdPrefix(part);
          const entry = pending.get(id);
          if (entry) entry.chunks.push(part.subarray(len));
        } else if (type === UMP_MEDIA_END) {
          const [id] = readHeaderIdPrefix(part);
          const entry = pending.get(id);
          if (!entry) return;
          pending.delete(id);
          if (entry.chunks.length) {
            storeInitSegment(videoId, entry.itag, entry.lmt, concatBytes(entry.chunks), entry.mediaVideoId);
          }
        }
      } catch {}
    });
  };
  const readRequestBody = (input, init) => {
    if (input instanceof Request) {
      return input.body ? input.clone().arrayBuffer().then((b) => new Uint8Array(b)) : Promise.resolve(undefined);
    }
    const body = init?.body;
    return body
      ? body instanceof Uint8Array
        ? Promise.resolve(body)
        : body instanceof ArrayBuffer
          ? Promise.resolve(new Uint8Array(body))
          : body instanceof Blob
            ? body.arrayBuffer().then((b) => new Uint8Array(b))
            : Promise.resolve(undefined)
      : Promise.resolve(undefined);
  };
  const readRequestHeaders = (input, init) => {
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    const out = {};
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  };
  const getUrlExpiryMs = (url) => {
    try {
      const expire = new URL(url).searchParams.get("expire");
      if (!expire) return;
      const n = Number(expire);
      return !Number.isFinite(n) || n <= 0 ? undefined : n * 1e3;
    } catch {}
  };
  const addTemplate = (videoId, template) => {
    const list = templatesByVideo.get(videoId) ?? [];
    list.push(template);
    list.sort((a, b) => a.positionMs - b.positionMs);
    templatesByVideo.set(videoId, list.slice(0, MAX_TEMPLATES_PER_VIDEO));
    touchLru(templatesByVideo, videoId);
  };
  const recordRequest = (record) => {
    const playerTime = getNestedField(record.bodyBytes, [F_CLIENT_ABR_STATE, F_CAS_PLAYER_TIME_MS]);
    const positionMs = playerTime ? readVarint(playerTime, 0)[0] : 0;
    const abrState = getNestedField(record.bodyBytes, [F_CLIENT_ABR_STATE]);
    const audioTrackId = abrState ? getStringField(abrState, F_CAS_AUDIO_TRACK_ID) : undefined;
    addTemplate(record.videoId, {
      url: record.url,
      headers: record.headers,
      credentials: record.credentials,
      bodyBytes: record.bodyBytes,
      positionMs,
      audioTrackId,
      capturedAt: Date.now(),
      expiresAt: getUrlExpiryMs(record.url),
      capturedAtMs: record.capturedAtMs,
      adShowing: isAdLikely(),
    });
  };
  const recordRequestAsync = async (videoId, input, init, url, bodyPromise) => {
    const body = await bodyPromise;
    if (body?.length && !isAdLikely()) {
      recordRequest({
        videoId,
        url,
        headers: readRequestHeaders(input, init),
        credentials: input instanceof Request ? input.credentials : (init?.credentials ?? "include"),
        bodyBytes: body,
        capturedAtMs: nowMs(),
      });
    }
  };

  let earlyCapture;
  const adoptEarlyCapture = (early) => {
    originalFetch = early.originalFetch;
    earlyStats = early.stats;
    earlyCapture = early;
    early.wantsResponses = true;
    early.consume(
      (request) => {
        try {
          recordRequest(request);
        } catch (e) {
          log("[sabr] failed to inspect an early request", e);
        }
      },
      (response) => {
        try {
          noteMediaVideoId(response.bytes);
          harvestInitSegments(response.bytes, response.videoId);
          if (initSegmentsByVideo.get(response.videoId)?.size) early.wantsResponses = false;
        } catch {}
      },
    );
    log("[sabr] adopted the early capture");
  };
  const installCaptureHook = () => {
    if (hookInstalled) return;
    hookInstalled = true;
    localStats.hookInstalledAtMs = nowMs();
    const early = window.__mgkSabrEarly;
    if (early?.consume) {
      adoptEarlyCapture(early);
      return;
    }
    originalFetch = window.fetch.bind(window);
    const hooked = (input, init) => {
      let videoId;
      let teeForInit = false;
      let teeForAdCheck = false;
      try {
        const url = input instanceof Request ? input.url : input.toString();
        if (isGoogleVideoUrl(url) && (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase() === "POST") {
          videoId = getVideoIdFromLocation();
          localStats.requestsSeen++;
          localStats.firstRequestSeenAtMs ??= nowMs();
          if (isAdLikely()) localStats.requestsSkippedDuringAd++;
          if (videoId && !isAdLikely()) {
            const body = readRequestBody(input, init);
            recordRequestAsync(videoId, input, init, url, body).catch((e) => log("[sabr] failed to inspect a captured request", e));
          }
          teeForInit = !!videoId && !(initSegmentsByVideo.get(videoId)?.size ?? 0);
          teeForAdCheck = !!videoId && downloadInProgress;
        }
      } catch {}
      const response = getFetch()(input, init);
      if ((teeForInit || teeForAdCheck) && videoId) {
        const teeVideoId = videoId;
        response
          .then((r) =>
            r
              .clone()
              .arrayBuffer()
              .then((buffer) => {
                const bytes = new Uint8Array(buffer);
                noteMediaVideoId(bytes);
                if (teeForInit) harvestInitSegments(bytes, teeVideoId);
              }),
          )
          .catch(() => {});
      }
      return response;
    };
    window.fetch = hooked;
    log("[sabr] capture hook installed");
  };

  const isTemplateFresh = (template, now) =>
    now - template.capturedAt > TEMPLATE_MAX_AGE_MS
      ? false
      : template.expiresAt === undefined
        ? now - template.capturedAt <= TEMPLATE_TTL_NO_EXPIRE_MS
        : now < template.expiresAt - TEMPLATE_EXPIRY_MARGIN_MS;
  const getFreshTemplates = (videoId) => {
    const list = templatesByVideo.get(videoId);
    if (!list?.length) return [];
    const now = Date.now();
    const fresh = list.filter((t) => isTemplateFresh(t, now));
    if (fresh.length !== list.length) templatesByVideo.set(videoId, fresh);
    return fresh;
  };
  const dropTemplates = (videoId) => {
    const had = templatesByVideo.has(videoId);
    templatesByVideo.delete(videoId);
    if (had) log(`[sabr] dropped possibly ad-contaminated templates for ${videoId}`);
    return had;
  };
  const onVideoChanged = (videoId) => {
    if (lastMediaVideoId && lastMediaVideoId.id !== videoId) lastMediaVideoId = undefined;
    for (const key of [...templatesByVideo.keys()]) if (key !== videoId) templatesByVideo.delete(key);
    for (const key of [...initSegmentsByVideo.keys()]) if (key !== videoId) initSegmentsByVideo.delete(key);
    const haveInit = !!(videoId && initSegmentsByVideo.get(videoId)?.size);
    if (earlyCapture && !haveInit) earlyCapture.wantsResponses = true;
  };
  const describeCapture = (videoId) => ({
    ...(earlyStats ?? localStats),
    harvestedInitSegments: [...(videoId ? (initSegmentsByVideo.get(videoId)?.values() ?? []) : [])].map((s) => ({
      videoId: s.mediaVideoId,
      itag: s.itag,
      lmt: s.lmt,
    })),
    templates: (videoId ? getFreshTemplates(videoId) : []).map((t) => ({
      positionMs: t.positionMs,
      capturedAtMs: t.capturedAtMs,
      adShowing: t.adShowing,
      audioTrackId: t.audioTrackId,
    })),
  });

  // ── replay ─────────────────────────────────────────────────────────────────
  const createChunkedSink = (sink) => {
    let buffered = [];
    let bufferedBytes = 0;
    let written = 0;
    const flush = async () => {
      if (!bufferedBytes) return;
      const chunk = concatBytes(buffered);
      buffered = [];
      bufferedBytes = 0;
      written += chunk.length;
      await sink.write(chunk);
    };
    return {
      getWrittenBytes: () => written,
      push: async (bytes) => {
        buffered.push(bytes);
        bufferedBytes += bytes.length;
        if (bufferedBytes >= SINK_FLUSH_BYTES) await flush();
      },
      flush,
    };
  };
  const buildReplayBody = (templateBody, playerTimeMs, { forceAudioTrackId } = {}) => {
    const t = Math.round(playerTimeMs);
    let body = removeField(templateBody, F_SELECTED_FORMAT_IDS);
    let abrState = getNestedField(body, [F_CLIENT_ABR_STATE]);
    if (!abrState) throw new Error("Captured request has no clientAbrState");
    abrState = setVarintField(abrState, F_CAS_PLAYER_TIME_MS, t);
    abrState = setVarintField(abrState, F_CAS_ENABLED_TRACK_TYPES, V_AUDIO_ONLY);
    if (forceAudioTrackId) abrState = setStringField(abrState, F_CAS_AUDIO_TRACK_ID, forceAudioTrackId);
    body = replaceNestedField(body, [F_CLIENT_ABR_STATE], abrState);
    body = tryReplaceNestedField(body, [F_PLAYER_TIME_MS_OUTER], encodeVarint(t));
    return body;
  };
  const pickAudioItag = (response) => {
    const seen = new Set();
    forEachUmpPart(response, ({ type, bytes }) => {
      if (type !== UMP_MEDIA_HEADER) return;
      const header = parseMediaHeader(bytes);
      if (header.itag !== undefined && AUDIO_ITAGS_PREFERENCE.includes(header.itag)) seen.add(header.itag);
    });
    return AUDIO_ITAGS_PREFERENCE.find((itag) => seen.has(itag));
  };
  const fetchWithTimeout = async (fetchFn, url, init, outerSignal) => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
    const onAbort = () => controller.abort();
    outerSignal?.addEventListener("abort", onAbort);
    try {
      return await fetchFn(url, { ...init, signal: controller.signal });
    } catch (e) {
      throw timedOut ? new Error(`timed out after ${Math.round(REQUEST_TIMEOUT_MS / 1e3)}s`) : e;
    } finally {
      clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onAbort);
    }
  };

  const walkTemplate = async ({ template, videoId, durationMs, downloadStartedAt, forceAudioTrackId, signal, sink }) => {
    const fetchFn = getFetch();
    const chunked = sink ? createChunkedSink(sink) : undefined;
    const requestCap = Math.max(40, Math.ceil(durationMs / 1e4));
    const ceilingMs = Math.min(WALK_CEILING_MAX_MS, Math.max(WALK_CEILING_MIN_MS, durationMs * 2));
    const deadline = Date.now() + ceilingMs;
    let lastProgressAt = Date.now();
    let stopReason;
    let url = template.url;
    let snackbarId;
    let contextScope;
    let contextType;
    let redirectCount = 0;
    let requestFailures = 0;
    let requestRetries = 0;
    let serverBackoffMs = 0;
    let backoffMs = 0;
    const rejectedVideoIds = new Set();
    let playerTimeMs = 0;
    let coveredMs = 0;
    let initBytes;
    let itag;
    let lockedLmt;
    let requestIndex = 0;
    let fetchMs = 0;
    const openSegments = new Map();
    const segments = [];
    let segmentCount = 0;
    const seenStarts = new Set();
    let duplicateSegments = 0;
    const warnings = [];
    let initSegmentSource;
    let initSegmentMatch;
    let gapStop = false;
    let noInitStop = false;
    let initWrittenToSink = false;

    const ensureInit = () => {
      if (initBytes) {
        initSegmentSource ??= "walk";
        initSegmentMatch ??= "walk";
        return true;
      }
      if (itag === undefined) return false;
      const found = findInitSegment(videoId, itag, lockedLmt);
      if (!found) return false;
      initBytes = found.bytes;
      initSegmentSource = "page-traffic";
      initSegmentMatch = found.match;
      log(`[sabr] server sent no init segment — grafting the page's (itag ${itag}, lmt ${lockedLmt}, match: ${found.match})`);
      if (found.match !== "exact") {
        warnings.push(`grafted init segment matched on itag only (${found.match}) — if this file will not play, that is why`);
      }
      return true;
    };

    let firstResponseParts;
    for (; requestIndex < requestCap; requestIndex++) {
      if (signal?.aborted) {
        stopReason = "cancelled";
        warnings.push(stopReason);
        break;
      }
      if (Date.now() - lastProgressAt > WALK_STALL_MS) {
        stopReason = `stalled — no new audio for ${WALK_STALL_MS / 1e3}s`;
        warnings.push(stopReason);
        break;
      }
      if (Date.now() > deadline) {
        stopReason = `hit the absolute ceiling of ${Math.round(ceilingMs / 1e3)}s`;
        warnings.push(stopReason);
        break;
      }

      const body = buildReplayBody(template.bodyBytes, playerTimeMs, { forceAudioTrackId });
      let response;
      let lastError;
      for (let attempt = 1; attempt <= REQUEST_ATTEMPTS; attempt++) {
        const started = Date.now();
        try {
          const res = await fetchWithTimeout(
            fetchFn,
            url,
            { method: "POST", headers: template.headers, credentials: template.credentials, body },
            signal,
          );
          if (res.ok) {
            response = new Uint8Array(await res.arrayBuffer());
            fetchMs += Date.now() - started;
            break;
          }
          fetchMs += Date.now() - started;
          lastError = `HTTP ${res.status}`;
        } catch (e) {
          fetchMs += Date.now() - started;
          if (signal?.aborted) throw e;
          lastError = e instanceof Error ? e.message : String(e);
        }
        if (attempt < REQUEST_ATTEMPTS) {
          requestRetries++;
          warnings.push(`request ${requestIndex} attempt ${attempt} failed (${lastError}) — retrying`);
          await new Promise((resolve) => setTimeout(resolve, REQUEST_RETRY_DELAY_MS));
        }
      }
      if (!response) {
        requestFailures++;
        stopReason = `request ${requestIndex} failed after ${REQUEST_ATTEMPTS} attempts: ${lastError}`;
        warnings.push(stopReason);
        break;
      }
      if (!firstResponseParts) {
        const counts = {};
        forEachUmpPart(response, ({ type }) => {
          counts[type] = (counts[type] ?? 0) + 1;
        });
        firstResponseParts = counts;
      }

      const newSegments = [];
      let gotInitThisResponse = false;
      let redirectUrl;
      let sabrError;
      let streamProtection;
      let reloadRequested = false;
      let snackbar;
      let ctxScope;
      let ctxType;
      let nextBackoff = 0;

      itag ??= pickAudioItag(response);
      forEachUmpPart(response, ({ type, bytes }) => {
        try {
          if (type === UMP_SABR_REDIRECT) {
            redirectUrl = getStringField(bytes, 1);
            return;
          }
          if (type === UMP_SABR_ERROR) {
            sabrError = `${getStringField(bytes, 1) ?? "unknown"} (code ${getVarintField(bytes, 2) ?? "?"})`;
            return;
          }
          if (type === UMP_RELOAD_PLAYER_RESPONSE) {
            reloadRequested = true;
            return;
          }
          if (type === UMP_STREAM_PROTECTION_STATUS) {
            streamProtection = getVarintField(bytes, 1);
            return;
          }
          if (type === UMP_NEXT_REQUEST_POLICY) {
            nextBackoff = getVarintField(bytes, F_NRP_BACKOFF_MS) ?? 0;
            return;
          }
          if (type === UMP_SNACKBAR_MESSAGE) {
            snackbar = getVarintField(bytes, F_SNACKBAR_ID);
            return;
          }
          if (type === UMP_SABR_CONTEXT_UPDATE) {
            ctxType = getVarintField(bytes, F_CTX_TYPE);
            const scope = getVarintField(bytes, F_CTX_SCOPE);
            ctxScope = scope === undefined ? undefined : (CONTEXT_SCOPE_NAMES[scope] ?? `scope-${scope}`);
            return;
          }
          if (type === UMP_MEDIA_HEADER) {
            const header = parseMediaHeader(bytes);
            if (header.headerId === undefined || header.itag === undefined || header.itag !== itag) return;
            lockedLmt ??= header.lmt;
            if (header.videoId && header.videoId !== videoId) {
              rejectedVideoIds.add(header.videoId);
              return;
            }
            openSegments.set(header.headerId, {
              itag: header.itag,
              isInitSeg: header.isInitSeg,
              startMs: header.startMs,
              durationMs: header.durationMs,
              contentLength: header.contentLength,
              chunks: [],
              bytesReceived: 0,
            });
          } else if (type === UMP_MEDIA) {
            const [id, len] = readHeaderIdPrefix(bytes);
            const segment = openSegments.get(id);
            if (!segment) return;
            const data = bytes.subarray(len);
            segment.chunks.push(data);
            segment.bytesReceived += data.length;
          } else if (type === UMP_MEDIA_END) {
            const [id] = readHeaderIdPrefix(bytes);
            const segment = openSegments.get(id);
            if (!segment) return;
            openSegments.delete(id);
            if (segment.contentLength > 0 && segment.bytesReceived < segment.contentLength) return;
            const data = concatBytes(segment.chunks);
            if (segment.isInitSeg) {
              if (!initBytes) {
                initBytes = data;
                gotInitThisResponse = true;
              }
              return;
            }
            newSegments.push({ startMs: segment.startMs, durationMs: segment.durationMs, bytes: data });
          }
        } catch (e) {
          log("[sabr] failed to process a UMP part", type, e);
        }
      });

      if (redirectUrl) {
        if (redirectCount >= MAX_REDIRECTS) {
          warnings.push(`too many SABR redirects (${redirectCount}) — giving up`);
          break;
        }
        redirectCount++;
        url = redirectUrl;
        warnings.push(`followed SABR redirect #${redirectCount}`);
        continue;
      }
      if (sabrError) {
        warnings.push(`server returned SABR_ERROR: ${sabrError}`);
        break;
      }
      if (streamProtection !== undefined && streamProtection >= 2) {
        warnings.push(`stream protection refused the request (sps=${streamProtection}) — credentials rejected`);
        break;
      }
      if (reloadRequested) {
        warnings.push("server requested a player reload — captured template has expired");
        break;
      }
      if (!newSegments.length && !gotInitThisResponse) {
        snackbarId = snackbar;
        contextScope = ctxScope;
        contextType = ctxType;
        const why = [ctxScope && `sent a ${ctxScope} context update`, snackbar !== undefined && `asked for snackbar ${snackbar}`].filter(Boolean);
        stopReason = why.length
          ? `server returned no media and ${why.join(" and ")}`
          : requestIndex === 0
            ? "first request returned no media — template is likely stale"
            : `request ${requestIndex} returned no new segments`;
        warnings.push(stopReason);
        break;
      }
      if (newSegments.length && !initBytes && !ensureInit()) {
        noInitStop = true;
        stopReason = "no init segment available — output would have no codec/track metadata and would not be playable";
        warnings.push(stopReason);
        break;
      }
      if (chunked) {
        newSegments.sort((a, b) => a.startMs - b.startMs);
        if (initBytes && !initWrittenToSink) {
          initWrittenToSink = true;
          await chunked.push(initBytes);
        }
      }
      for (const segment of newSegments) {
        if (seenStarts.has(segment.startMs)) {
          duplicateSegments++;
          continue;
        }
        const gap = segment.startMs - coveredMs;
        if (segmentCount && gap > MAX_SEGMENT_GAP_MS) {
          warnings.push(`gap of ${gap}ms before segment at ${segment.startMs}ms — stopping`);
          gapStop = true;
          break;
        }
        seenStarts.add(segment.startMs);
        if (chunked) await chunked.push(segment.bytes);
        else segments.push(segment);
        segmentCount++;
        lastProgressAt = Date.now();
        coveredMs = Math.max(coveredMs, segment.startMs + segment.durationMs);
      }
      if (gapStop || coveredMs >= durationMs) break;
      playerTimeMs = coveredMs;
      if (nextBackoff > 0) {
        const wait = Math.min(nextBackoff, MAX_BACKOFF_MS);
        if (wait < nextBackoff) warnings.push(`server asked to wait ${nextBackoff}ms before the next request — capped at ${wait}ms`);
        serverBackoffMs = Math.max(serverBackoffMs, nextBackoff);
        backoffMs += wait;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
    if (requestIndex >= requestCap && !stopReason) {
      stopReason = `reached the request cap of ${requestCap}`;
      warnings.push(stopReason);
    }
    if (rejectedVideoIds.size) {
      warnings.push(
        `rejected media belonging to other video id(s): ${[...rejectedVideoIds].join(", ")} — almost certainly ad content, or a template captured for a different video`,
      );
    }

    const hasInitSegment = chunked ? !!initBytes : ensureInit();
    if (!hasInitSegment && !noInitStop) warnings.push("no init segment captured — output has no codec/track metadata, will not be playable");
    const isMp4 = itag === undefined || itag < FIRST_WEBM_ITAG;
    let blob;
    if (chunked) await chunked.flush();
    else {
      segments.sort((a, b) => a.startMs - b.startMs);
      const parts = initBytes ? [initBytes, ...segments.map((s) => s.bytes)] : segments.map((s) => s.bytes);
      blob = new Blob(parts, { type: isMp4 ? "audio/mp4" : "audio/webm" });
    }
    return {
      blob,
      requestCount: requestIndex,
      requestFailures,
      requestRetries,
      serverBackoffMs,
      backoffMs,
      duplicateSegments,
      snackbarId,
      contextScope,
      contextType,
      coveredMs,
      warnings,
      itag,
      downloadMs: Date.now() - downloadStartedAt,
      fetchMs,
      bytes: blob ? blob.size : (chunked?.getWrittenBytes() ?? 0),
      rejectedVideoIds: [...rejectedVideoIds],
      redirectCount,
      stopReason,
      requestCap,
      segmentCount,
      hasInitSegment,
      initSegmentSource,
      initSegmentMatch,
      templateAudioTrackId: template.audioTrackId,
      forcedAudioTrackId: forceAudioTrackId,
      lockedLmt,
      templatePositionMs: template.positionMs,
      firstResponseParts,
    };
  };

  // ── download orchestration ─────────────────────────────────────────────────
  const activeDownloads = new Map();
  let lastReadiness;
  const cancelDownload = (videoId) => {
    const controller = activeDownloads.get(videoId);
    if (!controller) return false;
    controller.abort();
    activeDownloads.delete(videoId);
    log(`[sabr] cancelled the download for ${videoId}`);
    return true;
  };
  const waitFor = async (predicate, timeoutMs, signal) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (signal?.aborted) return false;
      if (predicate()) return true;
      await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS));
    }
    return predicate();
  };
  const getVideo = () => document.querySelector("video");
  const getMoviePlayer = () => document.getElementById("movie_player");
  const getWantedAudioTrackId = () => {
    try {
      const info = getMoviePlayer()?.getAudioTrack?.()?.getLanguageInfo?.();
      return !info || info.isDefault !== false ? undefined : info.id;
    } catch {}
  };
  const trySkipAd = () => {
    const video = getVideo();
    let acted = false;
    if (video && Number.isFinite(video.duration) && video.duration > 0) {
      const end = Math.max(0, video.duration - 0.1);
      if (video.currentTime < end) {
        video.currentTime = end;
        acted = true;
      }
    }
    const button = document.querySelector(SKIP_AD_SELECTOR);
    if (button) {
      button.click();
      acted = true;
    }
    return acted;
  };
  const waitForAdToClear = async (signal, timeoutMs = AD_CLEAR_TIMEOUT_MS) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (signal?.aborted) return false;
      if (!isAdLikely()) {
        await new Promise((resolve) => setTimeout(resolve, AD_CLEARED_SETTLE_MS));
        return !isAdLikely();
      }
      if (isAdClassShowing()) trySkipAd();
      await new Promise((resolve) => setTimeout(resolve, AD_POLL_MS));
    }
    return false;
  };
  const ensureTemplate = async ({ videoId, signal }) => {
    const started = Date.now();
    const hasTemplate = () => getFreshTemplates(videoId).length > 0;
    const report = { path: "gave-up", totalMs: 0, waitedForRequest: false, adWasShowing: false, videoWasPaused: false };
    const finish = (path) => {
      report.path = path;
      report.totalMs = Date.now() - started;
      return report;
    };
    if (isAdLikely()) {
      report.adWasShowing = true;
      const t = Date.now();
      log("[sabr] ad on screen — waiting briefly before replaying");
      report.adCleared = await waitForAdToClear(signal, AD_BRIEF_WAIT_MS);
      report.adSkipMs = Date.now() - t;
    }
    if (hasTemplate()) return finish("had-template");
    report.waitedForRequest = true;
    if (await waitFor(hasTemplate, WAIT_FOR_REQUEST_MS, signal)) return finish("waited-for-request");
    if (isAdLikely()) {
      log("[sabr] ad on screen with no captured request — clearing it");
      report.adWasShowing = true;
      const t = Date.now();
      report.adCleared = await waitForAdToClear(signal);
      report.adSkipMs = Date.now() - t;
      dropTemplates(videoId);
      if (await waitFor(hasTemplate, WAIT_FOR_REQUEST_MS, signal)) return finish("skipped-ad");
    }
    const video = getVideo();
    if (video?.paused) {
      const restoreTime = video.currentTime;
      const t = Date.now();
      log("[sabr] video paused with no captured request — starting playback");
      report.videoWasPaused = true;
      report.playbackStarted = false;
      try {
        await video.play();
        report.playbackStarted = true;
      } catch (e) {
        log("[sabr] could not start playback", e);
      }
      const got = await waitFor(hasTemplate, PLAY_WAIT_FOR_REQUEST_MS, signal);
      try {
        video.pause();
        if (Math.abs(video.currentTime - restoreTime) > 0.5) video.currentTime = restoreTime;
      } catch (e) {
        log("[sabr] could not restore playback state", e);
      }
      report.playWaitMs = Date.now() - t;
      if (got) return finish("started-playback");
    }
    return finish("gave-up");
  };
  const orderTemplatesByTrack = (templates, wantedTrackId) => {
    const tracks = new Set(templates.map((t) => t.audioTrackId));
    if (!(tracks.size > 1 || (wantedTrackId !== undefined && !tracks.has(wantedTrackId)))) {
      return { ordered: templates, forceAudioTrackId: undefined };
    }
    const matching = templates.filter((t) => t.audioTrackId === wantedTrackId);
    const ordered = [...matching, ...templates.filter((t) => !matching.includes(t))];
    const force = !matching.length && wantedTrackId ? wantedTrackId : undefined;
    log(
      `[sabr] audio tracks differ across templates (want ${wantedTrackId ?? "default"}, have ${[...tracks].map((a) => a ?? "default").join("/")})` +
        (force ? " — naming it on the request" : ""),
    );
    return { ordered, forceAudioTrackId: force };
  };
  const getSabrCaptureState = () => {
    const videoId = getVideoIdFromLocation();
    const templates = videoId ? getFreshTemplates(videoId) : [];
    return {
      videoId,
      hasTemplate: templates.length > 0,
      templateCount: templates.length,
      isAdShowing: isAdLikely(),
      isPaused: getVideo()?.paused ?? true,
      capture: describeCapture(videoId),
      lastReadiness: lastReadiness && videoId && lastReadiness.videoId === videoId ? lastReadiness.report : undefined,
    };
  };
  const downloadSabrAudio = async (args) => {
    const { videoId } = args;
    cancelDownload(videoId);
    const controller = new AbortController();
    activeDownloads.set(videoId, controller);
    args.signal?.addEventListener("abort", () => controller.abort());
    setDownloadInProgress(true);
    try {
      return await downloadSabrAudioInner({ ...args, signal: controller.signal });
    } finally {
      setDownloadInProgress(false);
      if (activeDownloads.get(videoId) === controller) activeDownloads.delete(videoId);
    }
  };
  const downloadSabrAudioInner = async ({ videoId, expectedDurationMs, signal, sink, attempt = 1, previousAttemptError }) => {
    const readiness = await ensureTemplate({ videoId, signal });
    lastReadiness = { videoId, report: readiness };
    const templates = getFreshTemplates(videoId);
    if (!templates.length) throw new Error("No SABR request captured for this video");
    const durationMs =
      expectedDurationMs ??
      getInitialPlayerDurationMs() ??
      (() => {
        if (isAdLikely()) return;
        const video = getVideo();
        return video?.duration && Number.isFinite(video.duration) ? Math.round(video.duration * 1e3) : undefined;
      })();
    if (!durationMs) throw new Error("Unknown video duration — cannot tell when a walk is done");
    const wantedAudioTrackId = getWantedAudioTrackId();
    const { ordered, forceAudioTrackId } = orderTemplatesByTrack(templates, wantedAudioTrackId);
    const startedAt = Date.now();
    const candidateNotes = [];
    let best;
    let bestIndex = 0;
    let lastThrow;
    let failures = 0;
    let retries = 0;
    for (let i = 0; i < ordered.length; i++) {
      if (signal?.aborted) throw new Error("SABR download cancelled");
      await sink?.reset();
      let result;
      try {
        result = await walkTemplate({
          template: ordered[i],
          videoId,
          durationMs,
          downloadStartedAt: startedAt,
          forceAudioTrackId,
          signal,
          sink,
        });
      } catch (e) {
        if (signal?.aborted) throw e;
        lastThrow = e;
        failures++;
        const message = e instanceof Error ? e.message : String(e);
        candidateNotes.push(`candidate ${i} (pos ${ordered[i].positionMs}ms): threw — ${message}`);
        log(`[sabr] candidate ${i} threw — trying the next template`, e);
        continue;
      }
      failures += result.requestFailures;
      retries += result.requestRetries;
      const { blob, warnings, ...rest } = result;
      if (result.segmentCount > 0 && result.hasInitSegment) {
        await sink?.close();
        return {
          blob,
          meta: {
            ...rest,
            requestFailures: failures,
            requestRetries: retries,
            attempt,
            previousAttemptError,
            warnings,
            expectedDurationMs: durationMs,
            candidatesTried: i + 1,
            candidateNotes,
            templateCount: ordered.length,
            candidateIndex: i,
            wantedAudioTrackId,
            readiness,
            capture: describeCapture(videoId),
          },
        };
      }
      candidateNotes.push(
        `candidate ${i} (pos ${result.templatePositionMs}ms, track ${result.templateAudioTrackId ?? "default"}): ${result.segmentCount} segment(s), init=${result.hasInitSegment} — ` +
          (warnings.join("; ") || "no audio returned"),
      );
      if (!best || result.segmentCount > best.segmentCount) {
        best = result;
        bestIndex = i;
      }
      if (i < ordered.length - 1) log(`[sabr] candidate ${i} incomplete — trying the next template`);
    }
    await sink?.reset();
    if (!best) throw lastThrow || new Error("SABR replay produced no result");
    const { blob, warnings, ...rest } = best;
    return {
      blob,
      meta: {
        ...rest,
        requestFailures: failures,
        requestRetries: retries,
        attempt,
        previousAttemptError,
        warnings: [...warnings, ...candidateNotes],
        expectedDurationMs: durationMs,
        candidatesTried: ordered.length,
        candidateNotes,
        templateCount: ordered.length,
        candidateIndex: bestIndex,
        wantedAudioTrackId,
        readiness,
        capture: describeCapture(videoId),
      },
    };
  };

  // ── page <-> content-script messaging ──────────────────────────────────────
  // Migaku's CustomEvent protocol ("MigakuVideoInterfaceSend"/"…Response"),
  // under Kazura's own event names.
  const SEND_EVENT = "KazuraSabrSend";
  const RESPONSE_EVENT = "KazuraSabrResponse";
  const registerHandler = (msgKey, handler) =>
    document.addEventListener(SEND_EVENT, async (event) => {
      const { msgId, msgKey: key, payload } = event?.detail ?? {};
      if (msgKey !== key) return;
      let detail;
      try {
        detail = { msgId, msgKey, payload: await handler(payload) };
      } catch (e) {
        detail = { msgId, msgKey, payload: undefined, error: e instanceof Error ? e.message : String(e) };
      }
      document.dispatchEvent(new CustomEvent(RESPONSE_EVENT, { detail }));
    });

  // The YouTube interface constructor: install the hook, then follow SPA
  // navigation to a different movie id.
  installCaptureHook();
  let previousMovieId = getVideoIdFromLocation();
  let previousUrl = location.href;
  const onUrlChange = () => {
    if (location.href === previousUrl) return;
    previousUrl = location.href;
    const movieId = getVideoIdFromLocation();
    if (movieId === previousMovieId) return;
    onVideoChanged(movieId ?? undefined);
    previousMovieId = movieId;
  };
  new MutationObserver(onUrlChange).observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener("yt-navigate-finish", onUrlChange);

  // Migaku never streams chunks (`streamChunks` is never set), so no sink is wired.
  registerHandler("kazura--GetSabrCaptureState", () => getSabrCaptureState());
  registerHandler("kazura--DownloadSabrAudio", (payload) => downloadSabrAudio({ ...payload }));
  registerHandler("kazura--CancelSabrAudio", ({ videoId }) => {
    cancelDownload(videoId);
  });
})();
