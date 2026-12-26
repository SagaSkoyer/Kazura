'use strict';

/* Taking the picture.
 *
 * The screen is grabbed BEFORE the selection overlay opens, and the overlay
 * then draws that frozen frame rather than letting the live desktop show
 * through. Greenshot and ShareX both work this way and the reasons are the
 * reasons here too:
 *
 *   * the thing being read is usually moving — a subtitle, a cutscene — and
 *     what the user wants is the frame they pressed the key on, not the frame
 *     that happens to be up when they finish dragging;
 *   * the overlay cannot end up in its own screenshot;
 *   * the selection is instant, because the pixels are already in hand.
 *
 * The crop comes out of the ORIGINAL NativeImage at full resolution. The
 * overlay is shown a JPEG of the same frame purely so the freeze can be drawn
 * cheaply — encoding a 4K PNG to a data URL on every hotkey press is a
 * noticeable pause, and the preview's quality has no bearing on what is sent
 * to OCR.
 */

const { desktopCapturer, screen } = require('electron');

const { clampRect, scaleRect } = require('../shared/geometry');

/* Quality for the frozen frame the overlay draws. Not the OCR image. */
const PREVIEW_JPEG_QUALITY = 80;

/* The largest image sent to OCR, in pixels. Google Lens stops being reliable
 * well before a full-screen 4K grab (8.3 MP), and owocr — the engine
 * GameSentenceMiner uses against the same endpoint — caps at this same figure.
 * A selection around a line of dialogue is nowhere near it; selecting a whole
 * 4K screen is, which is exactly the case that would otherwise fail with
 * nothing useful to say. */
const MAX_OCR_PIXELS = 3000000;

/**
 * Grab every display.
 *
 * @returns {Promise<Array<{ display: Electron.Display, image: Electron.NativeImage, factor: number }>>}
 */
async function captureDisplays() {
  const displays = screen.getAllDisplays();

  /* One thumbnailSize covers every source, so it has to be the largest
     display's physical size or the biggest monitor comes back downscaled and
     the OCR crop loses the detail it was taken for. Electron preserves aspect
     ratio inside this box, so smaller displays are unaffected. */
  const thumbnailSize = displays.reduce(
    (max, display) => ({
      width: Math.max(max.width, Math.ceil(display.size.width * display.scaleFactor)),
      height: Math.max(max.height, Math.ceil(display.size.height * display.scaleFactor)),
    }),
    { width: 0, height: 0 },
  );

  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize,
    fetchWindowIcons: false,
  });

  return displays
    .map((display, index) => {
      /* `display_id` is the reliable match where it is populated. It is not
         populated everywhere, and getting it wrong on a multi-monitor setup
         means reading the wrong screen, so positional order is the documented
         fallback rather than a guess between them. */
      const byId = sources.find((source) => String(source.display_id) === String(display.id));
      const source = byId || sources[index];
      if (!source || source.thumbnail.isEmpty()) return null;

      const image = source.thumbnail;
      const size = image.getSize();
      /* The factor is MEASURED off the returned image rather than taken from
         display.scaleFactor. They usually agree; when they do not — a capture
         that came back at a different size than asked for — the measurement is
         the one that indexes the actual pixels. */
      const factor = size.width / display.size.width;
      return { display, image, factor, size };
    })
    .filter(Boolean);
}

/** A JPEG data URL of a capture, for the overlay to draw. */
function previewDataUrl(capture) {
  return `data:image/jpeg;base64,${capture.image.toJPEG(PREVIEW_JPEG_QUALITY).toString('base64')}`;
}

/**
 * Crop one capture to a selection given in the overlay's CSS pixels.
 *
 * `viewport` is the overlay window's own measured CSS size, reported back with
 * the rect. The ratio between the captured image and THAT is what turns the
 * selection into image pixels — not `display.scaleFactor`, and not
 * `display.size`, both of which are derived numbers that can disagree with the
 * window by a pixel or more on a fractionally scaled display. Measuring both
 * ends is what keeps the cropped region identical to the drawn one.
 *
 * @param {{image: Electron.NativeImage, size: {width:number,height:number}}} capture
 * @param {{x:number,y:number,width:number,height:number}} rect CSS px, viewport-relative
 * @param {{width:number,height:number}} [viewport] the overlay's CSS size
 * @returns {Buffer} PNG
 */
function cropToPng(capture, rect, viewport) {
  const basis = viewport && viewport.width > 0 && viewport.height > 0
    ? viewport
    /* No viewport reported — the display's own CSS size is the best remaining
       estimate, and is what the overlay would have covered. */
    : capture.display.size;

  const factor = {
    x: capture.size.width / basis.width,
    y: capture.size.height / basis.height,
  };

  /* CSS -> physical happens exactly once, here. Then the result is clamped to
     the image itself: rounding outwards can push a selection drawn against the
     screen edge one pixel past it, and NativeImage.crop throws on a rect that
     leaves the image. */
  const scaled = scaleRect(rect, factor);
  const bounded = clampRect(scaled, capture.size);
  if (bounded.width < 1 || bounded.height < 1) {
    throw new Error('The selection came out empty after scaling.');
  }

  let cropped = capture.image.crop(bounded);

  const pixels = bounded.width * bounded.height;
  if (pixels > MAX_OCR_PIXELS) {
    /* Scale by area, so the result lands just under the cap whatever the
       aspect ratio. Downscaling text is lossy and this is the last resort —
       it only fires on a selection big enough that the engine would have
       refused it outright. */
    const factor = Math.sqrt(MAX_OCR_PIXELS / pixels);
    cropped = cropped.resize({
      width: Math.max(1, Math.floor(bounded.width * factor)),
      height: Math.max(1, Math.floor(bounded.height * factor)),
      quality: 'better',
    });
  }

  return cropped.toPNG();
}

module.exports = { captureDisplays, previewDataUrl, cropToPng, PREVIEW_JPEG_QUALITY, MAX_OCR_PIXELS };
