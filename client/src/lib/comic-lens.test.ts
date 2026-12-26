/* node --test client/src/lib/comic-lens.test.ts
 *
 * Synthetic Lens responses, built field by field, so the parse is pinned
 * without a network call or a real page. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FIELDS,
  Message,
  buildLensRequest,
  charAt,
  needsWordGap,
  parseLensResponse,
  rotatedBounds,
} from "./comic-lens.ts";

/* A protobuf writer with float32, which the module's own does not need. */
function varint(value: number): number[] {
  const out: number[] = [];
  let v = value;
  while (v > 0x7f) {
    out.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
  return out;
}
const bytes = (field: number, body: number[]) => [...varint((field << 3) | 2), ...varint(body.length), ...body];
const str = (field: number, s: string) => bytes(field, [...new TextEncoder().encode(s)]);
function f32(field: number, value: number): number[] {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setFloat32(0, value, true);
  return [...varint((field << 3) | 5), ...b];
}
type Box = { cx: number; cy: number; w: number; h: number; rot?: number };
const geometry = (field: number, box: Box) =>
  bytes(field, bytes(FIELDS.geometry.boundingBox, [
    ...f32(FIELDS.box.centerX, box.cx),
    ...f32(FIELDS.box.centerY, box.cy),
    ...f32(FIELDS.box.width, box.w),
    ...f32(FIELDS.box.height, box.h),
    ...(box.rot ? f32(FIELDS.box.rotationZ, box.rot) : []),
  ]));
const word = (text: string, sep: string, box?: Box) =>
  bytes(FIELDS.line.words, [
    ...str(FIELDS.word.plainText, text),
    ...str(FIELDS.word.textSeparator, sep),
    ...(box ? geometry(FIELDS.word.geometry, box) : []),
  ]);
const line = (box: Box, ...words: number[][]) =>
  bytes(FIELDS.paragraph.lines, [...words.flat(), ...geometry(FIELDS.line.geometry, box)]);
const paragraph = (...lines: number[][]) => bytes(FIELDS.textLayout.paragraphs, lines.flat());
const response = (...paragraphs: number[][]) =>
  Uint8Array.from(
    bytes(FIELDS.serverResponse.objectsResponse,
      bytes(FIELDS.objectsResponse.text, bytes(FIELDS.text.textLayout, paragraphs.flat()))),
  );

const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-4, `${a} vs ${b}`);

test("a vertical bubble reads right column first, one cell per character", () => {
  /* Two columns on a 1000x1500 page: 大丈夫 on the right, だよな on the left.
     Lens lists the left one first; reading order must put it second. */
  const page = parseLensResponse(
    response(
      paragraph(
        line({ cx: 0.40, cy: 0.20, w: 0.04, h: 0.12 }, word("だよな", "", { cx: 0.40, cy: 0.20, w: 0.04, h: 0.12 })),
        line({ cx: 0.45, cy: 0.20, w: 0.04, h: 0.12 }, word("大丈夫", "", { cx: 0.45, cy: 0.20, w: 0.04, h: 0.12 })),
      ),
    ),
    { language: "ja", imageWidth: 1000, imageHeight: 1500 },
  );
  assert.equal(page.blocks.length, 1);
  const block = page.blocks[0];
  assert.equal(block.vertical, true);
  assert.equal(block.text, "大丈夫だよな");
  assert.equal(block.chars.length, 6);
  assert.deepEqual(block.chars.map((c) => block.text.slice(c.start, c.end)), [..."大丈夫だよな"]);
  /* 丈 is the middle third of the right column, top to bottom. */
  const jo = block.chars[1];
  close(jo.x, 0.43);
  close(jo.h, 0.04);
  close(jo.y, 0.14 + 0.04);
  /* A tap inside 丈's cell finds it. */
  assert.deepEqual(charAt(page, 0.45, 0.20), { block: 0, char: 1 });
  assert.equal(charAt(page, 0.9, 0.9), null);
});

test("spaces Lens puts between Japanese characters are dropped", () => {
  const page = parseLensResponse(
    response(paragraph(line({ cx: 0.5, cy: 0.5, w: 0.3, h: 0.05 }, word("何", " "), word("だ", " "), word("と", "")))),
    { language: "ja", imageWidth: 1000, imageHeight: 1000 },
  );
  assert.equal(page.blocks[0].text, "何だと");
  assert.equal(page.blocks[0].vertical, false);
});

