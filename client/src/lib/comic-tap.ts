/* Turning a tap into a word, for the Comics reader.
 *
 * The reader lays the character boxes out as DOM spans, so the browser does
 * the hit-testing: a tap is on a `.comic-char` or it is not, and what reaches
 * this file is the offset that span carries. `tokenAt` is the question asked of
 * the parse: the token whose span holds the tapped character is what gives the
 * lemma, and the lemma is what the dictionaries are keyed by.
 *
 * It lives in a file of its own rather than in `pages/comic-reader` because it
 * is the Comics side of a rule every surface keeps — a tap, a click or a drag
 * resolves to a TOKEN of the local parse, never to a character or to a
 * dictionary's longest match. (The arithmetic hit test that used to live
 * beside it was for the old webtoon surface, which answered a tap on a screen
 * grab with no spans of its own. That surface is gone: the OCR Reader reads a
 * region into text and the reader pane cuts it like any other passage, so
 * there is no grab left to hit-test against.)
 */

import type { LocalParse } from "@/lib/local-tokenize";

/** The token whose span holds `offset`, or null for whitespace, punctuation
 *  (`is_non_word`) and a block the tokenizer could not cut. */
export function tokenAt(parse: LocalParse | null, offset: number): number | null {
  if (!parse) return null;
  for (let i = 0; i < parse.surface_forms.length; i++) {
    if (offset >= parse.surface_form_start_char[i] && offset < parse.surface_form_end_char[i]) {
      return parse.is_non_word[i] ? null : i;
    }
  }
  return null;
}
