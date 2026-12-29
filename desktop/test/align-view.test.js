'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { audioPlan, languageCode, verdict } = require('../src/shared/align-view');

const track = (ordinal, lang, extra = {}) => ({ ordinal, lang, codec: 'aac', channels: 2, title: '', ...extra });
const file = (video, ...langs) => ({ video, tracks: langs.map((lang, i) => track(i + 1, lang)) });
const season = (n, ...langs) => Array.from({ length: n }, (_, i) => file(`e${i + 1}-${langs.join('')}.mkv`, ...langs));

test('the language’s track is found and said once for a whole season', () => {
  const plan = audioPlan(season(12, 'en', 'ja'), 'ja');
  assert.equal(plan.label, '2 · Japanese');
  assert.equal(plan.hint, 'Track 2 of 2 in all 12 videos');
  assert.equal(plan.value, 'track:2');
  assert.equal(plan.warn, false);
  assert.deepEqual([...new Set(Object.values(plan.tracks))], [2]);
  assert.deepEqual(plan.options.map((o) => o.label), ['1 · English', '2 · Japanese']);
  assert.match(plan.options[1].hint, /AAC stereo · matches your language/);
});

test('two releases in one folder each get their own track', () => {
  const files = [...season(10, 'en', 'ja'), ...season(2, 'ja', 'en')];
  const plan = audioPlan(files, 'ja');
  assert.equal(plan.label, 'Japanese');
  assert.equal(plan.hint, 'Track 2 in 10 videos, track 1 in 2 videos');
  assert.equal(plan.tracks[files[0].video], 2);
  assert.equal(plan.tracks[files[11].video], 1);
  assert.equal(audioPlan(files, 'ja', 'lang:en').tracks[files[11].video], 2);
});

test('nothing labelled with the language asks, and a choice answers it', () => {
  const files = season(3, 'en', null);
  const plan = audioPlan(files, 'ja');
  assert.equal(plan.needsChoice, true);
  assert.equal(plan.warn, true);
  assert.equal(plan.hint, 'No track is labelled Japanese. Choose one.');
  assert.equal(plan.value, '');
  const picked = audioPlan(files, 'ja', 'track:2');
  assert.equal(picked.needsChoice, false);
  assert.equal(picked.warn, false);
  assert.equal(picked.label, 'Track 2');
});

test('a lone unlabelled track is used without a warning', () => {
  const plan = audioPlan(season(4, null), 'ja');
  assert.equal(plan.warn, false);
  assert.equal(plan.hint, 'The only track in all 4 videos');
  assert.equal(audioPlan(season(1, null), 'ja').hint, 'The only track in your video');
});

test('a lone track labelled another language is used, and says so', () => {
  const plan = audioPlan(season(4, 'en'), 'ja');
  assert.equal(plan.warn, true);
  assert.equal(plan.needsChoice, false);
  assert.equal(plan.hint, 'No video has a track labelled Japanese. Using track 1.');
});

test('some videos without the language are counted', () => {
  const plan = audioPlan([...season(5, 'en', 'ja'), ...season(1, 'en')], 'ja');
  assert.equal(plan.warn, true);
  assert.equal(plan.hint, '1 video has no track labelled Japanese. Using track 1 there.');
});

test('a choice that this folder does not have is dropped', () => {
  assert.equal(audioPlan(season(2, 'en', 'ja'), 'ja', 'track:9').value, 'track:2');
  assert.equal(audioPlan([{ video: 'a', tracks: [] }], 'ja'), null);
});

const match = (extra) => ({ sub: 'a.srt', percent: 31.4, runnerUp: 1.8, confident: true, ...extra });

test('green is saved and confident, with the scores for the hover', () => {
  assert.deepEqual(verdict({ match: match(), done: { status: 'ok', sub: 'a.srt' } }), {
    kind: 'good', detail: 'a.srt', scores: ['31.4% match', 'Next best file: 1.8%'],
  });
});

test('yellow is saved but doubtful', () => {
  const weak = verdict({ match: match({ confident: false }), done: { status: 'ok', sub: 'a.srt' } });
  assert.equal(weak.kind, 'check');
  assert.equal(weak.detail, 'a.srt · weaker match');
  const partial = verdict({ match: match(), done: { status: 'partial', sub: 'a.srt' } });
  assert.equal(partial.kind, 'check');
  assert.equal(partial.detail, 'a.srt · a timing method failed');
});

test('red is nothing saved, however good the match was', () => {
  assert.equal(verdict({ match: match({ sub: null, percent: 3.1 }) }).kind, 'bad');
  assert.equal(verdict({ match: match(), done: { status: 'failed', reason: 'x' } }).detail, 'Failed: x');
  assert.deepEqual(verdict({ done: { status: 'failed', reason: 'x' } }).scores, []);
});

test('a match alone is not finished', () => {
  assert.equal(verdict({ match: match() }), null);
  assert.equal(verdict({}), null);
});

test('the studied language’s name becomes a code', () => {
  assert.equal(languageCode('Mandarin'), 'zh');
  assert.equal(languageCode('Klingon'), null);
});
