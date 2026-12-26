// Source audio for "Generate captions" on Netflix and Bilibili.
//
// Original Kazura code. Both sites describe their audio as plain media URLs:
// Netflix in the player's own manifest (read by injected.js), Bilibili in its
// playurl API. This file picks a stream, downloads it and hands
// back an audio/mp4 Blob. YouTube has no such URL and lives in source-audio.js.
//
// Nothing here decrypts anything. A stream that is marked or found to be
// encrypted is refused with an error.
//
// Loaded as a plain content script before content.js; uses its `pageCall` at
// call time.
"use strict";

const KazuraSiteAudio = (() => {
  // The most /api/video-transcribe takes (16 parts of 16 MB). It does its own
  // splitting for Whisper's 25 MB cap.
  const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
  const PIECE_BYTES = 4 * 1024 * 1024;
  // The smallest Netflix stream at or above this is used.
  const NETFLIX_MIN_KBPS = 64;

  const baseLanguage = (code) => {
    const base = String(code || "").toLowerCase().split(/[-_]/)[0];
    return base === "cmn" ? "zh" : base;
  };

  // True when an MP4's moov box declares Common Encryption.
  function mp4IsEncrypted(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const typeAt = (i) => String.fromCharCode(bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]);
    let offset = 0;
    while (offset + 8 <= bytes.length) {
      let size = view.getUint32(offset);
      let header = 8;
      if (size === 1 && offset + 16 <= bytes.length) {
        size = view.getUint32(offset + 8) * 2 ** 32 + view.getUint32(offset + 12);
        header = 16;
      } else if (size === 0) size = bytes.length - offset;
      if (size < header) return false;
      if (typeAt(offset + 4) === "moov") {
        const end = Math.min(bytes.length, offset + size);
        for (let i = offset + header; i + 4 <= end; i++) {
          if (["enca", "sinf", "pssh"].includes(typeAt(i))) return true;
        }
        return false;
      }
      offset += size;
    }
    return false;
  }

  // Turns downloaded bytes into the upload, refusing what cannot be transcribed.
  function toAudioFile(bytes) {
    if (!bytes.length) throw new Error("the audio server returned an empty file");
    if (bytes.length > MAX_UPLOAD_BYTES) throw tooLarge(bytes.length);
    if (mp4IsEncrypted(bytes)) throw new Error("this title's audio is copy-protected");
    return new Blob([bytes], { type: "audio/mp4" });
  }

  const tooLarge = (size) =>
    new Error(`the audio is ${Math.round(size / 1048576)} MB, over the 256 MB limit; try a shorter video`);

  // Bilibili's CDN is read in 4 MB byte ranges, and each piece is checked.
  async function downloadInPieces(url) {
    const pieces = [];
    let received = 0;
    let total = Infinity;
    while (received < total) {
      const last = Math.min(received + PIECE_BYTES, total) - 1;
      // No credentials: the CDN signs the URL itself and answers with a
      // wildcard CORS header, which a credentialed request cannot use.
      const response = await fetch(url, {
        headers: { Range: `bytes=${received}-${last}` }, cache: "no-store", credentials: "omit",
      });
      if (!response.ok) throw new Error(`the audio server returned ${response.status}`);
      const piece = new Uint8Array(await response.arrayBuffer());
      // A server that ignores Range sends the whole file with a plain 200.
      if (response.status === 200 && received === 0) return piece;
      if (response.status !== 206) throw new Error(`the audio server returned ${response.status}`);
      total = Number(response.headers.get("Content-Range")?.split("/")[1]);
      if (!total) throw new Error("the audio server did not report the file size");
      if (total > MAX_UPLOAD_BYTES) throw tooLarge(total);
      if (piece.length !== Math.min(last + 1, total) - received) throw new Error("the audio download was cut short");
      pieces.push(piece);
      received += piece.length;
    }
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const piece of pieces) { bytes.set(piece, offset); offset += piece.length; }
    return bytes;
  }

  // ── Netflix ────────────────────────────────────────────────────────────────

  // The track that is playing, once its title and language are confirmed. Only
  // that one is used: it is the track Netflix is certain to have loaded. The
  // language must match because Whisper is told it, and would return nonsense
  // for a dub in another one.
  async function netflixSource({ videoId, languageCode, languageName }) {
    const source = await pageCall("GET_NETFLIX_AUDIO_SOURCE", {}, 10000);
    if (!source?.movieId || source.movieId !== String(videoId)) {
      throw new Error("Netflix is showing a different title than the one loaded here. Refresh the page and try again.");
    }
    if (!source.track) throw new Error("Netflix's audio was not detected. Let the video play a moment, then try again.");
    const { language, languageDescription } = source.track;
    // Netflix can tag Cantonese as plain "zh" and name it only in the label.
    const spoken = /cantonese|粤|粵|廣東|广东/i.test(languageDescription) ? "yue" : baseLanguage(language);
    if (spoken !== languageCode) {
      throw new Error(`Netflix is playing ${languageDescription || language || "another language"}. Switch its audio to ${languageName}, then try again.`);
    }
    return source.track;
  }

  // The smallest stream of at least 64 kbps, or the best one below that. A title
  // too long for the upload cap at that bitrate drops to the best that fits.
  function pickNetflixStream(streams) {
    const sorted = [...streams].sort((a, b) => a.bitrate - b.bitrate);
    const usual = sorted.find((s) => s.bitrate >= NETFLIX_MIN_KBPS) || sorted[sorted.length - 1];
    if (usual.size <= MAX_UPLOAD_BYTES) return usual;
    const smaller = sorted.filter((s) => s.size <= MAX_UPLOAD_BYTES).pop();
    if (!smaller) throw tooLarge(sorted[0].size);
    return smaller;
  }

  // One plain request for the whole file, checked against the size Netflix lists
  // for it. A 4xx means the signed link was refused, which another server will
  // repeat, so only network errors, 5xx and short files move on to the next one.
  async function downloadNetflixAudio({ onStatus, ...request }) {
    const track = await netflixSource(request);
    if (!track.streams.length) {
      throw new Error(track.isProtected
        ? "This title's audio is copy-protected, so captions can't be generated from it."
        : "Netflix has not loaded this title's audio yet. Let the video play a moment, then try again.");
    }
    const stream = pickNetflixStream(track.streams);
    onStatus?.("Downloading audio…");
    let lastError = null;
    for (const url of stream.urls) {
      let response;
      let bytes;
      try {
        response = await fetch(url);
        if (response.ok) bytes = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        lastError = error;
        continue;
      }
      if (!response.ok) {
        lastError = new Error(`Netflix's audio server returned ${response.status}`);
        if (response.status < 500) break;
        continue;
      }
      if (bytes.length < stream.size) { lastError = new Error("the audio download was cut short"); continue; }
      return toAudioFile(bytes);
    }
    throw new Error(`Audio download failed: ${lastError?.message || "no usable audio stream"}`);
  }

  // ── Bilibili ───────────────────────────────────────────────────────────────

  async function requestPlayurl(endpoint, query) {
    const body = await (await fetch(`${endpoint}?${query}`, { credentials: "include" })).json();
    if (body?.code !== 0) throw new Error(`Bilibili refused the audio request: ${body?.message || `code ${body?.code}`}`);
    // The /bangumi/ API wraps its answer in `result` instead of `data`.
    const play = body.data || body.result || {};
    // A preview would be cached as the whole episode's transcript.
    if (Number(play.is_preview) === 1) throw new Error("Bilibili only offers a preview of this video on your account.");
    if (!play.dash?.audio?.length) throw new Error("Bilibili did not list any audio for this video.");
    return play.dash.audio;
  }

  async function downloadBilibiliAudio({ videoId, onStatus }) {
    const ids = await pageCall("GET_BILIBILI_IDS", {}, 20000);
    if (!ids?.cid || !(ids.aid || ids.bvid)) throw new Error("Bilibili's video id was not detected. Refresh the page and try again.");
    if (!String(videoId).endsWith(`:${ids.cid}`)) {
      throw new Error("Bilibili is showing a different video than the one loaded here. Refresh the page and try again.");
    }
    const query = new URLSearchParams({ cid: ids.cid, fnval: "4048", fourk: "1" });
    if (ids.aid) query.set("avid", ids.aid); else query.set("bvid", ids.bvid);
    let audio;
    try {
      audio = await requestPlayurl("https://api.bilibili.com/x/player/playurl", query);
    } catch (error) {
      // Some anime, films and series are only served by their own API.
      if (!location.pathname.startsWith("/bangumi/")) throw error;
      if (ids.epId) query.set("ep_id", ids.epId);
      audio = await requestPlayurl("https://api.bilibili.com/pgc/player/web/playurl", query);
    }
    // Smallest first: speech needs little bitrate, and the upload is capped.
    onStatus?.("Downloading audio…");
    let lastError = null;
    for (const stream of [...audio].sort((a, b) => a.bandwidth - b.bandwidth)) {
      const urls = [stream.baseUrl, stream.base_url, ...(stream.backupUrl || []), ...(stream.backup_url || [])];
      for (const url of new Set(urls.filter(Boolean))) {
        try {
          return toAudioFile(await downloadInPieces(url));
        } catch (error) {
          console.debug("[Kazura] audio URL failed:", error?.message || error);
          lastError = error;
        }
      }
    }
    throw new Error(`Audio download failed: ${lastError?.message || "no usable audio stream"}`);
  }

  return { netflixSource, downloadNetflixAudio, downloadBilibiliAudio };
})();
