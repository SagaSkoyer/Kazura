'use strict';

/* Google Lens as an OCR engine.
 *
 * Lens publishes no OCR API, but Chrome's own Lens overlay has an endpoint and
 * it is reachable: `lensfrontend-pa.googleapis.com/v1/crupload`, binary
 * protobuf in and binary protobuf out, authorised by the API key Chromium
 * ships in its source. That is the route owocr takes — and so
 * GameSentenceMiner — and it is markedly better than the alternative.
 *
 * THE ALTERNATIVE IS GONE, WHICH IS WHY THIS FILE WAS REWRITTEN. The first
 * version of this engine posted the image to `lens.google.com/v3/upload` and
 * scraped the `AF_initDataCallback` payload out of the HTML that came back —
 * the older community route. Google now answers that endpoint with a flat
 * **403** for every request, whatever the headers, so the whole HTML-scraping
 * path (and the search-based parser that guarded it against shape changes)
 * went with it. Do not bring it back.
 *
 * Two consequences of this being unofficial remain true and are worth being
 * plain about:
 *
 *   * It is UNDOCUMENTED AND UNSUPPORTED. The protobuf field numbers below are
 *     read out of Chromium's own `components/lens/proto/` definitions, so they
 *     move only when Chromium's do — a far stabler contract than the HTML was,
 *     but still not a promise. `windows-ocr.js` stands behind it for that
 *     reason, and `debugDumpResponses` dumps the raw bytes for when it breaks.
 *   * The grab is sent STRAIGHT FROM THE USER'S MACHINE to Google. It never
 *     passes through kazura.io. A screen grab can contain anything that
 *     was on screen, and putting that through our infrastructure would be both
 *     a bandwidth bill and a promise we should not be making.
 *
 * Electron-free (Node's global fetch does the work), so the request builder
 * and the response parser are testable and the module can be exercised with an
 * injected fetch.
 */

const pb = require('./protobuf');
const { joinLines } = require('./text');

const ENDPOINT = 'https://lensfrontend-pa.googleapis.com/v1/crupload';

/* The key Chromium ships for the Lens overlay. It is a public client
 * identifier compiled into the browser, not a credential of ours. */
const API_KEY = 'AIzaSyDr2UxVnv_U85AbhhY8XSHSIavUW0DC-sY';

/* Field numbers from Chromium's components/lens/proto/. Named rather than
 * inlined because a bare `3` at a call site is unreviewable, and because these
 * are the single thing most likely to need updating. */
const F = {
  serverRequest: { objectsRequest: 1 },
  objectsRequest: { requestContext: 1, imageData: 3 },
  requestContext: { requestId: 3, clientContext: 4 },
  requestId: { uuid: 1, sequenceId: 2, imageSequenceId: 3, analyticsId: 4 },
  clientContext: { platform: 1, surface: 2, localeContext: 4, appId: 6, clientFilters: 17 },
  localeContext: { language: 1, region: 2, timeZone: 3 },
  clientFilters: { filter: 1 },
  filter: { filterType: 1 },
  imageData: { payload: 1, imageMetadata: 3 },
  imagePayload: { imageBytes: 1 },
  imageMetadata: { width: 1, height: 2 },

  serverResponse: { objectsResponse: 2 },
  objectsResponse: { text: 3 },
  text: { textLayout: 1, contentLanguage: 2 },
  textLayout: { paragraphs: 1 },
  paragraph: { lines: 2 },
  line: { words: 1 },
  word: { plainText: 2, textSeparator: 3 },
};

const PLATFORM_WEB = 1;
const SURFACE_CHROMIUM = 1;
const AUTO_FILTER = 1;

class OcrError extends Error {
  constructor(message, code, detail) {
    super(message);
    this.name = 'OcrError';
    this.code = code;
    this.detail = detail;
  }
}

/* PNG dimensions straight off the IHDR chunk — width and height are big-endian
 * uint32 at bytes 16 and 20 of every PNG. Read from the bytes rather than
 * passed in by the caller, so the metadata Lens is told can never disagree
 * with the image it is sent. */
function pngSize(png) {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) {
    throw new OcrError('That capture is not a PNG.', 'bad-image');
  }
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

function randomUuid() {
  /* A uint64. Kept under 2^63 so it is unambiguously positive on the wire. */
  const bytes = require('crypto').randomBytes(8);
  return BigInt(`0x${bytes.toString('hex')}`) >> 1n;
}

