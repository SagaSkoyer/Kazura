'use strict';

/* Dragging the box.
 *
 * Coordinates here are CSS pixels relative to THIS WINDOW'S OWN VIEWPORT, and
 * the viewport is reported back alongside the rect so `capture.js` can scale by
 * a measured ratio rather than an assumed one. Nothing in this file knows or
 * needs to know the display's scale factor.
 *
 * It used to take the display's size from the main process and use that as the
 * coordinate space, which was wrong in a way that only shows up on a scaled
 * display: `display.size` is physical pixels divided by a fractional scale
 * factor and rounded, so it can differ from the window's real CSS viewport by
 * a pixel or more. Everything keyed off it then drifted — the undimmed region
 * sat slightly away from the crosshair, and the crop in `capture.js` read a
 * slightly different rectangle than the one that was drawn. Measure, never
 * assume: the viewport is the one number that cannot be wrong about itself.
 *
 * The drag is anchored and extended by hand rather than left to the browser.
 * A pointerdown on a full-screen image starts a native text/image drag on
 * some paths, and the selection would jump the moment the pointer left the
 * press point.
 */

const api = window.kazuraOverlay;

const shot = document.getElementById('shot');
const clear = document.getElementById('clear');
const marquee = document.getElementById('marquee');
const readout = document.getElementById('readout');
const loupe = document.getElementById('loupe');
const loupeImage = document.getElementById('loupe-img');
const crossH = document.getElementById('cross-h');
const crossV = document.getElementById('cross-v');
const hint = document.getElementById('hint');

/* Matches .loupe in overlay.css and the zoom it reads at. */
const LOUPE_SIZE = 108;
const LOUPE_ZOOM = 4;
const LOUPE_GAP = 22;

/* Below this a drag is a click, and a click is a cancel. Kept in step with
 * MIN_SELECTION_PX in src/shared/geometry.js, which makes the same call on the
 * main side — this copy only decides whether to bother sending. */
const MIN_SELECTION_PX = 8;

let anchor = null;
let answered = false;
let preview = '';

/* The live viewport. `clientWidth/clientHeight` on the document element is the
 * CSS pixel box the frozen frame is stretched across — the images are
 * `inset: 0; width: 100%; height: 100%`, so this is exactly the space every
 * coordinate below lives in. Re-read rather than cached: a DPI change moves it. */
function viewport() {
  return {
    width: document.documentElement.clientWidth,
    height: document.documentElement.clientHeight,
  };
}

/* The loupe magnifies the frozen frame, so its background has to be the frame
 * scaled to the viewport and then by the zoom. Recomputed whenever the viewport
 * could have changed. */
function sizeLoupe() {
  const { width, height } = viewport();
  loupeImage.style.backgroundSize = `${width * LOUPE_ZOOM}px ${height * LOUPE_ZOOM}px`;
}

api.onInit((payload) => {
  preview = payload.preview;
  shot.src = preview;
  clear.src = preview;
  loupeImage.style.backgroundImage = `url("${preview}")`;
  sizeLoupe();
});

window.addEventListener('resize', sizeLoupe);

function clamp(value, max) {
  return Math.max(0, Math.min(value, max));
}

function pointFrom(event) {
  const { width, height } = viewport();
  return {
    x: clamp(event.clientX, width),
    y: clamp(event.clientY, height),
  };
}

