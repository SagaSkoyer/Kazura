# Kazura design system

One spec for every surface: the website, the extension (popup, local player,
mined page, streaming card, word pop-up, cog panel, title-translate panel), the
desktop companion's own windows, and the Android app (which ships `extension/`
as is). Minimalist, monochromatic, Material 3 for interaction and usability
rather than for looks.

## Where it lives

`extension/ui-tokens.css` is the **single source**. The extension is the most
constrained package (everything it loads has to be inside `extension/`), so the
canonical file is there and two byte-identical copies are written from it:

| Copy | Loaded by |
|---|---|
| `extension/ui-tokens.css` (canonical) | `popup.html`, `player.html`, `mined.html`, and the manifest's content-script CSS (first in the list) |
| `client/src/ui-tokens.css` | `@import` at the top of `client/src/index.css` |
| `desktop/src/renderer/ui-tokens.css` | `aligner.html`, `controls.html`, `overlay.html`, ahead of `tokens.css` |

Edit the canonical file, then run:

```bash
python tools/sync_ui_tokens.py          # write the copies
python tools/sync_ui_tokens.py --check  # fail if a copy drifted
```

Every name is prefixed `--ui-` because the streaming card injects the file onto
YouTube's, Netflix's and Bilibili's own `:root`.

## Colour

Eight neutrals are the primitives. Components never use them directly; they
read the semantic tokens.

| Neutral | Hex | Role |
|---|---|---|
| `--ui-n950` | `#101010` | app background |
| `--ui-n900` | `#181818` | secondary background, sidebar |
| `--ui-n800` | `#222222` | cards, panels, popovers |
| `--ui-n700` | `#303030` | hover, secondary button |
| `--ui-n600` | `#484848` | dividers, disabled |
| `--ui-n500` | `#8A8A8A` | muted text, input edge |
| `--ui-n300` | `#BBBBBB` | secondary text |
| `--ui-n100` | `#F0F0F0` | primary text, primary button |

`--ui-white` (`#FFFFFF`) exists for eReader - Contrast's paper only.

Neutral 500 is `#8A8A8A` rather than the `#777777` of the original brief: at
`#777` muted text is 4.2:1 on the background and 3.6:1 on a card, below AA.

| Semantic token | Dark (default) | eReader - Contrast | Use |
|---|---|---|---|
| `--ui-bg-primary` | 950 | white | page canvas |
| `--ui-bg-secondary` | 900 | white | sidebar, stat tiles, wells |
| `--ui-surface` | 800 | white | cards, grouped rows |
| `--ui-surface-elevated` | 800 + `--ui-shadow-elevated` | white + hairline | popovers, menus, dialogs |
| `--ui-surface-hover` | 700 | 100 | hover, selected nav row |
| `--ui-border` | 600 | 300 | decorative dividers only |
| `--ui-border-strong` | 500 | 600 | inputs, switches, checkboxes (3:1) |
| `--ui-text-primary` | 100 | 950 | body, headings |
| `--ui-text-secondary` | 300 | 700 | descriptions, readings, nav |
| `--ui-text-muted` | 500 | 600 | metadata, placeholders |
| `--ui-text-disabled` | 600 | 500 | disabled controls only |
| `--ui-button-primary` / `-hover` / `-text` | 100 / 300 / 950 | 950 / 700 / white | the one main action |
| `--ui-button-secondary` / `-hover` | 700 / 600 | 100 / 300 | supporting actions |
| `--ui-button-soft` / `-hover` | 800 / 700 | 100 / 300 | borderless controls: `Button variant="soft"`, `softSelectTrigger` |
| `--ui-border-soft` | 800 | 600 | the text boxes beside soft buttons, and a soft select's menu |
| `--ui-focus-ring` | 100 | 950 | 2px outline, 2px offset |

That is fourteen tokens from the brief plus `--ui-border-strong` (WCAG wants
input boundaries at 3:1, and `#484848` on a card is 1.7:1),
`--ui-surface-elevated` and `--ui-button-primary-hover`.

The three `soft` tokens carry the signed-out hero's Discord / Get Started look
to every surface: secondary buttons and pickers are a borderless grey fill with
a semibold label, text boxes a faint outline of the same grey, and the one main
action stays `--ui-button-primary`. The fill is `--ui-surface`'s own tone, so on
the page it is used as is. In the dark scheme `--ui-border-soft` is deliberately
below 3:1, by the owner's choice; the focus ring still marks the active box.
eReader - Contrast keeps the strong edge, because tone cannot carry it on white.

**A panel** (a settings group, an options box, a popup section) is
`--ui-bg-secondary` with no outline and a 12px radius, and the controls on it go
one step up, or they would sink into it. On the website that is the
`.soft-panel` class (`client/src/index.css`), which re-declares the soft tokens
for whatever is inside and outlines itself in eReader - Contrast. The extension
and the aligner write it out: `--ui-surface-hover` for a control's fill, a text
box's outline and a row's hairline.

**Over video** the toolbar's pickers are the same shape in the on-video palette:
10% white, 16% on hover, no outline. The streaming card (`.s-dd-btn`,
`content.css`) and the local player (`.player__dd-btn`, `player.css`) match.

The card editor's B / I / U buttons sit at 40% opacity and go to full only while
that format is on at the caret.

