import { test } from "node:test";
import assert from "node:assert/strict";
import { sameSite, webtoonAddress, webtoonPlace } from "./webtoon-library.ts";

test("an address needs to be a place, not a phrase", () => {
  assert.equal(webtoonAddress("comic.naver.com/webtoon")?.href, "https://comic.naver.com/webtoon");
  assert.equal(webtoonAddress("http://a.example/1")?.href, "http://a.example/1");
  for (const bad of ["", "webtoon", "tower of god", "file:///etc/passwd", "javascript:alert(1)", "https://u:p@a.example/"]) {
    assert.equal(webtoonAddress(bad), null, bad);
  }
});

test("mobile and www hosts are the same site; a lookalike is not", () => {
  assert.ok(sameSite("www.webtoons.com", "m.webtoons.com"));
  assert.ok(sameSite("naver.com", "m.comic.naver.com"));
  assert.ok(!sameSite("webtoons.com", "notwebtoons.com"));
  assert.ok(!sameSite("comic.naver.com", "www.google.com"));
});

test("only a page on the entry's own site is a place to save", () => {
  const webtoon = { id: 1, title: "", url: "https://www.webtoons.com/a", site: "www.webtoons.com", lastReadAt: null };
  assert.equal(webtoonPlace(webtoon, "https://m.webtoons.com/a/ep2"), "https://m.webtoons.com/a/ep2");
  assert.equal(webtoonPlace(webtoon, "https://www.google.com/search?q=x"), null);
  assert.equal(webtoonPlace(webtoon, "chrome-error://chromewebdata/"), null);
});
