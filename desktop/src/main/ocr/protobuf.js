'use strict';

/* Just enough protobuf to talk to Google Lens.
 *
 * Lens's real endpoint speaks binary protobuf, not JSON and not HTML, so
 * something has to encode a request and walk a response. That something is
 * ~150 lines of wire format rather than a dependency, for the same reason
 * `tools/build_icons.py` writes out its own connected-component labelling
 * instead of pulling in numpy: this app ships to users, and the whole of what
 * is needed here is four wire types and a varint.
 *
 * The wire format is genuinely small. Every field is a varint tag —
 * `(fieldNumber << 3) | wireType` — followed by a payload whose shape the wire
 * type gives:
 *
 *   0  varint          integers, bools, enums
 *   1  64-bit          fixed64, double
 *   2  length-delimited strings, bytes, and NESTED MESSAGES
 *   5  32-bit          fixed32, float
 *
 * Wire type 2 is the important one: a nested message is just bytes, so the
 * decoder can descend without knowing any schema. That is what makes reading
 * a response a matter of following field numbers rather than compiling a
 * .proto — see `lens.js` for the numbers and where they come from.
 *
 * Unknown fields are kept rather than skipped, because this decoder is aimed
 * at a message format nobody publishes: the day Google adds a field, the
 * fields already being read must keep working.
 */

/* ------------------------------------------------------------------ *
 * Writing
 * ------------------------------------------------------------------ */

function varint(value) {
  /* BigInt throughout: a Lens request id is a uint64 and would lose its low
     bits as a double. */
  let remaining = BigInt(value);
  const bytes = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

function tag(field, wireType) {
  return varint((BigInt(field) << 3n) | BigInt(wireType));
}

/** A varint field (integers, enums, bools). */
function encodeVarint(field, value) {
  return Buffer.concat([tag(field, 0), varint(value)]);
}

/** A length-delimited field (strings, bytes, nested messages). */
function encodeBytes(field, value) {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  return Buffer.concat([tag(field, 2), varint(body.length), body]);
}

/**
 * Build a message from a list of parts.
 * Parts are already-encoded buffers; null and undefined are dropped so a
 * caller can write optional fields inline.
 */
function message(...parts) {
  return Buffer.concat(parts.filter(Boolean));
}

/* ------------------------------------------------------------------ *
 * Reading
 * ------------------------------------------------------------------ */

function readVarint(buffer, offset) {
  let result = 0n;
  let shift = 0n;
  let index = offset;
  for (;;) {
    if (index >= buffer.length) throw new Error('truncated varint');
    const byte = buffer[index++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7n;
    /* A varint is at most ten bytes; more than that is a corrupt or
       misaligned stream, and continuing would loop on garbage. */
    if (shift > 63n) throw new Error('varint too long');
  }
  return { value: result, offset: index };
}

/**
 * Decode one message into `fieldNumber -> [values]`.
 *
 * Repeated fields arrive as repeated tags rather than as an array, so every
 * field is collected into a list and the caller decides whether it expected
 * one or many.
 *
 * @returns {Map<number, Array<Buffer|bigint>>}
 */
function decode(buffer) {
  const fields = new Map();
  let offset = 0;

  const push = (field, value) => {
    const existing = fields.get(field);
    if (existing) existing.push(value);
    else fields.set(field, [value]);
  };

  while (offset < buffer.length) {
    const header = readVarint(buffer, offset);
    offset = header.offset;
    const field = Number(header.value >> 3n);
    const wireType = Number(header.value & 0x7n);

    if (wireType === 0) {
      const read = readVarint(buffer, offset);
      offset = read.offset;
      push(field, read.value);
    } else if (wireType === 2) {
      const read = readVarint(buffer, offset);
      const length = Number(read.value);
      const start = read.offset;
      const end = start + length;
      if (end > buffer.length) throw new Error('length-delimited field runs past the end');
      push(field, buffer.subarray(start, end));
      offset = end;
    } else if (wireType === 1) {
      push(field, buffer.subarray(offset, offset + 8));
      offset += 8;
    } else if (wireType === 5) {
      push(field, buffer.subarray(offset, offset + 4));
      offset += 4;
    } else {
      /* Wire types 3 and 4 are the deprecated start/end group. Nothing Lens
         sends uses them, and guessing at a length here would desynchronise the
         whole stream — better to stop than to return plausible nonsense. */
      throw new Error(`unsupported wire type ${wireType}`);
    }
  }

  return fields;
}

/** The first value of a field, or undefined. */
function first(fields, field) {
  const values = fields.get(field);
  return values && values.length ? values[0] : undefined;
}

/** Descend a path of field numbers through nested messages. */
function child(buffer, ...path) {
  let current = buffer;
  for (const field of path) {
    if (!Buffer.isBuffer(current)) return undefined;
    const value = first(decode(current), field);
    if (!Buffer.isBuffer(value)) return undefined;
    current = value;
  }
  return current;
}

/** Every value of a repeated length-delimited field, as buffers. */
function repeated(buffer, field) {
  if (!Buffer.isBuffer(buffer)) return [];
  const values = decode(buffer).get(field) || [];
  return values.filter(Buffer.isBuffer);
}

/** A string field. */
function text(buffer, field) {
  if (!Buffer.isBuffer(buffer)) return '';
  const value = first(decode(buffer), field);
  return Buffer.isBuffer(value) ? value.toString('utf8') : '';
}

module.exports = {
  encodeVarint,
  encodeBytes,
  message,
  varint,
  decode,
  first,
  child,
  repeated,
  text,
};
