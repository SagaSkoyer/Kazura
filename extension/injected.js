// Runs in the page's MAIN world so it can use each streaming site's player
// state and control the active video without crossing the isolated-world wall.

(function () {
  const markBridgeReady = () => document.documentElement?.setAttribute("data-kazura-injected-ready", "true");
  if (window.__kazuraInjected) {
    markBridgeReady();
    window.postMessage({ __kazura: "ready" }, "*");
    return;
  }
  window.__kazuraInjected = true;
  markBridgeReady();
  if (!document.documentElement) document.addEventListener("DOMContentLoaded", markBridgeReady, { once: true });

  const SITE_KIND = location.hostname.includes("netflix.com")
    ? "netflix"
    : location.hostname.includes("bilibili.com") ? "bilibili" : "youtube";

  // Netflix's manifest is the only stable place that exposes complete timed
  // text download URLs. Ask for WebVTT and retain the parsed result before the
  // player consumes it. This runs at document_start via manifest.json.
  const netflixManifests = new Map();
  let latestNetflixManifest = null;
  // Netflix normally includes downloadable URLs only for the active timed-text
  // track. Keep this pending request so selecting another advertised track can
  // trigger the same manifest refresh Migaku uses and hand its new WebVTT URL
  // back to the caller.
  let pendingNetflixTrack = null;
  if (SITE_KIND === "netflix" && !window.__kazuraNetflixManifestHook) {
    window.__kazuraNetflixManifestHook = true;

    // Netflix has used both JSON.parse and Response.json() to decode its
    // manifests. Response.json() is implemented by the browser and therefore
    // does not pass through a page-level JSON.parse override. Keep the parser
    // hook below, but also inspect a clone of manifest fetch responses.
    const rememberNetflixManifest = (value) => {
      const result = value?.result?.timedtexttracks ? value.result : value;
      if (!result?.timedtexttracks || result?.movieId == null) return;
      latestNetflixManifest = result;
      netflixManifests.set(String(result.movieId), result);
      const pending = pendingNetflixTrack;
      if (!pending) return;
      const track = result.timedtexttracks.find((candidate) =>
        String(candidate?.new_track_id ?? candidate?.trackId) === pending.id
      );
      const download = track && netflixDownloadUrl(track);
      if (!download) return;
      pendingNetflixTrack = null;
      clearTimeout(pending.timeout);
      pending.resolve({ url: download.url, format: download.format });
    };
    const originalParse = JSON.parse;
    const originalStringify = JSON.stringify;
    JSON.parse = function (text, reviver) {
      const data = originalParse.call(this, text, reviver);
      rememberNetflixManifest(data);
      return data;
    };
    JSON.stringify = function (data, replacer, space) {
      if (data && typeof data.url === "string" && /manifest|licensedManifest/.test(data.url)) {
        for (const value of Object.values(data)) {
          if (!value || typeof value !== "object") continue;
          if (Array.isArray(value.profiles)) {
            // Match Migaku's request mutation: WebVTT must be the leading
            // requested profile, not merely somewhere in the profile list.
            const existing = value.profiles.indexOf("webvtt-lssdh-ios8");
            if (existing >= 0) value.profiles.splice(existing, 1);
            value.profiles.unshift("webvtt-lssdh-ios8");
          }
          if (value.showAllSubDubTracks != null) value.showAllSubDubTracks = true;
        }
      }
      return originalStringify.call(this, data, replacer, space);
    };

    const originalFetch = window.fetch;
    window.fetch = function (...args) {
      const requestUrl = typeof args[0] === "string" ? args[0] : args[0]?.url;
      const responsePromise = originalFetch.apply(this, args);
      // Only clone known manifest requests. Besides avoiding needless work,
      // this prevents us from retaining unrelated Netflix API payloads.
      if (!/manifest|licensedManifest/i.test(String(requestUrl || ""))) return responsePromise;
      return responsePromise.then((response) => {
        if (response?.ok) {
          response.clone().json().then(rememberNetflixManifest).catch(() => {});
        }
        return response;
      });
    };

    // Netflix has moved the manifest transport between fetch and XHR. Migaku's
    // JSON.parse hook catches the latter only while Netflix itself parses the
    // response through the global function; modern player bundles can retain a
    // reference to JSON.parse before an extension is injected. Inspect manifest
    // XHR responses directly as a backstop, while keeping the exact same
    // `{ result: { movieId, timedtexttracks } }` extraction contract.
    const originalXhrOpen = XMLHttpRequest.prototype.open;
    const originalXhrSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__kazuraNetflixManifestRequest = /manifest|licensedManifest/i.test(String(url || ""));
      return originalXhrOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      if (this.__kazuraNetflixManifestRequest) {
        this.addEventListener("load", () => {
          if (this.status < 200 || this.status >= 300 || this.responseType === "arraybuffer") return;
          try {
            const body = this.responseType === "json" ? this.response : JSON.parse(this.responseText);
            rememberNetflixManifest(body);
          } catch (_) {}
        }, { once: true });
      }
      return originalXhrSend.apply(this, args);
    };
  }

  function getPlayerResponse() {
    // YouTube can leave ytInitialPlayerResponse pointing at the prior watch
    // page during SPA navigation. Gather every available response and prefer
    // the one that explicitly matches the current ?v= route.
    const candidates = [];
    if (window.ytInitialPlayerResponse) candidates.push(window.ytInitialPlayerResponse);
    try {
      const player = document.getElementById("movie_player");
      if (player && typeof player.getPlayerResponse === "function") {
        const response = player.getPlayerResponse();
        if (response) candidates.push(response);
      }
    } catch (_) {}
    // Fallbacks for older / embedded players.
    try {
      const args = window.ytplayer?.config?.args;
      if (args?.raw_player_response) candidates.push(args.raw_player_response);
      if (args?.player_response) candidates.push(JSON.parse(args.player_response));
    } catch (_) {}
    try {
      if (window.ytplayer?.bootstrapPlayerResponse) candidates.push(window.ytplayer.bootstrapPlayerResponse);
    } catch (_) {}
    const currentId = new URL(location.href).searchParams.get("v");
    return candidates.find((response) => response?.videoDetails?.videoId === currentId) || candidates[0] || null;
  }

  function getCaptionTracks() {
    const pr = getPlayerResponse();
    const tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    return Array.isArray(tracks) ? tracks : [];
  }

  // The CC track YouTube's own player would pick if the viewer turned on
  // captions without choosing one — undocumented, and not exposed by any public
  // API, so this is a best-effort read of the same field yt-dlp's extractor
  // uses. `audioTracks[].defaultCaptionTrackIndex` is where it actually lives;
  // a bare `defaultCaptionTrackIndex` on the tracklist renderer itself is
  // checked too in case some player response variant puts it there instead.
  // Returns null (not 0) when absent, so callers can tell "unknown" from
  // "index 0 is the default" and leave the list order alone.
  function getDefaultCaptionTrackIndex() {
    const pr = getPlayerResponse();
    const renderer = pr?.captions?.playerCaptionsTracklistRenderer;
    if (!renderer) return null;
    const fromAudioTrack = renderer.audioTracks?.[0]?.defaultCaptionTrackIndex;
    if (Number.isInteger(fromAudioTrack)) return fromAudioTrack;
    if (Number.isInteger(renderer.defaultCaptionTrackIndex)) return renderer.defaultCaptionTrackIndex;
    return null;
  }

  function getVideoMeta() {
    const pr = getPlayerResponse();
    return {
      videoId: pr?.videoDetails?.videoId || null,
      title: pr?.videoDetails?.title || null,
      author: pr?.videoDetails?.author || null,
      lengthSeconds: pr?.videoDetails?.lengthSeconds
        ? Number(pr.videoDetails.lengthSeconds)
        : null,
      // A live stream has no finite audio track to download, so the mining
      // prefetch has to know not to try. `isLive` is the currently-live flag;
      // `isLiveContent` stays true on the archived VOD afterwards, which IS
      // downloadable — so only the former should gate the prefetch.
      isLive: !!pr?.videoDetails?.isLive,
      isLiveContent: !!pr?.videoDetails?.isLiveContent,
    };
  }

  function getVideoEl() {
    if (SITE_KIND === "youtube") return document.querySelector("video.html5-main-video") || document.querySelector("video");
    if (SITE_KIND === "bilibili") return document.querySelector(".bpx-player-video-perch video") || document.querySelector(".bpx-player-video-area video") || document.querySelector("video");
    return document.querySelector(".watch-video--player-view video, [data-uia='video-canvas'] video, video");
  }

  function getNetflixPlayer() {
    try {
      const api = window.netflix?.appContext?.state?.playerApp?.getAPI?.()?.videoPlayer;
      const ids = Array.from(api?.getAllPlayerSessionIds?.() || []);
      const id = ids.find((candidate) => String(candidate).startsWith("watch-")) || ids[0];
      return id ? api.getVideoPlayerBySessionId(id) : null;
    } catch (_) { return null; }
  }

  function netflixTrackId(track, index, prefix) {
    return String(track?.new_track_id ?? track?.trackId ?? track?.id ?? track?.downloadableId ?? `${prefix}-${index}`);
  }

  function netflixDownloadUrl(track) {
    const downloadable = track?.ttDownloadables || {};
    for (const format of ["webvtt-lssdh-ios8", "dfxp-ls-sdh", "simplesdh"]) {
      const entry = downloadable?.[format];
      const candidates = [
        ...(Array.isArray(entry?.urls) ? entry.urls.map((value) => value?.url || value) : []),
        ...(entry?.downloadUrls && typeof entry.downloadUrls === "object" ? Object.values(entry.downloadUrls) : []),
      ].filter(Boolean);
      if (candidates[0]) return { url: candidates[0], format };
    }
    return null;
  }

  function netflixManifestForCurrentVideo() {
    const pathId = location.pathname.match(/\/watch\/(\d+)/)?.[1];
    return (pathId && netflixManifests.get(pathId)) || latestNetflixManifest;
  }

  // The audio track that is playing, for caption generation (site-audio.js), read
  // from the live player's own manifest for the title on screen. The intercepted
  // manifests are not used: Netflix prefetches the next episode's.
  function readNetflixAudioSource() {
    const player = getNetflixPlayer();
    let movieId = null;
    let manifest = null;
    let playingId = null;
    try {
      movieId = player?.getMovieId?.() ?? null;
      manifest = player?.getInternalPlayer?.()?.playback?.playbackViewablesDataByMovieId?.get(movieId)?.manifest?.manifestResult;
      playingId = player?.getAudioTrack?.()?.trackId;
    } catch (_) {}
    const source = { movieId: movieId == null ? null : String(movieId), isLoading: !!player && !manifest, track: null };
    const track = manifest?.audioTracks?.find((candidate) => candidate?.id === playingId);
    if (!track) return source;
    const streams = Array.from(track.streams || []);
    const usable = streams.filter((stream) => !stream.isDrm && stream.urls?.length);
    const isProtected = streams.length > 0 && streams.every((stream) => stream.isDrm);
    source.isLoading = !usable.length && !isProtected;
    source.track = {
      language: track.language || "",
      languageDescription: track.languageDescription || "",
      isAssistive: track.trackType === "ASSISTIVE",
      isProtected,
      streams: usable.map((stream) => ({
        bitrate: Number(stream.bitrate) || 0,
        size: Number(stream.size) || 0,
        urls: stream.urls.map((entry) => entry.url),
      })),
    };
    return source;
  }

  // The player fills its manifest in shortly after playback starts.
  async function netflixAudioSource() {
    const deadline = Date.now() + 5000;
    let source = readNetflixAudioSource();
    while (source.isLoading && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      source = readNetflixAudioSource();
    }
    return source;
  }

  let netflixDownloadsUnavailableFor = null;

  function netflixCurrentMovieId() {
    return location.pathname.match(/\/watch\/(\d+)/)?.[1] || "";
  }

  function findNetflixTextTrack(player, trackId) {
    return Array.from(player?.getTimedTextTrackList?.() || []).find((track) =>
      String(track?.trackId) === String(trackId) || String(track?.new_track_id) === String(trackId)) || null;
  }

  function requestNetflixTrackDownload(trackId) {
    if (pendingNetflixTrack) {
      clearTimeout(pendingNetflixTrack.timeout);
      pendingNetflixTrack.reject(new Error("Netflix subtitle selection was replaced"));
      pendingNetflixTrack = null;
    }
    const player = getNetflixPlayer();
    const nativeTrack = findNetflixTextTrack(player, trackId);
    if (!nativeTrack || !player?.setTimedTextTrack) {
      return Promise.reject(new Error("Netflix subtitle track is no longer available"));
    }
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (pendingNetflixTrack?.id !== String(trackId)) return;
        pendingNetflixTrack = null;
        // Netflix never parsed a manifest through our hook. It will not for the
        // next track either, so stop spending the wait on this title.
        netflixDownloadsUnavailableFor = netflixCurrentMovieId();
        reject(new Error("Netflix did not return a WebVTT download URL for this subtitle track"));
      }, 5000);
      pendingNetflixTrack = { id: String(trackId), resolve, reject, timeout };
      try {
        // Setting the native track forces Netflix to request a fresh manifest.
        // Its JSON.parse hook above then receives ttDownloadables for it.
        player.setTimedTextTrack(nativeTrack);
      } catch (error) {
        clearTimeout(timeout);
        pendingNetflixTrack = null;
        reject(error);
      }
    });
  }

  function netflixCaptionData() {
    const player = getNetflixPlayer();
    const manifest = netflixManifestForCurrentVideo();
    const manifestTracks = Array.from(manifest?.timedtexttracks || []);
    const runtimeTextTracks = Array.from(player?.getTimedTextTrackList?.() || []);
    const seenTrackIds = new Set(manifestTracks.map((track, index) => netflixTrackId(track, index, "text")));
    const rawTracks = manifestTracks.concat(runtimeTextTracks.filter((track, index) =>
      !seenTrackIds.has(netflixTrackId(track, index, "text"))
    ));
    let currentTextTrack = null;
    try { currentTextTrack = player?.getTimedTextTrack?.() || null; } catch (_) {}
    const currentTextId = currentTextTrack ? netflixTrackId(currentTextTrack, -1, "text") : null;
    const tracks = rawTracks.flatMap((track, index) => {
      if (track?.isForcedNarrative || track?.isNoneTrack || track?.isImageBased) return [];
      const download = netflixDownloadUrl(track);
      const id = netflixTrackId(track, index, "text");
      const sameLanguage = currentTextTrack
        && (track.bcp47 || track.language || "") === (currentTextTrack.bcp47 || currentTextTrack.language || "")
        && (track.trackVariant || "") === (currentTextTrack.trackVariant || "");
      return [{
        id,
        baseUrl: download?.url || null,
        format: download?.format || "webvtt-lssdh-ios8",
        languageCode: track.bcp47 || track.language || "",
        name: { simpleText: track.displayName || track.languageDescription || track.language || `Subtitle ${index + 1}` },
        kind: track.rawTrackType === "closedcaptions" || track.trackType === "CLOSEDCAPTIONS" ? "cc" : "standard",
        isActive: !!currentTextTrack && (id === currentTextId || sameLanguage),
      }];
    });
    const playerAudio = Array.from(player?.getAudioTrackList?.() || []);
    const audioTracks = playerAudio.filter((track) => !track?.isNoneTrack).map((track, index) => ({
      id: netflixTrackId(track, index, "audio"),
      languageCode: track.bcp47 || track.language || "",
      label: track.displayName || track.languageDescription || track.language || `Audio ${index + 1}`,
    }));
    const currentAudio = player?.getAudioTrack?.();
    const currentAudioId = currentAudio ? netflixTrackId(currentAudio, playerAudio.indexOf(currentAudio), "audio") : null;
    const movieId = String(manifest?.movieId ?? player?.getMovieId?.() ?? location.pathname.match(/\/watch\/(\d+)/)?.[1] ?? "");
    let title = document.querySelector(".player-status-main-title, .ellipsize-text h4, .video-title h4")?.textContent?.trim()
      || document.title.replace(/\s+-\s+Netflix\s*$/, "");
    try {
      const metadata = window.netflix?.appContext?.state?.playerApp?.getAPI?.()?.getVideoMetadataByVideoId?.(Number(movieId));
      const current = metadata?.getCurrentVideo?.();
      const seriesTitle = current?.getTitle?.();
      const episode = current?.getEpisodeTitleWithSeasonLabelData?.();
      const episodeLabel = episode?.SEASON_ABR && episode?.EPISODE && episode?.TITLE
        ? `${episode.SEASON_ABR}-${episode.EPISODE} · ${episode.TITLE}`
        : current?.getEpisodeTitle?.();
      if (seriesTitle) title = episodeLabel ? `${seriesTitle} · ${episodeLabel}` : seriesTitle;
    } catch (_) {}
    return {
      tracks,
      audioTracks,
      currentAudioId,
      meta: {
        site: "netflix",
        videoId: movieId,
        sourceKey: `netflix:${movieId}`,
        title,
        lengthSeconds: getVideoEl()?.duration || null,
        canDownloadAudio: false,
        canGenerateCaptions: true,
      },
      defaultCaptionTrackIndex: 0,
    };
  }

  // The video on screen as one page source describes it. aid and cid always come
  // from the same source: mixed, they can name two different videos.
  function readBilibiliIds(routeBvid) {
    const initial = window.__INITIAL_STATE__ || {};
    const videoData = initial.videoData || {};
    const pageNumber = Math.max(1, Number(new URL(location.href).searchParams.get("p")) || 1);
    const page = videoData.pages?.find((candidate) => Number(candidate.page) === pageNumber);
    let playerInfo = null;
    try { playerInfo = window.player?.getVideoInfo?.(); } catch (_) {}
    const initialBvid = videoData.bvid || initial.bvid;
    const sources = [
      window.bpNC_1?.config,
      playerInfo,
      window.__playinfo__?.result?.arc,
      initial.epInfo || initial.epInfoData,
      { aid: initial.aid ?? videoData.aid, cid: page?.cid ?? initial.cid ?? videoData.cid, bvid: initialBvid },
    ];
    // After an in-page navigation a source can still describe the last video.
    return sources.find((source) => source?.aid && source?.cid
      && !(routeBvid && source.bvid && source.bvid !== routeBvid)) || null;
  }

  async function getBilibiliIdentity() {
    const initial = window.__INITIAL_STATE__ || {};
    const pageNumber = Math.max(1, Number(new URL(location.href).searchParams.get("p")) || 1);
    const routeBvid = location.pathname.match(/\/video\/(BV[\w]+)/i)?.[1] || "";
    const epId = location.pathname.match(/\/bangumi\/play\/ep(\d+)/i)?.[1] || initial.epInfo?.id || initial.epId || null;
    let ids = readBilibiliIds(routeBvid);
    // The player publishes its ids a little after the page loads. A BV route
    // does not need to wait: the view API below answers for it directly.
    for (let attempt = 0; !ids && !routeBvid && attempt < 20; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      ids = readBilibiliIds(routeBvid);
    }
    let bvid = routeBvid || ids?.bvid || "";
    let aid = ids?.aid || null;
    let cid = ids?.cid || null;
    if (bvid && (!aid || !cid)) {
      try {
        const view = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, { credentials: "include" }).then((r) => r.json());
        aid ||= view?.data?.aid || null;
        cid ||= view?.data?.pages?.[pageNumber - 1]?.cid || view?.data?.cid || null;
      } catch (_) {}
    }
    if (epId && (!aid || !cid)) {
      try {
        const season = await fetch(`https://api.bilibili.com/pgc/view/web/season?ep_id=${encodeURIComponent(epId)}`, { credentials: "include" }).then((r) => r.json());
        const episode = season?.result?.episodes?.find((candidate) => String(candidate.id) === String(epId));
        aid ||= episode?.aid || null;
        cid ||= episode?.cid || null;
        bvid ||= episode?.bvid || "";
      } catch (_) {}
    }
    return { bvid: String(bvid || ""), aid: aid ? String(aid) : "", cid: cid ? String(cid) : "", epId };
  }

  async function getBilibiliPlayerData() {
    const identity = await getBilibiliIdentity();
    if (!identity.cid || (!identity.aid && !identity.bvid)) throw new Error("Bilibili video identity is unavailable");
    const query = identity.aid
      ? `aid=${encodeURIComponent(identity.aid)}&cid=${encodeURIComponent(identity.cid)}`
      : `bvid=${encodeURIComponent(identity.bvid)}&cid=${encodeURIComponent(identity.cid)}`;
    const endpoints = [
      `https://api.bilibili.com/x/player/wbi/v2?${query}`,
      `https://api.bilibili.com/x/player/v2?${query}`,
      ...(identity.aid ? [`https://api.bilibili.com/x/v2/dm/view?aid=${encodeURIComponent(identity.aid)}&oid=${encodeURIComponent(identity.cid)}&type=1`] : []),
    ];
    let fallbackData = {};
    for (const url of endpoints) {
      try {
        const response = await fetch(url, { credentials: "include" });
        if (!response.ok) continue;
        const body = await response.json();
        if (body?.code !== 0) continue;
        const data = body.data || {};
        fallbackData = Object.keys(data).length ? data : fallbackData;
        if (data?.subtitle?.subtitles?.length || data?.subtitles?.length) return { identity, data };
      } catch (_) {}
    }
    return { identity, data: fallbackData };
  }

  async function bilibiliCaptionData() {
    const { identity, data } = await getBilibiliPlayerData();
    const tracks = (data?.subtitle?.subtitles || data?.subtitles || []).map((track, index) => ({
      id: String(track.id ?? track.id_str ?? `subtitle-${index}`),
      baseUrl: String(track.subtitle_url || "").replace(/^(http:)?\/\//, "https://"),
      // Machine-made tracks are tagged "ai-zh", "ai-ja" and so on.
      languageCode: String(track.lan || "").replace(/^ai-/, ""),
      name: { simpleText: track.lan_doc || track.lan || `Subtitle ${index + 1}` },
      kind: track.type === 1 || /^ai-/.test(track.lan || "") || Number(track.ai_status) > 0 || Number(track.ai_type) > 0 ? "asr" : "standard",
    })).filter((track) => track.baseUrl);
    const title = document.querySelector("[class*='mediainfo_mediaTitle__'], h1.video-title, h1")?.textContent?.trim()
      || document.title.replace(/_哔哩哔哩.*$/, "").trim();
    const videoId = `${identity.bvid || `av${identity.aid}`}:${identity.cid}`;
    return {
      tracks,
      // DASH audio entries are bitrate encodings, not language/dub choices.
      // Do not misrepresent them as selectable audio tracks.
      audioTracks: [],
      currentAudioId: null,
      meta: {
        site: "bilibili",
        videoId,
        sourceKey: `bilibili:${videoId}`,
        title,
        lengthSeconds: getVideoEl()?.duration || null,
        canDownloadAudio: true,
        canGenerateCaptions: true,
      },
      defaultCaptionTrackIndex: 0,
    };
  }

  function parseClockTime(value, tickRate = 10000000) {
    const raw = String(value || "").trim();
    if (!raw) return 0;
    if (/ms$/.test(raw)) return parseFloat(raw) / 1000;
    if (/s$/.test(raw)) return parseFloat(raw);
    if (/t$/.test(raw)) return parseFloat(raw) / tickRate;
    const parts = raw.split(":").map(Number);
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return Number(raw) || 0;
  }

  function cuesToJson3(cues) {
    return { events: cues.filter((cue) => cue.text && cue.end > cue.start).map((cue) => ({
      tStartMs: Math.round(cue.start * 1000),
      dDurationMs: Math.max(1, Math.round((cue.end - cue.start) * 1000)),
      segs: [{ utf8: cue.text }],
    })) };
  }

  function parseWebVtt(text) {
    const blocks = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n\r?\n+/);
    const cues = [];
    for (const block of blocks) {
      const lines = block.split(/\r?\n/).filter(Boolean);
      const timingIndex = lines.findIndex((line) => line.includes("-->"));
      if (timingIndex < 0) continue;
      const timing = lines[timingIndex].match(/([^\s]+)\s+-->\s+([^\s]+)/);
      if (!timing) continue;
      const holder = document.createElement("div");
      holder.innerHTML = lines.slice(timingIndex + 1).join(" ");
      // Furigana is a reading aid, not part of the line.
      holder.querySelectorAll("rt, rp").forEach((node) => node.remove());
      const cueText = holder.textContent?.replace(/\s+/g, " ").trim() || "";
      cues.push({ start: parseClockTime(timing[1]), end: parseClockTime(timing[2]), text: cueText });
    }
    return cues;
  }

  // The spoken text of a TTML node: line breaks become spaces, and the reading
  // half of a ruby pair (furigana) is left out.
  function ttmlNodeText(node, rubyStyles) {
    let text = "";
    for (const child of Array.from(node.childNodes)) {
      const name = String(child.localName || "").toLowerCase();
      if (child.nodeType === 3 || child.nodeType === 4) text += child.nodeValue || "";
      else if (name === "br") text += " ";
      else if (name === "span" && !isTtmlReading(child, rubyStyles)) text += ttmlNodeText(child, rubyStyles);
    }
    return text;
  }

  const TTML_READING_ROLES = new Set(["text", "textContainer", "delimiter"]);
  function isTtmlReading(span, rubyStyles) {
    const role = span.getAttribute("tts:ruby");
    if (role) return TTML_READING_ROLES.has(role);
    return (span.getAttribute("style") || "").split(/\s+/).some((id) => rubyStyles.has(id));
  }

  function parseTimedTextXml(text) {
    // A copy found inside the player's own data can still be JSON-escaped.
    const source = String(text || "").replace(/\\"/g, '"').replace(/\\n/g, "\n");
    let doc = new DOMParser().parseFromString(source, "application/xml");
    // Malformed XML yields an error document; the HTML parser reads it anyway.
    if (doc.querySelector("parsererror")) doc = new DOMParser().parseFromString(source, "text/html");
    const root = doc.querySelector("tt") || doc.documentElement;
    const tickRate = Number(root?.getAttribute("ttp:tickRate") || root?.getAttribute("tickRate")) || 10000000;
    const rubyStyles = new Set();
    for (const style of Array.from(doc.querySelectorAll("style"))) {
      if (TTML_READING_ROLES.has(style.getAttribute("tts:ruby"))) rubyStyles.add(style.getAttribute("xml:id"));
    }
    // Vertical position by region, so simultaneous lines read top to bottom.
    const regionTop = new Map();
    for (const region of Array.from(doc.querySelectorAll("region"))) {
      const top = parseFloat((region.getAttribute("tts:origin") || "").trim().split(/\s+/)[1]);
      if (!Number.isNaN(top)) regionTop.set(region.getAttribute("xml:id"), top);
    }
    return Array.from(doc.querySelectorAll("p")).map((node) => {
      const start = parseClockTime(node.getAttribute("begin"), tickRate);
      const endAttr = node.getAttribute("end");
      const end = endAttr ? parseClockTime(endAttr, tickRate) : start + parseClockTime(node.getAttribute("dur"), tickRate);
      const top = regionTop.get(node.getAttribute("region"));
      return { start, end, top, text: ttmlNodeText(node, rubyStyles).replace(/\s+/g, " ").trim() };
    }).filter((cue) => cue.text).sort((a, b) =>
      a.start - b.start || (a.top === undefined || b.top === undefined ? 0 : a.top - b.top));
  }

  // Netflix's player keeps the TTML of every subtitle track it has shown inside
  // MediaSession. Reading it there needs no download URL.
  function netflixTtmlStrings(root, limit = 60000) {
    if (!root || typeof root !== "object") return [];
    const seen = new WeakSet([root]);
    const queue = [root];
    const xmls = [];
    let visited = 0;
    while (queue.length && visited++ < limit) {
      const value = queue.shift();
      let keys;
      try { keys = Object.getOwnPropertyNames(value); } catch (_) { continue; }
      for (const key of keys) {
        let child;
        try { child = value[key]; } catch (_) { continue; }
        if (typeof child === "string") {
          if (child.length > 5000 && child.includes("<tt") && child.includes("ttml")) xmls.push(child);
          continue;
        }
        if (!child || typeof child !== "object" || seen.has(child)) continue;
        // The page itself would use up the search limit.
        try { if (child instanceof Node || child.window === child) continue; } catch (_) { continue; }
        seen.add(child);
        queue.push(child);
      }
    }
    return xmls;
  }

  function netflixTtmlLanguage(xml) {
    return xml.match(/xml:lang=["']([^"']+)["']/i)?.[1] || "";
  }

  function netflixLanguageScore(candidate, wanted) {
    const a = String(candidate || "").toLowerCase().replace(/_/g, "-");
    const b = String(wanted || "").toLowerCase().replace(/_/g, "-");
    if (!a || !b) return 0;
    const base = b.split("-")[0];
    if (a === b) return 100;
    if (a === base) return 90;
    if (a.startsWith(base + "-")) return 80;
    if (b.startsWith(a + "-")) return 70;
    return 0;
  }

  function bestNetflixTtml(xmls, language) {
    let best = { xml: null, score: 0 };
    for (const xml of xmls) {
      const score = netflixLanguageScore(netflixTtmlLanguage(xml), language);
      if (score > best.score) best = { xml, score };
    }
    return best;
  }

  async function fetchNetflixMediaSessionCues(trackId) {
    const player = getNetflixPlayer();
    const mediaSession = window.netflix?.player?.MediaSession;
    const track = findNetflixTextTrack(player, trackId);
    if (!mediaSession || !track) return [];
    const language = track.bcp47 || "";
    const xmls = new Set(netflixTtmlStrings(mediaSession));
    const loaded = bestNetflixTtml(xmls, language);
    // 90 and up is the same language with no conflicting region or script.
    if (loaded.score >= 90) return parseTimedTextXml(loaded.xml);
    // Otherwise show the track briefly so the player loads it, then put the
    // viewer's own choice back.
    let previous = null;
    try { previous = player.getTimedTextTrack(); } catch (_) {}
    const countBefore = xmls.size;
    try { await player.setTimedTextTrack(track); } catch (_) { return []; }
    const deadline = Date.now() + 8000;
    while (xmls.size === countBefore && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      for (const xml of netflixTtmlStrings(mediaSession)) xmls.add(xml);
    }
    if (previous) { try { await player.setTimedTextTrack(previous); } catch (_) {} }
    const { xml } = bestNetflixTtml(xmls, language);
    return xml ? parseTimedTextXml(xml) : [];
  }

  async function fetchNetflixSubtitleFile(url, format, trackId) {
    let file = { url, format };
    if (!file.url) {
      if (netflixDownloadsUnavailableFor === netflixCurrentMovieId()) {
        throw new Error("Netflix did not provide this subtitle track. Refresh the page and try again.");
      }
      const player = getNetflixPlayer();
      let previous = null;
      try { previous = player?.getTimedTextTrack?.() || null; } catch (_) {}
      try {
        file = await requestNetflixTrackDownload(trackId);
      } finally {
        if (previous) { try { await player.setTimedTextTrack(previous); } catch (_) {} }
      }
    }
    const response = await fetch(file.url);
    if (!response.ok) throw new Error(`Caption request returned ${response.status}`);
    const text = await response.text();
    return file.format?.startsWith("webvtt") || /^\uFEFF?WEBVTT/.test(text.trim()) ? parseWebVtt(text) : parseTimedTextXml(text);
  }

  // The player's own copy first, the download URL second. Requests run one at a
  // time, because each can switch the player's subtitle track.
  const netflixCueCache = new Map();
  let netflixSubtitleQueue = Promise.resolve();
  function fetchNetflixCaptions(url, format, trackId) {
    const run = async () => {
      const key = `${netflixCurrentMovieId()}:${trackId}`;
      if (!netflixCueCache.has(key)) {
        let cues = await fetchNetflixMediaSessionCues(trackId).catch(() => []);
        if (!cues.length) cues = await fetchNetflixSubtitleFile(url, format, trackId);
        if (!cues.length) return cuesToJson3([]);
        netflixCueCache.set(key, cues);
      }
      return cuesToJson3(netflixCueCache.get(key));
    };
    const result = netflixSubtitleQueue.then(run, run);
    netflixSubtitleQueue = result.catch(() => {});
    return result;
  }

  async function fetchCrossSiteCaptions(url, format, trackId) {
    if (SITE_KIND === "netflix") return fetchNetflixCaptions(url, format, trackId);
    const response = await fetch(url, { credentials: "include" });
    if (!response.ok) throw new Error(`Caption request returned ${response.status}`);
    const data = await response.json();
    return cuesToJson3((data?.body || []).map((cue) => ({ start: Number(cue.from) || 0, end: Number(cue.to) || 0, text: String(cue.content || "") })));
  }

  function setNetflixAudioTrack(id) {
    const player = getNetflixPlayer();
    const tracks = Array.from(player?.getAudioTrackList?.() || []);
    const track = tracks.find((candidate, index) => netflixTrackId(candidate, index, "audio") === String(id));
    if (!track) throw new Error("Netflix audio track is no longer available");
    player.setAudioTrack(track);
  }

  function seekSiteVideo(video, seconds) {
    const time = Math.max(0, Number(seconds) || 0);
    if (SITE_KIND === "netflix") {
      const player = getNetflixPlayer();
      if (player?.seek) { player.seek(Math.round(time * 1000)); return; }
    }
    video.currentTime = time;
  }

  function pauseSiteVideo(video) {
    // Never ask a host player to pause when it already reports the target
    // state; some private player APIs behave like toggles on repeated calls.
    if (video.paused) return;
    if (SITE_KIND === "netflix") {
      const player = getNetflixPlayer();
      if (player?.pause) { player.pause(); return; }
    }
    video.pause();
  }

  async function playSiteVideo(video) {
    // A hover mouseleave means "ensure playing", never "toggle playback".
    if (!video.paused && !video.ended) return;
    if (SITE_KIND === "netflix") {
      const player = getNetflixPlayer();
      if (player?.play) { await Promise.resolve(player.play()); return; }
    }
    await video.play();
  }

  // ---------- Netflix mining capture ----------
  // A port of the Migaku extension's Netflix video interface, the part card
  // mining uses (WORKING_ADDON jFNkW8z65JGnFf4B1nUyDtUkUFW.umd.cjs, prettified
  // lines 5608-5830 and 6629-7186). Logic, constants and order are Migaku's and
  // proven on Netflix; only identifiers differ. Used by captureNetflixTabMedia in
  // mining.js and nothing else.
  const netflixCapture = {
    uiHiddenStyleId: "kazura-netflix-ui-hidden-style",
    isPlaying: false,
    seekToId: 0,
    isSeeking: false,
    seekInterval: undefined,
    stopPreviewInterval: false,
  };
  if (SITE_KIND === "netflix") {
    // Migaku keeps `isPlaying` from the element's play/pause events.
    document.addEventListener("play", (event) => {
      if (event.target instanceof HTMLVideoElement) netflixCapture.isPlaying = true;
    }, true);
    document.addEventListener("pause", (event) => {
      if (event.target instanceof HTMLVideoElement) netflixCapture.isPlaying = false;
    }, true);
  }

  // Migaku's getPlayerInstance: the session player, with its seek deferred
  // until the player is no longer busy.
  function getNetflixCapturePlayer() {
    try {
      const api = netflix.appContext.state.playerApp.getAPI();
      const ids = api.videoPlayer.getAllPlayerSessionIds();
      let id = ids[0];
      if (ids.length > 1) {
        const watch = ids.find((candidate) => candidate.startsWith("watch-"));
        if (watch) id = watch;
      }
      const player = api.videoPlayer.getVideoPlayerBySessionId(id);
      if (!player) return null;
      if (!player.seekOverriden) {
        const originalSeek = player.seek;
        player.seek = (ms) => {
          if (netflixCapture.seekInterval) clearInterval(netflixCapture.seekInterval);
          netflixCapture.seekInterval = setInterval(() => {
            const busy = player.getBusy();
            if (busy !== null) return;
            clearInterval(netflixCapture.seekInterval);
            originalSeek(ms);
          }, 10);
        };
      }
      player.seekOverriden = true;
      return player;
    } catch {
      return null;
    }
  }

  function getNetflixPlaybackTimeMs() {
    const video = getVideoEl();
    if (!video) return;
    return Math.floor(video.currentTime * 1000);
  }

  function getNetflixDidSeek(targetMs, nowMs) {
    const diff = Math.abs(targetMs - nowMs);
    const isBehind = targetMs < nowMs;
    return netflixCapture.isPlaying || isBehind ? diff <= 100 : diff <= 1;
  }

  // payload.time is milliseconds.
  function netflixCaptureSeek({ time: targetMs }) {
    const seekId = ++netflixCapture.seekToId;
    netflixCapture.isSeeking = true;
    return new Promise((resolve) => {
      const player = getNetflixCapturePlayer();
      player.seek(targetMs);
      let attempts = 0;
      const poll = setInterval(() => {
        if (netflixCapture.seekToId !== seekId) {
          clearInterval(poll);
          resolve({ status: "aborted", seekTarget: targetMs });
          return;
        }
        const nowMs = Math.floor(getNetflixPlaybackTimeMs() ?? 0);
        if (getNetflixDidSeek(targetMs, nowMs)) {
          clearInterval(poll);
          netflixCapture.isSeeking = false;
          resolve({ status: "success", seekTarget: targetMs, seekResult: nowMs });
        } else if (attempts > 1000) {
          clearInterval(poll);
          netflixCapture.isSeeking = false;
          resolve({ status: "failed", seekTarget: targetMs, seekResult: nowMs });
        }
        attempts++;
      }, 10);
    });
  }

  // Runs `action`, polls `condition` every 10ms, re-runs `action` every second
  // and gives up quietly after five.
  function ensureNetflixPlaybackState(action, condition) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      let lastTry = startedAt;
      action();
      const poll = setInterval(() => {
        if (Date.now() - startedAt >= 5000) { clearInterval(poll); resolve(); return; }
        if (condition()) { clearInterval(poll); resolve(); return; }
        if (Date.now() - lastTry >= 1000) { action(); lastTry = Date.now(); }
      }, 10);
    });
  }

  function netflixCapturePause() {
    const player = getNetflixCapturePlayer();
    return ensureNetflixPlaybackState(() => player.pause(), () => getVideoEl().paused);
  }

  function getNetflixVideoPlayerData() {
    const video = getVideoEl();
    const rect = video.getBoundingClientRect();
    return {
      videoHeight: video.videoHeight,
      videoWidth: video.videoWidth,
      playerBoundingRect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      pixelRatio: window.devicePixelRatio,
      playbackRate: video.playbackRate,
    };
  }

  function awaitNetflixVideoToFinishLoading(callback) {
    const player = getNetflixCapturePlayer();
    const poll = setInterval(() => {
      if (player.getBusy() === null) {
        clearInterval(poll);
        callback();
      }
    }, 50);
  }

  async function netflixSeekAwaitLoadAndPlay(payload) {
    await netflixCapturePause();
    const { status, seekTarget, seekResult } = await netflixCaptureSeek(payload);
    if (status !== "success") return { status, seekTarget, seekResult };
    return new Promise((resolve) => {
      const player = getNetflixCapturePlayer();
      awaitNetflixVideoToFinishLoading(function tryPlay(attempt = 1) {
        try { player.play(); } catch (_) {}
        if (attempt > 6000) {
          console.error("video failed to load after 60 seconds, card creation aborted");
          resolve({ status: "failed", seekTarget, seekResult });
          return;
        }
        const video = getVideoEl();
        if (video && !video.paused) resolve({ status: "success", seekTarget, seekResult });
        else setTimeout(() => tryPlay(attempt + 1), 10);
      });
    });
  }

  function stopNetflixPreviewingAnotherShow() {
    if (netflixCapture.stopPreviewInterval) return;
    netflixCapture.stopPreviewInterval = setInterval(() => {
      const credits = document.querySelector('[data-uia="watch-credits-seamless-button"]');
      if (credits) {
        credits.click();
        if (netflixCapture.stopPreviewInterval) clearInterval(netflixCapture.stopPreviewInterval);
        netflixCapture.stopPreviewInterval = false;
      }
      if (document.getElementsByClassName("PlayerSpace")[0]) {
        document.getElementsByClassName("originalsBackgroundAutoplayTrailer")[0].click();
        if (netflixCapture.stopPreviewInterval) clearInterval(netflixCapture.stopPreviewInterval);
        netflixCapture.stopPreviewInterval = false;
      }
    }, 200);
  }

  // Sent right before recording, so the tab screenshot has no Netflix chrome.
  function hideNetflixVideoUI() {
    stopNetflixPreviewingAnotherShow();
    let style = document.getElementById(netflixCapture.uiHiddenStyleId);
    if (!style) {
      style = document.createElement("style");
      style.id = netflixCapture.uiHiddenStyleId;
      document.head.appendChild(style);
    }
    style.textContent = `
      .watch-video--bottom-controls-container,
      .watch-video--back-container,
      .watch-video--flag-container,
      .watch-video--skip-content,
      .evidence-overlay,
      .SeamlessControls--container {
        opacity: 0;
        pointer-events: none;
      }
    `;
  }

  function displayNetflixVideoUI() {
    const style = document.getElementById(netflixCapture.uiHiddenStyleId);
    if (style) style.textContent = "";
    if (netflixCapture.stopPreviewInterval) {
      clearInterval(netflixCapture.stopPreviewInterval);
      netflixCapture.stopPreviewInterval = false;
    }
  }

  // Migaku puts the controls back when the pointer re-enters the player rather
  // than when recording ends; the next pointer movement stands in for that.
  function displayNetflixVideoUIOnPointer() {
    document.addEventListener("mousemove", displayNetflixVideoUI, { once: true, capture: true });
  }

  function cancelCueReplay(video) {
    if (video?.__kazuraCueReplayFrame == null) return;
    cancelAnimationFrame(video.__kazuraCueReplayFrame);
    delete video.__kazuraCueReplayFrame;
  }

  // HTML-scrape fallback for SPA navigations where window.ytInitialPlayerResponse
  // isn't yet refreshed. Use the same refresh pattern described in the notes.
  async function fetchTracksByScrape(videoId) {
    if (!videoId) return [];
    try {
      const html = await fetch(`/watch?v=${videoId}`, { credentials: "include" }).then((r) => r.text());
      const m = html.match(/"captionTracks":(\[[\s\S]+?\]),/);
      if (!m) return [];
      return JSON.parse(m[1]);
    } catch (_) {
      return [];
    }
  }

  // PoToken cache keyed by videoId — tokens are content-bound, so each video
  // needs its own. Tokens live ~5 min.
  const _poTokenCache = new Map();

  // Generate a YouTube Proof-of-Origin Token via BotGuard using bgutils-js.
  // bgutils.bundle.js is injected before this script and sets window.BG.
  // We use useYouTubeAPI:true so all requests go to youtube.com (same-origin).
  // identifier MUST be the videoId (content binding) — using visitor_data here
  // mints a session token that YouTube silently rejects on timedtext / videoplayback
  // (empty 200 response). This was the root cause of EMPTY_CAPTION_RESPONSE.
  async function getPoToken(videoId) {
    if (!videoId) throw new Error("getPoToken requires a videoId");
    const cached = _poTokenCache.get(videoId);
    if (cached && Date.now() < cached.expiry) return cached.token;

    if (!window.BG) throw new Error("bgutils not ready");

    const bgConfig = {
      fetch: (...a) => fetch(...a),
      globalObj: globalThis,
      identifier: videoId,
      requestKey: "O43z0dpjhgX20SCx4KAo",
      useYouTubeAPI: true,
    };

    const challenge = await window.BG.Challenge.create(bgConfig);
    if (!challenge?.program) throw new Error("BotGuard challenge unavailable");

    const { poToken } = await window.BG.PoToken.generate({
      program: challenge.program,
      globalName: challenge.globalName,
      bgConfig,
    });

    _poTokenCache.set(videoId, { token: poToken, expiry: Date.now() + 5 * 60 * 1000 });
    return poToken;
  }

  // Lazy InnerTube client via youtubei.js (window.Innertube set by youtubei.bundle.js).
  // Used for reading captions (GET_TRANSCRIPT_INNERTUBE, below) and nothing
  // else: it installs no eval shim and never deciphers a stream. Caption
  // generation's audio comes from source-audio.js (SABR replay, then the
  // media-buffer capture). One session is kept per videoId, content-bound
  // with a PoToken when one is available.
  let _innertubeReady = null;
  let _innertubeVideoId = null;
  async function ensureInnertube(videoId) {
    if (_innertubeVideoId !== videoId) {
      _innertubeReady = null;
      _innertubeVideoId = videoId;
    }
    if (_innertubeReady) return _innertubeReady;
    const YT = window.Innertube;
    const Cls = YT?.default ?? YT?.Innertube;
    if (!Cls?.create) throw new Error("youtubei.js not loaded");
    // youtubei.js logs — at length, with a generated class body — every time
    // YouTube's response contains a renderer its parser has not been taught
    // yet, and it logs the "not found" case at ERROR, so it lands in the
    // extension's error list too (PlayerErrorCommand, on every TV player
    // response, as of September 2026). Those are noise here: we read a handful
    // of known fields, and an unparsed renderer never changes what we do.
    // Anything that matters throws, and the throw is what gets reported.
    try { YT?.Log?.setLevel?.(YT.Log.Level.NONE); } catch (_) {}
    const opts = {
      fetch: (...a) => fetch(...a),
      visitor_data: window.ytcfg?.get?.("VISITOR_DATA") || undefined,
      cookie: document.cookie,
    };
    if (videoId) {
      try { opts.po_token = await getPoToken(videoId); } catch (_) {}
    }
    _innertubeReady = Cls.create(opts);
    return _innertubeReady;
  }

  // Fetch a caption track in the page world, where YouTube's own auth /
  // visitor-id state lives. Forces JSON3 + `&c=WEB` (selects
  // the client identity bucket YouTube expects from web players).
  // Also appends `&pot=<token>` via BotGuard (required since 2023 for most
  // tracks). YouTube's "empty 200" response means PoToken was rejected or
  // still missing; the caller falls back to the InnerTube transcript path
  // (GET_TRANSCRIPT_INNERTUBE) below.
  async function fetchCaptions(baseUrl, videoId) {
    if (!baseUrl) throw new Error("Missing caption URL");
    // Rewrite host to same-origin so cookies/origin always match.
    let urlStr = baseUrl.replace(/^https?:\/\/(www\.|m\.)?youtube\.com/, location.origin);
    const url = new URL(urlStr, location.origin);
    url.searchParams.set("fmt", "json3");
    // Force c=WEB to match the client the PoToken was minted under — without
    // this, YouTube can't validate the token and returns an empty 200, the
    // exact EMPTY_CAPTION_RESPONSE symptom.
    url.searchParams.set("c", "WEB");

    // Try to get a PoToken bound to this video. Capture the failure reason so
    // we can surface it if YouTube ends up returning the empty-200 sentinel.
    //
    // Deliberately not logged here. BotGuard fails routinely and harmlessly
    // (`PMD:Undefined`, `VM not found` — YouTube rotating the challenge payload),
    // and a token we failed to mint only matters if the request it was for comes
    // back empty. The reason rides along in the EMPTY_CAPTION_RESPONSE message
    // below, which the content script logs once and shows the user; warning here
    // as well reported the same failure twice for every attempt, including the
    // ones a fallback went on to recover.
    let potError = null;
    try {
      const pot = await getPoToken(videoId);
      if (pot) url.searchParams.set("pot", pot);
      else potError = "getPoToken returned empty";
    } catch (e) {
      potError = e?.message || String(e);
    }

    const res = await fetch(url.toString(), { credentials: "include" });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 120) || "(empty body)"}`);
    }
    if (!text.trim()) {
      // Empty 200 = PoToken missing or rejected. Include the PoToken error
      // (if any) so the user-facing message tells us which step broke.
      const detail = potError ? ` (PoToken: ${potError})` : "";
      throw new Error("EMPTY_CAPTION_RESPONSE" + detail);
    }
    try {
      return JSON.parse(text);
    } catch (_) {
      throw new Error("Unexpected caption response format: " + text.slice(0, 80));
    }
  }

  // Chunked base64. btoa(String.fromCharCode.apply(...)) blows the argument-list
  // limit above ~1 MB, so walk the buffer in 8 KB slices.
  async function blobToBase64(blob) {
    const uint8 = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    const CHUNK = 8192;
    for (let i = 0; i < uint8.length; i += CHUNK) {
      binary += String.fromCharCode(...uint8.subarray(i, i + CHUNK));
    }
    return btoa(binary);
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.__kazura !== "req") return;
    const { id, action, payload } = data;
    const reply = (result, error) => {
      window.postMessage({ __kazura: "res", id, result, error }, "*");
    };

    (async () => {
      try {
        switch (action) {
          case "GET_CAPTION_TRACKS": {
            if (SITE_KIND === "netflix") {
              reply(netflixCaptionData());
              break;
            }
            if (SITE_KIND === "bilibili") {
              reply(await bilibiliCaptionData());
              break;
            }
            let tracks = getCaptionTracks();
            // Only meaningful against the tracks it was just read alongside —
            // the HTML-scrape fallback below returns a differently-ordered
            // array with no default info of its own.
            let defaultCaptionTrackIndex = tracks.length ? getDefaultCaptionTrackIndex() : null;
            const meta = getVideoMeta();
            if (!tracks.length && meta.videoId) {
              tracks = await fetchTracksByScrape(meta.videoId);
              defaultCaptionTrackIndex = null;
            }
            reply({ tracks, meta, defaultCaptionTrackIndex });
            break;
          }
          case "FETCH_CAPTIONS": {
            if (SITE_KIND !== "youtube") {
              const doc = await fetchCrossSiteCaptions(payload?.url, payload?.format, payload?.trackId);
              reply({ doc });
              break;
            }
            // videoId is required for the content-bound PoToken; fall back to
            // the current page's player response if the caller didn't pass it.
            let vid = payload?.videoId;
            if (!vid) {
              try { vid = getPlayerResponse()?.videoDetails?.videoId || null; } catch (_) {}
            }
            const doc = await fetchCaptions(payload?.url, vid);
            reply({ doc });
            break;
          }
          case "GET_TRANSCRIPT_INNERTUBE": {
            // Fetch transcript via InnerTube, trying multiple clients in order.
            // TV gives HTTP 400 on this video (TV info has no caption_tracks → params malformed),
            // WEB usually works but may need PoToken, others vary. First success wins.
            const { videoId, langName } = payload || {};
            if (!videoId) return reply(null, "Missing videoId");
            const yt = await ensureInnertube(videoId);
            const clients = ["WEB", "MWEB", "TV", "IOS", "ANDROID"];
            const errors = {};
            for (const client of clients) {
              try {
                const info = client === "WEB"
                  ? await yt.getInfo(videoId)
                  : await yt.getInfo(videoId, { client });
                const t = await info.getTranscript();
                let selected = t;
                if (langName && typeof t.selectLanguage === "function") {
                  try { selected = await t.selectLanguage(langName); } catch (_) {}
                }
                const segments = selected.transcript?.content?.body?.initial_segments || [];
                const cues = segments
                  .map((s) => ({
                    start: Number(s.start_ms) / 1000,
                    end: Number(s.end_ms) / 1000,
                    text: s.snippet?.text || s.snippet?.toString?.() || "",
                  }))
                  .filter((c) => c.text.trim());
                if (cues.length) {
                  return reply({ cues, clientUsed: client });
                }
                errors[client] = "no segments";
              } catch (e) {
                errors[client] = (e?.message || String(e)).slice(0, 120);
              }
            }
            return reply(null, "All transcript clients failed: " + JSON.stringify(errors));
          }
          case "SET_AUDIO_TRACK": {
            if (SITE_KIND === "netflix") {
              setNetflixAudioTrack(payload?.id);
              reply({ ok: true });
              break;
            }
            reply(null, "Audio track switching is unavailable on this site");
            break;
          }
          case "SEEK": {
            const v = getVideoEl();
            if (!v) return reply(null, "No video element");
            cancelCueReplay(v);
            seekSiteVideo(v, payload?.time);
            reply({ ok: true });
            break;
          }
          case "PLAY": {
            const v = getVideoEl();
            if (!v) return reply(null, "No video element");
            cancelCueReplay(v);
            if (typeof payload?.time === "number") seekSiteVideo(v, payload.time);
            playSiteVideo(v).then(() => reply({ ok: true })).catch((e) => reply(null, e?.message));
            break;
          }
          case "PLAY_RANGE": {
            const v = getVideoEl();
            if (!v) return reply(null, "No video element");
            cancelCueReplay(v);
            const start = Math.max(0, Number(payload?.start) || 0);
            const end = Math.max(start, Number(payload?.end) || start);
            seekSiteVideo(v, start);
            const stopAtEnd = () => {
              if (v.currentTime >= end - 0.015 || v.ended) {
                pauseSiteVideo(v);
                cancelCueReplay(v);
                return;
              }
              v.__kazuraCueReplayFrame = requestAnimationFrame(stopAtEnd);
            };
            playSiteVideo(v).then(() => {
              v.__kazuraCueReplayFrame = requestAnimationFrame(stopAtEnd);
              reply({ ok: true });
            }).catch((e) => reply(null, e?.message));
            break;
          }
          case "PAUSE": {
            const v = getVideoEl();
            if (!v) return reply(null, "No video element");
            cancelCueReplay(v);
            pauseSiteVideo(v);
            reply({ ok: true });
            break;
          }
          case "GET_TIME": {
            const v = getVideoEl();
            reply({ time: v ? v.currentTime : 0, paused: v ? v.paused : true });
            break;
          }
          case "NETFLIX_GET_VIDEO_PLAYER_DATA": {
            if (SITE_KIND !== "netflix") return reply(null, "Netflix capture is only available on Netflix");
            reply(getNetflixVideoPlayerData());
            break;
          }
          case "NETFLIX_HIDE_VIDEO_UI": {
            if (SITE_KIND !== "netflix") return reply(null, "Netflix capture is only available on Netflix");
            hideNetflixVideoUI();
            reply({ ok: true });
            break;
          }
          case "NETFLIX_SHOW_VIDEO_UI_ON_POINTER": {
            if (SITE_KIND !== "netflix") return reply(null, "Netflix capture is only available on Netflix");
            displayNetflixVideoUIOnPointer();
            reply({ ok: true });
            break;
          }
          case "NETFLIX_SEEK_THEN_PLAY": {
            if (SITE_KIND !== "netflix") return reply(null, "Netflix capture is only available on Netflix");
            reply(await netflixSeekAwaitLoadAndPlay({ time: Number(payload?.time) || 0 }));
            break;
          }
          case "NETFLIX_PAUSE": {
            if (SITE_KIND !== "netflix") return reply(null, "Netflix capture is only available on Netflix");
            await netflixCapturePause();
            reply({ ok: true });
            break;
          }
          case "NETFLIX_SEEK": {
            if (SITE_KIND !== "netflix") return reply(null, "Netflix capture is only available on Netflix");
            reply(await netflixCaptureSeek({ time: Number(payload?.time) || 0 }));
            break;
          }
          case "GET_NETFLIX_AUDIO_SOURCE": {
            if (SITE_KIND !== "netflix") return reply(null, "Netflix audio is only available on Netflix");
            reply(await netflixAudioSource());
            break;
          }
          case "GET_BILIBILI_IDS": {
            if (SITE_KIND !== "bilibili") return reply(null, "Bilibili ids are only available on Bilibili");
            reply(await getBilibiliIdentity());
            break;
          }
          case "RESET_CACHES": {
            // Called on SPA navigation. Drops the cached InnerTube instance
            // (which was bound to the previous video's session) and the PoToken
            // cache (already keyed per-video, but cheap to clear).
            _innertubeReady = null;
            _innertubeVideoId = null;
            _poTokenCache.clear();
            reply({ ok: true });
            break;
          }
          default:
            reply(null, "Unknown action: " + action);
        }
      } catch (e) {
        // Forward stack so the content-script ring buffer shows the real origin
        // of the throw, not just the postMessage line.
        reply(null, e?.stack || e?.message || String(e));
      }
    })();
  });

  // Notify the content script we're ready.
  window.postMessage({ __kazura: "ready" }, "*");
})();
