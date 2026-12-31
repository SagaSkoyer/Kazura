import { test } from "node:test";
import assert from "node:assert/strict";
import { addWebtoon, getWebtoon, sameSite, saveWebtoonPlace, webtoonAddress } from "./webtoon-library.ts";

const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
};

test("an address needs to be a place, not a phrase", () => {
  assert.equal(webtoonAddress("comic.naver.com/webtoon")?.href, "https://comic.naver.com/webtoon");
  assert.equal(webtoonAddress("http://a.example/1")?.href, "http://a.example/1");
  for (const bad of ["", "webtoon", "tower of god", "file:///etc/passwd", "javascript:alert(1)"]) {
    assert.equal(webtoonAddress(bad), null, bad);
  }
});

test("mobile and www hosts are the same site; a lookalike is not", () => {
  assert.ok(sameSite("www.webtoons.com", "m.webtoons.com"));
  assert.ok(sameSite("naver.com", "m.comic.naver.com"));
  assert.ok(!sameSite("webtoons.com", "notwebtoons.com"));
  assert.ok(!sameSite("comic.naver.com", "www.google.com"));
});

test("the place follows the reader on the entry's own site only", () => {
  const { id } = addWebtoon(webtoonAddress("https://www.webtoons.com/a")!, "");
  assert.equal(getWebtoon(id)?.title, "webtoons.com");
  saveWebtoonPlace(id, "https://m.webtoons.com/a/ep2");
  saveWebtoonPlace(id, "https://www.google.com/search?q=x");
  saveWebtoonPlace(id, "chrome-error://chromewebdata/");
  assert.equal(getWebtoon(id)?.url, "https://m.webtoons.com/a/ep2");
  assert.ok(getWebtoon(id)?.lastReadAt);
});
