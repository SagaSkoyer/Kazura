/* The word pop-up, shared by the YouTube card and the local player.
 *
 * This is a port of the web app's reader popover — the `<Popover>` inside
 * WordSegment in client/src/pages/document-reader.tsx. Both extension surfaces
 * used to have their own smaller panel, so clicking a word on YouTube, in the
 * player and on the website gave you three different things. There is one
 * component now, and its layout, order, iconography and behaviour follow the
 * reader:
 *
 *   headword + reading
 *   translation   (the AI's reading of the word *in this sentence*)
 *   ────────────────────────────────────────
 *   audio ▾            learn · known · block            bookmark
 *   ────────────────────────────────────────
 *   BASE FORM                                 DICTIONARY NAME ▾
 *   base form                       entry's headword · reading
 *   (half a line)
 *   1. sense  2. sense …       (on-device bundle)
 *   SURFACE FORM  (only when it differs from what was clicked)
 *   ── reserved row ──────────────── ‹ 1/5 › ────────── ★★★☆☆
 *
 * On video surfaces the pickaxe is also the mining control: one click opens the
 * media editor, while a double-click quick-mines the active cue. It also
 * remembers the mine it last ran, so a mine YouTube refused the tab recorder can
 * be replayed here the moment the permission lands — see capturePermissionNeeded
 * and the flashing cue beside the button.
 *
 * WHY IT TALKS TO THE SERVICE WORKER FOR EVERYTHING
 * On YouTube this runs in a content script, where a fetch to kazura.io is
 * an ordinary cross-origin request — host_permissions do not apply. Every call
 * therefore goes through background.js, which is also where the offscreen
 * dictionary store lives. The player could fetch directly, but sharing one path
 * keeps the two surfaces on identical code.
 */
"use strict";

