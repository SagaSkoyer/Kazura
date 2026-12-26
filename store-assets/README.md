# Store assets

Artwork for the Chrome Web Store listing. Nothing in here is packaged into the
extension — `tools/build_zip.py` never looks at this directory — because these
are uploaded by hand in the developer dashboard, not loaded by `manifest.json`.

| File | Where it goes |
|---|---|
| `icon128-store.png` | The listing icon, 128 × 128 |

Generated, not hand-drawn. Rebuild with:

```bash
python tools/build_icons.py
```

## Why this one has a shadow when the extension's icons do not

The extension's own icons solve the same problem a different way: they are the
TwoTone mark (`ICON_INK` black over `ICON_FILL` cream), whose black lines read
on the light Chrome toolbar and whose cream fill reads on the dark one. At 16px
that is what works — there is no room for a shadow that does not swallow the
interior lines.

The listing icon is presented at 96px, so it can afford one, and cream over a
shadow reads better there than TwoTone would: a 1px offset, a 3px blur and 85% of
a near-black green, giving every stroke an edge without a tile and without
changing the ink. The offset stays at 1px deliberately — the mark's interior
lines sit about 3px apart at this size, and a longer throw smears across them.
