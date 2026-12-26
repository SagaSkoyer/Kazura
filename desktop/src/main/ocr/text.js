'use strict';

/* Turning OCR lines back into a sentence.
 *
 * Every engine here answers with lines, because that is how OCR sees a picture:
 * a subtitle wrapped across two rows is two results. The Quick Reader wants
 * prose, and it splits its own sentences server-side
 * (`POST /api/quick-reader/split`), so the join has to put the line break back
 * the way the writing system would.
 *
 * That decision is per BOUNDARY and driven by script, not by a language
 * setting, because the companion does not know what it is looking at and a
 * grab can be mixed. Japanese and Chinese do not put spaces between words, so
 * a line break inside a sentence is nothing at all; every other script here
 * separates words with a space, so a break is one. KOREAN IS DELIBERATELY IN
 * THE SECOND GROUP — Hangul is CJK by block and space-separated by
 * orthography, and joining eojeol without a space would glue two words into
 * one token that no analyzer can cut apart again.
 *
 * Pure; covered by test/text.test.js.
 */

/* Scripts written without spaces between words: CJK punctuation and symbols,
 * kana, CJK ideographs (including Extension A and the compatibility block) and
 * the fullwidth forms. Hangul syllables (U+AC00-U+D7AF) and Hangul jamo are
 * absent on purpose — see above. */
const NO_SPACE_SCRIPT = /[　-〿぀-ヿㇰ-ㇿ㐀-䶿一-鿿豈-﫿＀-｠￠-￦]/;

/* Control characters and the invisible marks OCR picks up off rendered text.
 * Left out: U+3000 (ideographic space), which is real punctuation. */
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏‪-‮﻿]/g;

function cleanLine(line) {
  if (typeof line !== 'string') return '';
  /* Runs of ordinary whitespace collapse to one space — OCR routinely reports
     the gaps between columns as a dozen of them. */
  return line.replace(INVISIBLE, '').replace(/[ \t\r\n ]+/g, ' ').trim();
}

function endsNoSpace(line) {
  return NO_SPACE_SCRIPT.test(line.slice(-1));
}

function startsNoSpace(line) {
  return NO_SPACE_SCRIPT.test(line.slice(0, 1));
}

/**
 * Join recognised lines into one string.
 *
 * @param {string[]} lines
 * @returns {string}
 */
function joinLines(lines) {
  if (!Array.isArray(lines)) return '';
  const cleaned = lines.map(cleanLine).filter(Boolean);
  if (!cleaned.length) return '';

  let out = cleaned[0];
  for (let i = 1; i < cleaned.length; i++) {
    const previous = cleaned[i - 1];
    const next = cleaned[i];
    /* Both sides have to be spaceless for the break to vanish. A Japanese line
       followed by an English one is still two words meeting. */
    out += endsNoSpace(previous) && startsNoSpace(next) ? '' : ' ';
    out += next;
  }
  return out;
}

/** True when a result is worth showing rather than reporting as "no text". */
function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

module.exports = {
  NO_SPACE_SCRIPT,
  cleanLine,
  joinLines,
  hasText,
};
