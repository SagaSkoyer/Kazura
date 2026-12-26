'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const pb = require('../src/main/ocr/protobuf');
const lens = require('../src/main/ocr/lens');

const F = lens.FIELDS;

/* A minimal but real PNG: the signature plus an IHDR saying 640x360. Only the
 * header is read, and reading it off the bytes rather than trusting a caller
 * is what stops the metadata disagreeing with the image. */
function fakePng(width, height) {
  const png = Buffer.alloc(64);
  png.writeUInt32BE(0x89504e47, 0);
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

test('dimensions are read off the PNG header', () => {
  assert.deepEqual(lens.pngSize(fakePng(640, 360)), { width: 640, height: 360 });
});

test('something that is not a PNG is refused before it is uploaded', () => {
  assert.throws(() => lens.pngSize(Buffer.from('not an image at all, really')), /not a PNG/);
  assert.throws(() => lens.pngSize(Buffer.alloc(4)), /not a PNG/);
});

test('the request carries the image bytes and its true dimensions', () => {
  const png = fakePng(800, 600);
  const request = lens.buildRequest(png);

  const imageData = pb.child(request, F.serverRequest.objectsRequest, F.objectsRequest.imageData);
  const payload = pb.child(imageData, F.imageData.payload);
  const metadata = pb.child(imageData, F.imageData.imageMetadata);

  assert.deepEqual(pb.first(pb.decode(payload), F.imagePayload.imageBytes), png);
  assert.equal(pb.first(pb.decode(metadata), F.imageMetadata.width), 800n);
  assert.equal(pb.first(pb.decode(metadata), F.imageMetadata.height), 600n);
});

test('every request gets its own id', () => {
  const png = fakePng(10, 10);
  const idOf = (request) =>
    pb.first(
      pb.decode(
        pb.child(
          request,
          F.serverRequest.objectsRequest,
          F.objectsRequest.requestContext,
          F.requestContext.requestId,
        ),
      ),
      F.requestId.uuid,
    );
  assert.notEqual(idOf(lens.buildRequest(png)), idOf(lens.buildRequest(png)));
});

/* The language is a hint. Lens detects the script itself, which is what lets
 * the companion be pointed at any language without being told which. */
test('a language hint is sent when set and omitted when not', () => {
  const localeOf = (request) =>
    pb.child(
      request,
      F.serverRequest.objectsRequest,
      F.objectsRequest.requestContext,
      F.requestContext.clientContext,
      F.clientContext.localeContext,
    );

  assert.equal(pb.text(localeOf(lens.buildRequest(fakePng(4, 4), { language: 'ja' })), F.localeContext.language), 'ja');
  assert.equal(pb.text(localeOf(lens.buildRequest(fakePng(4, 4))), F.localeContext.language), '');
});

/* Build a response the way the server does: paragraphs of lines of words,
 * each word carrying its own separator. */
function fakeResponse(paragraphs, language = 'en') {
  const word = ([plain, separator]) =>
    pb.encodeBytes(
      F.line.words,
      pb.message(
        pb.encodeBytes(F.word.plainText, plain),
        pb.encodeBytes(F.word.textSeparator, separator),
      ),
    );
  const line = (words) => pb.encodeBytes(F.paragraph.lines, pb.message(...words.map(word)));
  const paragraph = (lines) => pb.encodeBytes(F.textLayout.paragraphs, pb.message(...lines.map(line)));

  return pb.message(
    pb.encodeBytes(
      F.serverResponse.objectsResponse,
      pb.message(
        pb.encodeBytes(
          F.objectsResponse.text,
          pb.message(
            pb.encodeBytes(F.text.textLayout, pb.message(...paragraphs.map(paragraph))),
            pb.encodeBytes(F.text.contentLanguage, language),
          ),
        ),
      ),
    ),
  );
}

/* Buffer.prototype.buffer is Node's SHARED pool, so `.buffer.slice(0)` hands
 * back the whole pool rather than this buffer's bytes — a decoder fed that
 * sees garbage. Every fake response goes through here. */
function toArrayBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length);
}

test('words are joined by the separators Lens supplies, not by a guess', () => {
  const response = fakeResponse([[[['The', ' '], ['quick', ' '], ['fox', '']]]]);
  assert.deepEqual(lens.parseResponse(response).lines, ['The quick fox']);
});

/* The reason this matters: Japanese words come back with empty separators, so
 * the line is correct without anything here knowing it is Japanese. */
test('an empty separator leaves a CJK line unspaced', () => {
  const response = fakeResponse([[[['これ', ''], ['は', ''], ['日本語', '']]]], 'ja');
  const parsed = lens.parseResponse(response);
  assert.deepEqual(parsed.lines, ['これは日本語']);
  assert.equal(parsed.language, 'ja');
});

test('every line of every paragraph comes back, in order', () => {
  const response = fakeResponse([
    [[['first', '']], [['second', '']]],
    [[['third', '']]],
  ]);
  assert.deepEqual(lens.parseResponse(response).lines, ['first', 'second', 'third']);
});

test('a response with no text yields no lines rather than throwing', () => {
  assert.deepEqual(lens.parseResponse(pb.message(pb.encodeVarint(1, 0))).lines, []);
  assert.deepEqual(lens.parseResponse(Buffer.alloc(0)).lines, []);
});

test('blank lines are dropped', () => {
  const response = fakeResponse([[[['  ', '']], [['real', '']]]]);
  assert.deepEqual(lens.parseResponse(response).lines, ['real']);
});

test('an HTTP failure is reported with a code the registry can act on', async () => {
  const fetchImpl = async () => ({ ok: false, status: 403 });
  await assert.rejects(lens.recognize(fakePng(4, 4), { fetchImpl }), (error) => {
    assert.equal(error.code, 'http');
    assert.match(error.message, /403/);
    return true;
  });

  const rateLimited = async () => ({ ok: false, status: 429 });
  await assert.rejects(lens.recognize(fakePng(4, 4), { fetchImpl: rateLimited }), (error) => {
    assert.equal(error.code, 'rate-limited');
    return true;
  });
});

test('an empty selection is "no-text", which the registry must not spend a fallback on', async () => {
  const fetchImpl = async () => ({
    ok: true,
    arrayBuffer: async () => toArrayBuffer(fakeResponse([])),
  });
  await assert.rejects(lens.recognize(fakePng(4, 4), { fetchImpl }), (error) => {
    assert.equal(error.code, 'no-text');
    return true;
  });
});

test('a successful call returns joined text and the detected language', async () => {
  const response = fakeResponse([[[['hello', ' '], ['world', '']]]], 'en');
  const fetchImpl = async (url, init) => {
    assert.equal(url, lens.ENDPOINT);
    assert.equal(init.headers['Content-Type'], 'application/x-protobuf');
    assert.ok(init.headers['X-Goog-Api-Key']);
    return { ok: true, arrayBuffer: async () => toArrayBuffer(response) };
  };
  const result = await lens.recognize(fakePng(4, 4), { fetchImpl });
  assert.equal(result.text, 'hello world');
  assert.equal(result.language, 'en');
  assert.equal(result.engine, 'google-lens');
});
