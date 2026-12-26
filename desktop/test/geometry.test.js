'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeRect,
  clampRect,
  scaleRect,
  isUsableRect,
  resolveFractionRect,
  splitPanes,
  splitFromPointer,
} = require('../src/shared/geometry');

test('a rect is the same whichever corner the drag started at', () => {
  const expected = { x: 10, y: 20, width: 90, height: 80 };
  assert.deepEqual(normalizeRect({ x: 10, y: 20 }, { x: 100, y: 100 }), expected);
  assert.deepEqual(normalizeRect({ x: 100, y: 100 }, { x: 10, y: 20 }), expected);
  assert.deepEqual(normalizeRect({ x: 100, y: 20 }, { x: 10, y: 100 }), expected);
});

test('a drag off the edge of the display is trimmed to it', () => {
  const rect = normalizeRect({ x: -50, y: -30 }, { x: 2000, y: 1500 });
  assert.deepEqual(clampRect(rect, { width: 1920, height: 1080 }), {
    x: 0, y: 0, width: 1920, height: 1080,
  });
});

test('a rect wholly outside the display clamps to nothing, not to a negative', () => {
  const rect = clampRect({ x: 3000, y: 3000, width: 100, height: 100 }, { width: 1920, height: 1080 });
  assert.deepEqual(rect, { x: 1920, y: 1080, width: 0, height: 0 });
  assert.equal(isUsableRect(rect), false);
});

test('CSS pixels scale to physical pixels on a 150% display', () => {
  assert.deepEqual(scaleRect({ x: 100, y: 50, width: 200, height: 100 }, 1.5), {
    x: 150, y: 75, width: 300, height: 150,
  });
});

/* Rounding outwards: a selection drawn tight around a line of text must not
 * lose the half-pixel row carrying the tops of the glyphs. */
test('a fractional rect grows rather than shrinks', () => {
  const scaled = scaleRect({ x: 10.6, y: 10.6, width: 10.5, height: 10.5 }, 1.25);
  assert.deepEqual(scaled, { x: 13, y: 13, width: 14, height: 14 });
  assert.ok(scaled.x <= 10.6 * 1.25);
  assert.ok(scaled.x + scaled.width >= (10.6 + 10.5) * 1.25);
});

/* The ratio is measured — captured image over overlay viewport — and two
 * measurements need not round to the same number. */
test('the axes can scale independently', () => {
  assert.deepEqual(scaleRect({ x: 10, y: 10, width: 100, height: 100 }, { x: 2, y: 3 }), {
    x: 20, y: 30, width: 200, height: 300,
  });
});

test('a number and equal per-axis factors agree', () => {
  const rect = { x: 7.5, y: 3.25, width: 41.75, height: 9.5 };
  assert.deepEqual(scaleRect(rect, 1.5), scaleRect(rect, { x: 1.5, y: 1.5 }));
});

test('scaling is a no-op at 100%', () => {
  const rect = { x: 3, y: 4, width: 5, height: 6 };
  assert.deepEqual(scaleRect(rect, 1), rect);
});

test('a click with no drag is not a selection', () => {
  assert.equal(isUsableRect(normalizeRect({ x: 40, y: 40 }, { x: 42, y: 41 })), false);
  assert.equal(isUsableRect(normalizeRect({ x: 40, y: 40 }, { x: 60, y: 60 })), true);
  assert.equal(isUsableRect(null), false);
});

test('a sliver in one axis is not a selection', () => {
  assert.equal(isUsableRect({ x: 0, y: 0, width: 400, height: 3 }), false);
});

/* ---- The OCR Reader's browse pane ---- */

test('a fractional selection resolves against the grab it was measured in', () => {
  const rect = resolveFractionRect(
    { fx: 0.25, fy: 0.5, fw: 0.25, fh: 0.25 },
    { width: 800, height: 1200 },
  );
  assert.deepEqual(rect, { x: 200, y: 600, width: 200, height: 300 });
});

