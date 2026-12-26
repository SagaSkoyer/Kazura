/* Google Lens for comic pages: the request, and the response read back as
 * blocks of text with a hit box for every character.
 *
 * A port of Fushi's manga OCR (github.com/hajisensai/Fushi,
 * `fushi/lib/src/media/manga/ocr/google_lens_protocol.dart` and
 * `google_lens_ocr_service.dart`), which is itself the Niratan reader's
 * approach. What it keeps, and why each piece is there:
 *
 *   - **Every paragraph is one block, read as one string.** Lens answers in
 *     paragraphs of lines of words. A speech bubble is usually one paragraph;
 *     its lines are sorted into reading order (vertical text: right-to-left
 *     columns, each top-to-bottom) and joined, with a space at a line break
 *     only where a Latin-script word would otherwise be glued to the next one
 *     (`needsWordGap`) — Japanese joins seamlessly.
 *   - **Every visible character gets its own box**, carrying its UTF-16 range
 *     in the block's string. That is what makes a tap land on a character
 *     rather than on "somewhere in the bubble", and what lets the page find
 *     the word containing it. Each Lens *word* box is split evenly along the
 *     reading direction; when a word has no geometry, or the words do not
 *     spell the line, the *line* box is split instead. Splitting per word
 *     rather than per line is the fix for Fushi's BUG-2878: a line box carries
 *     margins and uneven spacing, so cells cut from it drift off the glyphs.
 *   - **Rotation is undone with the page's aspect ratio** (`rotatedBounds`).
 *     Lens normalizes x by the image width and y by its height, but its
 *     rotation is an angle in real pixels — mixing the two scales in one
 *     sin/cos is right only for a square page, and a comic page never is
 *     (Fushi's BUG-1172).
 *
 * What it does not keep: Fushi's sentence grouping across neighbouring
 * columns and its furigana detection exist for mining a whole bubble as a
 * sentence. The Comics page has no sentence — its pop-up is audio and the
 * dictionary — so a block stands alone.
 *
 * One deliberate difference: Kazura's text is NFKC everywhere
 * (`tokenize-local.js` normalizes before cutting, and every offset on every
 * surface indexes the NFKC string), so line and word text are normalized here,
 * before any offset is taken. A character whose NFKC form changes its length
 * (㌔ → キロ) only costs that line its per-word cells.
 *
 * The field numbers are Chromium's `components/lens/proto/`, the same source as
 * `desktop/src/main/ocr/lens.js` — the desktop's screen-capture OCR, which
 * reads text only and builds its own request. They are two readers of one
 * protocol; if Google moves a field, both move.
 *
 * No DOM and no imports, so `comic-lens.test.ts` runs it under plain
 * `node --test`. Preparing the image (a canvas) is in `comic-ocr.ts`.
 */

export const LENS_ENDPOINT = "https://lensfrontend-pa.googleapis.com/v1/crupload";

/* Fushi's ceiling, and Chromium's: the long side is cut to this before the
 * upload. Coordinates come back normalized, so they map onto the original. */
export const LENS_MAX_IMAGE_DIMENSION = 1500;
export const LENS_MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const MAX_REGIONS_PER_PAGE = 100_000;

/* Bump when the parse changes what it produces; cached pages under an older
 * version are re-read from Lens (`comic-ocr.ts`). */
export const COMIC_PARSER_VERSION = 1;

export const FIELDS = {
  serverRequest: { objectsRequest: 1 },
  objectsRequest: { requestContext: 1, imageData: 3 },
  requestContext: { requestId: 3, clientContext: 4 },
  requestId: { uuid: 1, sequenceId: 2, imageSequenceId: 3 },
  clientContext: { platform: 1, surface: 2, localeContext: 4 },
  localeContext: { language: 1, region: 2, timeZone: 3 },
  imageData: { payload: 1, imageMetadata: 3 },
  imagePayload: { imageBytes: 1 },
  imageMetadata: { width: 1, height: 2 },

  serverResponse: { objectsResponse: 2 },
  objectsResponse: { text: 3 },
  text: { textLayout: 1 },
  textLayout: { paragraphs: 1 },
  paragraph: { lines: 2, geometry: 3 },
  line: { words: 1, geometry: 2 },
  word: { plainText: 2, textSeparator: 3, geometry: 4 },
  geometry: { boundingBox: 1 },
  box: { centerX: 1, centerY: 2, width: 3, height: 4, rotationZ: 5 },
} as const;

