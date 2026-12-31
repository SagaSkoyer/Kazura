'use strict';

/* The Comics page's way to Google Lens: post the page's bytes, hand back
 * Lens's bytes, understand neither.
 *
 * The Comics page on kazura.io (`client/src/pages/comic-reader.tsx`) reads a
 * comic page the way Fushi does — a Lens request built in the browser, a
 * response parsed there into blocks with a box for every character
 * (`client/src/lib/comic-lens.ts`). A browser cannot make that request
 * itself: the endpoint is Chromium's, not a public API. So the companion makes
 * it, from the user's machine, and nothing about it passes through
 * kazura.io — the same promise as a screen grab (see lens.js).
 *
 * Why a relay rather than a second parser here: the parse is the whole port,
 * and the Android app needs the same thing. One parse in the site serves both
 * hosts; each host carries only this — a fixed endpoint, a size cap, a cap on
 * requests in flight. The page is remote content, so that is all it gets: it
 * can ask for a POST to one Google URL with Chromium's key, which is what it
 * could already make Lens do through a capture.
 *
 * Electron-free, with an injectable fetch, so `test/lens-relay.test.js` covers
 * it under plain `node --test`. Its Android twin is `LensRelay.kt`.
 */

const { ENDPOINT, API_KEY } = require('./lens');

const MAX_REQUEST_BYTES = 10 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const MAX_IN_FLIGHT = 3;
const TIMEOUT_MS = 60000;

class RelayError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'RelayError';
    this.code = code;
  }
}

let inFlight = 0;

/**
 * POST one serialized Lens request; resolve with the response, base64.
 *
 * Error codes, which the page shows as-is: bad-request, busy, network,
 * timeout, http-<status>, too-large.
 */
async function relay(base64Body, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof base64Body !== 'string' || !base64Body) throw new RelayError('bad-request');
  const body = Buffer.from(base64Body, 'base64');
  /* A LensOverlayServerRequest opens with field 1 (objects_request), length-
     delimited: 0x0a. Not a validation of the image, just a refusal to post
     something that is plainly not a Lens request. */
  if (!body.length || body.length > MAX_REQUEST_BYTES || body[0] !== 0x0a) {
    throw new RelayError('bad-request');
  }
  if (inFlight >= MAX_IN_FLIGHT) throw new RelayError('busy');

  inFlight += 1;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      response = await fetchImpl(ENDPOINT, {
        method: 'POST',
        body,
        signal: controller.signal,
        headers: { 'Content-Type': 'application/x-protobuf', 'X-Goog-Api-Key': API_KEY },
      });
    } catch (error) {
      if (error && error.name === 'AbortError') throw new RelayError('timeout');
      throw new RelayError('network', error && error.message);
    }
    if (!response.ok) throw new RelayError(`http-${response.status}`);
    const declared = Number(response.headers?.get?.('content-length') || 0);
    if (declared > MAX_RESPONSE_BYTES) throw new RelayError('too-large');
    const payload = Buffer.from(await response.arrayBuffer());
    if (payload.length > MAX_RESPONSE_BYTES) throw new RelayError('too-large');
    return payload.toString('base64');
  } finally {
    clearTimeout(timer);
    inFlight -= 1;
  }
}

module.exports = { relay, RelayError, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, MAX_IN_FLIGHT };