test("an English bubble joins its lines with a space, and keeps word boundaries", () => {
  const page = parseLensResponse(
    response(
      paragraph(
        line({ cx: 0.5, cy: 0.12, w: 0.30, h: 0.03 },
          word("IT'S", " ", { cx: 0.40, cy: 0.12, w: 0.08, h: 0.03 }),
          word("BEEN", "", { cx: 0.55, cy: 0.12, w: 0.08, h: 0.03 })),
        line({ cx: 0.5, cy: 0.10, w: 0.30, h: 0.03 }, word("WELL,", "", { cx: 0.5, cy: 0.10, w: 0.10, h: 0.03 })),
      ),
    ),
    { language: "en", imageWidth: 1000, imageHeight: 1500 },
  );
  const block = page.blocks[0];
  assert.equal(block.text, "WELL, IT'S BEEN");
  /* No box for either space. */
  assert.equal(block.chars.length, "WELL,IT'SBEEN".length);
  /* B of BEEN starts its own word's box, not a slice of the line's. */
  const b = block.chars.find((c) => block.text.slice(c.start, c.end) === "B");
  assert.ok(b);
  close(b.x, 0.51);
});

test("a line whose words do not spell it falls back to splitting the line box", () => {
  const page = parseLensResponse(
    response(paragraph(line({ cx: 0.5, cy: 0.5, w: 0.2, h: 0.05 }, word("ab", "", { cx: 0.5, cy: 0.5, w: 0.2, h: 0.05 }), word("c", "")))),
    { language: "en", imageWidth: 1000, imageHeight: 1000 },
  );
  const block = page.blocks[0];
  assert.equal(block.text, "abc");
  close(block.chars[1].x, 0.4 + 0.2 / 3);
});

test("text is NFKC before offsets are taken", () => {
  const page = parseLensResponse(
    response(paragraph(line({ cx: 0.5, cy: 0.5, w: 0.2, h: 0.05 }, word("ｶﾀｶﾅ", "")))),
    { language: "ja", imageWidth: 1000, imageHeight: 1000 },
  );
  assert.equal(page.blocks[0].text, "カタカナ");
  assert.equal(page.blocks[0].chars.length, 4);
});

test("rotation is undone in pixel space, not in normalized units", () => {
  /* A box 0.1 of the width by 0.05 of the height, turned 90° on a page twice
     as tall as it is wide: in pixels it is 100x150 on a 1000x2000 page, so
     turned it is 150 wide (0.15) and 100 tall (0.05). */
  const r = rotatedBounds(0.5, 0.5, 0.1, 0.05, Math.PI / 2, 0.5);
  close(r.w, 0.05 / 0.5);
  close(r.h, 0.1 * 0.5);
});

test("needsWordGap follows Fushi: Latin words and punctuation, never Japanese", () => {
  assert.equal(needsWordGap("SO", "LONG"), true);
  assert.equal(needsWordGap("WELL,", "IT"), true);
  assert.equal(needsWordGap("大丈夫", "だよ"), false);
  assert.equal(needsWordGap("", "IT"), false);
  assert.equal(needsWordGap("안녕", "하세요"), true);
});

test("the request carries the image, its size and the language hint", () => {
  const image = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
  const request = new Message(buildLensRequest({ image, width: 1200, height: 1500, language: "ja", requestId: 7 }));
  const objects = request.first(FIELDS.serverRequest.objectsRequest);
  const imageData = objects?.first(FIELDS.objectsRequest.imageData);
  const payload = imageData?.first(FIELDS.imageData.payload);
  assert.ok(payload);
  const locale = objects
    ?.first(FIELDS.objectsRequest.requestContext)
    ?.first(FIELDS.requestContext.clientContext)
    ?.first(FIELDS.clientContext.localeContext);
  assert.equal(locale?.string(FIELDS.localeContext.language), "ja");
});

test("garbage is a protocol error, not a crash", () => {
  assert.throws(
    () => parseLensResponse(Uint8Array.from([0x0a, 0xff]), { language: "ja", imageWidth: 10, imageHeight: 10 }),
    /Lens|protobuf/i,
  );
});
