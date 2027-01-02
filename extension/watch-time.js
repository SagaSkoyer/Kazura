// Shared watch-time tracker — one component, four video surfaces.
//
// YouTube, Bilibili and Netflix (extension/content.js) and the local player
// (extension/player.js) all count the same thing: seconds of video that were
// actually *playing* while Kazura was on it. Paused time, buffering, a
// video sitting on the splash screen and time before sign-in are all worth
// zero.
//
// Each surface reports its own `source`, and each source has its own column in
// `daily_stats` — the site's Stats page adds them into one "video" figure, but
// a per-location breakdown cannot be recovered from a total, so the split is
// kept all the way down to the SQL.
//
// The shape of the problem is that the thing that knows whether a video is
// playing (a page, which can be closed at any instant) is not the thing that
// can write to the database (background.js). So this is a three-stage funnel,
// and each stage exists to drop the update rate of the one below it:
//
//   surface  -> tracker (here): samples play state, accumulates milliseconds
//   tracker  -> background.js:  a message every ~30 watched seconds
//   backgrnd -> POST /video-stats: a request every ~2 minutes, from storage
//
// Nothing is a timer that must not be missed: every stage only ever *adds* to
// a running total, so a sample that arrives late is still correct, and the
// only cost of a lost stage is the seconds it was holding.
//
// Two rules keep the arithmetic honest:
//
// - Time is measured as wall-clock deltas between samples, not by counting
//   ticks. A hidden tab's timers are throttled to about 1Hz (a tab playing
//   audio is exempt from Chrome's harsher "intensive" throttling), so counting
//   ticks would undercount every backgrounded video.
// - Each delta is capped at MAX_DELTA_MS. A laptop that sleeps mid-video, or a
//   tab frozen for minutes, comes back with an enormous gap that says nothing
//   about whether the video was playing through it. The cap bounds the lie to
//   one sample's worth.
(() => {
  // How often the tracker samples on its own. Surfaces may also nudge it
  // (content.js already polls the playhead every 200ms), which only makes the
  // deltas smaller and the accounting more accurate.
  const HEARTBEAT_MS = 5000;
  // The most one sample may credit. Comfortably above HEARTBEAT_MS plus a
  // throttled tab's jitter, far below a sleep or a freeze.
  const MAX_DELTA_MS = 15000;
  // Watched seconds held in the page before handing them to background.js.
  // A tab that dies without a pagehide loses at most this much.
  const REPORT_THRESHOLD_S = 30;

  // The viewer's own calendar day, never toISOString()'s UTC one: the Stats
  // page draws local days, so a UTC date files an American evening under a
  // tomorrow the graphs do not reach yet. The website's reader posts reading
  // time on the same basis (`isoDate` in client/src/lib/stats-buckets.ts), so
  // both columns of a `daily_stats` row split on the same midnight.
  function localDate() {
    const d = new Date();
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${d.getFullYear()}-${month}-${day}`;
  }

  class WatchTimeTracker {
    /**
     * @param {object} o
     * @param {string} o.surface     "youtube" | "bilibili" | "netflix" | "player" —
     *   must match a key of Storage.VIDEO_SECONDS_COLUMNS on the server
     * @param {() => boolean} o.isPlaying  true only while video is actually playing
     * @param {() => (number|null)} o.getUserId  signed-in user, or null
     * @param {() => string} o.getLanguage  the account's language (prefsLanguage())
     */
    constructor({ surface, isPlaying, getUserId, getLanguage }) {
      this.surface = surface;
      this._isPlaying = isPlaying;
      this._getUserId = getUserId;
      this._getLanguage = getLanguage;
      // `${date}|${language}` -> milliseconds not yet reported. One tracker
      // is one surface, so the source is implicit here and attached on the way
      // out. Keyed by date as well as language so a session running across
      // midnight splits itself instead of dumping the whole evening on one day.
      this._buckets = new Map();
      // Wall clock at the last sample that saw playback, or null when stopped.
      this._since = null;
      this._stopped = false;
      this._onPageHide = () => this.report();
      this._onVisibility = () => { if (document.visibilityState === "hidden") this.sample(); };
      addEventListener("pagehide", this._onPageHide);
      document.addEventListener("visibilitychange", this._onVisibility);
      this._timer = setInterval(() => this.sample(), HEARTBEAT_MS);
    }

    /** Take a reading. Safe to call as often as the host likes. */
    sample() {
      if (this._stopped) return;
      const userId = this._getUserId();
      // Signed-out time is not counted: there is no row to add it to, and
      // banking it would credit whoever signs in next.
      const playing = !!userId && !!this._isPlaying();
      const now = Date.now();
      if (this._since != null) {
        const delta = Math.min(now - this._since, MAX_DELTA_MS);
        if (delta > 0) this._add(delta);
        this._since = playing ? now : null;
      } else if (playing) {
        this._since = now;
      }
    }

    _add(ms) {
      const key = `${localDate()}|${this._getLanguage() || "Japanese"}`;
      this._buckets.set(key, (this._buckets.get(key) || 0) + ms);
      let total = 0;
      this._buckets.forEach((v) => { total += v; });
      if (total >= REPORT_THRESHOLD_S * 1000) this.report();
    }

    /** Hand whole seconds to background.js; sub-second remainders stay here. */
    report() {
      const userId = this._getUserId();
      const entries = [];
      this._buckets.forEach((ms, key) => {
        const seconds = Math.floor(ms / 1000);
        if (seconds <= 0) return;
        const [date, language] = key.split("|");
        entries.push({ date, language, source: this.surface, seconds });
        this._buckets.set(key, ms - seconds * 1000);
      });
      if (!userId || !entries.length) return;
      try {
        chrome.runtime.sendMessage(
          { type: "REPORT_WATCH_TIME", payload: { userId, entries } },
          // The callback exists only to swallow "receiving end does not exist"
          // into lastError instead of an unhandled promise rejection.
          () => void chrome.runtime.lastError,
        );
      } catch (_) {
        // Extension reloaded under us. The seconds are gone either way; the
        // page is about to be told to refresh.
      }
    }

    /** Final reading + flush. The tracker is dead afterwards. */
    stop() {
      if (this._stopped) return;
      this.sample();
      this.report();
      this._stopped = true;
      clearInterval(this._timer);
      removeEventListener("pagehide", this._onPageHide);
      document.removeEventListener("visibilitychange", this._onVisibility);
    }
  }

  const api = {
    create(opts) { return new WatchTimeTracker(opts); },
    HEARTBEAT_MS,
    MAX_DELTA_MS,
  };

  // Classic script, shared global — same arrangement as KazuraWordPopup and
  // KazuraVideoSettings, so the content scripts and player.html both get it.
  if (typeof window !== "undefined") window.KazuraWatchTime = api;
})();