test('a fractional selection rounds outwards and never comes out empty', () => {
  const sliver = resolveFractionRect(
    { fx: 0.1001, fy: 0.2001, fw: 0.00001, fh: 0.00001 },
    { width: 1000, height: 1000 },
  );
  assert.equal(sliver.width >= 1, true);
  assert.equal(sliver.height >= 1, true);
  assert.equal(isUsableRect(sliver, 1), true);
});

test('a fractional selection cannot run off the grab', () => {
  const rect = resolveFractionRect(
    { fx: 0.9, fy: 0.9, fw: 5, fh: 5 },
    { width: 400, height: 400 },
  );
  assert.deepEqual(rect, { x: 360, y: 360, width: 40, height: 40 });
});

test('a nonsense fraction is read as zero rather than as NaN pixels', () => {
  const rect = resolveFractionRect({ fx: NaN, fy: undefined, fw: 0.5, fh: 0.5 }, { width: 200, height: 200 });
  assert.deepEqual(rect, { x: 0, y: 0, width: 100, height: 100 });
});

test('the reader pane keeps its chrome row however far the divider is dragged', () => {
  assert.deepEqual(splitPanes(900, 1 / 3, 48), { reader: 300, browse: 600, fraction: 300 / 900 });
  /* Asked for nothing: the row stays, which is what "maximize the browser"
     means — there has to be a way back. */
  assert.deepEqual(splitPanes(900, 0, 48), { reader: 48, browse: 852, fraction: 48 / 900 });
  /* Asked for everything: the browse pane goes, and the host hides its view
     rather than giving it a zero-height rectangle. */
  assert.deepEqual(splitPanes(900, 1, 48), { reader: 900, browse: 0, fraction: 1 });
});

test('a window shorter than the chrome row is all reader, not a negative browse pane', () => {
  assert.deepEqual(splitPanes(30, 0, 48), { reader: 30, browse: 0, fraction: 1 });
  assert.deepEqual(splitPanes(0, 0.5, 48), { reader: 0, browse: 0, fraction: 0 });
});

test('a divider drag puts the divider where the pointer is', () => {
  /* A 900px window with the reader pane holding its bottom 300. The pointer
     halfway down that pane asks for the divider 150px lower, which leaves the
     reader 150 of 900. */
  assert.equal(splitFromPointer('reader', 0.5, 300, 900), 150 / 900);
  /* At the pane's own top edge, nothing moves — which is what makes the press
     itself a no-op however the reader grabbed the handle. */
  assert.equal(splitFromPointer('reader', 0, 300, 900), 300 / 900);
  /* The same gesture reported by the pane ABOVE, whose fractions are measured
     from the window's top: the pointer halfway down a 600px browse pane is
     300px from the top, so the reader gets the other 600. */
  assert.equal(splitFromPointer('browse', 0.5, 600, 900), 600 / 900);
});

test('a pointer dragged out of its own pane keeps the drag going', () => {
  /* Above the reader pane (a negative fraction) asks for MORE reader, which is
     the gesture continuing rather than ending — and why the clamp belongs to
     splitPanes and not here. Below it asks for less, past zero. */
  assert.equal(splitFromPointer('reader', -1, 300, 900), 600 / 900);
  assert.equal(splitFromPointer('reader', 2, 300, 900), -300 / 900);
  assert.deepEqual(splitPanes(900, splitFromPointer('reader', 2, 300, 900), 48), {
    reader: 48,
    browse: 852,
    fraction: 48 / 900,
  });
});

test('a divider drag with nothing measurable behind it moves nothing', () => {
  assert.equal(splitFromPointer('reader', 0.5, 300, 0), null);
  assert.equal(splitFromPointer('reader', 0.5, 0, 900), null);
  assert.equal(splitFromPointer('reader', NaN, 300, 900), null);
  assert.equal(splitFromPointer('reader', undefined, 300, 900), null);
});
