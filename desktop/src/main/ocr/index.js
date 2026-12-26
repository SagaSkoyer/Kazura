'use strict';

/* The OCR engine registry.
 *
 * One interface, so the answer to "what reads the screen?" is a setting rather
 * than a rewrite:
 *
 *   id           stable string stored in settings.json
 *   label        what the settings panel shows
 *   available()  false hides it from the picker on this platform
 *   recognize(png, options) -> { text, lines, language, engine }
 *                throws OcrError with a `code` on failure
 *
 * Google Lens leads because it is markedly better on the kind of text this is
 * for — stylised game subtitles, vertical Japanese, low-contrast overlays.
 * Windows OCR stands behind it because Lens is an undocumented endpoint and
 * the interesting question is not whether it breaks but what happens when it
 * does.
 */

const lens = require('./lens');
const windowsOcr = require('./windows-ocr');
const { OcrError } = require('./lens');

const ENGINES = [lens, windowsOcr];

/** Every engine that can run on this machine. */
function listEngines() {
  return ENGINES.filter((engine) => engine.available()).map(({ id, label, description, needsNetwork }) => ({
    id,
    label,
    description,
    needsNetwork,
  }));
}

function getEngine(id) {
  return ENGINES.find((engine) => engine.id === id) || null;
}

/**
 * Recognise text, falling back to a second engine when the first one fails.
 *
 * A fallback is only worth taking when the primary failed for a reason the
 * second engine might not share, so "the selection had no text in it" does NOT
 * trigger one: both engines would be looking at the same empty crop, and
 * running the second just adds a delay before the same answer. A network
 * failure, an HTTP error or a response nobody can parse is exactly what the
 * fallback is for.
 */
async function recognize(png, options = {}) {
  const { engineId, fallbackEngineId, ...rest } = options;

  const primary = getEngine(engineId) || lens;
  if (!primary.available()) {
    throw new OcrError(`${primary.label} is not available on this system.`, 'unavailable');
  }

  try {
    return await primary.recognize(png, rest);
  } catch (error) {
    const fallback = fallbackEngineId ? getEngine(fallbackEngineId) : null;
    const worthRetrying =
      fallback &&
      fallback.id !== primary.id &&
      fallback.available() &&
      error instanceof OcrError &&
      error.code !== 'no-text';

    if (!worthRetrying) throw error;

    try {
      const result = await fallback.recognize(png, rest);
      return { ...result, fellBackFrom: primary.id, fallbackReason: error.message };
    } catch (fallbackError) {
      /* Report the primary's failure — it is the one the user chose and the
         one they can act on. The fallback's is attached for the log. */
      error.detail = `${error.detail || ''} (fallback ${fallback.id}: ${fallbackError.message})`.trim();
      throw error;
    }
  }
}

/**
 * Recognise an image as CELLS WITH BOXES — the Comics and OCR Reader surfaces'
 * "Local" OCR Option, the alternative to relaying the page's request to Lens.
 *
 * Not part of the engine interface above, and deliberately not falling back:
 * the capture pipeline's `recognize` wants text and any engine will do, while
 * this wants geometry and only one engine on this platform has it. A machine
 * without it answers `no-engine`, which the page turns into "switch to Google
 * Lens in Settings" rather than into a silent failure.
 *
 * @param {string} base64 a JPEG, as the page sent it
 * @returns {Promise<Array>} the neutral shape `client/src/lib/comic-ocr.ts` reads
 */
async function recognizeCells(base64, options = {}) {
  if (!windowsOcr.available()) {
    throw new OcrError('This machine has no local OCR engine.', 'no-engine');
  }
  return windowsOcr.recognizeCells(base64, options);
}

module.exports = { ENGINES, OcrError, listEngines, getEngine, recognize, recognizeCells };