function rectFrom(a, b) {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

function drawCrosshair(point) {
  crossH.style.top = `${point.y}px`;
  crossV.style.left = `${point.x}px`;
}

function drawLoupe(point) {
  /* Keep the loupe off the pointer, and flip it away from the edges so it is
     never half off the screen at the moment it is most needed. */
  const { width, height } = viewport();
  const left = point.x + LOUPE_GAP + LOUPE_SIZE > width
    ? point.x - LOUPE_GAP - LOUPE_SIZE
    : point.x + LOUPE_GAP;
  const top = point.y + LOUPE_GAP + LOUPE_SIZE > height
    ? point.y - LOUPE_GAP - LOUPE_SIZE
    : point.y + LOUPE_GAP;

  loupe.style.left = `${left}px`;
  loupe.style.top = `${top}px`;
  loupeImage.style.backgroundPosition =
    `${-(point.x * LOUPE_ZOOM - LOUPE_SIZE / 2)}px ${-(point.y * LOUPE_ZOOM - LOUPE_SIZE / 2)}px`;
  loupe.hidden = false;
}

function drawSelection(rect) {
  marquee.style.left = `${rect.x}px`;
  marquee.style.top = `${rect.y}px`;
  marquee.style.width = `${rect.width}px`;
  marquee.style.height = `${rect.height}px`;
  marquee.hidden = false;

  /* inset() from each edge — the clear copy of the frame shows through only
     inside the selection.
     The right and bottom insets are `calc(100% - …)` rather than arithmetic on
     a width this file happens to hold: 100% resolves against the clipped
     element's own box, so the undimmed region cannot drift away from the
     marquee no matter what the viewport turns out to be. That drift is exactly
     the bug this replaced. */
  clear.style.clipPath =
    `inset(${rect.y}px calc(100% - ${rect.x + rect.width}px) ` +
    `calc(100% - ${rect.y + rect.height}px) ${rect.x}px)`;
  clear.hidden = false;

  readout.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)}`;
  /* Below the selection by default, above it when the selection is near the
     bottom of the display. */
  const { width, height } = viewport();
  const below = rect.y + rect.height + 6;
  readout.style.left = `${Math.min(rect.x, width - 90)}px`;
  readout.style.top = `${below + 22 > height ? Math.max(0, rect.y - 24) : below}px`;
  readout.hidden = false;
}

function answer(rect) {
  if (answered) return;
  answered = true;
  if (rect && rect.width >= MIN_SELECTION_PX && rect.height >= MIN_SELECTION_PX) {
    /* The viewport travels with the rect. It is the denominator `capture.js`
       needs to turn these CSS pixels into image pixels, and only this side can
       measure it. */
    api.select({ rect, viewport: viewport() });
  } else {
    api.cancel();
  }
}

window.addEventListener('pointerdown', (event) => {
  /* Right or middle button cancels, the way every screenshot tool does it. */
  if (event.button !== 0) {
    answer(null);
    return;
  }
  event.preventDefault();
  anchor = pointFrom(event);
  hint.dataset.dragging = 'true';
  /* Capture, so a drag that runs off the edge of the display still reports
     its release. */
  event.target.setPointerCapture?.(event.pointerId);
});

window.addEventListener('pointermove', (event) => {
  const point = pointFrom(event);
  drawCrosshair(point);
  drawLoupe(point);
  if (anchor) drawSelection(rectFrom(anchor, point));
});

window.addEventListener('pointerup', (event) => {
  if (!anchor || event.button !== 0) return;
  answer(rectFrom(anchor, pointFrom(event)));
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') answer(null);
});

/* The overlay is modal over the whole screen, so losing focus means something
   else took over and there is no longer a sensible thing to select.
   
   "Losing" is the operative word, and it is why the focus is tracked. A blur
   can arrive at a window that never had focus in the first place — the overlay
   is shown and focused programmatically, and whether that lands is up to the
   window manager (and to whatever fullscreen thing is currently holding the
   screen). Treating that as intent to cancel meant the capture aborted the
   instant it opened, on exactly the machines where it is hardest to debug: the
   user presses the hotkey, the screen flickers, and nothing happens. */
let everFocused = false;

window.addEventListener('focus', () => {
  everFocused = true;
});

window.addEventListener('blur', () => {
  if (anchor) return;        // mid-drag — the user is still choosing
  if (!everFocused) return;  // never had focus, so this is noise, not intent
  answer(null);
});

/* Never let the browser's own drag or context menu appear over the picker. */
window.addEventListener('dragstart', (event) => event.preventDefault());
window.addEventListener('contextmenu', (event) => event.preventDefault());
