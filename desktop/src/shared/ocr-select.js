'use strict';

/* The region selector, injected into the site the reader is browsing.
 *
 * ONE FILE, BOTH HOSTS. The desktop injects it into its browse
 * `WebContentsView` (`src/main/ocr-reader.js`); the Android app copies it into
 * its assets at build time (`syncOcrSelect` in `Android/app/build.gradle.kts`)
 * and injects it with `addDocumentStartJavaScript` (`OcrReaderHost.kt`). It is
 * not part of the browser extension and is not in the published zip.
 *
 * What it is for: the top pane of the OCR Reader is somebody else's website,
 * and it has to stay an ordinary website — a click, a drag and a scroll are
 * all the site's, so the next-episode button, a menu, a login form and
 * selecting the page's own text all work with no mode to toggle. What we take
 * is a crop for the reader pane below to recognise, and we take it only when
 * the reader has asked for one.
 *
 * The earlier version of this file swallowed every single click and answered
 * it with a word pop-up. That is gone: the lookup now happens in the reader
 * pane, from text, so there is no reason to take a click away from the site.
 *
 * ## NOTHING IS TAKEN UNTIL THE CAMERA BUTTON IS PRESSED
 *
 * One way in, on every input device: the chrome row's camera button arms one
 * selection through the host, and only while armed does a press draw a box.
 * Unarmed, this script binds its listeners and does nothing with them.
 *
 * That is not how it started. A mouse drag used to BE the selection, becoming
 * one once the pointer had travelled past a slop threshold — which meant that
 * dragging to scroll a strip, to flick a carousel or to select a caption
 * silently spent itself on a crop instead. A touch drag was already left alone
 * for exactly that reason (a vertical strip cannot be read if a drag is not a
 * scroll), and the asymmetry was the bug: the arming is the whole gesture, so
 * both devices now take it the same way and `SLOP_PX` is gone with the rest.
 *
 * Armed, the box is drawn by an overlay of our own that covers the viewport,
 * with `touch-action: none` so the gesture cannot turn back into a scroll
 * halfway through, and `z-index` at the top of the stacking order so a site's
 * own fixed chrome cannot hide it. Everything is inline-styled: this is a page
 * we do not control and its stylesheet is not ours to reason about.
 *
 * ## The divider, as a backstop
 *
 * The divider between the two panes is the reader pane's own top edge and the
 * page below draws it, but a drag of it can leave the pane that started it:
 * the pane's top chases the pointer, and a flick upwards outruns it. Whether
 * the pointer's events keep arriving at the pane it was pressed in is the
 * embedder's business rather than ours, so this script reports the same drag
 * for as long as the pointer is over THIS pane. It is dormant whenever the
 * other half works, and it carries no state of its own: every message says
 * where the divider belongs now.
 *
 * ## What crosses, and in which direction
 *
 * Out, through `window.__kazuraOcrPost` (a function the host installs
 * before this runs, taking a JSON string and returning nothing):
 *
 *   ocr-select-region   fx, fy, fw, fh — the box as fractions of the viewport
 *                       — plus vw/vh, the viewport it was measured in. The
 *                       host crops its own grab by those fractions, so no
 *                       device ratio is ever derived from a display.
 *   ocr-select-cancel   armed, then released without drawing a box. The chrome
 *                       row un-presses its camera button.
 *   ocr-divider-move    `fy`, the pointer as a fraction of this viewport,
 *                       while a divider drag is live and over this pane.
 *   ocr-divider-end     that drag was released here, so the host stops
 *                       expecting it. The pane that started the drag reports
 *                       its own release and whichever arrives first wins.
 *
 * In: the host calls `window.__kazuraOcrArm(on)` for a selection and
 * `window.__kazuraOcrDivider(on)` while a divider drag is live. On the
 * desktop those functions live in the preload's own isolated world and the
 * page cannot see them; on Android they are injected into the page's world,
 * where at worst a page could arm a selection it has no way to read the result
 * of, or nudge a divider the reader can drag back.
 *
 * THE TOP FRAME ONLY. Fractions are measured against the viewport, and a drag
 * inside an iframe is measured against the iframe — so a site that renders its
 * content in a frame would crop the wrong rectangle. Doing nothing there is
 * better than cropping the wrong thing, so a sub-frame does not bind at all.
 */

