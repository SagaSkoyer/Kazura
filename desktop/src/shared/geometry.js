'use strict';

/* Rect maths for the region grab.
 *
 * Kept away from Electron on purpose: every function here is pure, so the
 * arithmetic that decides which pixels get sent to an OCR engine is covered by
 * `test/geometry.test.js` without launching a browser.
 *
 * Two coordinate spaces are in play and confusing them is the classic
 * screenshot bug:
 *
 *   CSS pixels       what the overlay window's DOM reports, relative to the
 *                    display the overlay covers. A 150%-scaled 2560x1440
 *                    monitor is 1707x960 of these.
 *   physical pixels  what `desktopCapturer` actually hands back, and what
 *                    NativeImage.crop() indexes. Same monitor: 2560x1440.
 *
 * The overlay only ever speaks CSS pixels; `scaleRect` is the single crossing
 * point, and it is called once, in capture.js. Do not scale twice.
 *
 * The OCR Reader's browse pane has the same problem and solves it differently,
 * because it is a web page rather than a window of ours and its CSS pixel is
 * not the display's: it reports FRACTIONS of its own viewport, and
 * `resolveFractionRect` is that crossing point. `splitPanes` and
 * `splitFromPointer` are beside it only because they are the other pieces of
 * pure arithmetic that surface needs — where the divider may sit, and where a
 * drag of it is asking it to go.
 */

/** The rect spanned by two points, in whichever order they were given. */
function normalizeRect(a, b) {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

/** Trim a rect to a `{width, height}` box anchored at the origin. */
function clampRect(rect, bounds) {
  const x = Math.max(0, Math.min(rect.x, bounds.width));
  const y = Math.max(0, Math.min(rect.y, bounds.height));
  const right = Math.max(0, Math.min(rect.x + rect.width, bounds.width));
  const bottom = Math.max(0, Math.min(rect.y + rect.height, bounds.height));
  return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
}

/* CSS pixels -> physical pixels.
 *
 * `factor` is a number when both axes scale alike, or `{x, y}` when they do
 * not. Per-axis exists because the ratio is MEASURED — the captured image's
 * size over the overlay viewport's — and two measurements need not produce
 * exactly the same ratio once rounding is involved.
 *
 * Rounded outwards rather than to nearest: a selection drawn tight around a
 * line of text must not lose the half-pixel row that carries the tops of the
 * glyphs, and an OCR engine is far more forgiving of one spare pixel than of
 * one missing one. */
function scaleRect(rect, factor) {
  const fx = typeof factor === 'number' ? factor : factor.x;
  const fy = typeof factor === 'number' ? factor : factor.y;
  const x = Math.floor(rect.x * fx);
  const y = Math.floor(rect.y * fy);
  return {
    x,
    y,
    width: Math.ceil((rect.x + rect.width) * fx) - x,
    height: Math.ceil((rect.y + rect.height) * fy) - y,
  };
}

/* A click with no drag is a cancel, not a 1x1 grab. The threshold is in CSS
 * pixels and deliberately generous: a mouse moves a few pixels during an
 * ordinary click, and OCR on a sliver is a wasted round trip either way. */
const MIN_SELECTION_PX = 8;

function isUsableRect(rect, min = MIN_SELECTION_PX) {
  return Boolean(rect) && rect.width >= min && rect.height >= min;
}

/* A FRACTIONAL rect resolved against an image of `size` pixels — the OCR
 * Reader's crossing point, where `capture.js` has `scaleRect`.
 *
 * The browse pane reports its selection as fractions of its own viewport
 * rather than in pixels, because only the page knows that viewport: a WebView
 * applies its own initial scale to a site that declares no viewport meta, so
 * CSS pixels and device pixels are not one ratio and a derived one silently
 * offsets the crop. Fractions are resolved against the grab the host took, so
 * both ends of the ratio are measured.
 *
 * Rounded outwards and floored to at least one pixel, for `scaleRect`'s
 * reason: an engine is far more forgiving of a spare pixel than of a missing
 * row of glyph tops, and a zero-sized crop is not an image at all.
 */
function resolveFractionRect(fraction, size) {
  const x = Math.floor(clamp01(fraction.fx) * size.width);
  const y = Math.floor(clamp01(fraction.fy) * size.height);
  const right = Math.ceil((clamp01(fraction.fx) + clamp01(fraction.fw)) * size.width);
  const bottom = Math.ceil((clamp01(fraction.fy) + clamp01(fraction.fh)) * size.height);
  return clampRect(
    {
      x,
      y,
      width: Math.max(1, right - x),
      height: Math.max(1, bottom - y),
    },
    size,
  );
}

function clamp01(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.min(Math.max(number, 0), 1);
}

/* Where the OCR Reader's divider sits, in the host's own pixels.
 *
 * `want` is the reader pane's share of the window, as the page asked for it.
 * The pane never goes below its own chrome row, or the two maximize buttons
 * and the address bar would be unreachable with no way back; it may take the
 * whole window, which is what "maximize the reader" means, and the browse pane
 * is then hidden rather than given a zero-height view.
 */
function splitPanes(windowHeight, want, minReader) {
  const total = Math.max(0, Math.floor(windowHeight));
  if (!total) return { reader: 0, browse: 0, fraction: 0 };
  const floor = Math.min(Math.floor(minReader), total);
  const reader = Math.min(total, Math.max(floor, Math.round(clamp01(want) * total)));
  return { reader, browse: total - reader, fraction: reader / total };
}

/* The share the divider is being dragged to, from a pointer reported by one of
 * the two panes.
 *
 * The drag is ABSOLUTE: every event says "the divider belongs where the
 * pointer is", as a fraction of the reporting pane's own viewport. That is
 * what makes it stable under a pane that is resizing beneath the pointer —
 * each event is measured against the viewport as it is at that moment, so
 * nothing accumulates and a dropped event costs nothing. An incremental `dy`
 * stood here before and could not say that: it snapped the divider's top edge
 * to the pointer (losing wherever in the handle the reader had grabbed it) and
 * drifted by whatever it missed.
 *
 * `fy` is deliberately NOT clamped by the caller: a pointer dragged above the
 * reader pane reports a negative fraction and one dragged below it reports
 * more than 1, and both are the gesture continuing rather than ending.
 * `splitPanes` does the clamping, once, where the chrome row's floor also
 * lives.
 *
 *   pane 'reader'   the reader pane at the bottom of the window — the page's
 *                   own divider handle, which is the normal case.
 *   pane 'browse'   the browse pane at the top. Its selector reports the same
 *                   gesture while the pointer is over it, which is what keeps
 *                   a fast upward drag moving if the pointer outruns the
 *                   divider and leaves the pane that started it.
 */
function splitFromPointer(pane, fy, paneHeight, windowHeight) {
  const total = Number(windowHeight);
  const height = Number(paneHeight);
  const fraction = Number(fy);
  if (!Number.isFinite(total) || total <= 0) return null;
  if (!Number.isFinite(height) || height <= 0) return null;
  if (!Number.isFinite(fraction)) return null;
  /* Where the divider is going, in the window's own pixels, measured from the
     window's top. The reader pane is the bottom one, so its own top edge is
     the offset its fractions are measured from. */
  const top = pane === 'browse' ? 0 : total - height;
  return (total - (top + fraction * height)) / total;
}

module.exports = {
  MIN_SELECTION_PX,
  normalizeRect,
  clampRect,
  scaleRect,
  isUsableRect,
  resolveFractionRect,
  splitPanes,
  splitFromPointer,
};