(function () {
  if (window.KazuraWordPopup) return;

  // ---------- icons ----------
  // The same lucide glyphs the reader imports, inlined: an extension surface
  // has no bundler to tree-shake an icon package into.
  const svg = (body, size) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" ` +
    `fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

  const ICON = {
    volume: svg('<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>', 16),
    chevronDown: svg('<path d="m6 9 6 6 6-6"/>', 12),
    chevronLeft: svg('<path d="m15 18-6-6 6-6"/>', 12),
    chevronRight: svg('<path d="m9 18 6-6-6-6"/>', 12),
    cap: svg('<path d="M21.42 10.922a1 1 0 0 0-.019-1.838L12.83 5.18a2 2 0 0 0-1.66 0L2.6 9.08a1 1 0 0 0 0 1.832l8.57 3.908a2 2 0 0 0 1.66 0z"/><path d="M22 10v6"/><path d="M6 12.5V16a6 3 0 0 0 12 0v-3.5"/>', 16),
    check: svg('<path d="M20 6 9 17l-5-5"/>', 16),
    x: svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>', 14),
    externalLink: svg('<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>', 14),
    // Lucide's `star`, filled: the frequency band, one per step out of five.
    star: svg('<path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z"/>', 12)
      .replace('fill="none"', 'fill="currentColor"'),
    eyeOff: svg('<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/>', 16),
    pickaxe: svg('<path d="M14.531 12.469 6.619 20.38a1 1 0 1 1-3-3l7.912-7.912"/><path d="M15.686 4.314A12.5 12.5 0 0 0 5.461 2.958 1 1 0 0 0 5.58 4.71a22 22 0 0 1 6.318 3.393"/><path d="M17.7 3.7a1 1 0 0 0-1.4 0l-4.6 4.6a1 1 0 0 0 0 1.4l2.6 2.6a1 1 0 0 0 1.4 0l4.6-4.6a1 1 0 0 0 0-1.4z"/><path d="M19.686 8.314a12.501 12.501 0 0 1 1.356 10.225 1 1 0 0 1-1.751-.119 22 22 0 0 0-3.393-6.319"/>', 16),
    // Lucide's `bot`, the same glyph the video toolbars' re-parse control and
    // the website reader's carry — small, because this is the same offer
    // ("ask the model about this line") at the scale of one pop-up line.
    bot: svg('<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>', 14),
    play: '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 3 20 12 6 21 6 3"/></svg>',
    pause: '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>',
  };

  // ---------- tiny DOM helper (same shape as the hosts' own `el`) ----------
  function h(tag, props, children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null) continue;
      if (k === "class") node.className = v;
      else if (k === "style") Object.assign(node.style, v);
      else if (k === "html") node.innerHTML = v;
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
      else node.setAttribute(k, v);
    }
    for (const c of [].concat(children == null ? [] : children)) {
      if (c == null || c === false) continue;
      node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    }
    return node;
  }

  function bg(msg) {
    return new Promise((resolve) => {
      let alive = false;
      try { alive = !!chrome.runtime?.id; } catch (_) { alive = false; }
      if (!alive) { resolve({ ok: false, error: "Extension reloaded" }); return; }
      try {
        chrome.runtime.sendMessage(msg, (response) => {
          void chrome.runtime.lastError;
          resolve(response || { ok: false, error: "No response" });
        });
      } catch (e) {
        resolve({ ok: false, error: e?.message || String(e) });
      }
    });
  }

  // ---------- shared word helpers ----------

  // Frequency banding, copied from getFrequencyTier in document-reader.tsx.
  // `stars` is the band as the pop-up draws it, out of five.
  function frequencyTier(frequency) {
    if (frequency == null || !isFinite(frequency) || frequency <= 0) return null;
    const rank = `#${Number(frequency).toLocaleString()}`;
    const band = (label, stars, note) => ({ label, stars, tooltip: `${label}: ${rank} — ${note}` });
    if (frequency < 5000) return band("Very Common", 5, "needed for 90% coverage");
    if (frequency < 10000) return band("Common", 4, "needed for 95% coverage");
    if (frequency < 20000) return band("Standard", 3, "needed for 97% coverage");
    if (frequency < 30000) return band("Uncommon", 2, "needed for 98.5% coverage");
    return band("Rare", 1, "beyond 98.5% coverage");
  }

  // Wrap the target word in <t></t> so the saved row already carries the
  // highlight an Anki export needs. Port of wrapTargetInSentence.
  function wrapTargetInSentence(sentence, startChar, endChar) {
    if (sentence == null || startChar < 0 || endChar > sentence.length || endChar <= startChar) return sentence;
    return sentence.slice(0, startChar) + "<t>" + sentence.slice(startChar, endChar) + "</t>" + sentence.slice(endChar);
  }

  const STATUS_COLUMNS = ["is_known", "is_blocked", "is_learning", "is_pre_learned", "should_underline"];

  // Copy of the five status columns, so a failed toggle can be put back exactly
  // as it was rather than re-derived — the reader keeps a snapshot for the same
  // reason (its onError restores what onMutate captured).
  function snapshotStatus(parsed) {
    const snap = {};
    for (const key of STATUS_COLUMNS) if (Array.isArray(parsed[key])) snap[key] = parsed[key].slice();
    return snap;
  }

  function restoreStatus(parsed, snap) {
    for (const key of STATUS_COLUMNS) if (snap[key]) parsed[key] = snap[key];
  }

  /* Flip a word's list membership in a parse result, in place.
   *
   * Mirrors the reader's optimistic onMutate, which in turn mirrors the
   * server's storage.toggle_word_with_exclusivity: the three lists are mutually
   * exclusive, and moving into any of them clears pre-learned. Every index
   * sharing the base form is updated, so the same word elsewhere in the line
   * restyles too.
   */
  function applyWordToggle(parsed, index, listType) {
    const base = parsed?.base_forms?.[index];
    if (!base) return;
    const n = parsed.base_forms.length;
    const col = (key, fill) => {
      if (!Array.isArray(parsed[key])) parsed[key] = new Array(n).fill(fill);
      return parsed[key];
    };
    const known = col("is_known", false);
    const blocked = col("is_blocked", false);
    const learning = col("is_learning", false);
    const preLearned = col("is_pre_learned", false);
    const underline = col("should_underline", true);

    for (let i = 0; i < n; i++) {
      if (parsed.base_forms[i] !== base) continue;
      const wasKnown = !!known[i];
      const wasBlocked = !!blocked[i];
      const wasLearning = !!learning[i];

      let nextKnown = wasKnown, nextBlocked = wasBlocked, nextLearning = wasLearning;
      if (listType === "known") {
        nextKnown = !wasKnown;
        if (nextKnown) { nextBlocked = false; nextLearning = false; }
      } else if (listType === "blocked") {
        nextBlocked = !wasBlocked;
        if (nextBlocked) { nextKnown = false; nextLearning = false; }
      } else {
        nextLearning = !wasLearning;
        if (nextLearning) { nextKnown = false; nextBlocked = false; }
      }

      known[i] = nextKnown;
      blocked[i] = nextBlocked;
      learning[i] = nextLearning;
      if (nextKnown || nextBlocked || nextLearning) preLearned[i] = false;
      underline[i] = !nextKnown && !nextBlocked;
    }
  }

  // ---------- placement ----------
  // Radix anchors the reader's popover centred above the word (side="top") and
  // flips it when it would leave the viewport. Same rules here, against either
  // the viewport (YouTube, where the panel is portalled to <body>) or the
  // container the host gave us (the player, whose stage must own it so the
  // panel survives fullscreen). Preferring "top" everywhere keeps the panel
  // clear of on-page controls (YouTube's scrubber/toolbar, the player's own
  // controls) that sitting below would otherwise cover.
  const GAP = 6;
  const EDGE = 8;

  function place(node, anchor, container, prefer) {
    if (!node.isConnected || !anchor?.isConnected) return;
    const a = anchor.getBoundingClientRect();
    const viewport = container === document.body;
    const cr = viewport
      ? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
      : container.getBoundingClientRect();
    const w = node.offsetWidth;
    const hgt = node.offsetHeight;

    let left = a.left + a.width / 2 - w / 2 - cr.left;
    left = Math.max(EDGE, Math.min(left, Math.max(EDGE, cr.width - w - EDGE)));

    const below = cr.top + cr.height - a.bottom;
    const above = a.top - cr.top;
    let side = prefer === "top" ? "top" : "bottom";
    if (side === "bottom" && below < hgt + GAP && above > below) side = "top";
    else if (side === "top" && above < hgt + GAP && below > above) side = "bottom";

    let top = (side === "bottom" ? a.bottom + GAP : a.top - hgt - GAP) - cr.top;
    top = Math.max(EDGE, Math.min(top, Math.max(EDGE, cr.height - hgt - EDGE)));

    node.style.position = viewport ? "fixed" : "absolute";
    node.style.left = Math.round(left) + "px";
    node.style.top = Math.round(top) + "px";
  }

  // ---------- the open pop-up ----------
  // Only ever one, exactly like the reader, which closes every other word's
  // popover on tap.
  let live = null;

  function close() {
    if (!live) return;
    const it = live;
    live = null;
    it.stopAudio();
    document.removeEventListener("mousedown", it.onOutside, true);
    document.removeEventListener("keydown", it.onKey, true);
    window.removeEventListener("resize", it.reposition, true);
    window.removeEventListener("scroll", it.reposition, true);
    if (it.scrollParent) it.scrollParent.removeEventListener("scroll", it.reposition);
    it.node.remove();
    // The dictionary switcher parks a capture-phase listener on `document`
    // while it is open; the panel going away has to take it with it.
    try { it.closeDictPicker?.(); } catch (_) {}
    try { it.onClose?.(); } catch (_) {}
  }

  function isOpen() { return !!live; }

  // Tab-recording permission, driven from mining.js. Both return whether the
  // open pop-up took the call: a panel that has been closed (or was never a
  // mining surface) answers false, and the caller falls back to its own alert.
  function capturePermissionNeeded(message) {
    return !!live?.capturePermissionNeeded?.(message);
  }
  function capturePermissionGranted() {
    return !!live?.capturePermissionGranted?.();
  }

  function currentIndex() { return live ? live.index : null; }
  function currentNode() { return live ? live.node : null; }
  function currentDictionaryDefinition() { return live?.dictionaryDefinition || ""; }

  /* The gloss the open panel is showing for its word.
   *
   * The mining paths read it from here for the same reason they read the
   * dictionary definition from here: it is what the user is looking at, and a
   * mined card should carry that rather than re-derive it. Empty when nothing
   * is open, or when this cue has not been glossed. */
  function currentContextGloss() { return live?.contextGloss || ""; }

  // Called by the host after it has repainted the line: the old anchor span was
  // thrown away with the innerHTML, so hand us the fresh one.
  function reanchor(anchor) {
    if (!live || !anchor) return;
    live.anchor = anchor;
    live.reposition();
  }

  /* Open the pop-up for one word.
   *
   * opts:
   *   anchor            the word's element
   *   container         where the panel is mounted (document.body, or the
   *                     player stage so it survives fullscreen)
   *   scrollParent      optional element whose scrolling should reposition it
   *   prefer            "top" (default everywhere — sitting above the word
   *                     keeps the panel clear of on-page controls) or "bottom"
   *   theme             "default" | "dark" | "ereader"
   *   parsed, index     the parse result and which word in it
   *   selection         optional {text, startChar, endChar} — a base form the
   *                     user named themselves by shift-dragging across the
   *                     line (extension/word-selection.js). The parse is NOT
   *                     touched: this replaces the lemma the panel looks up,
   *                     toggles and mines, and nothing else. `index` is then
   *                     the token the selection sits on, which is what still
   *                     supplies the contextual gloss and the anchor.
   *   language, userId
   *   onQuickMine(), onEditMine()
   *                     optional video mining actions bound to the pickaxe
   *   onRequestGloss()  optional; when present the gloss line is shown fuzzed
   *                     behind a robot instead of "No translation available",
   *                     and pressing it calls this. Must resolve to an
   *                     annotated parse of the same cue (or null). The video
   *                     surfaces pass it; the reader does not, because there
   *                     an absent gloss means the word has none.
   *   pendingParse      optional promise of an annotated parse already in
   *                     flight for this cue (the toolbar's robot), so the
   *                     reading and base-form rows wipe rather than lie
   *   onParseUpgrade(parsed, index)
   *                     host repaints its line for a new tokenization; return
   *                     the new anchor element
   *   onStatusChange(parsed, index, listType)
   *                     host repaints its words; return the new anchor element
   *   onOpen(), onClose()
   */
  function open(o) {
    close();

    const p = o.parsed || {};
    const i = o.index;

    /* Everything read out of the parse for the clicked token.
     *
     * These are `let`, not `const`, because the parse can be upgraded under an
     * open panel. On the video surfaces a cue is tokenized locally first
     * (extension/tokenize-local.js) — real tokens, no readings, no glosses, no
     * lemmas — and clicking a word is what fetches the annotated parse. When it
     * lands, `applyParse` below rewrites `p` in place and re-reads all of this.
     *
     * `item.index` rather than the captured `i` is what indexes them after the
     * first read: the two tokenizations need not agree on token boundaries, so
     * an upgrade can move the clicked word to a different index.
     */
    let word = "", reading = "", translation = "", baseForm = "", surfaceForm = "";
    let sentenceId = null;
    /* The line, and the span of it this panel is about.
     *
     * Outer bindings rather than locals of readParse, because three things
     * outside it need them: the mining prewarm (which is keyed on the base
     * form and the line), the bookmark's `savedSentenceTarget` (which wraps
     * the span in <t></t>), and the mined card's <b>. With a manual selection
     * they are the SELECTED span, not the token's — that is the whole point of
     * the override, and it is why they are read here rather than looked up
     * from the parse at each use.
     */
    let display = "", startChar = null, endChar = null;
    /* Whether a selection covers exactly its anchor token's span — re-derived
     * on every readParse, since a parse landing under the panel can re-cut the
     * line and change the answer. It is what decides whether a reading applies
     * (below) and whether a mined card gets one (`wordOverride`). */
    let selectionIsExact = false;

    /* A manually chosen base form: the user shift-dragged across the line and
     * named the word themselves (extension/word-selection.js).
     *
     * The parse is left alone — see that file for why — so everything the
     * panel does with a lemma reads these locals instead: the dictionary, the
     * pronunciation, the community rank, the four word-state lists and the
     * card. `selection.index` is still a real token position, which is what
     * keeps the contextual gloss, the mining paths and the anchor working.
     */
    const selection = o.selection?.text ? o.selection : null;

    /* The selection's offsets, checked against the line they index into.
     *
     * They are the line's own coordinates, and a parse that lands under an
     * open panel brings its own `sentence_display` — normally the identical
     * string, but a server that trimmed or normalized it would leave these
     * pointing at the wrong characters, and they are what the card's <b> is
     * cut with. So the span is confirmed by reading it back, and re-found by
     * text when it does not match. Unfindable text keeps the original offsets:
     * a stale span is no worse than the wrong one, and the headword is
     * `selection.text` either way.
     */
    function selectionSpanIn(line) {
      const { startChar: from, endChar: to, text } = selection;
      if (line.slice(from, to) === text) return [from, to];
      const found = line.indexOf(text);
      return found < 0 ? [from, to] : [found, found + text.length];
    }

    function readParse() {
      const idx = item ? item.index : i;
      display = p.sentence_display || o.sentenceText || "";
      const tokenStart = p.surface_form_start_char?.[idx];
      const tokenEnd = p.surface_form_end_char?.[idx];
      const tokenSurface = (tokenStart != null && tokenEnd != null)
        ? display.substring(tokenStart, tokenEnd)
        : (o.anchor?.textContent || "");
      sentenceId = p.sentence_id ?? null;
      if (selection) {
        word = selection.text;
        baseForm = selection.text.normalize("NFKC");
        [startChar, endChar] = selectionSpanIn(display);
        /* The meaning of the SPAN, not of the token it is anchored to: every
         * token the selection touches, joined. A selection covering two tokens
         * is exactly the case where the tokenizer split a word, and answering
         * with half of it would be silently wrong — see spanGloss in
         * extension/word-selection.js. Identical to the token's own gloss when
         * the selection sits inside one token, which is the common case. */
        translation = window.KazuraWordSelection?.spanGloss?.(p, startChar, endChar) || "";
        /* The parse's own idea of the word, kept as the Surface Form row: the
         * user has just said it was wrong, and showing what was overridden is
         * how they can tell the override took. It hides itself when the two
         * agree (paintRefs), which is the case where the selection only
         * confirmed the tokenizer. */
        surfaceForm = tokenSurface;
        /* A reading belongs to a string, not to a position, so the token's is
         * only the selection's when the two are the same span. Anything else —
         * half a token, or two of them — would be furigana for a word that is
         * not on the panel. */
        selectionIsExact = selection.startChar === tokenStart && selection.endChar === tokenEnd;
        reading = selectionIsExact ? (p.word_readings?.[idx] || "") : "";
      } else {
        word = tokenSurface;
        startChar = tokenStart;
        endChar = tokenEnd;
        translation = p.word_translation?.[idx] || "";
        reading = p.word_readings?.[idx] || "";
        baseForm = p.base_forms?.[idx] || "";
        surfaceForm = p.surface_forms?.[idx] || "";
      }
      // Mirrored onto `item` so the mining paths can read the gloss back off
      // the open panel — see `currentContextGloss`.
      if (item) item.contextGloss = translation;
    }

    // `item` does not exist yet on this first read; readParse falls back to `i`.
    let item = null;
    readParse();

    /* Two independent waits, because two different things can be in flight and
     * they fill different parts of the panel.
     *
     * `awaitingGloss` — the fuzzed gloss has been pressed and the cue's
     * glosses are on their way (`onRequestGloss` -> /api/video/gloss-cue).
     *
     * `awaitingParse` — a whole annotated parse is coming, either from that
     * same press (it returns one) or from the toolbar's robot. That is the
     * only thing that can supply a reading or a real lemma, so those two
     * sections wipe only while it is outstanding. Opening the panel never sets
     * either: without a parse coming, an empty reading means the panel is not
     * going to get one, and wiping forever would be a lie.
     *
     * `glossRequested` is what stops a second press queueing a second request
     * while the first is in flight. It is released again if nothing came back,
     * so a failed lookup can be retried rather than leaving a dead control.
     */
    let awaitingGloss = false;
    let awaitingParse = !!(p.local_tokenized && o.pendingParse);
    let glossRequested = false;
    /* Set when a press came back with nothing. Without it a failed lookup is
     * indistinguishable from one that was never made — the wipe stops and the
     * fuzz returns, which reads as "the click did not register" rather than
     * "that did not work". The control stays pressable either way. */
    let glossFailed = false;

    /* Whether this surface can buy the gloss at all.
     *
     * The video surfaces pass `onRequestGloss` and get the fuzzed line; the
     * reader and Quick Reader do not, because there the cue arrives parsed and
     * an empty gloss means the word has none. So the absence of the callback
     * is what selects "No translation available" over the fuzz.
     */
    const canRequestGloss = typeof o.onRequestGloss === "function";

    const language = o.language || "";
    const languageValue = language.toLowerCase();
    const languageTag = languageValue.startsWith("zh") || languageValue.startsWith("mand") || languageValue.startsWith("chin")
      ? "zh-Hans"
      : languageValue.startsWith("ja") || languageValue.startsWith("jp") || languageValue.startsWith("japan")
        ? "ja"
        : languageValue.startsWith("ko") || languageValue.startsWith("kr") || languageValue.startsWith("korean")
          ? "ko"
          : "";
    /* Whether this language's tokens carry a reading at all.
     *
     * Only the logographic scripts do: a reading answers "how is this
     * pronounced?" for a script that does not say so, and hangul, Cyrillic,
     * Devanagari and the Latin alphabet all already say so. Korean's
     * romanization and the Latin languages' verbatim copy of the surface form
     * were noise on this panel, so the server no longer asks for either — see
     * READING_LANGUAGES in python-server/gemini_client.py, and the same test in
     * the reader's WordSegment (client/src/pages/document-reader.tsx). One
     * rule, three places; change them together.
     *
     * This is a display gate as well as a request gate, deliberately: parses
     * stored before the change still hold readings, and `sentences` rows are
     * content-hashed and shared, so those rows are not re-parsed. Without the
     * check here a Korean line cached last week would still paint one.
     */
    const hasReading = languageTag === "ja" || languageTag === "zh-Hans";

    /* The user's "Hide Word Reading" preference (`user_preferences.hide_reading`,
     * the same row the website reader honours).
     *
     * Strictly a display gate, and a different question from `hasReading`
     * above: that one says the language HAS no reading, this one says the user
     * does not want to look at one. So the reading is still requested, still
     * stored on the parse, and still lands in the Anki card's Reading field —
     * someone who does not want furigana while reading may well want it on the
     * card. Only this panel's line goes away, which is why the skeleton is
     * suppressed with it: a wipe for a row that will never paint is a lie
     * about what is coming.
     */
    const readingVisible = hasReading && !o.hideReading;

    const userId = o.userId || null;
    const mediaMining = typeof o.onQuickMine === "function";
    const mineEnabled = mediaMining && o.mineEnabled !== false;

    const node = h("div", {
      class: "swp",
      "data-swp-theme": o.theme || "dark",
      "data-swp-language": languageTag,
    });

    // --- header nodes, painted by paintHead() -----------------------------
    const wordEl = h("p", { class: "swp__word", lang: languageTag });
    const readingEl = h("p", { class: "swp__reading", lang: languageTag });
    const contextEl = h("p", { class: "swp__value swp__context" });

    /* The loading wipe, `.sntc-skel` — the same treatment the mine-card editor
     * and the website reader use, so "this is coming" looks identical wherever
     * the user meets it. `--swp-skel-w` is the caller's width guess for the
     * string that is coming, so the panel does not resize when it arrives.
     */
    const skel = (width) => {
      const bar = h("span", { class: "sntc-skel swp__skel" });
      // setProperty, not h()'s `style` — that assigns onto element.style, which
      // silently ignores custom properties.
      bar.style.setProperty("--swp-skel-w", width);
      return bar;
    };

    // A section shows its skeleton only while a fetch could still fill it in.
    // Once the parse has landed, an empty reading means the word HAS no
    // reading, and wiping forever would be a lie.
    function paintHead() {
      wordEl.textContent = word;
      // A reading is a furigana-style line under the word. It paints only when
      // the language has one and the user wants to see it (see readingVisible
      // above). Within Japanese and Mandarin plenty of individual words still
      // have none, so an empty one is hidden rather than left as a blank row.
      // Assigning textContent also clears any skeleton left from a previous
      // paint, so each branch below starts from an empty node.
      if (readingVisible && reading) {
        readingEl.textContent = reading;
        readingEl.classList.remove("swp__hidden");
      } else if (readingVisible && awaitingParse) {
        readingEl.textContent = "";
        readingEl.appendChild(skel("5em"));
        readingEl.classList.remove("swp__hidden");
      } else {
        readingEl.textContent = "";
        readingEl.classList.add("swp__hidden");
      }

      if (translation) {
        contextEl.textContent = translation;
        contextEl.classList.remove("swp__context--ask");
      } else if (awaitingGloss || awaitingParse) {
        contextEl.textContent = "";
        contextEl.classList.remove("swp__context--ask");
        contextEl.appendChild(skel("11em"));
      } else if (canRequestGloss) {
        contextEl.textContent = "";
        contextEl.classList.add("swp__context--ask");
        contextEl.appendChild(glossFailed ? glossRetry() : glossAsk());
      } else {
        contextEl.textContent = "No translation available";
        contextEl.classList.remove("swp__context--ask");
      }
    }

    /* The gloss, not bought yet.
     *
     * Nothing is hidden behind this — there is no gloss to reveal — so the
     * blurred text is filler standing in for the answer, at roughly its
     * length, so the panel does not jump when the real one lands. The
     * treatment is the subtitle overlay's blurred translation line
     * (`.subov__secondary.-blur` / `.s-translation.-blur`), which is where the
     * user has already learned that a blur means "this is here when you want
     * it"; the robot on top is what says the wanting costs a model call.
     *
     * The whole line is the button rather than just the glyph: it is a single
     * offer, and a 14px target floating over text is a target people miss.
     */
    function glossAsk() {
      return h("button", {
        class: "swp__gloss-ask",
        type: "button",
        title: "Word meaning in context",
        "aria-label": "Word meaning in context",
        onclick: (e) => { e.stopPropagation(); requestGloss(); },
      }, [
        // The robot is centred on the fuzz, not on the button: the button is
        // full-width for the click target, the filler is only as wide as its
        // text, and the glyph belongs over the blur it is offering to lift.
        // That is what this wrapper is for — it shrinks to the fuzz and gives
        // the absolutely-positioned robot that box to centre in.
        h("span", { class: "swp__gloss-fuzzwrap" }, [
          h("span", { class: "swp__gloss-fuzz", "aria-hidden": "true" }, "meaning in context"),
          h("span", { class: "swp__gloss-bot", "aria-hidden": "true", html: ICON.bot }),
        ]),
      ]);
    }
    /* The same offer, after one that failed.
     *
     * The fuzz is deliberately dropped here: it promises an answer is a press
     * away, and the last press just proved otherwise. What replaces it says so
     * and stays pressable, because the usual causes (a dropped request, a
     * server that has not been redeployed with the route yet) are transient
     * from the panel's point of view.
     */
    function glossRetry() {
      return h("button", {
        class: "swp__gloss-ask swp__gloss-ask--failed",
        type: "button",
        title: "Word meaning in context",
        "aria-label": "Retry the word meaning in context",
        onclick: (e) => { e.stopPropagation(); requestGloss(); },
      }, [
        h("span", { class: "swp__gloss-bot-inline", "aria-hidden": "true", html: ICON.bot }),
        h("span", {}, "Couldn't load the meaning — press to retry"),
      ]);
    }
    paintHead();

    /* The word's shareable page (`/dict/<code>/<word>`), always in a new tab:
     * every surface this panel opens on is something the user is in the
     * middle of — a video, a line of a book. Read at press time, not here,
     * because a parse landing under the panel can supply the lemma later.
     * It sits left of the close button, as on the reader's popover.
     * background.js builds the URL, since only it knows the site's base. */
    const pageEl = h("button", {
      class: "swp__page", type: "button",
      title: "Open this word's page in a new tab",
      "aria-label": "Open this word's page in a new tab",
      onclick: () => {
        const target = baseForm || word;
        if (target) bg({ type: "OPEN_WORD_PAGE", payload: { word: target, language } });
      },
    }, [h("span", { html: ICON.externalLink })]);

    // --- header: the word, its reading, and the contextual short gloss ---
    const head = h("div", { class: "swp__head" }, [
      h("div", { class: "swp__glow" }),
      // Dismiss, in the panel's own top-right corner — the same control the
      // reader's popover carries. Clicking outside still closes it; this is for
      // the surfaces where "outside" is a video the click would otherwise
      // reach.
      h("button", {
        class: "swp__close", type: "button", title: "Close", "aria-label": "Close",
        onclick: () => close(),
      }, [h("span", { html: ICON.x })]),
      pageEl,
      // These three are always present so an upgrade can repaint them in place
      // rather than rebuild the header; `paintHead` hides the ones with nothing
      // to say. Before this they were built conditionally, which is fine for a
      // parse that arrives complete and impossible for one that fills in.
      h("div", { class: "swp__headtext" }, [
        wordEl, readingEl, contextEl,
      ]),
    ]);

    // --- action row -------------------------------------------------------
    const audioBtn = h("button", { class: "swp__icon", type: "button", title: "Loading…" }, [h("span", { html: ICON.volume })]);
    const audioMoreBtn = h("button", { class: "swp__icon swp__icon--sm", type: "button", title: "No additional pronunciations" }, [h("span", { class: "swp__chev", html: ICON.chevronDown })]);
    const pronList = h("div", { class: "swp__prons swp__hidden" });

    const learnBtn = h("button", { class: "swp__icon", type: "button" }, [h("span", { html: ICON.cap })]);
    const knownBtn = h("button", { class: "swp__icon", type: "button" }, [h("span", { html: ICON.check })]);
    const blockBtn = h("button", { class: "swp__icon", type: "button" }, [h("span", { html: ICON.eyeOff })]);
    const saveBtn = h("button", { class: "swp__icon", type: "button" }, [h("span", { html: ICON.pickaxe })]);
    const minedBadge = mediaMining ? h("span", { class: "swp__mined-badge swp__hidden" }, "Saved!") : null;
    // Sits immediately left of the pickaxe it belongs to, rather than in the
    // status line under the panel — a mine that stopped for a permission has to
    // read as something about *this* button, not as another progress message.
    const permBadge = mediaMining
      ? h("span", {
          class: "swp__perm-badge swp__hidden",
          role: "alert",
          title: "Chrome only lets the extension record a tab it has been opened on. Click the blinking Kazura icon in the toolbar and this mine runs again by itself.",
        })
      : null;
    const mineGroup = mediaMining
      ? h("div", { class: "swp__group swp__group--mine" }, [permBadge, minedBadge, saveBtn])
      : null;
    // Holds the pickaxe's column open on the first line for the moment the cue
    // pushes the pair down onto a line of its own, so the three state buttons
    // beside it do not slide across while the user reads the message.
    const mineSpacer = mediaMining ? h("div", { class: "swp__spacer swp__spacer--mine" }) : null;

    const actionsRow = h("div", { class: "swp__row" }, [
      h("div", { class: "swp__group" }, [audioBtn, audioMoreBtn]),
      h("div", { class: "swp__group swp__group--states" }, [learnBtn, knownBtn, blockBtn]),
      mineSpacer,
      (sentenceId || mediaMining)
        ? (mediaMining ? mineGroup : saveBtn)
        : h("div", { class: "swp__spacer" }),
    ]);

    const actionRow = h("div", { class: "swp__actions" }, [actionsRow, pronList]);

    // --- reference block --------------------------------------------------
    const section = (label, valueNode) =>
      h("div", {}, [h("p", { class: "swp__label" }, label), valueNode]);

    const body = h("div", { class: "swp__body" }, [actionRow]);

    // Base Form, the dictionary and Surface Form, in that order. The first of
    // those comes from the annotated parse, so the block is a repaintable slot
    // rather than a one-shot build — but the dictionary's own node lives
    // outside it and survives, since its lookup is asynchronous and must not be
    // thrown away by a repaint that happens to land mid-flight.
    const baseFormSlot = h("div", { class: "swp__slot" });
    /* The dictionary is split across three places, and only its senses are in
     * the body's own flow: its name (the switcher) and the entry's headword sit
     * right-aligned opposite Base Form, as one header row for the reference
     * block, and its ‹ 1/5 › stepper sits centred in the reserved row at the
     * panel's foot beside the stars, where it never moves as entries of
     * different lengths scroll past. */
    const dictHeadSlot = h("div", { class: "swp__dict-head-slot" });
    const refHead = h("div", { class: "swp__ref-head" }, [baseFormSlot, dictHeadSlot]);
    const dictSlot = h("div", { class: "swp__dict-slot" });
    const dictNavSlot = h("div", { class: "swp__dict-nav" });
    const surfaceFormSlot = h("div", { class: "swp__slot" });
    body.appendChild(refHead);
    body.appendChild(dictSlot);
    body.appendChild(surfaceFormSlot);

    /* The reserved row under the scrolling body: the dictionary's ‹ 1/5 ›
     * stepper centred, the frequency band's five stars right-aligned. A long
     * entry ends above it instead of running under it, and nothing in it ever
     * moves. The row is there whether or not either fills in — the rank
     * arrives after the panel opens on these surfaces (`loadFrequencies`
     * below) and the dictionary after its lookup, and a row that appeared then
     * would grow the panel, and one opened above the word would grow out of
     * its top edge. So `swp__hidden` on `freqEl` hides the stars, never the
     * row. */
    const freqEl = h("div", { class: "swp__freq swp__hidden", role: "img" },
      [1, 2, 3, 4, 5].map(() => h("span", { class: "swp__star", html: ICON.star })));
    const footEl = h("div", { class: "swp__foot" }, [dictNavSlot, freqEl]);

    /* Where an overridden base form stands in the user's four lists, and what
     * the community frequency says about it.
     *
     * Both are per-lemma answers, and the parse's arrays answer them for the
     * TOKEN — a different word. So with a selection the panel keeps its own
     * copy: the store is the source for the lists (same store the toggle
     * writes to), and the free `/api/word-frequencies` lookup below fills the
     * rank. Without a store — signed out, or the lists never loaded — the
     * object below is all there is, and a toggle flips it locally exactly as
     * `applyWordToggle` flips a parse.
     */
    let overrideState = selection
      ? (window.KazuraWordStates?.stateFor?.(baseForm)
         || { known: false, blocked: false, learning: false, preLearned: false })
      : null;
    let overrideFrequency = null;

    // The store's own answer, re-read after it has been written to. Falls back
    // to the copy already held, so a signed-out panel keeps the local flip
    // below rather than snapping back to "unknown".
    function refreshOverrideState() {
      if (!selection) return;
      overrideState = window.KazuraWordStates?.stateFor?.(baseForm) || overrideState;
    }

    /* The four lists are mutually exclusive in the same way `applyWordToggle`
     * makes them on a parse: marking a word known clears learning and blocked,
     * and any of the three clears pre-learned. This is that rule for the
     * override's own copy, used only when there is no store to ask. */
    function flipOverrideState(listType) {
      if (!overrideState) return;
      const st = overrideState;
      if (listType === "known") {
        st.known = !st.known;
        if (st.known) { st.blocked = false; st.learning = false; }
      } else if (listType === "blocked") {
        st.blocked = !st.blocked;
        if (st.blocked) { st.known = false; st.learning = false; }
      } else {
        st.learning = !st.learning;
        if (st.learning) { st.known = false; st.blocked = false; }
      }
      if (st.known || st.blocked || st.learning) st.preLearned = false;
    }

    function paintRefs() {
      const idx = item ? item.index : i;
      baseFormSlot.innerHTML = "";
      // The skeleton wins over the value here, which is the opposite of the
      // other sections. A locally tokenized parse has no lemma of its own and
      // carries the *surface* form in `base_forms` as a stand-in (so the word
      // is still toggleable and still resolves against the user's vocabulary),
      // so there IS a string to show — it is just a guess, and showing a guess
      // under a label that says "Base Form" is worse than showing that the real
      // answer is on its way.
      // A manual override is not waiting on anything: the user supplied the
      // base form, and no parse that lands can improve on it.
      if (awaitingParse && !selection) {
        baseFormSlot.appendChild(section("Base Form", h("p", { class: "swp__value swp__value--reader" }, [skel("6em")])));
      } else if (baseForm) {
        baseFormSlot.appendChild(section("Base Form", h("p", { class: "swp__value swp__value--reader" }, baseForm)));
      }

      surfaceFormSlot.innerHTML = "";
      if (surfaceForm && surfaceForm !== word) {
        surfaceFormSlot.appendChild(section("Surface Form", h("p", { class: "swp__value swp__value--reader" }, surfaceForm)));
      }

      const tier = frequencyTier(selection ? overrideFrequency : p.frequency_community_dictionary?.[idx]);
      freqEl.classList.toggle("swp__hidden", !tier);
      if (tier) {
        freqEl.title = tier.tooltip;
        freqEl.setAttribute("aria-label", `${tier.label}, ${tier.stars} of 5 stars`);
        freqEl.childNodes.forEach((star, n) => star.classList.toggle("-on", n < tier.stars));
      }
    }
    paintRefs();

    const miningStatus = mediaMining
      ? h("div", { class: "swp__extra-status hidden", role: "status", "aria-live": "polite" })
      : null;
    if (miningStatus) body.appendChild(miningStatus);

    node.appendChild(head);
    node.appendChild(body);
    node.appendChild(footEl);
    (o.container || document.body).appendChild(node);

    // --- state ------------------------------------------------------------
    let audioEl = null;
    let playingId = null;          // pronunciation id, or -1 for the TTS fallback
    let pronunciations = [];
    let pronsLoaded = false;
    let ttsBusy = false;
    let pronsExpanded = false;
    let saved = false;
    let savePending = false;
    const audioCache = new Map();  // pronunciation id -> data URL

    const stopAudio = () => {
      if (audioEl) { try { audioEl.pause(); } catch (_) {} audioEl = null; }
      playingId = null;
    };

    // Assigned, not declared — `item` is hoisted to the top of open() so
    // readParse/paintHead/paintRefs can consult item.index once it exists.
    item = {
      node, anchor: o.anchor, index: i, parsed: p,
      dictionaryDefinition: "",
      // Kept in step with the panel by readParse; read back by the mining paths.
      contextGloss: translation,
      container: o.container || document.body,
      scrollParent: o.scrollParent || null,
      onClose: o.onClose,
      stopAudio,
      reposition: () => {
        place(node, item.anchor, item.container, o.prefer);
        try { item.repositionDictPicker?.(); } catch (_) {}
      },
      repositionDictPicker: null,
      onOutside: (e) => {
        if (node.contains(e.target)) return;
        // The dictionary menu is mounted beside the panel rather than inside
        // it, so a press on one of its rows is not "outside" in the sense that
        // should dismiss the panel.
        if (e.target?.closest?.(".swp__dict-picker")) return;
        // The reader suppresses Radix's auto-dismiss for its audio, translation
        // and word-nav pill controls — those drive the popover rather than
        // leaving it, so a host can name the same kind of control here. The
        // video hosts (content.js, player.js) name their own open-word anchor
        // this way too: this listener is on mousedown, which fires before the
        // anchor's own click handler, so without the exemption a re-click on
        // the still-open word would close it here first and then the click
        // handler — no longer seeing anything open — would open a fresh copy
        // instead of leaving it closed.
        if (o.ignoreSelector && e.target?.closest?.(o.ignoreSelector)) return;
        close();
      },
      onKey: (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } },
    };
    live = item;

    // --- audio ------------------------------------------------------------
    function paintAudio() {
      const has = pronunciations.length > 0;
      const canPlay = has || pronsLoaded;
      audioBtn.disabled = !pronsLoaded || ttsBusy;
      audioBtn.style.opacity = canPlay ? (playingId != null ? 1 : 0.6) : 0.2;
      audioBtn.title = has ? "Listen to pronunciation" : pronsLoaded ? "Listen (TTS)" : "Loading…";
      audioMoreBtn.disabled = pronunciations.length <= 1;
      audioMoreBtn.style.opacity = pronunciations.length > 1 ? 0.5 : 0.2;
      audioMoreBtn.title = pronunciations.length > 1 ? "More pronunciations" : "No additional pronunciations";
      audioMoreBtn.firstChild.style.transform = pronsExpanded ? "rotate(180deg)" : "rotate(0deg)";
      pronList.classList.toggle("swp__hidden", !(pronsExpanded && pronunciations.length > 1));
    }

    function playFrom(dataUrl, id) {
      stopAudio();
      const audio = new Audio(dataUrl);
      audioEl = audio;
      playingId = id;
      const done = () => {
        if (audioEl === audio) { audioEl = null; playingId = null; }
        paintAudio();
        paintPronList();
      };
      audio.addEventListener("ended", done);
      audio.addEventListener("error", done);
      audio.play().catch(done);
      paintAudio();
      paintPronList();
    }

    async function playPronunciation(id) {
      const cached = audioCache.get(id);
      if (cached) { playFrom(cached, id); return; }
      const entry = pronunciations.find((x) => x.id === id);
      if (!entry) return;
      const r = await bg({ type: "FETCH_PRONUNCIATION_AUDIO", payload: { audioUrl: entry.audioUrl } });
      if (!r?.ok || !r.dataUrl) return;
      audioCache.set(id, r.dataUrl);
      playFrom(r.dataUrl, id);
    }

    async function playFallbackTts() {
      const lookup = baseForm || word;
      if (!lookup || !language) return;
      stopAudio();
      ttsBusy = true;
      paintAudio();
      const r = await bg({ type: "FETCH_WORD_TTS", payload: { word: lookup, language } });
      ttsBusy = false;
      if (r?.ok && r.dataUrl) playFrom(r.dataUrl, -1);
      else paintAudio();
    }

    function playFirst() {
      if (pronunciations.length) playPronunciation(pronunciations[0].id);
      else if (pronsLoaded) playFallbackTts();
    }

    function paintPronList() {
      pronList.innerHTML = "";
      for (const pron of pronunciations) {
        const isPlaying = playingId === pron.id;
        pronList.appendChild(h("div", { class: "swp__pron" }, [
          h("button", {
            class: "swp__icon swp__icon--sm", type: "button",
            title: isPlaying ? "Stop" : `Play ${pron.username || "pronunciation"}`,
            html: isPlaying ? ICON.pause : ICON.play,
            onclick: () => {
              if (!isPlaying) { playPronunciation(pron.id); return; }
              stopAudio();
              paintAudio();
              paintPronList();
            },
          }),
          h("span", { class: "swp__pron-name" }, pron.username || ""),
          pron.rate > 0 ? h("span", { class: "swp__pron-rate" }, `+${pron.rate}`) : null,
        ]));
      }
    }

    audioBtn.addEventListener("click", () => {
      if (playingId != null) { stopAudio(); paintAudio(); paintPronList(); return; }
      playFirst();
    });
    audioMoreBtn.addEventListener("click", () => {
      pronsExpanded = !pronsExpanded;
      paintAudio();
      item.reposition();
    });
    paintAudio();

    // Re-runnable: an upgraded parse can change the lemma this is keyed on, and
    // the pronunciations of the real base form are not the pronunciations of
    // the surface form that stood in for it.
    let pronLookupKey = null;
    async function loadPronunciations() {
      const lookup = baseForm || word;
      if (!lookup || !language) { pronsLoaded = true; paintAudio(); return; }
      if (pronLookupKey === lookup) return;
      pronLookupKey = lookup;
      const r = await bg({ type: "FETCH_WORD_PRONUNCIATIONS", payload: { word: lookup, language } });
      if (live !== item || pronLookupKey !== lookup) return;
      pronunciations = (r?.ok && Array.isArray(r.pronunciations) ? r.pronunciations : []).slice();
      pronsLoaded = true;
      paintPronList();
      paintAudio();
    }
    loadPronunciations();

    /* The frequency pill on a locally tokenized cue.
     *
     * `frequency_community_dictionary` is filled by `word_state_arrays` on the
     * server, so it arrives with an annotated parse and only with one. The two
     * video surfaces tokenize their cues in the browser and carry an array of
     * nulls (extension/tokenize-local.js), which made the "Common"/"Very
     * Common" pill something a line only grew once somebody had bought its
     * gloss — and the rank is a property of the lemma, not of the line it was
     * clicked in.
     *
     * So the free route asks for it directly. `/api/word-frequencies` is a
     * read-only lookup: no Gemini call, no `sentences` row, and no
     * `dictionary_base_words` row either — a click is not an assertion that the
     * browser's lemma is a word. Not to be confused with the gloss the pop-up
     * charges for: this one is free, and therefore is not offered, requested or
     * announced anywhere. It just fills in.
     *
     * Gated on `local_tokenized` rather than on the missing values: a server
     * parse has already answered for every token, and a null there means "we
     * have no rank for this word", which asking again would only confirm.
     *
     * The whole cue is asked about at once, the same unit the gloss uses, so
     * the other words in the line are already answered when they are clicked.
     * The answers are written back into the parse the host has cached, which is
     * where every later repaint of this cue reads them from.
     */
    let freqLookupKey = null;
    async function loadFrequencies() {
      if (!language || !p.local_tokenized) return;
      const ranks = p.frequency_community_dictionary;
      if (!Array.isArray(ranks)) return;

      const lemmaAt = [];
      const wanted = [];
      for (let idx = 0; idx < ranks.length; idx++) {
        const lemma = ranks[idx] == null && !p.is_non_word?.[idx]
          ? (p.base_forms?.[idx] || "").normalize("NFKC")
          : "";
        lemmaAt[idx] = lemma;
        if (lemma && !wanted.includes(lemma)) wanted.push(lemma);
      }
      if (!wanted.length) return;

      // The lemmas, not the cue: a parse whose base forms were rewritten by the
      // lemma index between two opens is a different question, and one whose
      // were not is the same one.
      const key = wanted.join("\u0000");
      if (freqLookupKey === key) return;
      freqLookupKey = key;

      const r = await bg({ type: "GET_WORD_FREQUENCIES", payload: { language, baseForms: wanted } });
      if (live !== item || freqLookupKey !== key) return;
      if (!r?.ok || !r.frequencies) { freqLookupKey = null; return; }

      let filled = false;
      for (let idx = 0; idx < lemmaAt.length; idx++) {
        const rank = lemmaAt[idx] ? r.frequencies[lemmaAt[idx]] : null;
        if (rank == null) continue;
        ranks[idx] = rank;
        filled = true;
      }
      if (!filled) return;
      paintRefs();
      item.reposition();
    }
    loadFrequencies();

    /* The same free lookup for a manually chosen base form.
     *
     * `loadFrequencies` above asks about the cue's own lemmas and writes the
     * answers back into the parse, which is where the pill normally reads
     * them. An override is not one of those lemmas — it is a string the user
     * invented for this panel — so it gets its own one-word question. Same
     * read-only route, so it is free and mints nothing; a lemma the community
     * dictionary has never seen simply has no pill.
     */
    let overrideFreqKey = null;
    async function loadOverrideFrequency() {
      if (!selection || !language || !baseForm || overrideFreqKey === baseForm) return;
      const lemma = baseForm;
      overrideFreqKey = lemma;
      const r = await bg({ type: "GET_WORD_FREQUENCIES", payload: { language, baseForms: [lemma] } });
      if (live !== item || overrideFreqKey !== lemma) return;
      if (!r?.ok) { overrideFreqKey = null; return; }
      const rank = r.frequencies?.[lemma];
      if (rank == null) return;
      overrideFrequency = rank;
      paintRefs();
      item.reposition();
    }
    loadOverrideFrequency();

    // --- word state toggles ----------------------------------------------
    function paintStates() {
      // The parse answers for the token; `overrideState` answers for a base
      // form the user chose themselves. Same three rows either way.
      const on = (arr, key) => (selection ? !!overrideState?.[key] : !!arr?.[item.index]);
      const set = (btn, active, title) => {
        btn.style.opacity = active ? 1 : 0.3;
        btn.title = title;
        btn.disabled = !userId || !baseForm;
      };
      const learning = on(p.is_learning, "learning");
      const known = on(p.is_known, "known");
      const blocked = on(p.is_blocked, "blocked");
      set(learnBtn, learning, learning ? "Remove from learning" : "Mark as learning");
      set(knownBtn, known, known ? "Mark as unknown" : "Mark as known");
      set(blockBtn, blocked, blocked ? "Unblock word" : "Block word");
      saveBtn.firstChild.innerHTML = ICON.pickaxe;
      if (mediaMining) {
        saveBtn.style.opacity = mineEnabled ? 0.72 : 0.2;
        saveBtn.title = mineEnabled
          ? "Edit and mine; double-click to quick mine"
          : (o.mineDisabledReason || "Mining is unavailable");
        saveBtn.disabled = !mineEnabled;
        return;
      }
      saveBtn.style.opacity = saved ? 1 : 0.3;
      saveBtn.title = saved ? "Sentence mined" : "Mine word + sentence";
      saveBtn.disabled = savePending || !userId || !baseForm;
    }

    function toggle(listType) {
      if (!userId || !language || !baseForm) return;
      // Optimistic, like the reader: flip locally, repaint, then fire.
      //
      // The flip goes into the word-state store when there is one, not into
      // this parse: the host repaints from the store (KazuraWordStates.apply
      // runs on every render), so a flip written only to the parse would be
      // undone by the very repaint that shows it. Without a store — signed out,
      // or the lists never loaded — the parse is still the only truth there is,
      // so the old in-place flip stands as the fallback.
      const store = window.KazuraWordStates;
      // The lemma is the identity: the four user_words lists hold base forms.
      // That is exactly why an overridden base form toggles like any other —
      // there is no vocab id to reconcile, only the string the user named.
      const before = snapshotStatus(p);
      const beforeOverride = overrideState ? { ...overrideState } : null;
      const undo = store?.localToggle?.(baseForm, listType);
      // The parse is left untouched under an override: its arrays are about
      // the token the pointer landed in, not about the string being toggled.
      // The store still re-derives them, since another token on this line may
      // share the lemma that just moved.
      if (undo) store.apply(p);
      else if (!selection) applyWordToggle(p, item.index, listType);
      if (selection) { if (undo) refreshOverrideState(); else flipOverrideState(listType); }
      paintStates();
      const fresh = o.onStatusChange?.(p, item.index, listType);
      if (fresh) reanchor(fresh); else item.reposition();
      bg({ type: "TOGGLE_WORD", payload: { userId, language, baseForm, listType } }).then((r) => {
        if (r?.ok) {
          // The server's own copy of the row, ahead of the storage round trip.
          if (store?.ingestRow?.(r.user_words, language)) store.apply(p);
          else store?.apply?.(p);
          refreshOverrideState();
          if (selection && live === item) paintStates();
          return;
        }
        if (undo) { undo(); store.apply(p); } else if (!selection) restoreStatus(p, before);
        if (beforeOverride) overrideState = beforeOverride;
        if (live !== item) { o.onStatusChange?.(p, item.index, listType); return; }
        paintStates();
        const back = o.onStatusChange?.(p, item.index, listType);
        if (back) reanchor(back);
      });
    }

    learnBtn.addEventListener("click", () => toggle("learning"));
    knownBtn.addEventListener("click", () => toggle("known"));
    blockBtn.addEventListener("click", () => toggle("blocked"));

    /* The manual base form, in the shape the mining paths take it in.
     *
     * Read at press time rather than captured: a parse can land under an open
     * panel and move the token, and `exact` is one of the things that changes
     * with it. `surface` is what the user selected, since that is the string
     * the card should say was on screen, and the span is what its <b> is cut
     * with. `exact` says the selection covers exactly its anchor token, which
     * is the only case a reading belongs to it — the reading itself is NOT
     * carried, because the mine awaits the cue's glosses and those are what
     * fill `word_readings`. Reading it off the parse at card-build time is
     * what makes an overridden card's Reading field behave like an ordinary
     * click's. Null when nothing was overridden, which is every ordinary
     * click — see minedWordForms in mining.js.
     */
    function wordOverride() {
      if (!selection) return null;
      return { base: baseForm, surface: word, startChar, endChar, exact: selectionIsExact };
    }

    if (mediaMining) {
      // Swing the pickaxe for the duration of the mine, the same motion as the
      // site's pre-learn/export loading spinner (.animate-pickaxe-swing in
      // client/src/index.css). Once the status line comes back "-ok", the
      // "Saved!" badge lights up and stays lit for as long as this pop-up (and
      // therefore this word) stays open.
      //
      // `lastMine` is what makes the permission replay possible: the pickaxe
      // remembers the action it last ran, so a host that was refused only has to
      // say so rather than hand its arguments back. Quick and advanced mines
      // both land here, so whichever was refused is the one that returns.
      let lastMine = null;

      function clearPermissionCue() {
        item.capturePending = false;
        permBadge.classList.add("swp__hidden");
        actionsRow.classList.remove("swp__row--alert");
      }

      const runMining = async (action) => {
        lastMine = action;
        clearPermissionCue();
        minedBadge.classList.add("swp__hidden");
        saveBtn.classList.add("swp__icon--mining");
        try {
          await action();
        } finally {
          if (live === item) saveBtn.classList.remove("swp__icon--mining");
        }
        if (live === item && miningStatus.classList.contains("-ok")) {
          minedBadge.classList.remove("swp__hidden");
          item.reposition();
        }
      };

      // The host calls this when a mine stopped because Chrome has not granted
      // the tab recorder. Nothing else in the panel changes — the word stays
      // open and the pickaxe stays live — because the mine is not finished, only
      // waiting on one click somewhere the page cannot reach.
      item.capturePermissionNeeded = (message) => {
        if (!lastMine) return false;
        item.capturePending = true;
        permBadge.textContent = message;
        permBadge.classList.remove("swp__hidden");
        actionsRow.classList.add("swp__row--alert");
        // Restart the flash even when the cue is already up: a second refusal
        // has to be as visible as the first, and a running animation would
        // otherwise swallow it.
        permBadge.style.animation = "none";
        void permBadge.offsetWidth;
        permBadge.style.animation = "";
        item.reposition();
        return true;
      };

      // Permission granted. Replay the refused mine through runMining so it is
      // indistinguishable from the click that started it — same swinging
      // pickaxe, same status line, same "Saved!" at the end.
      item.capturePermissionGranted = () => {
        if (!item.capturePending || !lastMine) return false;
        const retry = lastMine;
        clearPermissionCue();
        item.reposition();
        runMining(retry);
        return true;
      };

      bindMiningButton(
        saveBtn,
        // `index` is passed rather than left to the host's captured one: an
        // upgraded parse can re-tokenize the line and move the clicked word, so
        // the index the host closed over at open time may no longer point at
        // it. item.index is the live answer.
        () => runMining(() => o.onQuickMine({ button: saveBtn, status: miningStatus, index: item.index, wordOverride: wordOverride() })),
        () => runMining(() => (o.onEditMine || o.onQuickMine)({ button: saveBtn, status: miningStatus, index: item.index, wordOverride: wordOverride() })),
        // Handed the raw parse rather than a base form, so mining.js derives
        // the word the same way the mine will and the prewarm cache actually
        // hits. These are the same values the host passes to mineCard /
        // mineYouTubeCard — see minedWordForms.
        () => prewarmMining({ parsed: p, wordIndex: i, display, language, wordOverride: wordOverride() })
      );
    } else {
      saveBtn.addEventListener("click", async () => {
        if (!userId || !sentenceId || !language || !baseForm || savePending || saved) return;
        savePending = true;
        paintStates();
        const r = await bg({
          type: "SAVE_SENTENCE",
          payload: {
            userId, sentenceId, language,
            targetBaseWord: baseForm,
            targetSurfaceForm: selection ? word : (surfaceForm || word),
            savedSentenceTarget: (startChar != null && endChar != null)
              ? wrapTargetInSentence(display, startChar, endChar) : display,
            targetTranslation: translation,
            dictionaryDefinition: item.dictionaryDefinition || "",
            // Snapshotted onto the saved row rather than joined back to the
            // parse when the card is rendered: a re-parse of this sentence —
            // anyone's, the row is shared — deletes its translations in every
            // language and blanks its readings. See
            // storage._ensure_user_sentence_snapshot_columns.
            sentenceTranslation: p.sentence_translation || "",
            targetReading: reading,
          },
        });
        savePending = false;
        saved = !!r?.ok;
        paintStates();
      });
    }

    paintStates();

    // --- dictionary -------------------------------------------------------
    // Renders nothing when no dictionary is installed or the lemma misses, so
    // the panel keeps its shape for users who never install one.
    // Re-runnable for the same reason as the pronunciations: the lemma is what
    // this is keyed on, and an upgrade can change it. The slot is cleared on
    // each run so a hit for the provisional form is replaced rather than
    // stacked under the real one.
    let dictLookupKey = null;
    async function loadDictionary() {
      const lemma = baseForm;
      if (!lemma || dictLookupKey === lemma) return;
      dictLookupKey = lemma;
      const r = await bg({ type: "DICT_LOOKUP", payload: { lemma } });
      if (live !== item || dictLookupKey !== lemma || !r?.ok) return;
      // An upgrade re-runs this and replaces the whole slot, so the previous
      // run's switcher — and the document listener it left behind — goes first.
      try { item.closeDictPicker?.(); } catch (_) {}
      item.closeDictPicker = null;
      dictSlot.innerHTML = "";
      dictHeadSlot.innerHTML = "";
      dictNavSlot.innerHTML = "";
      item.dictionaryDefinition = "";
      // Grouped by dictionary, in the order the worker returned them — which is
      // the user's priority order, with any dictionary that has no entry for
      // this lemma already dropped. So groups[0] is the highest-priority
      // dictionary that actually knows the word, and the rest are what the
      // header's dropdown offers.
      const groups = (r.results || []).filter((g) => (g.entries || []).length);
      if (!groups.length) { item.reposition(); return; }

      let source = 0;
      let index = 0;
      const nameLabel = h("span", { class: "swp__dict-name-text" });
      const nameChev = h("span", { class: "swp__dict-name-chev", html: ICON.chevronDown });
      const nameBtn = h("button", {
        class: "swp__label swp__dict-name", type: "button",
        onclick: (e) => { e.stopPropagation(); togglePicker(); },
      }, [nameLabel, nameChev]);
      /* Mounted next to the panel, not inside it — see the .swp__dict-picker
         block in word-popup.css. The panel is a scroller, so a nested menu made
         the whole modal scroll to show itself. */
      const picker = h("div", {
        class: "swp__dict-picker swp__hidden", role: "listbox",
        // Out of the panel it inherits none of the panel's tokens, so it names
        // the same theme itself — word-popup.css shares the block with it.
        "data-swp-theme": o.theme || "dark",
      });
      const nameWrap = h("div", { class: "swp__dict-name-wrap" }, [nameBtn]);
      const nav = dictNavSlot;
      const readingLine = h("p", { class: "swp__dict-reading" });
      const list = h("ol", { class: "swp__senses" });
      dictHeadSlot.appendChild(nameWrap);
      dictHeadSlot.appendChild(readingLine);
      dictSlot.appendChild(list);

      /* The dictionary switcher.
       *
       * Only opens when there is something to switch to, and it is rebuilt on
       * each open rather than kept in sync: the list is at most a handful of
       * rows and an upgrade can replace the groups underneath it.
       */
      function closePicker() {
        picker.classList.add("swp__hidden");
        picker.remove();
        item.repositionDictPicker = null;
        document.removeEventListener("mousedown", onOutside, true);
      }
      function onOutside(e) {
        if (nameWrap.contains(e.target) || picker.contains(e.target)) return;
        closePicker();
      }
      /* Anchored under the name button — right edges flush, since the name is
         right-aligned in the panel — in the panel's own container and by the
         same rules `place()` uses for the panel: viewport coordinates on
         YouTube (where both are mounted on <body>) and container coordinates in
         the player (where the stage owns them so they survive fullscreen). */
      function placePicker() {
        const container = item.container || document.body;
        if (!picker.isConnected || !nameBtn.isConnected) return;
        const viewport = container === document.body;
        const cr = viewport
          ? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
          : container.getBoundingClientRect();
        const a = nameBtn.getBoundingClientRect();
        const w = picker.offsetWidth;
        const hgt = picker.offsetHeight;
        let left = a.right - cr.left - w;
        left = Math.max(EDGE, Math.min(left, Math.max(EDGE, cr.width - w - EDGE)));
        let top = a.bottom + 4 - cr.top;
        // Flip above the name when it would run off the bottom and there is room.
        if (top + hgt > cr.height - EDGE && a.top - cr.top - 4 - hgt > EDGE) {
          top = a.top - cr.top - 4 - hgt;
        }
        top = Math.max(EDGE, Math.min(top, Math.max(EDGE, cr.height - hgt - EDGE)));
        picker.style.position = viewport ? "fixed" : "absolute";
        picker.style.left = Math.round(left) + "px";
        picker.style.top = Math.round(top) + "px";
      }
      function togglePicker() {
        if (groups.length < 2) return;
        if (!picker.classList.contains("swp__hidden")) { closePicker(); return; }
        picker.innerHTML = "";
        groups.forEach((group, i) => {
          picker.appendChild(h("button", {
            class: "swp__dict-option" + (i === source ? " -on" : ""),
            type: "button", role: "option", "aria-selected": String(i === source),
            onclick: (e) => {
              e.stopPropagation();
              source = i;
              // Entry 1 of the dictionary just picked — the old index means
              // nothing in a different list of entries.
              index = 0;
              closePicker();
              paint();
            },
          }, [
            h("span", { class: "swp__dict-option-check", html: i === source ? ICON.check : "" }),
            h("span", { class: "swp__dict-option-name" }, group.title || `Dictionary ${i + 1}`),
            h("span", { class: "swp__dict-option-n" }, String(group.entries.length)),
          ]));
        });
        (item.container || document.body).appendChild(picker);
        picker.classList.remove("swp__hidden");
        placePicker();
        // Followed when the panel itself moves (scroll, resize, a repaint that
        // re-anchors it), since the menu is no longer carried by the panel.
        item.repositionDictPicker = placePicker;
        // Capture phase, so this beats the host's own outside-click handling
        // and the panel does not close out from under the menu.
        document.addEventListener("mousedown", onOutside, true);
      }
      item.closeDictPicker = closePicker;

      const step = (delta) => {
        const entries = groups[source].entries;
        index = (index + delta + entries.length) % entries.length;
        paint();
      };

      function formatDictionaryEntry(entry) {
        const headword = entry.terms?.[0] || entry.readings?.[0] || "";
        const entryReading = entry.readings?.[0] || "";
        const bits = [];
        if (headword) bits.push(headword);
        if (entryReading && entryReading !== headword) bits.push(entryReading);
        const senseList = entry.senses || [];
        const senses = senseList.map((sense, idx) => {
          const pos = sense.pos?.length ? `[${sense.pos.join(", ")}] ` : "";
          return `${senseList.length > 1 ? `${idx + 1}. ` : ""}${pos}${(sense.gloss || []).join("; ")}`;
        }).filter(Boolean);
        return [bits.join(" - "), senses.join("\n")].filter(Boolean).join("\n");
      }

      function paint() {
        const group = groups[source];
        const entries = group.entries;
        if (index >= entries.length) index = 0;
        const entry = entries[index];
        item.dictionaryDefinition = formatDictionaryEntry(entry);

        // The name of the dictionary this entry came from, where the word
        // "Dictionary" used to be — the catalog's title, or the user's rename
        // of it. Renaming happens in the Dictionaries settings list, not here:
        // this is a section heading first and a switch second, and typing over
        // a heading mid-read was a gesture nobody was looking for. One
        // dictionary and it is a plain label; more and the chevron is the
        // switch between them.
        nameLabel.textContent = group.title || "Dictionary";
        nameBtn.title = group.title || "Dictionary";
        nameBtn.classList.toggle("-static", groups.length < 2);
        nameBtn.setAttribute("aria-disabled", String(groups.length < 2));
        nameChev.classList.toggle("swp__hidden", groups.length < 2);

        nav.innerHTML = "";
        if (entries.length > 1) {
          nav.appendChild(h("button", { class: "swp__dict-btn", type: "button", "aria-label": "Previous dictionary entry", html: ICON.chevronLeft, onclick: () => step(-1) }));
          nav.appendChild(h("span", { class: "swp__dict-count" }, `${index + 1}/${entries.length}`));
          nav.appendChild(h("button", { class: "swp__dict-btn", type: "button", "aria-label": "Next dictionary entry", html: ICON.chevronRight, onclick: () => step(1) }));
        }
        // The headword this entry is filed under, when it differs from what was
        // clicked — the disambiguator that makes stepping through 生's entries
        // legible.
        const headword = entry.terms?.[0] || entry.readings?.[0] || "";
        const entryReading = entry.readings?.[0] || "";
        const showHeadword = headword && headword !== baseForm;
        const showReading = entryReading && entryReading !== headword;
        readingLine.textContent = [showHeadword ? headword : "", showReading ? entryReading : ""].filter(Boolean).join(" · ");
        readingLine.classList.toggle("swp__hidden", !readingLine.textContent);

        list.innerHTML = "";
        const senses = entry.senses || [];
        for (let s = 0; s < senses.length; s++) {
          const sense = senses[s] || {};
          list.appendChild(h("li", {}, [
            senses.length > 1 ? h("span", { class: "swp__sense-n" }, `${s + 1}.`) : null,
            sense.pos?.length ? h("span", { class: "swp__sense-pos" }, sense.pos.join(", ")) : null,
            h("span", {}, (sense.gloss || []).join("; ")),
            ...(sense.notes || []).map((note) => h("span", { class: "swp__sense-note" }, note)),
          ]));
        }
        item.reposition();
      }
      paint();
    }
    loadDictionary();

    /* --- the annotated parse arrives ------------------------------------
     *
     * `p` is REWRITTEN IN PLACE rather than replaced, and that is load-bearing
     * in two directions. Every closure in this panel captured `p`, and so did
     * the host — `sentence.parsed` / `track.parsed[idx]` is the same object —
     * so mutating it upgrades the panel, the painted line and anything mid-mine
     * at once, with no reference to thread anywhere. Replacing the binding
     * would upgrade none of them.
     *
     * The index is remapped BEFORE the mutation, since remapping needs the old
     * token offsets to know which token was clicked. See
     * `KazuraLocalTokenize.remapIndex`.
     */
    function applyParse(full) {
      if (live !== item || !full) return false;
      // The host can hand back the very object this panel is already showing —
      // `ensureCueGloss` and `ensureFullParse` both resolve to the live parse
      // when there is nothing left to fetch. Wiping `p` to copy it onto itself
      // would empty the panel, so take it as already applied.
      if (full === p) return true;
      // Not gated on `p.local_tokenized`: a re-parse replaces a server parse
      // with another server parse, and the panel has to remap and repaint for
      // that exactly as it does for the first upgrade. `remapIndex` works off
      // character offsets, so it does not care where either parse came from.
      /* A manual selection re-anchors by ITS OWN span. `remapIndex` follows
       * the old token's start character, which is the right answer for a
       * clicked word and the wrong one here: a selection that began mid-token
       * would follow the token it was cut out of onto whatever the model
       * decided that character now belongs to. The span the user dragged is
       * the stable thing, so the greatest-overlap token in the NEW cut is what
       * the panel hangs off — and it is what `spanGloss` then reads the
       * meaning out of. `remapIndex` remains the fallback for the case where
       * the new tokenization has no word token under the span at all. */
      const spanIndex = selection
        ? (window.KazuraWordSelection?.anchorToken?.(full, ...selectionSpanIn(full.sentence_display || display)) ?? -1)
        : -1;
      const nextIndex = spanIndex >= 0
        ? spanIndex
        : (window.KazuraLocalTokenize?.remapIndex?.(p, item.index, full) ?? -1);
      if (nextIndex < 0) return false;

      for (const key of Object.keys(p)) delete p[key];
      Object.assign(p, full);
      item.index = nextIndex;
      awaitingParse = false;
      awaitingGloss = false;

      // The store's four booleans are derived, not fetched — re-derive them for
      // the new token array before anything paints from it.
      window.KazuraWordStates?.apply?.(p);

      readParse();
      paintHead();
      paintRefs();
      paintStates();
      // The lemma may have changed, so both lemma-keyed lookups run again.
      // Each no-ops when the key is unchanged.
      loadPronunciations();
      loadDictionary();

      // The host repaints its line from the same object; its spans are rebuilt,
      // so the anchor this panel is positioned against has to be replaced.
      const fresh = o.onParseUpgrade?.(p, item.index);
      if (fresh) reanchor(fresh); else item.reposition();
      return true;
    }
    item.applyParse = applyParse;

    /* The fuzzed gloss is pressed.
     *
     * One press buys the whole cue, not this one word: the host sends the
     * tokens already on screen to /api/video/gloss-cue and gets a gloss and a
     * reading for every one of them. So the wipe goes up on the gloss line,
     * the base-form row and — for the two languages that have one (hasReading)
     * — the reading line together, since all of them are about to be filled.
     * The answer is applied through `applyParse`, the same path the toolbar's
     * robot uses.
     *
     * The one difference from the robot: the tokens do not move, because the
     * server was handed them rather than asked for them. The index remap
     * inside `applyParse` is then an identity, and nothing re-cuts under the
     * pointer.
     */
    function requestGloss() {
      if (!canRequestGloss || glossRequested) return;
      glossRequested = true;
      glossFailed = false;
      awaitingGloss = true;
      awaitingParse = true;
      paintHead();
      paintRefs();
      item.reposition();

      // Nothing came back, or it could not be applied to this word. Stop the
      // wipe, show what the local parse has, and release the control so the
      // press can be retried rather than leaving a dead line — labelled as a
      // failure, since reverting to the untouched fuzz would read as a click
      // that never landed.
      const giveUp = (reason) => {
        if (live !== item) return;
        if (reason) console.warn("[Kazura] cue gloss failed:", reason);
        awaitingGloss = false;
        awaitingParse = false;
        glossRequested = false;
        glossFailed = true;
        paintHead();
        paintRefs();
        item.reposition();
      };

      // `.then(() => …)` rather than `Promise.resolve(o.onRequestGloss())`, so
      // a host that throws synchronously lands in `giveUp` rather than leaving
      // the wipe running forever.
      Promise.resolve()
        .then(() => o.onRequestGloss())
        .then((full) => {
          if (live !== item) return;
          if (!full) giveUp("no parse came back for this cue");
          else if (!applyParse(full)) giveUp("the parse did not line up with the clicked word");
        })
        .catch(giveUp);
    }

    if (o.pendingParse) {
      Promise.resolve(o.pendingParse).then((full) => {
        if (live !== item) return;
        if (!full) {
          // Nothing is coming. Stop wiping and show what the local parse has,
          // rather than leaving three skeletons up forever.
          awaitingParse = false;
          paintHead();
          paintRefs();
          item.reposition();
          return;
        }
        applyParse(full);
      }).catch(() => {
        if (live !== item) return;
        awaitingParse = false;
        paintHead();
        paintRefs();
        item.reposition();
      });
    }

    // --- wire up ----------------------------------------------------------
    item.reposition();
    document.addEventListener("mousedown", item.onOutside, true);
    document.addEventListener("keydown", item.onKey, true);
    window.addEventListener("resize", item.reposition, true);
    window.addEventListener("scroll", item.reposition, true);
    if (item.scrollParent) item.scrollParent.addEventListener("scroll", item.reposition, { passive: true });

    try { o.onOpen?.(node); } catch (_) {}
    return node;
  }

  /* Upgrade the open panel with an annotated parse.
   *
   * For the host that fetched a parse for a cue the user is already looking at
   * — the toolbar's manual re-parse, or a fetch that outlived the click that
   * started it. Returns false when there is no open panel, when it is showing a
   * different cue, or when the clicked word has no counterpart in the new
   * tokenization; the host then just repaints its line.
   */
  function applyParseToOpen(parsed, matches) {
    if (!live || typeof live.applyParse !== "function") return false;
    if (typeof matches === "function" && !matches(live)) return false;
    return live.applyParse(parsed);
  }

  window.KazuraWordPopup = {
    open, close, isOpen, reanchor, currentIndex, currentNode,
    currentDictionaryDefinition, currentContextGloss, applyParseToOpen,
    capturePermissionNeeded, capturePermissionGranted,
    applyWordToggle, wrapTargetInSentence, frequencyTier,
    h,
  };
})();
