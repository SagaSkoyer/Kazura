/* Shift-drag across a subtitle line to look a span up as the base form.
 *
 * The tokenizer decides where words begin and end, and it is sometimes wrong:
 * ICU glues a particle onto a noun, a lemma table has no row for a form, an
 * analyzer cuts a compound in half. Clicking a word can then only ever ask
 * about the span the tokenizer drew. This is the manual override for that —
 * hold Shift, drag across exactly the string the user considers the word, and
 * the pop-up opens on THAT string: dictionary, pronunciation, community rank,
 * the four word-state lists, and the base form a mined card carries.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 * It does not touch the parse. `sentences` rows are content-hashed and shared
 * by every viewer of the line, and the painted line, an open mining draft and
 * the word-state store all hold that same object — so a correction that
 * rewrote it would re-cut the line under the user and publish one person's
 * opinion of the boundaries to everyone. The override lives on the open
 * pop-up and on the card it mines, and dies with them. The line underneath is
 * still tokenized exactly as it was, and clicking a word still asks about the
 * token.
 *
 * SHIFT IS A MODE, AND IT SAYS SO
 * While the key is down the hosts mark their overlay (`watchShift`) and the
 * line stops presenting itself as a row of buttons: the cursor becomes an
 * I-beam over the whole plate and the per-word hover wash goes away, because
 * the boundaries those washes draw are the thing being overridden. Everything
 * about the drag is forgiving to match — the press point is accepted a little
 * outside the plate, the pointer is projected into the line before it is read,
 * and a drag survives letting go of Shift before the button.
 *
 * The two video surfaces both use this (extension/content.js for the
 * streaming card, extension/player.js for the local player) for the same
 * reason word-popup.js and video-settings.js are shared: a gesture that means
 * one thing on YouTube and another in the player is two features, not one.
 * The reader has its own selection semantics (a page of prose, where dragging
 * is how you copy text) and is deliberately not wired to this.
 */
"use strict";

