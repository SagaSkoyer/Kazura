'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const pb = require('../src/main/ocr/protobuf');

test('a varint round-trips through the decoder', () => {
  for (const value of [0, 1, 127, 128, 300, 16383, 16384, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
    const fields = pb.decode(pb.encodeVarint(1, value));
    assert.equal(pb.first(fields, 1), BigInt(value));
  }
});

/* A Lens request id is a uint64; as a double it would lose its low bits. */
test('a 64-bit id survives as a BigInt', () => {
  const big = 9223372036854775807n;
  assert.equal(pb.first(pb.decode(pb.encodeVarint(1, big)), 1), big);
});

test('strings and bytes round-trip', () => {
  const message = pb.message(pb.encodeBytes(1, 'これは日本語'), pb.encodeBytes(2, Buffer.from([0, 1, 255])));
  assert.equal(pb.text(message, 1), 'これは日本語');
  assert.deepEqual([...pb.first(pb.decode(message), 2)], [0, 1, 255]);
});

test('nested messages are descended by field number', () => {
  const leaf = pb.message(pb.encodeBytes(2, 'found me'));
  const mid = pb.message(pb.encodeBytes(5, leaf));
  const root = pb.message(pb.encodeBytes(9, mid));
  assert.equal(pb.text(pb.child(root, 9, 5), 2), 'found me');
});

test('a path that does not exist is undefined, not a throw', () => {
  const root = pb.message(pb.encodeBytes(1, pb.message(pb.encodeBytes(2, 'x'))));
  assert.equal(pb.child(root, 1, 99), undefined);
  assert.equal(pb.child(root, 42), undefined);
  assert.equal(pb.text(undefined, 1), '');
  assert.deepEqual(pb.repeated(undefined, 1), []);
});

test('a repeated field comes back in order', () => {
  const message = pb.message(
    pb.encodeBytes(3, 'one'),
    pb.encodeBytes(3, 'two'),
    pb.encodeBytes(3, 'three'),
  );
  assert.deepEqual(
    pb.repeated(message, 3).map((buffer) => buffer.toString('utf8')),
    ['one', 'two', 'three'],
  );
});

/* The decoder is aimed at a message format nobody publishes, so a field it was
 * not written for must not disturb the ones it was. */
test('unknown fields do not disturb known ones', () => {
  const message = pb.message(
    pb.encodeVarint(7, 1234),
    pb.encodeBytes(1, 'wanted'),
    pb.encodeBytes(99, Buffer.from([9, 9, 9])),
  );
  assert.equal(pb.text(message, 1), 'wanted');
});

test('an empty message decodes to nothing', () => {
  assert.equal(pb.decode(Buffer.alloc(0)).size, 0);
});

test('message() drops absent parts, so optional fields can be written inline', () => {
  const message = pb.message(pb.encodeBytes(1, 'kept'), null, undefined, pb.encodeVarint(2, 5));
  const fields = pb.decode(message);
  assert.equal(fields.size, 2);
});

test('a truncated buffer is reported rather than returning half a message', () => {
  const good = pb.message(pb.encodeBytes(1, 'a reasonably long string'));
  assert.throws(() => pb.decode(good.subarray(0, good.length - 5)), /runs past the end/);
  assert.throws(() => pb.decode(Buffer.from([0x80])), /truncated varint/);
});

test('an unsupported wire type stops rather than desynchronising', () => {
  /* Field 1, wire type 3 (the deprecated start-group). */
  assert.throws(() => pb.decode(Buffer.from([0x0b])), /unsupported wire type/);
});
