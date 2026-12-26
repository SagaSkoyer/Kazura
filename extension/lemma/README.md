# Lemma index tables

A **development fallback** for the lemma tables. In production they are hosted
at a public versioned URL and listed in `LEMMA_TABLE_URLS` in `../config.js` —
see `docs/lemma-index-format.md`. A file here is used only when that map points
at a scheme-less path like `lemma/ja.json`.

One JSON file per language, `<code>.json`, mapping surface form → base lemma.
This directory ships **empty**. A language with no table here has no
lemmatization: inflected words paint as unknown until the user clicks them, and
for Japanese/Mandarin/Korean the segmenter loses the table it uses to find word
boundaries. That is a degraded build, not a broken one, which is why
`tools/build_zip.py` allows this directory to be empty.

Validate a table before shipping it:

```bash
python tools/check_lemma_index.py extension/lemma/es.json
```

This README is not packaged — `build_zip.py` walks the directory, so only the
`.json` files it finds are included, and `manifest.json` exposes `lemma/*.json`
as web-accessible so a content script can fetch them.
