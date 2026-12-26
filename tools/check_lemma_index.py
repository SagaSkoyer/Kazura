"""Validate a lemma index file before it ships.

    python tools/check_lemma_index.py extension/lemma/es.json

Every problem this reports is one that is SILENT at runtime. A key that is not
NFKC-normalized, or that carries an uppercase letter, does not raise anywhere —
`lemma-index.js` normalizes what it looks up, so a key in any other shape simply
never matches and the word paints as unknown forever. That failure mode is why
this script exists.

Format: docs/lemma-index-format.md
"""

import json
import sys
import unicodedata
from collections import Counter


def nfkc(text):
    """Must stay identical to storage.normalize_text() — the lemmas in this file
    are matched against dictionary_base_words.base_form, which is stored that
    way."""
    return unicodedata.normalize("NFKC", text) if text else text


def analyses_for(value):
    """The accepted value shapes, normalized to a list of lemma strings.

    Returns (lemmas, error). See the format doc: the positional Migaku shape,
    a bare string, a list of strings, and a list of objects are all valid.
    """
    if isinstance(value, str):
        return [value], None
    if isinstance(value, list):
        lemmas = []
        for entry in value:
            if isinstance(entry, str):
                lemmas.append(entry)
            elif isinstance(entry, list) and entry:
                lemmas.append(entry[0] if isinstance(entry[0], str) else "")
            elif isinstance(entry, dict):
                lemmas.append(entry.get("lemma") or "")
            else:
                return [], f"unsupported entry type {type(entry).__name__}"
        return lemmas, None
    return [], f"unsupported value type {type(value).__name__}"


def check(path):
    with open(path, encoding="utf-8") as handle:
        try:
            raw = json.load(handle)
        except json.JSONDecodeError as exc:
            print(f"FAIL  not valid JSON: {exc}", file=sys.stderr)
            return 1

    if not isinstance(raw, dict):
        print(f"FAIL  top level must be an object, got {type(raw).__name__}", file=sys.stderr)
        return 1

    problems = Counter()
    examples = {}
    total_lemmas = 0
    identity = 0

    def note(kind, detail):
        problems[kind] += 1
        examples.setdefault(kind, detail)

    for surface, value in raw.items():
        if not surface:
            note("empty key", "<empty string>")
            continue
        if surface != nfkc(surface):
            note("key not NFKC", f"{surface!r} -> {nfkc(surface)!r}")
        if surface != surface.lower():
            note("key not lowercased", f"{surface!r} -> {surface.lower()!r}")

        lemmas, error = analyses_for(value)
        if error:
            note("malformed value", f"{surface!r}: {error}")
            continue
        if not lemmas:
            note("no analyses", f"{surface!r}")
            continue

        for lemma in lemmas:
            if not lemma:
                note("empty lemma", f"{surface!r}")
                continue
            if lemma != nfkc(lemma):
                note("lemma not NFKC", f"{surface!r} -> {lemma!r}")
            total_lemmas += 1
            if lemma == surface:
                identity += 1

    print(f"{path}")
    print(f"  {len(raw):,} surface forms, {total_lemmas:,} analyses")
    if len(raw):
        print(f"  {identity:,} identity entries (surface == lemma)")
        multi = sum(1 for v in raw.values() if isinstance(v, list) and len(v) > 1)
        print(f"  {multi:,} ambiguous surfaces (more than one analysis)")

    if not problems:
        print("  ok — no problems found")
        return 0

    print("\nPROBLEMS", file=sys.stderr)
    for kind, count in problems.most_common():
        print(f"  {count:,} x {kind}   e.g. {examples[kind]}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print(__doc__, file=sys.stderr)
        raise SystemExit(2)
    raise SystemExit(check(sys.argv[1]))
