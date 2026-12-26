'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { cleanLine, joinLines, hasText } = require('../src/main/ocr/text');

test('a Japanese line break is not a space', () => {
  assert.equal(joinLines(['これは日本語の', '文です。']), 'これは日本語の文です。');
});

test('a Mandarin line break is not a space', () => {
  assert.equal(joinLines(['我今天', '去了学校']), '我今天去了学校');
});

/* The one that is easy to get wrong: Hangul is CJK by Unicode block and
 * space-separated by orthography. Gluing eojeol together makes a token no
 * analyzer can cut apart again. */
test('a Korean line break IS a space', () => {
  assert.equal(joinLines(['한국어를', '공부합니다']), '한국어를 공부합니다');
});

test('a Latin-script line break is a space', () => {
  assert.equal(joinLines(['This is a', 'wrapped line']), 'This is a wrapped line');
});

test('a mixed boundary keeps its space', () => {
  assert.equal(joinLines(['日本語', 'English']), '日本語 English');
  assert.equal(joinLines(['English', '日本語']), 'English 日本語');
});

test('the decision is per boundary, not per grab', () => {
  assert.equal(joinLines(['日本語の', '文です', 'and English', 'text']), '日本語の文です and English text');
});

test('CJK punctuation counts as spaceless', () => {
  assert.equal(joinLines(['「なにこれ」', 'と言った。']), '「なにこれ」と言った。');
});

test('blank and whitespace-only lines drop out', () => {
  assert.equal(joinLines(['first', '', '   ', 'second']), 'first second');
  assert.equal(joinLines([]), '');
  assert.equal(joinLines(null), '');
});

test('runs of whitespace inside a line collapse', () => {
  assert.equal(cleanLine('a     gap\tand another'), 'a gap and another');
});

test('zero-width and bidi marks are stripped', () => {
  assert.equal(cleanLine('te​xt﻿'), 'text');
});

test('the ideographic space survives, being punctuation', () => {
  assert.equal(cleanLine('前　後'), '前　後');
});

test('hasText answers the "no text found" question', () => {
  assert.equal(hasText(''), false);
  assert.equal(hasText('   '), false);
  assert.equal(hasText(null), false);
  assert.equal(hasText('あ'), true);
});