(function () {
  /* The host is expected to have installed the channel. No channel, no work:
     an older host simply has no OCR Reader. */
  var post = window.__kazuraOcrPost;
  if (typeof post !== 'function') return;
  /* Injected at document start, so once per document — but a host that also
     re-injects on navigation must not double-bind. */
  if (window.__kazuraOcrBound) return;
  if (window.top !== window) return;
  window.__kazuraOcrBound = true;

  /* Below this the box is a slip of the hand rather than a region, and OCR on
     a sliver is a wasted round trip. `MIN_SELECTION_PX` in geometry.js. */
  var MIN_PX = 8;
  var Z = '2147483647';

  var armed = false;
  /* Whether the reader is dragging the divider right now, as the host last
     said. Nothing here starts one: the pane below owns the gesture and this is
     only the half of it that happens over this pane. */
  var dividing = false;
  var overlay = null;
  var box = null;
  var hint = null;
  var start = null;
  var drag = null;
  /* Set when a drag ends, so the click the browser synthesizes after it is
     swallowed rather than delivered to whatever the box was drawn over. */
  var swallowClick = false;

  function send(message) {
    try {
      post(JSON.stringify(message));
    } catch (error) {
      /* A host that went away mid-gesture is not worth throwing over on a
         page we do not own. */
    }
  }

  function viewport() {
    return {
      w: window.innerWidth || document.documentElement.clientWidth || 0,
      h: window.innerHeight || document.documentElement.clientHeight || 0,
    };
  }

  /* ---- The overlay ---- */

  function style(element, css) {
    for (var key in css) {
      if (Object.prototype.hasOwnProperty.call(css, key)) element.style.setProperty(key, css[key], 'important');
    }
  }

  function showOverlay(withHint) {
    if (overlay) return overlay;
    overlay = document.createElement('div');
    style(overlay, {
      position: 'fixed',
      inset: '0',
      margin: '0',
      padding: '0',
      border: '0',
      'z-index': Z,
      cursor: 'crosshair',
      'touch-action': 'none',
      background: 'rgba(0, 0, 0, 0.18)',
      /* Nothing here is the page's, so nothing here may inherit from it. */
      'pointer-events': 'auto',
    });

    box = document.createElement('div');
    style(box, {
      position: 'fixed',
      display: 'none',
      /* Two rings rather than one dashed border: a dashed line vanishes over
         busy art, and the dark outside edge keeps it readable over white. */
      outline: '1px solid rgba(0, 0, 0, 0.75)',
      border: '1px solid #FFFFFF',
      background: 'rgba(255, 255, 255, 0.12)',
      'box-sizing': 'border-box',
      'pointer-events': 'none',
    });
    overlay.appendChild(box);

    if (withHint) {
      hint = document.createElement('div');
      hint.textContent = 'Drag a box around the text to read';
      style(hint, {
        position: 'fixed',
        left: '50%',
        top: '12px',
        transform: 'translateX(-50%)',
        padding: '6px 12px',
        'border-radius': '999px',
        background: 'rgba(20, 20, 20, 0.88)',
        color: '#F2F2F2',
        font: '500 13px/1.3 system-ui, sans-serif',
        'pointer-events': 'none',
        'white-space': 'nowrap',
        'max-width': '90vw',
        overflow: 'hidden',
      });
      overlay.appendChild(hint);
    }

    (document.body || document.documentElement).appendChild(overlay);
    return overlay;
  }

  function hideOverlay() {
    if (!overlay) return;
    try {
      overlay.remove();
    } catch (error) {
      /* The document went out from under it. */
    }
    overlay = null;
    box = null;
    hint = null;
  }

  function drawBox(rect) {
    if (!box) return;
    if (hint) style(hint, { display: 'none' });
    style(box, {
      display: 'block',
      left: rect.x + 'px',
      top: rect.y + 'px',
      width: rect.width + 'px',
      height: rect.height + 'px',
    });
  }

  function rectBetween(a, b) {
    return {
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      width: Math.abs(a.x - b.x),
      height: Math.abs(a.y - b.y),
    };
  }

  /* ---- Arming, from the host ---- */

  /* Armed means the overlay is up and waiting: it takes the touches, so the
     strip underneath cannot scroll out from under the box being drawn.
     ONE-SHOT — `disarm()` below runs the moment a gesture ends, so the reader
     gets their scroll back without pressing anything, and without a round trip
     to the host to agree about it. The host disarms itself at the same moment,
     for the same reason. */
  window.__kazuraOcrArm = function (on) {
    armed = Boolean(on);
    if (armed) {
      showOverlay(true);
    } else if (!drag) {
      hideOverlay();
    }
  };

  /* The divider drag, from the host, for as long as the pane below holds the
     pointer down. No overlay and no box: the pointer is somewhere over this
     pane but the gesture belongs to the divider, and all this does is answer
     where it is. */
  window.__kazuraOcrDivider = function (on) {
    dividing = Boolean(on);
  };

  /* ---- The gesture ---- */

  function onPointerDown(event) {
    /* A touch drag produces no click at all, so the flag set by the last one
       would otherwise be spent on the next press. */
    swallowClick = false;
    /* Not armed: the press is the site's, whatever it turns into. This is the
       default state of this pane and the reason a scroll stays a scroll. */
    if (!armed) {
      start = null;
      return;
    }
    if (event.pointerType === 'mouse' && event.button !== 0) {
      /* Not our button. The arming stands: the reader pressed the camera and
         has not drawn anything yet. */
      start = null;
      return;
    }
    start = { x: event.clientX, y: event.clientY, id: event.pointerId, armed: true };
    /* The overlay already has the event, so the box begins at the press — a
       reader who pressed the camera means this. */
    event.preventDefault();
    event.stopPropagation();
    begin(event);
  }

  function begin(event) {
    drag = { x: start.x, y: start.y };
    showOverlay(false);
    if (hint) style(hint, { display: 'none' });
    try {
      overlay.setPointerCapture(event.pointerId);
    } catch (error) {
      /* Not every engine will capture for a pointer it did not start; the
         window-level listeners below are the fallback either way. */
    }
    /* A mouse press may already have begun a text selection on the page. */
    try {
      var selection = window.getSelection();
      if (selection) selection.removeAllRanges();
    } catch (error) {
      /* A document that refuses a selection has none to clear. */
    }
    drawBox(rectBetween(drag, { x: event.clientX, y: event.clientY }));
  }

  function onPointerMove(event) {
    if (!drag) {
      /* A divider drag the pane below started and the pointer has carried up
         here. `buttons` is what says it is still held: a mouse that was
         released over a view with no listener of ours leaves nothing else to
         tell a live drag from an ordinary hover. */
      if (dividing && event.buttons !== 0) reportDivider(event);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    drawBox(rectBetween(drag, { x: event.clientX, y: event.clientY }));
  }

  function reportDivider(event) {
    var size = viewport();
    if (!size.h) return;
    event.preventDefault();
    send({ type: 'ocr-divider-move', fy: event.clientY / size.h });
  }

  function disarm() {
    armed = false;
  }

  function onPointerUp(event) {
    if (dividing) {
      dividing = false;
      send({ type: 'ocr-divider-end' });
    }
    var wasArmed = start ? start.armed : false;
    var dragging = drag;
    var ours = Boolean(start) || Boolean(dragging);
    start = null;
    drag = null;
    /* Only a press this script took part in spends the arming — a stray
       right-click release must not take a reader's armed selection away. */
    if (ours) disarm();
    if (!dragging) {
      /* Armed and released without drawing anything: the reader changed their
         mind, and the chrome row's button has to come back up. */
      if (wasArmed) {
        hideOverlay();
        send({ type: 'ocr-select-cancel' });
      }
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    swallowClick = true;

    var size = viewport();
    hideOverlay();
    if (!size.w || !size.h) {
      send({ type: 'ocr-select-cancel' });
      return;
    }
    /* Trimmed to the viewport before it becomes fractions, not after: a
       captured pointer reports coordinates outside the window, and clamping
       the fractions one at a time would keep a width the box never had and
       crop further right than the reader drew. */
    var rect = clampToViewport(rectBetween(dragging, { x: event.clientX, y: event.clientY }), size);

    if (rect.width < MIN_PX || rect.height < MIN_PX) {
      send({ type: 'ocr-select-cancel' });
      return;
    }
    send({
      type: 'ocr-select-region',
      fx: rect.x / size.w,
      fy: rect.y / size.h,
      fw: rect.width / size.w,
      fh: rect.height / size.h,
      vw: size.w,
      vh: size.h,
    });
  }

  function onPointerCancel() {
    if (dividing) {
      dividing = false;
      send({ type: 'ocr-divider-end' });
    }
    start = null;
    disarm();
    if (drag) {
      drag = null;
      hideOverlay();
      send({ type: 'ocr-select-cancel' });
    }
  }

  function clampToViewport(rect, size) {
    var left = Math.min(Math.max(rect.x, 0), size.w);
    var top = Math.min(Math.max(rect.y, 0), size.h);
    var right = Math.min(Math.max(rect.x + rect.width, 0), size.w);
    var bottom = Math.min(Math.max(rect.y + rect.height, 0), size.h);
    return { x: left, y: top, width: right - left, height: bottom - top };
  }

  /* The click the browser synthesizes at the end of a drag is not a click on
     anything the reader meant to press. */
  function onClick(event) {
    if (!swallowClick) return;
    swallowClick = false;
    event.preventDefault();
    event.stopPropagation();
  }

  /* Capture phase throughout, so the decision is made before the page's own
     handlers run — and `passive: false` on the pointer events, because an
     armed touch has to be able to cancel the scroll the browser would
     otherwise start. */
  window.addEventListener('pointerdown', onPointerDown, { capture: true, passive: false });
  window.addEventListener('pointermove', onPointerMove, { capture: true, passive: false });
  window.addEventListener('pointerup', onPointerUp, { capture: true, passive: false });
  window.addEventListener('pointercancel', onPointerCancel, true);
  window.addEventListener('click', onClick, true);
})();