/* Chromium's enum values: Platform.WEB, Surface.CHROMIUM — Fushi's choice. */
const PLATFORM_WEB = 3;
const SURFACE_CHROMIUM = 4;

/** Kazura's language names → the hint Lens is given. */
export const LENS_LANGUAGE: Record<string, string> = {
  Japanese: "ja",
  Mandarin: "zh",
  Korean: "ko",
  English: "en",
  Spanish: "es",
  French: "fr",
  German: "de",
  Italian: "it",
  Portuguese: "pt",
  Russian: "ru",
  Hindi: "hi",
};

/* ------------------------------------------------------------------ *
 * Output
 * ------------------------------------------------------------------ */

/** A rectangle in page coordinates normalized to 0..1. */
export type NormRect = { x: number; y: number; w: number; h: number };

export type ComicChar = NormRect & {
  /** UTF-16 range of this character in its block's `text`. */
  start: number;
  end: number;
};

export type ComicBlock = NormRect & {
  /** NFKC, in reading order. */
  text: string;
  vertical: boolean;
  /** Every visible character, in reading order. Whitespace has no box. */
  chars: ComicChar[];
};

export type ComicPage = {
  blocks: ComicBlock[];
};

export class LensProtocolError extends Error {
  constructor(message = "invalid Lens protobuf") {
    super(message);
    this.name = "LensProtocolError";
  }
}

/* ------------------------------------------------------------------ *
 * Protobuf, as much of it as Lens needs
 * ------------------------------------------------------------------ */

class Writer {
  private parts: number[] = [];

  varint(value: number) {
    let remaining = Math.floor(value);
    while (remaining > 0x7f) {
      this.parts.push((remaining % 0x80) | 0x80);
      remaining = Math.floor(remaining / 0x80);
    }
    this.parts.push(remaining);
  }

  uint(field: number, value: number) {
    this.varint(field << 3);
    this.varint(value);
  }

  bytes(field: number, value: Uint8Array) {
    this.varint((field << 3) | 2);
    this.varint(value.length);
    for (let i = 0; i < value.length; i++) this.parts.push(value[i]);
  }

  string(field: number, value: string) {
    this.bytes(field, new TextEncoder().encode(value));
  }

  message(field: number, build: (nested: Writer) => void) {
    const nested = new Writer();
    build(nested);
    this.bytes(field, nested.take());
  }

  take(): Uint8Array {
    return Uint8Array.from(this.parts);
  }
}

type Field = { wire: number; value: Uint8Array };

export class Message {
  private fields = new Map<number, Field[]>();

  constructor(data: Uint8Array) {
    let offset = 0;
    const varint = (): number => {
      let result = 0;
      let scale = 1;
      for (let i = 0; i < 10; i++) {
        if (offset >= data.length) throw new LensProtocolError();
        const byte = data[offset++];
        result += (byte & 0x7f) * scale;
        if (!(byte & 0x80)) return result;
        scale *= 0x80;
      }
      throw new LensProtocolError();
    };
    const read = (count: number): Uint8Array => {
      if (count < 0 || offset + count > data.length) throw new LensProtocolError();
      const out = data.subarray(offset, offset + count);
      offset += count;
      return out;
    };
    while (offset < data.length) {
      const tag = varint();
      const field = Math.floor(tag / 8);
      const wire = tag % 8;
      if (field <= 0) throw new LensProtocolError();
      let value: Uint8Array;
      switch (wire) {
        case 0:
          varint();
          value = new Uint8Array(0);
          break;
        case 1:
          value = read(8);
          break;
        case 2:
          value = read(varint());
          break;
        case 5:
          value = read(4);
          break;
        default:
          throw new LensProtocolError("unsupported wire type");
      }
      const list = this.fields.get(field);
      if (list) list.push({ wire, value });
      else this.fields.set(field, [{ wire, value }]);
    }
  }

  messages(field: number): Message[] {
    return (this.fields.get(field) || []).filter((f) => f.wire === 2).map((f) => new Message(f.value));
  }

  first(field: number): Message | null {
    const found = (this.fields.get(field) || []).find((f) => f.wire === 2);
    return found ? new Message(found.value) : null;
  }