**On the website** the shadcn names (`--background`, `--card`,
`--muted-foreground` …) are mapped onto these once, in
`client/src/index.css`, for both schemes, and Tailwind exposes the semantic set
as `ui-*` (`bg-ui-surface`, `text-ui-muted`, `border-ui-border-strong`). Note
that `text-muted-foreground` is **secondary** text (`#BBBBBB`), not muted:
almost every use of it is a description that has to stay comfortably readable.

**In the extension and the desktop app** each stylesheet keeps its local names
(`--bg`, `--card`, `--text`, `--muted`, `--swp-*`, `--svs-*`, `--s-*` …) and
declares them as `var(--ui-…)`. A local token is an alias, never a value.

### No hue

There is no accent colour. Selection and "on" are shown by inversion (a
`button-primary` fill with `button-primary-text` type), status by weight and
fill, destructive actions by a confirm step rather than red. The old
`--danger`, `--warning` and `--amber` aliases now resolve to text inks.

Images, video and canvas are shown as drawn: the `#mono-quantize` /
`#contrast-quantize` filters are gone. The chrome carries no hue of its own,
so there is nothing for an image to clash with.

What keeps a hue, as recorded in `CLAUDE.md`: the flag SVGs at
`saturate(0.5)`, and the desktop aligner's three status icons. Content
over video — subtitle type, the subtitle plate, `--primary-on-video` — is sized
and coloured for legibility over moving pictures and keeps its own white-based
values.

## Type

Eight steps on a 4px baseline. Use the `font` shorthand tokens in CSS, or the
Tailwind sizes on the website.

| Role | Token | Size / line | Weight | Face | Tailwind |
|---|---|---|---|---|---|
| Page title | `--ui-type-title` | 28 / 36 | 600 | Literata | `text-2xl` (`3xl` aliases it) |
| Featured item (the dashboard's current book) | `--ui-type-feature` | 22 / 28 | 600 | Literata | `text-feature` |
| Section heading | `--ui-type-section` | 20 / 28 | 600 | Literata | `text-xl` |
| Component heading | `--ui-type-component` | 16 / 24 | 600 | Inter | `text-base` (`lg` aliases it) |
| Body | `--ui-type-body` | 14 / 22 | 400 | Inter | `text-sm` |
| Supporting | `--ui-type-support` | 13 / 18 | 400 | Inter | `text-support` |
| Label / meta | `--ui-type-label` | 12 / 16 | 500 | Inter | `text-xs` |
| Eyebrow | `--ui-type-eyebrow` + uppercase + `--ui-eyebrow-tracking` | 11 / 16 | 600 | Inter | `text-2xs` |

- Weights are 400, 500 and 600. Bold is retired (`font-bold` is not used).
- No `text-[Npx]` arbitrary sizes. `text-4xl` / `text-5xl` are display sizes
  for the signed-out hero and nothing else.
- Reading text (subtitles, the reader, the word pop-up's headword) is content,
  not chrome. It keeps `--ui-font-read` and its own container-relative sizing.

## Geometry

- Radius: `--ui-radius-sm` 6px (buttons, inputs, chips, nav rows),
  `--ui-radius-soft` 12px (`rounded-xl`; soft buttons, text boxes, panels),
  `--ui-radius-md` 10px (cards, small controls on a panel), `--ui-radius-lg` 14px (dialogs, pop-ups). No
  pill-shaped buttons.
- Spacing: 4, 8, 12, 16, 24, 32, 48 (`--ui-space-*`).
- Touch target: `--ui-target`, 36px, rising to 44px under `pointer: coarse`.

## Rules

1. Read a semantic token. Never write a hex, `hsl()` or Tailwind palette class
   in a component.
2. Separate by tone before reaching for a border. Borders are for inputs,
   dividers between unrelated regions, and focus. The dashboard's boxes carry
   none in Monochrome (nor do the popup's tiles); eReader - Contrast keeps theirs, because its surface and
   page are both white and tone cannot separate them.
   The signed-out page's three feature cards are `--ui-bg-secondary` too, matching
   its "To Begin" card, and so are the dashboard's (on the web its two
   PC client cards grey out all their text, download line included, and link to Downloads; in the PC client they are ordinary cards that open the tool); the dashboard's
   continue-reading book sits on the page with no card.
   The word pages follow the same rule: the entries card is `--ui-bg-secondary`
   with no outline, and the dictionary search field is `--ui-bg-secondary` on a
   page or `--ui-bg-primary` in the signed-out header bar. That field is the one input without a border in Monochrome; the Comics pop-up's card, which
   floats over a page image, keeps its own.
3. Shadows only on elevated surfaces (`--ui-shadow-elevated`, `shadow-ui-elevated`
   in Tailwind). Its built-in ring is the only edge a window, menu or notice has.
4. One primary button per view.
5. Hover is a tonal step (`surface-hover`, `button-*-hover`), never a new colour.
6. A new token, neutral or type step lands in `extension/ui-tokens.css` and in
   this file first, and only for a concrete need. A new **hue** is a question
   for the project owner (see `CLAUDE.md`).
7. A small pop-up that asks something, or that the reader opened to read, may
   dim the page behind it: `Dim` (`client/src/components/ui/dim.tsx`), 60%
   black, always with a visible close button and no border beyond the faint ring
   in `--ui-shadow-elevated`, since the dim is what separates it. Today that is the signed-out
   page's (i) and the "No dictionaries installed" pop-up. A toast that only
   reports something never dims.
