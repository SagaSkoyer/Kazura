// Hover-to-translate for YouTube titles.
//
// Hold Shift or Ctrl and hover any video title anywhere on youtube.com — the
// home feed, search results, the sidebar, a channel page, the watch page's own
// heading — and a small panel opens under it with the title as written and its
// translation into the user's own language underneath.
//
// Why this exists next to the card rather than inside it: content.js only ever
// mounts on a watch page, but the language wall a learner hits first is the
// *browse* page. Deciding whether a video is worth opening means reading a wall
// of titles in the target language, and there is nothing to click and no cue to
// parse yet. This is the one surface where a whole-line machine translation is
// the right answer rather than a shortcut — the reading model (parse the line,
// look up the word, mark what you know) starts once the video is open.
//
// The modifier is what keeps it from being noise: the pointer crosses dozens of
// titles on the way to anything, so an unmodified hover must do nothing at all.
// Shift and Ctrl are both accepted because neither is free on every platform —
// Ctrl is the right hand's key on Windows/Linux, Shift is the one that does not
// collide with macOS's Ctrl-click.
//
// Every translated title costs one Gemini quota unit on the first hover only:
// background.js caches per (text, target language) for the life of the service
// worker, which is what makes re-hovering the same video in the sidebar, the
// feed and the search results free. See QUICK_TRANSLATE there.
"use strict";