(function () {
  if (window.KazuraWordSelection) return;

  /* The non-word rule, the same one `word_filter.is_non_word` runs on the
   * server and `isNonWord` runs in tokenize-local.js: a span is a word only if
   * something in it carries a letter or a number. A drag that caught nothing
   * but punctuation is not a lookup. */
  const HAS_WORD_CHAR = /[\p{L}\p{N}]/u;

  // The user's selection, clipped to `root`'s own text. A drag that starts on
  // the line and ends on the padding around it (or the other way round) is the
  // ordinary case, not an edge case — the pointer leaves a subtitle box far
  // more easily than it leaves a paragraph — so the range is clamped to the
  // line rather than rejected for straying.
  function clampToRoot(range, root) {
    const bounds = document.createRange();
    bounds.selectNodeContents(root);
    const clipped = range.cloneRange();
    try {
      if (clipped.compareBoundaryPoints(Range.START_TO_START, bounds) < 0) {
        clipped.setStart(bounds.startContainer, bounds.startOffset);
      }
      if (clipped.compareBoundaryPoints(Range.END_TO_END, bounds) > 0) {
        clipped.setEnd(bounds.endContainer, bounds.endOffset);
      }
    } catch (_) {
      return null;
    }
    return clipped.collapsed ? null : clipped;
  }

  /* Character offsets into the line's text.
   *
   * `renderWordSegments` / `renderCueInto` paint the line as text nodes and
   * `<span>`s that tile `sentence_display` exactly, so the concatenation of
   * the line's text in document order IS that string — which is what makes a
   * DOM range convertible to the character offsets the parse is indexed by
   * (`surface_form_start_char`), and what the mined card's <b> and the pop-up's
   * headword are then cut with.
   */
  function offsetsOf(root, range) {
    const pre = document.createRange();
    pre.selectNodeContents(root);
    try {
      pre.setEnd(range.startContainer, range.startOffset);
    } catch (_) {
      return null;
    }
    const start = pre.toString().length;
    return { start, end: start + range.toString().length };
  }

/* Every word token a span touches, in line order, with how much of each it
   * covers. The one thing that knows how a selection relates to a
   * tokenization — `anchorToken` and `spanGloss` below are both it, read two
   * ways, and both are asked again whenever a new parse lands under an open
   * panel. Non-words are skipped for the same reason they get no click target
   * at all.
   */
  function overlappingTokens(parsed, startChar, endChar) {
    const starts = parsed?.surface_form_start_char || [];
    const ends = parsed?.surface_form_end_char || [];
    const hits = [];
    for (let i = 0; i < starts.length; i++) {
      if (parsed.is_non_word?.[i]) continue;
      const overlap = Math.min(endChar, ends[i]) - Math.max(startChar, starts[i]);
      if (overlap > 0) hits.push({ index: i, overlap });
    }
    return hits;
  }

  /* Which token the selection is anchored to.
   *
   * The override replaces the base form, not the token: the pop-up still needs
   * a position in the parse for the mining paths' `wordIndex` and for the
   * element it hangs off. The token the selection covers the most of is that
   * position — the greatest-overlap answer rather than the first, so dragging
   * from the tail of one word into the body of the next lands on the one the
   * user was actually reaching for.
   *
   * Asked again on every parse that lands under an open panel, which is why it
   * takes a parse rather than being resolved once: `remapIndex` re-anchors by
   * the OLD TOKEN's start character, and after the model has re-cut the line
   * that can walk a selection that began mid-token onto a neighbour. The span
   * the user dragged is the stable thing here, so it is what re-anchors.
   */
  function anchorToken(parsed, startChar, endChar) {
    let best = -1;
    let bestOverlap = 0;
    for (const hit of overlappingTokens(parsed, startChar, endChar)) {
      if (hit.overlap > bestOverlap) { bestOverlap = hit.overlap; best = hit.index; }
    }
    return best;
  }

  /* The contextual meaning of a span, out of a parse that glossed tokens.
   *
   * `gloss-cue` and `parse-cue` answer per token and are sent the parse's own
   * tokens, never a selection — they share a content-hashed `sentences` row
   * with every other viewer of the line, and one viewer's manual span has no
   * business keying that row. So the meaning of a span has to be assembled
   * from what the model already said about the tokens under it.
   *
   * Every token the selection touches, not just the one it touches most: a
   * selection that spans two tokens is exactly the case where the tokenizer
   * split a word, and answering with half of it ("look", for "look up") is
   * both wrong and silently wrong. Joined with " + " so a composite reads as
   * one, deduplicated so a word repeated across the span says its meaning
   * once, and identical to the token's own gloss in the ordinary case where
   * the selection sits inside one token.
   */
  function spanGloss(parsed, startChar, endChar) {
    const glosses = [];
    for (const hit of overlappingTokens(parsed, startChar, endChar)) {
      const gloss = (parsed.word_translation?.[hit.index] || "").trim();
      if (gloss && !glosses.includes(gloss)) glosses.push(gloss);
    }
    return glosses.join(" + ");
  }

  /* Read the live selection as a lookup, or null when there is nothing to look
   * up: no selection, one that missed this line, one that caught only
   * punctuation, or one that overlaps no word token.
   *
   * `parsed` is the line's parse — the same object the host painted from, and
   * the coordinate system the returned offsets are in.
   */
  function read(root, parsed) {
    if (!root || !parsed) return null;
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;

    const range = clampToRoot(sel.getRangeAt(0), root);
    if (!range) return null;
    const offsets = offsetsOf(root, range);
    if (!offsets) return null;

    const display = parsed.sentence_display || root.textContent || "";
    let { start, end } = offsets;
    // A drag overshoots. Trimming the edges is what makes "roughly this word"
    // land on the word rather than on the word plus the space after it — and
    // the trimmed span is what the card's <b> is cut with, so it has to be
    // tight.
    while (start < end && !(display[start] || "").trim()) start++;
    while (end > start && !(display[end - 1] || "").trim()) end--;
    if (end <= start || end > display.length) return null;

    const text = display.slice(start, end).normalize("NFKC");
    if (!text || !HAS_WORD_CHAR.test(text)) return null;

    const index = anchorToken(parsed, start, end);
    if (index < 0) return null;

    return { text, startChar: start, endChar: end, index };
  }

  /* Where the pointer is, as a position in the line's text.
   *
   * `caretRangeFromPoint` is Chrome's; `caretPositionFromPoint` is the
   * standard one Firefox has. Both are asked because the local player runs in
   * an extension page and the card runs on whatever the site is.
   */
  function caretPointAt(x, y) {
    if (document.caretRangeFromPoint) return document.caretRangeFromPoint(x, y);
    if (document.caretPositionFromPoint) {
      const pos = document.caretPositionFromPoint(x, y);
      if (!pos) return null;
      const range = document.createRange();
      range.setStart(pos.offsetNode, pos.offset);
      range.collapse(true);
      return range;
    }
    return null;
  }

  // One end of the drag, clamped into `root` the same way clampToRoot clamps
  // the finished range: the pointer leaves a subtitle box constantly, and a
  // point outside it means "the near edge of the line", not "give up".
  function clampPointToRoot(range, root) {
    if (!range) return null;
    const bounds = document.createRange();
    bounds.selectNodeContents(root);
    try {
      if (range.compareBoundaryPoints(Range.START_TO_START, bounds) < 0) {
        return { node: bounds.startContainer, offset: bounds.startOffset };
      }
      if (range.compareBoundaryPoints(Range.START_TO_END, bounds) > 0) {
        return { node: bounds.endContainer, offset: bounds.endOffset };
      }
    } catch (_) {
      return null;
    }
    return { node: range.startContainer, offset: range.startOffset };
  }

  /* The pointer, projected onto the row of text nearest it.
   *
   * Not a clamp into the line's box: a plate is padded and its rows are taller
   * than their glyphs, and Chrome answers a hit test anywhere below the last
   * baseline with "the end of the line" whatever the x — which is how a drag
   * that dipped a few pixels under the subtitle used to swallow the rest of
   * the cue. So the rows are measured (`getClientRects` over the line's
   * contents gives one rect per line box), the nearest one vertically is
   * picked, and the point is put on ITS vertical middle with x held inside its
   * own extent. A pointer below the plate then extends along the last row it
   * is under, a pointer past the last word extends to the end of that row, and
   * every row of a wrapped cue stays reachable.
   */
  function projectPoint(root, x, y) {
    const range = document.createRange();
    range.selectNodeContents(root);
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
    if (!rects.length) {
      const rect = root.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return null;
      return {
        x: Math.min(Math.max(x, rect.left + 1), rect.right - 1),
        y: Math.min(Math.max(y, rect.top + 1), rect.bottom - 1),
      };
    }
    // Rows first, columns only to break a tie inside one: a point below the
    // line belongs to the last row, not to whichever fragment happens to be
    // horizontally nearest it.
    let best = rects[0];
    let bestDist = Infinity;
    for (const r of rects) {
      const dy = y < r.top ? r.top - y : (y > r.bottom ? y - r.bottom : 0);
      const dx = x < r.left ? r.left - x : (x > r.right ? x - r.right : 0);
      const dist = dy * 10000 + dx;
      if (dist < bestDist) { bestDist = dist; best = r; }
    }
    const midY = (best.top + best.bottom) / 2;
    let left = best.left;
    let right = best.right;
    // Every fragment sharing that row, so x can run the whole width of it and
    // not just of the one rect the search happened to land on.
    for (const r of rects) {
      if (r.top < midY && r.bottom > midY) { left = Math.min(left, r.left); right = Math.max(right, r.right); }
    }
    return { x: Math.min(Math.max(x, left + 1), right - 1), y: midY };
  }

  /* The same point, but projected into the line before it is hit-tested.
   *
   * A subtitle plate is a couple of hundred pixels of text sitting on a whole
   * screen of video, and a drag across one leaves it constantly — above the
   * row, below it, past the last character. Hit-testing the raw pointer there
   * answers with a caret in whatever the page happens to have at that spot
   * (YouTube's chrome, the video, nothing at all), and clamping THAT by
   * document order gives "the near edge of the line" only when the stray node
   * happens to lie on the same side of it as the pointer does on screen: a
   * node that precedes the line in the document but sits to the right of it
   * sends the span back to the first character mid-drag. That is most of what
   * made this gesture feel like it was fighting the pointer.
   *
   * So the point is projected onto the line's own rows first (`projectPoint`),
   * which turns "below the plate" into "its last row" and "past the last word"
   * into "the end of that row" — the answer the user was reaching for. The
   * document-order clamp stays as the fallback for a point that still resolves
   * outside the line: something overlapping it (the pop-up itself), or a
   * browser with neither caret API.
   */
  function caretInRoot(root, x, y) {
    const point = projectPoint(root, x, y);
    if (point) {
      const range = caretPointAt(point.x, point.y);
      if (range && root.contains(range.startContainer)) {
        return { node: range.startContainer, offset: range.startOffset };
      }
    }
    return clampPointToRoot(caretPointAt(x, y), root);
  }

  /* How far outside the plate a press still counts as landing on the line.
   *
   * The subtitle is a small target on a big picture, and with Shift held there
   * is nothing else on the overlay the press could be meant for — the box's
   * own drag handlers stand down on Shift. A few pixels of overshoot at the
   * edge of a line the user was aiming at is not a different gesture, and
   * refusing it means the browser's shift-extend runs instead and the span
   * silently starts at the first character of the cue.
   */
  const PRESS_SLOP_PX = 24;

  function pressIsOnRoot(root, event) {
    if (root.contains(event.target)) return true;
    const rect = root.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return false;
    return event.clientX >= rect.left - PRESS_SLOP_PX
      && event.clientX <= rect.right + PRESS_SLOP_PX
      && event.clientY >= rect.top - PRESS_SLOP_PX
      && event.clientY <= rect.bottom + PRESS_SLOP_PX;
  }

  /* Anchor the drag at the press, and run it ourselves.
   *
   * Shift+mousedown does NOT mean "start selecting here" to a browser — it
   * means "extend the selection that already exists", and on a page where
   * nothing is selected that base is the top of the document. Clipped to the
   * line by `clampToRoot`, that is a selection which always begins at the
   * first character of the cue however far into it the user pressed, so the
   * middle of a line could never be picked out. Setting a collapsed selection
   * in this handler does not fix it either: the browser applies its own
   * shift-extend as the mousedown's default action, after listeners have run,
   * and overwrites it.
   *
   * So the default action is cancelled and the selection is driven from the
   * press point instead — anchor at mousedown, `extend` to the pointer on
   * every move. `mouseup` then reads exactly what it read before; this only
   * decides where the span starts.
   *
   * Both ends are forgiving on purpose, because the target is a strip of text
   * on a moving picture: the press counts from a little outside the plate
   * (`pressIsOnRoot`), and the pointer is projected into the line before it is
   * read (`caretInRoot`), so leaving the box mid-drag extends along the line
   * instead of jumping to one end of it.
   *
   * Callers bind it for any press and let it decide: it answers false (and
   * touches nothing) for a press that is not a shift-drag on this line, so a
   * plain click, a right-click and a shift-drag elsewhere on the page all keep
   * their ordinary behaviour.
   */
  function begin(root, event) {
    if (!root || !event || event.button !== 0 || !event.shiftKey) return false;
    if (!pressIsOnRoot(root, event)) return false;
    const sel = window.getSelection?.();
    if (!sel) return false;
    const start = caretInRoot(root, event.clientX, event.clientY);
    if (!start) return false;

    event.preventDefault();
    const collapsed = document.createRange();
    collapsed.setStart(start.node, start.offset);
    collapsed.collapse(true);
    sel.removeAllRanges();
    sel.addRange(collapsed);

    dragActive = true;
    paintShift();

    const onMove = (moveEvent) => {
      const point = caretInRoot(root, moveEvent.clientX, moveEvent.clientY);
      if (!point) return;
      try { sel.extend(point.node, point.offset); } catch (_) {}
    };
    // Per-drag, like every other window-level handler on these two surfaces:
    // the hosts bind `begin` once and it must not leave a listener behind.
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      // Cleared a tick late, not here: the hosts read this from their own
      // mouseup, and while a document-level listener does run before this
      // window-level one, "the drag is over" is not worth making dependent on
      // that ordering.
      setTimeout(() => { dragActive = false; paintShift(); }, 0);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return true;
  }

  /* A drag outlives the Shift key.
   *
   * The hosts act on mouseup, and by then the span has been drawn for as long
   * as it took to drag it — so a user who lets go of Shift a moment before the
   * button (most of them) used to watch the whole gesture evaporate on
   * release. `begin` records that the drag in progress is ours, and the hosts
   * accept a mouseup that either still has Shift or belongs to that drag.
   */
  let dragActive = false;
  function dragging() { return dragActive; }

  /* Shift is a mode, and the surface has to look like one.
   *
   * Nothing about the gesture is visible while the line still presents itself
   * as a row of buttons: every word lights up under the pointer and the plate
   * shows a grab cursor, so dragging across it reads as mis-handling a control
   * rather than as selecting text. While Shift is down the hosts therefore
   * mark their overlay with a class and the CSS turns the line back into text
   * — an I-beam over the plate, and no per-word hover wash, because in this
   * mode the boundaries those washes draw are exactly what is being
   * overridden. The class stays on for the length of a drag the key started,
   * so releasing Shift mid-drag does not flicker the line back into buttons.
   *
   * Held state is resynced from mouse events as well as from keydown/keyup: a
   * video page moves focus around (a fullscreen element, an iframe, the site's
   * own hotkey handlers), and a key event delivered elsewhere would otherwise
   * leave the mode stuck on, or never turn it on at all. `blur` is the same
   * case for a window that loses focus with the key down.
   */
  const shiftTargets = new Set();
  const SHIFT_LISTENERS = [
    ["keydown", (e) => setShift(!!e.shiftKey), { capture: true, passive: true }],
    ["keyup", (e) => setShift(!!e.shiftKey), { capture: true, passive: true }],
    ["mousemove", (e) => setShift(!!e.shiftKey), { capture: true, passive: true }],
    ["mousedown", (e) => setShift(!!e.shiftKey), { capture: true, passive: true }],
    ["blur", () => setShift(false), false],
  ];
  let shiftHeld = false;

  function paintShift() {
    const on = shiftHeld || dragActive;
    for (const target of shiftTargets) target.el()?.classList.toggle(target.cls, on);
  }

  function setShift(held) {
    if (held === shiftHeld) return;
    shiftHeld = held;
    paintShift();
  }

  // `el` is a getter as often as it is a node: the streaming card rebuilds its
  // overlay, and the class has to land on whichever one is up now.
  function watchShift(el, cls) {
    const target = { el: typeof el === "function" ? el : () => el, cls };
    if (!shiftTargets.size) {
      for (const [type, fn, opts] of SHIFT_LISTENERS) window.addEventListener(type, fn, opts);
    }
    shiftTargets.add(target);
    paintShift();
    return () => {
      shiftTargets.delete(target);
      target.el()?.classList.remove(cls);
      if (!shiftTargets.size) {
        for (const [type, fn, opts] of SHIFT_LISTENERS) window.removeEventListener(type, fn, opts);
        shiftHeld = false;
      }
    };
  }

  /* A gesture is one press, and both handlers see it.
   *
   * A shift-drag that begins and ends inside one word span still fires that
   * span's `click` after our `mouseup` — same target both ends — so without
   * this the selection pop-up would open and the word's own click handler would
   * immediately replace it with the token's. The mouseup handler claims the
   * gesture; the click handler asks whether it was claimed and stands down.
   * A timestamp rather than a flag so nothing can leave it stuck: a claim
   * nobody consumed expires on its own.
   */
  let claimedAt = 0;
  const CLAIM_MS = 500;
  function claim() { claimedAt = Date.now(); }
  function claimed() { return Date.now() - claimedAt < CLAIM_MS; }

  window.KazuraWordSelection = {
    begin, read, anchorToken, spanGloss, claim, claimed, dragging, watchShift,
  };
})();
