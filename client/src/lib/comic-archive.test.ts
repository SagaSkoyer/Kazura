/* node --test client/src/lib/comic-archive.test.ts
 *
 * ZIPs written byte by byte here — stored, deflated, ZIP64, with a trailing
 * comment — so the reader is pinned against the format, not against whichever
 * archiver happens to be installed. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { ComicArchiveError, isComicArchive, openComicArchive, type ByteSource } from "./comic-archive.ts";

type Item = { name: string; data: Uint8Array; deflate?: boolean; encrypted?: boolean };

function u16(n: number) {
  return [n & 0xff, (n >>> 8) & 0xff];
}
function u32(n: number) {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}
function u64(n: number) {
  return [...u32(n % 0x100000000), ...u32(Math.floor(n / 0x100000000))];
}

/* A minimal ZIP writer. `zip64` writes the ZIP64 records and puts 0xFFFFFFFF
   in every overflowable field, the way some archivers always do. */
function zip(items: Item[], { zip64 = false, comment = "" } = {}): Blob {
  const out: number[] = [];
  const central: number[] = [];
  const enc = new TextEncoder();
  for (const item of items) {
    const name = [...enc.encode(item.name)];
    const body = item.deflate ? deflateRawSync(item.data) : item.data;
    const method = item.deflate ? 8 : 0;
    const flags = (item.encrypted ? 1 : 0) | 0x800;
    const offset = out.length;
    out.push(...u32(0x04034b50), ...u16(20), ...u16(flags), ...u16(method), ...u32(0), ...u32(0),
      ...u32(body.length), ...u32(item.data.length), ...u16(name.length), ...u16(0), ...name);
    /* Appended in a loop: spreading a large page into push() exceeds the
       engine's argument limit. */
    for (const byte of body) out.push(byte);
    const extra = zip64 ? [...u16(1), ...u16(24), ...u64(item.data.length), ...u64(body.length), ...u64(offset)] : [];
    const big = (n: number) => (zip64 ? 0xffffffff : n);
    central.push(...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(flags), ...u16(method), ...u32(0), ...u32(0),
      ...u32(big(body.length)), ...u32(big(item.data.length)), ...u16(name.length), ...u16(extra.length),
      ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(big(offset)), ...name, ...extra);
  }
  const cdOffset = out.length;
  out.push(...central);
  if (zip64) {
    const recordOffset = out.length;
    out.push(...u32(0x06064b50), ...u64(44), ...u16(45), ...u16(45), ...u32(0), ...u32(0),
      ...u64(items.length), ...u64(items.length), ...u64(central.length), ...u64(cdOffset));
    out.push(...u32(0x07064b50), ...u32(0), ...u64(recordOffset), ...u32(1));
  }
  const c = [...enc.encode(comment)];
  out.push(...u32(0x06054b50), ...u16(0), ...u16(0),
    ...u16(zip64 ? 0xffff : items.length), ...u16(zip64 ? 0xffff : items.length),
    ...u32(zip64 ? 0xffffffff : central.length), ...u32(zip64 ? 0xffffffff : cdOffset), ...u16(c.length), ...c);
  return new Blob([Uint8Array.from(out)]);
}

const bytes = (s: string) => new TextEncoder().encode(s);
const text = async (blob: Blob) => new TextDecoder().decode(await blob.arrayBuffer());

test("pages come out in natural order, stored and deflated alike", async () => {
  const archive = zip([
    { name: "vol1/page10.jpg", data: bytes("ten") },
    { name: "vol1/page2.png", data: bytes("two".repeat(50)), deflate: true },
    { name: "vol1/page1.jpg", data: bytes("one") },
  ]);
  const pages = await openComicArchive(archive);
  assert.deepEqual(pages.map((p) => p.name), ["vol1/page1.jpg", "vol1/page2.png", "vol1/page10.jpg"]);
  assert.equal(await text(await pages[0].blob()), "one");
  assert.equal(await text(await pages[1].blob()), "two".repeat(50));
  assert.equal((await pages[1].blob()).type, "image/png");
  assert.equal((await pages[2].blob()).type, "image/jpeg");
});

test("folders, macOS resource forks, hidden files and non-images are not pages", async () => {
  const pages = await openComicArchive(
    zip([
      { name: "vol1/", data: new Uint8Array(0) },
      { name: "__MACOSX/vol1/._001.jpg", data: bytes("fork") },
      { name: "vol1/.thumb.jpg", data: bytes("hidden") },
      { name: "vol1/ComicInfo.xml", data: bytes("<xml/>") },
      { name: "vol1/001.webp", data: bytes("page") },
    ]),
  );
  assert.deepEqual(pages.map((p) => p.name), ["vol1/001.webp"]);
});

test("ZIP64 directories are read", async () => {
  const pages = await openComicArchive(
    zip([{ name: "a.jpg", data: bytes("A") }, { name: "b.jpg", data: bytes("B".repeat(40)), deflate: true }], { zip64: true }),
  );
  assert.deepEqual(pages.map((p) => p.name), ["a.jpg", "b.jpg"]);
  assert.equal(await text(await pages[1].blob()), "B".repeat(40));
});

test("a trailing archive comment does not hide the directory", async () => {
  const pages = await openComicArchive(zip([{ name: "p.png", data: bytes("x") }], { comment: "scanned by someone" }));
  assert.equal(pages.length, 1);
});

test("a dictionary zip is refused as having no pages", async () => {
  await assert.rejects(
    openComicArchive(zip([{ name: "index.json", data: bytes("{}") }, { name: "term_bank_1.json", data: bytes("[]") }])),
    (e: unknown) => e instanceof ComicArchiveError && e.code === "no-pages",
  );
});

test("an encrypted archive and a non-zip are named as such", async () => {
  await assert.rejects(
    openComicArchive(zip([{ name: "p.jpg", data: bytes("x"), encrypted: true }])),
    (e: unknown) => e instanceof ComicArchiveError && e.code === "encrypted",
  );
  await assert.rejects(
    openComicArchive(new Blob([bytes("Rar!\x1a\x07\x00 not a zip")])),
    (e: unknown) => e instanceof ComicArchiveError && e.code === "not-zip",
  );
});

test("archives are recognised by extension or type", () => {
  assert.equal(isComicArchive(new File([], "Vol 01.cbz")), true);
  assert.equal(isComicArchive(new File([], "vol.ZIP")), true);
  assert.equal(isComicArchive(new File([], "blob", { type: "application/vnd.comicbook+zip" })), true);
  assert.equal(isComicArchive(new File([], "page.jpg")), false);
});

test("an archive the app reads a range at a time opens the same way, reading only what it needs", async () => {
  const archive = zip([
    { name: "001.jpg", data: bytes("first page") },
    { name: "002.jpg", data: bytes("second".repeat(30)), deflate: true },
    { name: "big.jpg", data: new Uint8Array(200_000) },
  ]);
  const whole = new Uint8Array(await archive.arrayBuffer());
  let bytesRead = 0;
  const source: ByteSource = {
    size: whole.length,
    read: async (start, end) => {
      bytesRead += end - start;
      return whole.slice(start, end);
    },
  };
  const pages = await openComicArchive(source);
  assert.deepEqual(pages.map((p) => p.name), ["001.jpg", "002.jpg", "big.jpg"]);
  /* Opening read the directory, not the 200 KB page. */
  assert.ok(bytesRead < 70_000, `read ${bytesRead} bytes to open`);
  assert.equal(await text(await pages[0].blob()), "first page");
  assert.equal(await text(await pages[1].blob()), "second".repeat(30));
});