(function () {
  // YouTube-only. The content script also runs on Bilibili and Netflix, whose
  // browse pages have their own markup — this would need a selector list per
  // site, and neither has been asked for yet.
  if (!location.hostname.endsWith("youtube.com")) return;

  const EXTENSION_ENABLED_KEY = "kazura_extension_enabled";
  const USER_KEY = "kazura_user";

  // How long the modifier has to be held over one title before anything is
  // requested. Sweeping the pointer across a feed with Shift down crosses many
  // titles; without this each one would spend a quota unit on a title nobody
  // stopped to read.
  const HOVER_DELAY_MS = 180;
  // Leaving the title does not close the panel instantly: the panel sits
  // directly under the title with a gap, and a pointer drifting toward it
  // really does leave the element for a frame. Same reasoning as
  // HOVER_RESUME_GRACE_MS in content.js.
  const LEAVE_GRACE_MS = 140;
  // Longer than a YouTube title can be (100 characters), with headroom for the
  // markup variants that fold a second line into the same node. Matches
  // QUICK_TRANSLATE_MAX_CHARS on the server, which rejects anything longer.
  const MAX_TITLE_CHARS = 300;

  // Every markup generation YouTube currently serves a video title in. The
  // ordering does not matter — this is used with closest(), so the innermost
  // match wins and a title nested inside a lockup still resolves to one node.
  //
  // `.ytLockupMetadataViewModelTitle` is the current one: YouTube's redesigned
  // "Lockup" component (yt-lockup-view-model) is what the home feed grid,
  // channel grids and the watch-page sidebar all render through now, and its
  // classes are camelCase, not the older BEM-style
  // `yt-lockup-metadata-view-model__title` those surfaces used before. Search
  // results still render the older `ytd-video-renderer` markup with
  // `#video-title`, which is why that surface kept working while the other
  // two silently matched nothing.
  const TITLE_SELECTOR = [
    "#video-title",                                  // search / older feed markup
    "a#video-title-link",                            // watch-page related items
    "h1.ytd-watch-metadata",                         // the watch page's own title
    "#title h1 yt-formatted-string",                 // older watch-page markup
    ".ytLockupMetadataViewModelTitle",               // home feed / grid / sidebar lockups
    ".yt-lockup-metadata-view-model__title",         // pre-redesign lockups, kept as a fallback
    ".yt-lockup-metadata-view-model-wiz__title",
    "a.ytd-video-renderer #video-title",
    "yt-formatted-string#video-title",
    "#video-title-link",
  ].join(",");

  let enabled = true;
  let user = null;
  let hovered = null;       // the title element under the pointer, if any
  let openFor = null;       // the title element the panel belongs to
  let hoverTimer = null;
  let leaveTimer = null;
  let requestSeq = 0;
  let panel = null;

  // ---------- host plumbing ----------

  function bg(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(response || { ok: false, error: "No response" });
        });
      } catch (e) {
        resolve({ ok: false, error: e?.message || String(e) });
      }
    });
  }

  // The language the user reads in (`users.native_language`), not the one they
  // are learning (`lastLanguage`). Same one-field answer as
  // subtitleTargetLanguage() in content.js and player.js — see the note there.
  // A session stored before the column existed has no such field and reads as
  // English, which is what its cached translations already are.
  function targetLanguage() {
    return user?.nativeLanguage || "English";
  }

  // ---------- the title under the pointer ----------

  function titleElementFrom(node) {
    if (!(node instanceof Element)) return null;
    const match = node.closest(TITLE_SELECTOR);
    if (!match || !match.isConnected) return null;
    // Anything inside our own panel is not a page title.
    if (match.closest(".stt")) return null;
    return match;
  }

  // YouTube truncates long titles in the DOM text with a CSS line clamp but
  // keeps the whole thing in the `title` attribute, so prefer that — the point
  // of translating a title is the part that got cut off.
  function titleTextOf(el) {
    const attr = (el.getAttribute("title") || "").trim();
    const text = (el.textContent || "").replace(/\s+/g, " ").trim();
    const chosen = attr.length > text.length ? attr : text;
    return chosen.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_CHARS);
  }

  function modifierHeld(e) {
    return !!(e.shiftKey || e.ctrlKey);
  }

  // CJK unified ideographs share code points but not glyph shapes, so the
  // source line is tagged with the language the user is studying — the same
  // thing readingLanguageTag() does for subtitles in content.js and player.js.
  // A title is untagged text on a page whose own lang is the viewer's UI
  // language, so without this a Mandarin title renders from the Japanese face.
  function readingLanguageTag() {
    const value = (user?.lastLanguage || "").toLowerCase();
    if (value.startsWith("mand") || value.startsWith("chin") || value.startsWith("zh")) return "zh-Hans";
    if (value.startsWith("japan") || value.startsWith("ja")) return "ja";
    if (value.startsWith("kor") || value.startsWith("ko")) return "ko";
    return "";
  }

  // ---------- the panel ----------

  function h(tag, props, children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else node.setAttribute(k, v);
    }
    for (const child of [].concat(children || [])) {
      if (child) node.appendChild(child);
    }
    return node;
  }

  // Mounted on <body>, like the word pop-up on YouTube: a title lives inside
  // renderers that clip and transform their children, and a panel parented to
  // one would be cut off by the row it hangs out of.
  function ensurePanel() {
    if (panel && panel.isConnected) return panel;
    panel = h("div", { class: "stt", role: "tooltip" }, [
      h("div", { class: "stt__source" }),
      h("div", { class: "stt__target" }),
    ]);
    document.body.appendChild(panel);
    return panel;
  }

  const GAP = 6;
  const EDGE = 8;

  function place(anchor) {
    if (!panel?.isConnected || !anchor?.isConnected) return;
    const a = anchor.getBoundingClientRect();
    const w = panel.offsetWidth;
    const hgt = panel.offsetHeight;

    // Left-aligned with the title rather than centered on it: a title is a wide
    // block of text and the panel reads as its continuation, so their left
    // edges lining up is what makes the pairing obvious.
    let left = Math.max(EDGE, Math.min(a.left, window.innerWidth - w - EDGE));
    // Below by default — the title is usually near the top of its thumbnail
    // row, and above would cover the video it belongs to.
    let top = a.bottom + GAP;
    if (top + hgt > window.innerHeight - EDGE && a.top - hgt - GAP > EDGE) {
      top = a.top - hgt - GAP;
    }
    top = Math.max(EDGE, Math.min(top, window.innerHeight - hgt - EDGE));

    panel.style.left = Math.round(left) + "px";
    panel.style.top = Math.round(top) + "px";
  }

  function openPanel(anchor, text) {
    ensurePanel();
    openFor = anchor;
    const source = panel.querySelector(".stt__source");
    source.textContent = text;
    source.lang = readingLanguageTag();
    // The wipe: a skeleton bar with a highlight sweeping across it, held until
    // the translation lands. The panel is two lines tall either way, so the
    // result does not move the panel out from under the pointer when it
    // arrives.
    const target = panel.querySelector(".stt__target");
    target.className = "stt__target -loading";
    target.textContent = "";
    target.appendChild(h("span", { class: "stt__wipe" }));
    panel.classList.add("-open");
    place(anchor);
  }

  function fillPanel(anchor, translation, { error = false } = {}) {
    if (!panel || openFor !== anchor) return;
    const target = panel.querySelector(".stt__target");
    target.className = "stt__target" + (error ? " -error" : "");
    target.textContent = translation;
    place(anchor);
  }

  function closePanel() {
    clearTimeout(hoverTimer);
    clearTimeout(leaveTimer);
    hoverTimer = null;
    leaveTimer = null;
    openFor = null;
    // Bumped so a translation still in flight for the title we just left can
    // never paint into a panel that has been reopened for another one.
    requestSeq++;
    if (panel) {
      panel.classList.remove("-open");
      panel.style.left = "-9999px";
    }
  }

  // ---------- the flow ----------

  async function translateHovered(anchor) {
    const text = titleTextOf(anchor);
    if (text.length < 2) return;
    if (!user) {
      // Signed out there is nothing to translate into and no session to call
      // with. Stay silent rather than pinning a sign-in nag to every title
      // someone's pointer crosses; the toolbar popup is where signing in lives.
      return;
    }

    const seq = ++requestSeq;
    openPanel(anchor, text);

    const language = targetLanguage();
    const r = await bg({
      type: "QUICK_TRANSLATE",
      payload: { text, targetLanguage: language, sourceLanguage: user?.lastLanguage || "" },
    });
    if (seq !== requestSeq || openFor !== anchor) return;

    if (r?.ok && r.translation) {
      fillPanel(anchor, r.translation);
    } else {
      fillPanel(anchor, r?.error || "Translation failed", { error: true });
    }
  }

  function scheduleTranslate(anchor) {
    if (!enabled || !anchor) return;
    if (openFor === anchor) return;   // already showing this title
    clearTimeout(leaveTimer);
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => {
      if (hovered === anchor) translateHovered(anchor);
    }, HOVER_DELAY_MS);
  }

  document.addEventListener("mouseover", (e) => {
    if (!enabled) return;
    const anchor = titleElementFrom(e.target);
    if (!anchor) return;
    hovered = anchor;
    clearTimeout(leaveTimer);
    if (modifierHeld(e)) scheduleTranslate(anchor);
  }, true);

  document.addEventListener("mouseout", (e) => {
    const anchor = titleElementFrom(e.target);
    if (!anchor || anchor !== hovered) return;
    // Moving within the title's own children fires mouseout too; only a
    // pointer that has actually left the element counts.
    if (anchor.contains(e.relatedTarget)) return;
    hovered = null;
    clearTimeout(hoverTimer);
    clearTimeout(leaveTimer);
    leaveTimer = setTimeout(closePanel, LEAVE_GRACE_MS);
  }, true);

  // The modifier is usually pressed *after* the pointer has come to rest on a
  // title — that is the natural order ("what does this one say?") — so the key
  // press is a trigger in its own right, not just a flag read on mouseover.
  document.addEventListener("keydown", (e) => {
    if (!enabled || e.repeat) return;
    if (e.key === "Escape") { closePanel(); return; }
    if (e.key !== "Shift" && e.key !== "Control") return;
    if (hovered) scheduleTranslate(hovered);
  }, true);

  // Releasing the modifier deliberately does NOT close an open panel: the
  // translation was asked for, and yanking it away the moment a finger lifts
  // makes the result unreadable. Leaving the title is what closes it.

  // A click is a navigation or a menu — either way the panel is stale.
  document.addEventListener("mousedown", () => { if (openFor) closePanel(); }, true);
  window.addEventListener("scroll", () => { if (openFor) closePanel(); }, true);
  window.addEventListener("resize", () => { if (openFor) place(openFor); });
  document.addEventListener("yt-navigate-finish", () => closePanel());

  chrome.storage.local.get([EXTENSION_ENABLED_KEY, USER_KEY]).then((stored) => {
    enabled = stored[EXTENSION_ENABLED_KEY] !== false;
    user = stored[USER_KEY] || null;
  }).catch(() => {});

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes[EXTENSION_ENABLED_KEY]) {
      enabled = changes[EXTENSION_ENABLED_KEY].newValue !== false;
      if (!enabled) closePanel();
    }
    // Signing in or out elsewhere (the toolbar popup, the website) has to reach
    // this surface too, or the first hover after signing in stays silent.
    if (changes[USER_KEY]) user = changes[USER_KEY].newValue || null;
  });
})();