  string(field: number): string {
    const found = (this.fields.get(field) || []).find((f) => f.wire === 2);
    if (!found) return "";
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(found.value);
    } catch {
      throw new LensProtocolError("invalid UTF-8");
    }
  }

  float32(field: number): number | null {
    const found = (this.fields.get(field) || []).find((f) => f.wire === 5);
    if (!found || found.value.length !== 4) return null;
    return new DataView(found.value.buffer, found.value.byteOffset, 4).getFloat32(0, true);
  }
}

/* ------------------------------------------------------------------ *
 * Request
 * ------------------------------------------------------------------ */

function randomRequestId(): number {
  /* Positive and inside a double's integer range; Lens only wants it unique. */
  const words = new Uint32Array(2);
  crypto.getRandomValues(words);
  return Math.max(1, (words[0] & 0x1fffff) * 0x100000000 + words[1]);
}

/** The serialized LensOverlayServerRequest for one prepared image. */
export function buildLensRequest(input: {
  image: Uint8Array;
  width: number;
  height: number;
  language: string;
  requestId?: number;
}): Uint8Array {
  const root = new Writer();
  root.message(FIELDS.serverRequest.objectsRequest, (objects) => {
    objects.message(FIELDS.objectsRequest.requestContext, (context) => {
      context.message(FIELDS.requestContext.requestId, (id) => {
        id.uint(FIELDS.requestId.uuid, input.requestId ?? randomRequestId());
        id.uint(FIELDS.requestId.sequenceId, 1);
        id.uint(FIELDS.requestId.imageSequenceId, 1);
      });
      context.message(FIELDS.requestContext.clientContext, (client) => {
        client.uint(FIELDS.clientContext.platform, PLATFORM_WEB);
        client.uint(FIELDS.clientContext.surface, SURFACE_CHROMIUM);
        client.message(FIELDS.clientContext.localeContext, (locale) => {
          locale.string(FIELDS.localeContext.language, input.language);
          locale.string(FIELDS.localeContext.region, "US");
          locale.string(FIELDS.localeContext.timeZone, "America/New_York");
        });
      });
    });
    objects.message(FIELDS.objectsRequest.imageData, (image) => {
      image.message(FIELDS.imageData.payload, (payload) => {
        payload.bytes(FIELDS.imagePayload.imageBytes, input.image);
      });
      image.message(FIELDS.imageData.imageMetadata, (metadata) => {
        metadata.uint(FIELDS.imageMetadata.width, input.width);
        metadata.uint(FIELDS.imageMetadata.height, input.height);
      });
    });
  });
  return root.take();
}

/* ------------------------------------------------------------------ *
 * Response
 * ------------------------------------------------------------------ */

type Geometry = { rect: NormRect; rotation: number; vertical: boolean };
type Word = { glyphs: string[]; geometry: Geometry };
type Line = { text: string; geometry: Geometry; words: Word[] | null };

const graphemeSegmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

function graphemes(text: string): string[] {
  if (!graphemeSegmenter) return Array.from(text);
  return Array.from(graphemeSegmenter.segment(text), (s) => s.segment);
}

/* Fushi's `mangaOcrNeedsWordGap`: the scripts that separate words with spaces,
 * and the Latin punctuation a line can end on before the next word. Hangul and
 * Devanagari are added to Fushi's list: Kazura studies Korean and Hindi,
 * and both put spaces between words. */
/* Built with the constructor: the repo's tsconfig sets no `target`, and tsc
   refuses a `/u` literal under its ES3 default. */
