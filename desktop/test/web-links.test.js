'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { isViewLoadable, isWebUrl, webPageFor } = require('../src/shared/web-links');

const HERE = 'https://comic.naver.com/webtoon/detail?no=1';

test('an ordinary page is the view\'s own business', () => {
  for (const url of ['https://a.com/x', 'http://a.com/x', 'about:blank', 'data:text/html,x', 'blob:https://a.com/1']) {
    assert.equal(isViewLoadable(url), true, url);
    assert.equal(webPageFor(url, HERE), null, url);
  }
  assert.equal(isWebUrl('https://a.com'), true);
  assert.equal(isWebUrl('about:blank'), false);
});

test('an app scheme is not loadable and recovers nothing', () => {
  for (const url of ['market://details?id=x', 'whatsapp://send?text=x', 'navertoon://x', 'mailto:a@b.c', 'tel:+1']) {
    assert.equal(isViewLoadable(url), false, url);
    assert.equal(webPageFor(url, HERE), null, url);
  }
});

test('an interstitial opens the page the intent itself names', () => {
  const url =
    'intent://www.reddit.com/r/manga/comments/x#Intent;scheme=https;package=com.reddit.frontpage;end';
  assert.equal(webPageFor(url, 'https://www.reddit.com/'), 'https://www.reddit.com/r/manga/comments/x');
});

test('the intent\'s own page wins over a store fallback', () => {
  /* The shape the "Open in app" banners actually ship: a web data URI AND a
     fallback pointing at the Play Store. Following the fallback would be the
     one bounce this must never make. */
  const url =
    'intent://www.reddit.com/r/manga#Intent;scheme=https;package=com.reddit.frontpage;' +
    'S.browser_fallback_url=https%3A%2F%2Fplay.google.com%2Fstore%2Fapps%2Fdetails%3Fid%3Dcom.reddit.frontpage;end';
  assert.equal(webPageFor(url, 'https://www.reddit.com/'), 'https://www.reddit.com/r/manga');
});

test('a fallback on the site we are reading is taken', () => {
  const url =
    'intent://detail#Intent;scheme=navertoon;package=com.nhn.android.webtoon;' +
    'S.browser_fallback_url=https%3A%2F%2Fcomic.naver.com%2Fwebtoon%2Flist%3FtitleId%3D1;end';
  assert.equal(webPageFor(url, HERE), 'https://comic.naver.com/webtoon/list?titleId=1');
});

test('a fallback anywhere else is dropped, store or not', () => {
  const store =
    'intent://x#Intent;scheme=navertoon;S.browser_fallback_url=https%3A%2F%2Fplay.google.com%2Fstore;end';
  const elsewhere =
    'intent://x#Intent;scheme=navertoon;S.browser_fallback_url=https%3A%2F%2Fexample.com%2Fpromo;end';
  assert.equal(webPageFor(store, HERE), null);
  assert.equal(webPageFor(elsewhere, HERE), null);
});

test('the page we are already on is not reloaded', () => {
  /* A site that fires its app link on load would re-fire it on the reload. */
  const url = `intent://comic.naver.com/webtoon/detail?no=1#Intent;scheme=https;end`;
  assert.equal(webPageFor(url, 'https://comic.naver.com/webtoon/detail?no=1'), null);
  assert.equal(webPageFor(url, 'https://comic.naver.com/webtoon/detail?no=2'), 'https://comic.naver.com/webtoon/detail?no=1');
});

test('a malformed app link is dropped rather than thrown on', () => {
  for (const url of ['intent://x', 'intent:#Intent;end', 'intent://x#Intent;scheme=;end',
                     'intent://x#Intent;scheme=ht tp;end', 'intent://x#Intent;S.browser_fallback_url=%%%;end',
                     '', 'not a url',
                     /* No `end`: `Intent.parseUri` throws on this, so neither half may accept it. */
                     'intent://x#Intent;scheme=https',
                     /* A scheme with nothing to fetch it from. */
                     'intent:#Intent;scheme=https;end']) {
    assert.equal(webPageFor(url, HERE), null, JSON.stringify(url));
  }
});

test('a scheme-relative or hostless intent still yields its data URI', () => {
  assert.equal(
    webPageFor('intent://a.com/p?q=1&r=2#Intent;scheme=http;end', HERE),
    'http://a.com/p?q=1&r=2',
  );
});