/** The serialized LensOverlayServerRequest for one image. */
function buildRequest(png, { language = '', region = '' } = {}) {
  const { width, height } = pngSize(png);

  const requestId = pb.message(
    pb.encodeVarint(F.requestId.uuid, randomUuid()),
    pb.encodeVarint(F.requestId.sequenceId, 0),
    pb.encodeVarint(F.requestId.imageSequenceId, 0),
    pb.encodeBytes(F.requestId.analyticsId, require('crypto').randomBytes(16)),
  );

  /* The locale is a hint, not a constraint — Lens detects the script itself,
     which is exactly why the companion can be pointed at any language without
     being told which. Sent when the user set one, omitted when they did not. */
  const localeContext = pb.message(
    language ? pb.encodeBytes(F.localeContext.language, language) : null,
    region ? pb.encodeBytes(F.localeContext.region, region) : null,
    pb.encodeBytes(F.localeContext.timeZone, ''),
  );

  const clientContext = pb.message(
    pb.encodeVarint(F.clientContext.platform, PLATFORM_WEB),
    pb.encodeVarint(F.clientContext.surface, SURFACE_CHROMIUM),
    pb.encodeBytes(F.clientContext.localeContext, localeContext),
    pb.encodeBytes(F.clientContext.appId, ''),
    pb.encodeBytes(
      F.clientContext.clientFilters,
      pb.message(
        pb.encodeBytes(F.clientFilters.filter, pb.message(pb.encodeVarint(F.filter.filterType, AUTO_FILTER))),
      ),
    ),
  );

  const imageData = pb.message(
    pb.encodeBytes(F.imageData.payload, pb.message(pb.encodeBytes(F.imagePayload.imageBytes, png))),
    pb.encodeBytes(
      F.imageData.imageMetadata,
      pb.message(
        pb.encodeVarint(F.imageMetadata.width, width),
        pb.encodeVarint(F.imageMetadata.height, height),
      ),
    ),
  );

  const objectsRequest = pb.message(
    pb.encodeBytes(
      F.objectsRequest.requestContext,
      pb.message(
        pb.encodeBytes(F.requestContext.requestId, requestId),
        pb.encodeBytes(F.requestContext.clientContext, clientContext),
      ),
    ),
    pb.encodeBytes(F.objectsRequest.imageData, imageData),
  );

  return pb.message(pb.encodeBytes(F.serverRequest.objectsRequest, objectsRequest));
}

/**
 * Pull the recognised lines out of a LensOverlayServerResponse.
 *
 * Lens answers with paragraphs of lines of words, and each word carries its
 * own `text_separator` — so the spacing WITHIN a line is Google's answer
 * rather than a guess, which is what makes 日本語 come back unspaced and
 * English spaced with no language setting anywhere. `text.js` still decides
 * how one line joins to the NEXT, which Lens says nothing about.
 */
function parseResponse(buffer) {
  const layout = pb.child(buffer, F.serverResponse.objectsResponse, F.objectsResponse.text, F.text.textLayout);
  if (!layout) return { lines: [], language: null };

  const lines = [];
  for (const paragraph of pb.repeated(layout, F.textLayout.paragraphs)) {
    for (const line of pb.repeated(paragraph, F.paragraph.lines)) {
      let out = '';
      for (const word of pb.repeated(line, F.line.words)) {
        out += pb.text(word, F.word.plainText) + pb.text(word, F.word.textSeparator);
      }
      const trimmed = out.trim();
      if (trimmed) lines.push(trimmed);
    }
  }

  const textNode = pb.child(buffer, F.serverResponse.objectsResponse, F.objectsResponse.text);
  return { lines, language: (textNode && pb.text(textNode, F.text.contentLanguage)) || null };
}

/**
 * Recognise text in a PNG.
 *
 * @param {Buffer|Uint8Array} png
 * @param {object} [options]
 * @param {AbortSignal} [options.signal]
 * @param {string} [options.ocrLanguage] BCP-47 hint; Lens detects the script itself
 * @param {typeof fetch} [options.fetchImpl] injected in tests
 * @param {(name: string, body: string|Buffer) => void} [options.onDebug]
 * @returns {Promise<{ text: string, lines: string[], language: string|null, engine: string }>}
 */
async function recognize(png, options = {}) {
  const { signal, fetchImpl = fetch, onDebug, ocrLanguage = '' } = options;

  const body = buildRequest(png, { language: ocrLanguage });
  if (onDebug) onDebug('lens-request.pb', body);

  let response;
  try {
    response = await fetchImpl(ENDPOINT, {
      method: 'POST',
      body,
      signal,
      headers: {
        'Content-Type': 'application/x-protobuf',
        'X-Goog-Api-Key': API_KEY,
      },
    });
  } catch (error) {
    if (error && error.name === 'AbortError') throw error;
    throw new OcrError(
      'Could not reach Google Lens. Check the connection and try again.',
      'network',
      error && error.message,
    );
  }

  if (!response.ok) {
    throw new OcrError(
      `Google Lens answered ${response.status}.`,
      response.status === 429 ? 'rate-limited' : 'http',
      response.status,
    );
  }

  const payload = Buffer.from(await response.arrayBuffer());
  if (onDebug) onDebug('lens-response.pb', payload);

  let parsed;
  try {
    parsed = parseResponse(payload);
  } catch (error) {
    throw new OcrError(
      'Google Lens answered with something this version cannot read.',
      'unreadable',
      error.message,
    );
  }

  if (!parsed.lines.length) {
    throw new OcrError(
      'Google Lens found no text in that selection.',
      'no-text',
      `response parsed, ${payload.length} bytes`,
    );
  }

  return {
    text: joinLines(parsed.lines),
    lines: parsed.lines,
    language: parsed.language,
    engine: 'google-lens',
  };
}

module.exports = {
  id: 'google-lens',
  label: 'Google Lens',
  description: 'Sends the selection to Google Lens. Best quality; needs a connection.',
  needsNetwork: true,
  available: () => true,
  recognize,
  /* exported for the tests */
  OcrError,
  ENDPOINT,
  API_KEY,
  FIELDS: F,
  buildRequest,
  parseResponse,
  pngSize,
};