const SPACE_DELIMITED = new RegExp(
  "^[\\p{Script=Latin}\\p{Script=Greek}\\p{Script=Cyrillic}\\p{Script=Armenian}" +
    "\\p{Script=Hebrew}\\p{Script=Arabic}\\p{Script=Georgian}\\p{Script=Hangul}" +
    "\\p{Script=Devanagari}0-9]",
  "u",
);
const GAP_PUNCTUATION = /^[.,!?;:…'"’”)\]]$/;

/** Whether `before` and `after`, joined at a line break, need a space. */
export function needsWordGap(before: string, after: string): boolean {
  if (!before || !after) return false;
  const last = graphemes(before).pop() || "";
  const first = graphemes(after)[0] || "";
  if (!SPACE_DELIMITED.test(first)) return false;
  return SPACE_DELIMITED.test(last) || GAP_PUNCTUATION.test(last);
}

/* Fushi strips every space from Japanese and Chinese (Lens puts them between
 * characters), and collapses runs elsewhere. Korean keeps its spaces: they
 * are its word boundaries.
 *
 * Exported because the local (on-machine) engines in `comic-ocr.ts` must treat
 * their recognized lines by the same rule: a block assembled one way here and
 * another way there would tokenize differently, and the user would see a
 * page's words cut differently depending on which engine read them. */
export function normalizeLine(text: string, lang: string): string {
  const nfkc = text.normalize("NFKC").trim();
  if (lang === "ja" || lang === "zh") return nfkc.replace(/\s+/g, "");
  return nfkc.split(/\s+/).join(" ");
}

/**
 * The axis-aligned bounds of a rotated box, normalized.
 *
 * `width` is normalized by the image width and `height` by its height, so they
 * cannot share one sin/cos. X is first stretched by `aspect` into a space where
 * both axes are in image-height units, projected there, and the half-width
 * divided back. At aspect 1 this is the naive formula.
 */
export function rotatedBounds(
  centerX: number,
  centerY: number,
  width: number,
  height: number,
  rotation: number,
  aspect: number,
): NormRect {
  const cos = Math.abs(Math.cos(rotation));
  const sin = Math.abs(Math.sin(rotation));
  const isoWidth = width * aspect;
  const halfWidth = (isoWidth * cos + height * sin) / 2 / aspect;
  const halfHeight = (isoWidth * sin + height * cos) / 2;
  const left = Math.max(0, centerX - halfWidth);
  const top = Math.max(0, centerY - halfHeight);
  const right = Math.min(1, centerX + halfWidth);
  const bottom = Math.min(1, centerY + halfHeight);
  return { x: left, y: top, w: right - left, h: bottom - top };
}

function readGeometry(message: Message | null, aspect: number): Geometry | null {
  const box = message?.first(FIELDS.geometry.boundingBox);
  if (!box) return null;
  const cx = box.float32(FIELDS.box.centerX);
  const cy = box.float32(FIELDS.box.centerY);
  const w = box.float32(FIELDS.box.width);
  const h = box.float32(FIELDS.box.height);
  if (cx == null || cy == null || w == null || h == null || w <= 0 || h <= 0) return null;
  const rotation = box.float32(FIELDS.box.rotationZ) ?? 0;
  const rect = rotatedBounds(cx, cy, w, h, rotation, aspect);
  if (rect.w <= 0 || rect.h <= 0) return null;
  /* Fushi compares the normalized height and width directly. Compared in
     pixels instead (width × aspect), so a portrait page's narrow normalized
     width does not make a short horizontal line read as a column. */
  const vertical = Math.abs(Math.abs(rotation) - Math.PI / 2) < 0.5 || rect.h > rect.w * aspect * 1.25;
  return { rect, rotation, vertical };
}

function readWords(line: Message, aspect: number): Word[] | null {
  const words: Word[] = [];
  for (const word of line.messages(FIELDS.line.words)) {
    const glyphs = graphemes(word.string(FIELDS.word.plainText).normalize("NFKC")).filter(
      (g) => g.trim() !== "",
    );
    if (!glyphs.length) continue;
    const geometry = readGeometry(word.first(FIELDS.word.geometry), aspect);
    if (!geometry) return null;
    words.push({ glyphs, geometry });
  }
  return words;
}

function splitCell(rect: NormRect, index: number, count: number, vertical: boolean): NormRect {
  return vertical
    ? { x: rect.x, y: rect.y + (index * rect.h) / count, w: rect.w, h: rect.h / count }
    : { x: rect.x + (index * rect.w) / count, y: rect.y, w: rect.w / count, h: rect.h };
}

/* Each character's cell inside its own word's box; null when the words do not
 * spell the line character for character. */
function wordCells(characters: string[], words: Word[] | null, vertical: boolean): NormRect[] | null {
  if (!words || !words.length) return null;
  const cells: NormRect[] = [];
  for (const word of words) {
    const count = word.glyphs.length;
    for (let i = 0; i < count; i++) {
      if (cells.length >= characters.length || characters[cells.length] !== word.glyphs[i]) return null;
      cells.push(splitCell(word.geometry.rect, i, count, vertical));
    }
  }
  return cells.length === characters.length ? cells : null;
}

function lineCharacters(line: Line, base: number, vertical: boolean): ComicChar[] {
  const visible: { text: string; start: number; end: number }[] = [];
  let offset = base;
  for (const g of graphemes(line.text)) {
    const end = offset + g.length;
    if (g.trim() !== "") visible.push({ text: g, start: offset, end });
    offset = end;
  }
  if (!visible.length) return [];
  const cells = wordCells(visible.map((c) => c.text), line.words, vertical);
  return visible.map((c, i) => ({
    ...(cells ? cells[i] : splitCell(line.geometry.rect, i, visible.length, vertical)),
    start: c.start,
    end: c.end,
  }));
}

/**
 * Read a LensOverlayServerResponse as blocks.
 *
 * `imageWidth` / `imageHeight` are the dimensions of the image SENT to Lens
 * (after downscaling): the aspect ratio is what undoes rotation, and Lens's
 * normalized coordinates map onto the original page unchanged.
 */
export function parseLensResponse(
  data: Uint8Array,
  options: { language: string; imageWidth: number; imageHeight: number },
): ComicPage {
  const { language, imageWidth, imageHeight } = options;
  if (!(imageWidth > 0) || !(imageHeight > 0)) throw new LensProtocolError("invalid image dimensions");
  const aspect = imageWidth / imageHeight;
  const root = new Message(data);
  const paragraphs =
    root
      .first(FIELDS.serverResponse.objectsResponse)
      ?.first(FIELDS.objectsResponse.text)
      ?.first(FIELDS.text.textLayout)
      ?.messages(FIELDS.textLayout.paragraphs) ?? [];

  const blocks: ComicBlock[] = [];
  let regionCount = 0;
  for (const paragraph of paragraphs) {
    const lines: Line[] = [];
    for (const raw of paragraph.messages(FIELDS.paragraph.lines)) {
      const text = normalizeLine(
        raw
          .messages(FIELDS.line.words)
          .map((w) => w.string(FIELDS.word.plainText) + w.string(FIELDS.word.textSeparator))
          .join(""),
        language,
      );
      const geometry = readGeometry(raw.first(FIELDS.line.geometry), aspect);
      if (!text || !geometry) continue;
      lines.push({ text, geometry, words: readWords(raw, aspect) });
    }
    if (!lines.length) continue;

    const paragraphGeometry = readGeometry(paragraph.first(FIELDS.paragraph.geometry), aspect);
    const vertical =
      paragraphGeometry?.vertical === true ||
      lines.filter((l) => l.geometry.vertical).length * 2 > lines.length;

    /* Reading order. Vertical: columns right to left, each top to bottom.
       Horizontal: rows top to bottom, each left to right. The 0.002 slack
       keeps two boxes of one column (or row) from being ordered by noise. */
    const centerX = (r: NormRect) => r.x + r.w / 2;
    lines.sort((a, b) => {
      const ra = a.geometry.rect;
      const rb = b.geometry.rect;
      if (vertical) {
        if (Math.abs(centerX(ra) - centerX(rb)) > 0.002) return centerX(rb) - centerX(ra);
        return ra.y - rb.y;
      }
      if (Math.abs(ra.y - rb.y) > 0.002) return ra.y - rb.y;
      return ra.x - rb.x;
    });

    let text = "";
    let previous = "";
    const chars: ComicChar[] = [];
    let left = 1;
    let top = 1;
    let right = 0;
    let bottom = 0;
    for (const line of lines) {
      if (needsWordGap(previous, line.text)) text += " ";
      previous = line.text;
      const cells = lineCharacters(line, text.length, vertical);
      regionCount += cells.length;
      if (regionCount > MAX_REGIONS_PER_PAGE) throw new LensProtocolError("too many text regions");
      chars.push(...cells);
      text += line.text;
      const r = line.geometry.rect;
      left = Math.min(left, r.x);
      top = Math.min(top, r.y);
      right = Math.max(right, r.x + r.w);
      bottom = Math.max(bottom, r.y + r.h);
    }
    if (!chars.length) continue;
    blocks.push({ text, vertical, chars, x: left, y: top, w: right - left, h: bottom - top });
  }
  return { blocks };
}

/** The character whose box contains (x, y), both normalized; null for none. */
export function charAt(page: ComicPage, x: number, y: number): { block: number; char: number } | null {
  for (let b = page.blocks.length - 1; b >= 0; b--) {
    const block = page.blocks[b];
    if (x < block.x || x > block.x + block.w || y < block.y || y > block.y + block.h) continue;
    for (let c = 0; c < block.chars.length; c++) {
      const cell = block.chars[c];
      if (x >= cell.x && x <= cell.x + cell.w && y >= cell.y && y <= cell.y + cell.h) {
        return { block: b, char: c };
      }
    }
  }
  return null;
}
