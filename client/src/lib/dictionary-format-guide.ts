/* The dictionary file format, written for the person uploading one — and for
 * whatever LLM they paste it into to reformat their own word list. Shown, with
 * a Copy button, under "Upload a dictionary" in Settings → Dictionaries.
 *
 * This is the user-facing summary of docs/json-dictionary-format.md, and the
 * rules in it are the ones python-server/dictionary_json.py enforces. Change the
 * three together: a guide that promises a key the validator rejects sends
 * people round in circles with nothing but a 400 to go on.
 */

export const DICTIONARY_FORMAT_GUIDE = `Kazura dictionary format (JSON)

Save the dictionary as one UTF-8 .json file with this exact structure:

{
  "title": "My Spanish words",
  "language": "Spanish",
  "author": "optional",
  "url": "optional",
  "attribution": "optional licence or credit",
  "entries": [
    {
      "terms": ["banco"],
      "senses": [
        { "glosses": ["bank", "financial institution"] },
        { "glosses": ["bench", "seat", "pew"], "notes": ["Also a workbench."] },
        { "glosses": ["school (of fish)", "shoal"] }
      ]
    }
  ]
}

Rules:
- "title" (required): the dictionary's name.
- "language" (required): the language of the words, spelled exactly one of:
  Japanese, Spanish, French, German, Mandarin, Russian, Korean, Italian, Portuguese, Hindi.
- "entries" (required): one object per word. Each entry has:
  - "terms" (required): the word in its dictionary form (infinitive, singular,
    not conjugated). Put variant spellings of the SAME word after it:
    ["食べる", "喰べる"]. The first one is shown as the headword.
  - "readings" (optional): only for Japanese (kana, never rōmaji) and Mandarin
    (pinyin with tone marks, e.g. "chī fàn"). Leave it out for other languages.
  - "senses" (required): the word's distinct meanings, most common first. Each
    sense has:
    - "glosses" (required): short translations of that one meaning.
    - "notes" (optional): usage notes, e.g. "formal", "mostly in Spain".
- A word with two different readings is two separate entries (生 read なま and
  生 read せい). Put the most common entry first: entries for the same word are
  shown in the order they appear in the file.
- No other keys are allowed. Every string must be non-empty, plain text (no
  HTML), and on one line.

Japanese example entries:

{ "terms": ["食べる", "喰べる"], "readings": ["たべる"],
  "senses": [
    { "glosses": ["to eat"] },
    { "glosses": ["to live on (e.g. a salary)", "to make a living"] }
  ] },
{ "terms": ["生"], "readings": ["なま"],
  "senses": [
    { "glosses": ["raw", "uncooked"] },
    { "glosses": ["draft beer"], "notes": ["Short for 生ビール."] }
  ] },
{ "terms": ["生"], "readings": ["せい"],
  "senses": [ { "glosses": ["life", "living"] } ] }
`;
