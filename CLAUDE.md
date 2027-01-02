# Kazura clients — Claude Instructions

## End a finished thread with the "Fully done" block

When the thread's goal is complete — no changes left to make, nothing still
running, and nothing waiting on the user (no open question, approval or step
they have to take) — append this to the very end of the final message:

✅ **Fully done and merged to <branch>.**
ℹ️ **Summary of change:** <very brief writeup of this thread's goal, just a few sentences>
📋 **Optional To-Dos Remaining:** <anything optional still left undone, or "Fully done, N/A" if nothing remains>

`<branch>` is the real name of the branch the work landed on, e.g. `beta`.

Put each of the three on its own line when rendered. Leave the block off
otherwise: a message that ends in a question, or that reports partial or blocked
work, is not done. Optional leftovers do not hold it back; they go in the third
line.

## Start with the project overview

This repository is meant to be **public**: the website, the browser extension, the Windows
companion and the Android app. `docs/project-overview.md` explains how they fit
together and the traps that cost time to rediscover. Read it before making
non-trivial changes.

The API, database and deploy are in the private `kazura-server` repository. A
path under `python-server/`, `Dictionary_Conversion/` or `current_schema/`, and
`docs/tokenization-routing.md`, `docs/anki-note-types.md`,
`docs/deployment.md`, `docs/json-dictionary-format.md`, `docs/adding-official-dictionaries.md` and
`tools/anki_note_types.py`, are there. **Never commit a secret, a server detail
or user data here.**

Names that still say "sentencio" (S3 buckets, prefixes, retired Anki note types)
point at things that already exist. Do not rename them.

A push to `beta` that touches the site also ships it: `.github/workflows/ship-site.yml`
builds it, then writes the commit into `kazura-server`'s `CLIENT_REF` on `beta`,
which rebuilds beta.kazura.io. If a change needs a new `/api` route, push the
server first. kazura.io changes only when `kazura-server`'s `beta` is merged into
its `main`.

## Two repositories: decide which one a change belongs in

The project is `Kazura` (clients, public) and `kazura-server` (server, private).
This is `Kazura`. Before editing, work out which one owns the change, and
commit it there, whichever one the session was opened in:

| Change | Repository |
|---|---|
| Website, extension, desktop companion, Android app, UI tokens, icons, their CI and docs | `Kazura` |
| `/api` routes, database schema, Gemini prompts, server tokenization, dictionary building, the server's Python dependencies, `Dockerfile` and Railway deploy | `kazura-server` |
| A rule in "Rules that live in both repositories", or a client feature that needs a new or changed `/api` route | both, server first |

If the owning repository is not in the session, add it (or ask for it) rather
than putting the change in the wrong one. Never put server code, or a detail of it,
here: this repository is meant to be public.

## Branch off `beta`, target `beta`, never `main`

In both repositories, always create a new feature branch off the latest
`origin/beta`, never off `main` or the repository's default branch:

```bash
git fetch origin beta && git checkout --no-track -b <branch> origin/beta
```

If a session starts on a branch cut from `main`, move it onto `origin/beta`
before editing. `beta` is also the target of everything that compares or merges:

- set a pull request's base to `beta` explicitly; do not rely on the default branch
- run diffs and reviews against it: `git diff origin/beta...HEAD`

**Only the user ever merges to `main`**: do not push to it, open a PR against it
or merge into it, even when the work is finished and tested.

## Keep the docs current

Update documentation in the same change that makes it wrong. A stale doc is worse
than a missing one because it gets trusted.

- new file under `extension/` → `TOP` / `SANITY` in `tools/build_zip.py`, plus `extension/README.md`
- colour, type, radius or spacing change → `extension/ui-tokens.css`, then `python tools/sync_ui_tokens.py`, and `docs/design-system.md`
- desktop companion pipeline, OCR or bridge change → `docs/desktop-companion.md`, plus `client/src/lib/desktop-companion.ts` if the protocol moved
- Bulk Align Subtitles matching, retiming or toolchain change → `docs/desktop-companion.md` ("Bulk Align Subtitles"), and `subs_retimer_fixed\code\retime.py` if the retiming half moved
- a `chrome.*` API newly used by the player, popup, `background.js` or `offscreen.js` → the adapter in `desktop/src/main/extension-host.js` + `preload/extension.js`, **and** the Android one in `Android/app/src/main/assets/kazura-host/host.js` + `chrome.js`
- Android app tabs, WebView setup, signing or CI → `Android/README.md`
- Comics OCR parse or relay change → `docs/project-overview.md` ("Comics"), `docs/desktop-companion.md`, `Android/README.md`, and both relays (`desktop/src/main/ocr/lens-relay.js`, `LensRelay.kt`) together
- Comics file-reference change → both hosts (`desktop/src/main/comic-files.js`, `ComicFiles.kt`), `client/src/lib/comic-files.ts`, and the same three docs
- OCR Reader pane layout, gesture or bridge change → both hosts (`desktop/src/main/ocr-reader.js`, `OcrReaderHost.kt`), the shared selector (`desktop/src/shared/ocr-select.js`), `client/src/lib/ocr-reader.ts`, and the same three docs
- browse-pane navigation or app-link change → both twins (`desktop/src/shared/web-links.js` + its test, `WebLinks.kt`) and the same three docs
- bundled UI, app update or app release change → `docs/app-releases.md`, and both twins (`desktop/src/shared/site-paths.js` + its test, `SiteAssets.kt`; `desktop/src/main/updates.js`, `Updates.kt`)
- new, removed or upgraded third-party code, font or data → `licenses.txt`, which every build ships beside `LICENSE` (`tools/build_zip.py`, `desktop/package.json`, `Android/app/build.gradle.kts`, `vite.config.ts`)
- build or deploy change → the relevant README and this file
- new cross-cutting convention or non-obvious constraint → the traps section of `docs/project-overview.md`
- Anki card layout, field or language change → bump the note type version, see the Anki section below

If you notice a doc is already wrong, fix it then, even if it is unrelated to the
task at hand.

## Rules that live in both repositories

The clients (`Kazura`, public) and the server (`kazura-server`, private) hold
two halves of these. They can no longer change in one commit, so **where a
section below says "in the same commit", make both changes before either
ships**, deploy the server first, and keep `/api` working for older clients.

| Rule | Clients | Server |
|---|---|---|
| Whitespace tokenizer | `extension/tokenize-local.js` | `python-server/tokenization.py` |
| Japanese / Korean grouping, Kiwi 0.21.0 | `extension/analyzer-worker.js`, `extension/vendor/kiwi/` | `python-server/tokenization.py`, the `kiwipiepy` pin |
| Lemma table URLs | `LEMMA_TABLE_URLS`, `extension/config.js` | `python-server/lemma_table.py` |
| Languages with a reading | `client/src/lib/languages.tsx`, `extension/word-popup.js` | `python-server/gemini_client.py` |
| Word status | `extension/word-states.js`, `client/src/lib/word-states.ts` | `word_state_arrays`, `python-server/routes.py` |
| Anki note types | `extension/mine-anki.js` | `python-server/pre_learn_export.py` |
| `BUNDLE_SCHEMA_VERSION` | `extension/dictionary-worker.js`, `client/src/lib/dictionary-worker.ts` | `Dictionary_Conversion/build_dictionary.py`, `python-server/dictionary_json.py` |

## `beta` is where work lands, and `main` is production

Work goes to `beta`, is tried at beta.kazura.io, and `beta` is merged into
`main`. The two are separate Railway environments and publish separate extension
and app builds (`docs/app-releases.md`, "Beta and main"), but **share one
database and one set of S3 buckets**.

CI turns a checkout into the beta build with `tools/set_channel.py`. Never commit
its output, and never write beta.kazura.io into the source: the branches must
hold the same code or the merge ships beta to everyone. New code that names
kazura.io goes in that script's list.

## The extension zip is built by CI, never committed

`.github/workflows/extension-zip.yml` runs `tools/build_zip.py` on every push
to `beta` or `main` touching `extension/` and publishes the zip, plus loose `manifest.json` and
`config.js`, as the rolling `latest-prerelease` release. The desktop and
Android apps publish the same way but are built only by hand. `Extension_zip/` is git-ignored build output: do
not commit it, and do not rebuild it or ask about rebuilding it after a change
to `extension/`.

To check a package locally, run it from anywhere in the repo:

```bash
python tools/build_zip.py
```

It fails loudly if an expected entry is missing or an entry name picked up a
backslash. Do NOT use `zip -r` or PowerShell's archiver instead: the zip must
keep its subdirectories (`icons/`, `vendor/`, `fonts/`) with forward-slash entry
names, or the paths in `manifest.json` and `fonts/fonts.css` will not resolve.

If new top-level files are added to `extension/`, add them to the `TOP` list in
`tools/build_zip.py`. New subdirectories go in `DIRS`. A file missing from both
does not ship, and nothing warns about it.

`fonts/` holds ~357 self-hosted Noto Sans woff2 subset files (~7 MB) for the
local player, and `vendor/` holds the ffmpeg wasm, so the zip is around 20 MB.
That is expected — see `fonts/fonts.css` for why the faces are split.

`fonts/fonts.css` is the reading type (Noto Sans + the CJK siblings, for
subtitles and word pop-ups) and is generated from Fontsource — do not hand-edit
it. `fonts/ui.css` is the chrome type (Inter + Literata, the site's UI and
heading faces) and is loaded by both `popup.html` and `player.html`.

## Extension icons are generated, not hand-drawn

`extension/icons/icon{16,32,48,128}.png` are built from
`attached_assets/kazura-book-logo-cream.png` by `tools/build_icons.py`. They
are the **bare mark on transparency** — no tile, no gradient, no background of
any kind — centred on a transparent square canvas, in the **TwoTone** style of
`Logos/TwoTone.png`: black line work, with everything the outline encloses
filled cream. Do not edit the PNGs by hand; change the script and re-run it:

```bash
python tools/build_icons.py
```

It also writes `extension/icons/logo-cream.png`, the same art cropped to its own
ink rather than padded to a square, for the mined page, which draws it bare in a
36px box. The site's own sidebar carries no
mark and no wordmark: its first row is Resume.

The same run also writes the desktop companion's three icons, and they are the
same **TwoTone** mark: `app.ico`, the static icon in the .exe, installer and
shortcut, and `app-dark.ico` / `app-light.ico`, which
`desktop/src/main/app-icon.js` swaps between at runtime by reading the
taskbar's own theme. TwoTone reads on both taskbars, so the two are currently
the same image; the swap is kept so they can diverge without touching the app. The bar carries no mark
any more, so there is no cream `logo.png`. Every .ico size is rendered from the
source art rather than resampled out of the 256 — Pillow will happily downscale
one image to fill the smaller entries, which is exactly the straight downsample
that turns a 27px stroke into grey haze at 16px. `ICO_PLAN` says what each size
wants.

The same run writes the Android app's adaptive launcher icon —
`Android/app/src/main/res/mipmap-*/ic_launcher_{foreground,monochrome}.png` —
the TwoTone mark inside the 66dp safe circle of a 108dp canvas, on a plate of
the brand cream (`ic_launcher_background`). `ANDROID_DENSITIES` /
`ANDROID_PLAN` in the script.

The website's tab icon is the extension's `icon16` / `icon32` / `icon48`,
linked from `client/index.html` by relative path so Vite resolves and ships
them. An absolute path to a file outside `client/` is left out of the build
silently, and the server answers it with `index.html`.

The script lives outside `extension/` on purpose: everything under
`extension/icons/` is recursed into the published zip.

**The extension's and desktop app's icons, and the site's tab icon, are TwoTone and everything else is
bare cream, and that split is the point.** The mark ships with no background, so its ink has to survive
whatever is behind it. Everywhere cream is kept — the popup app bar,
the mined page, the signed-out word page — the surface behind it is one we
draw ourselves, and dark. Chrome's toolbar is not: `#F1F3F4` in light mode and
`#292A2D` in dark, with `chrome://extensions` drawing the 48 and 128 on a white
card. Cream `#F7F4EE` is 1.01:1 against the light one, which is to say gone.

`ICON_INK` / `ICON_FILL` are therefore black over cream: on the light toolbar
the black lines carry the mark, on the dark one the cream fill gives it its
silhouette, and both inks are already in the palette. (It used to be a single
brand-green ink, `hsl(110, 24%, 46%)`, which cleared 3:1 on both grounds.) Do
not unify the icons back to bare cream to make the surfaces match. Chrome
offers no light/dark icon pair in the manifest (`icons` and
`action.default_icon` are size maps only), and `chrome.action.setIcon` would
reach the toolbar action but not the manifest `icons` — so an icon that carries
both inks itself is the whole fix.

**The 16px icon is deliberately not the whole mark.** The source art is
hard-edged line work — every pixel clear or opaque — with 27px strokes on a
1024px canvas, so a straight downsample lands each stroke at half a pixel and no
filter can render that as anything but a grey haze. `PLAN` in the script is where
each size says what it wants: below 32px the four interior text lines are dropped
(29px tall at source, they cannot resolve across 15px however they are filtered)
and the remaining strokes are thickened *at source resolution* before the
reduction, so the outline, the divider, the three dots and the speech tail land
on solid pixels. Do not "fix" a thin small icon by boosting alpha after the
resample — an earlier build did exactly that, and it brightened the haze rather
than resolving it.

`PLAN`'s 128 entry gives the mark 96 of its 128 pixels because that is what the
Chrome Web Store asks of a listing icon; the toolbar sizes have no such rule and
take 90%. The 16px asset is what the toolbar shows, so if the mark is ever
redrawn, look at `icon16.png` at 1:1 before shipping.

The same script writes one asset that is **not** part of the extension:
`store-assets/icon128-store.png`, the Chrome Web Store listing icon, which is
the same mark over a drop shadow. It lives outside `extension/` because it is
uploaded by hand in the developer dashboard rather than packaged in the zip, and
it is the *only* place a shadow belongs: every surface the extension's own icons
appear on is dark, and the listing page is white. Reasoning and the shadow's
parameters are in `store-assets/README.md`. Do not add the shadow to
`extension/icons/` to make the two match — on a dark toolbar it is a smudge
around the strokes.

The script needs only Pillow. The connected-component labelling, the stroke
measurement and the dilation are written out in the file rather than pulled from
numpy and scipy, because this repo's Python dependencies ship to a deploy and an
icon script has no business being in that list.

## One UI spec for every surface — `extension/ui-tokens.css`

Full spec: `docs/design-system.md`. Every colour, type step, radius and spacing
value on every surface — the website, the extension popup, local player, mined
page, streaming card, word pop-up, cog panel, title-translate panel, the
desktop companion's windows and the Android Watch tab — comes from ONE file,
`extension/ui-tokens.css`: eight neutrals (`--ui-n950` … `--ui-n100`), the
semantic tokens built on them (`--ui-bg-primary`, `--ui-surface`,
`--ui-text-secondary`, `--ui-border-strong`, `--ui-button-primary`,
`--ui-focus-ring` …), eight type steps (`--ui-type-title` … `--ui-type-eyebrow`)
and the radius / spacing scale.

- **Edit the canonical file and run `python tools/sync_ui_tokens.py`.** It
  writes byte-identical copies to `client/src/ui-tokens.css` (imported first by
  `client/src/index.css`) and `desktop/src/renderer/ui-tokens.css` (linked
  first by every companion view); `--check` fails on drift. Android ships
  `extension/` as is. The extension pages link it before their own stylesheet,
  and it is first in the manifest's content-script CSS.
- **Components read semantic tokens, never a literal.** Each stylesheet keeps
  its local names (`--bg`, `--card`, `--text`, `--muted`, `--faint`, `--swp-*`,
  `--svs-*`, `--stt-*`, `--smce-*`, `--s-*`, `--s-bar-*`) as **aliases** —
  `--card: var(--ui-surface);` — so a change to the spec reaches every surface
  at once. Do not give a local token a value of its own. On the website the
  shadcn names are mapped once in `client/src/index.css` for both schemes and
  Tailwind exposes the set as `ui-*` (`bg-ui-surface`, `text-ui-muted`).
- **Type comes from the scale.** Tailwind's named sizes are remapped onto the
  eight steps (`text-2xs` 11, `xs` 12, `support` 13, `sm` 14 body, `base`/`lg`
  16, `xl` 20, `feature` 22, `2xl`/`3xl` 28); weights are 400/500/600. Do not write a
  `text-[Npx]` arbitrary size or `font-bold`. `4xl`/`5xl` are the signed-out
  hero's display sizes only. Reading text (subtitles, the reader, a pop-up
  headword) is content and keeps its own sizing.
- **A new token, neutral or type step** goes in `extension/ui-tokens.css` and
  `docs/design-system.md` first, for a concrete need only.

Content over video is the one thing that keeps its own values: the subtitle
type, the plate and `--primary-on-video` are white-based for legibility over
moving pictures.

The two video surfaces are held together tighter than that: the local player's
subtitle overlay and the streaming card's are one design in two files. Same
on-video accent (`--primary-on-video` = `--s-primary` = `hsl(0,0%,80%)`, 34%
word wash), same plate (shadow alphas, 7px underline offset, `min(90%, 980px)`
measure, 72% resting position) and the same container-relative type
(`clamp(20px, 3.2cqw, 34px)` against the video box, which is why each surface
declares a query container — and why the player needs `.subov-frame` to declare
it, since a container captures the fixed-position word pop-up). Change one and
change the other in the same commit, and never override a shared component's
tokens from a host stylesheet — both are recorded in the traps section of
`docs/project-overview.md`.

One exception, and it is deliberate: the local player's **top bar** takes its
colours from the streaming card's overlay palette (`#kazura-video-overlay` in
`content.css`) rather than from `player.css`'s page tokens, because it lies over
video exactly as `.s-topbar` does and the two are one control on two surfaces.
`.player__bar` declares its own `--s-bar-*` block copied from there; keep the two
in sync. Reasoning in the traps section of `docs/project-overview.md`.

When a surface needs a new component, copy the shape of the site's
equivalent rather than inventing one — the popup's tile is the dashboard's
feature card, its settings and the cog's are the Settings page's
grouped rows, and the local player's Files page is the Library. The brand block
(the bare cream mark, no tile, beside the serif wordmark) is drawn by the site
only on the signed-out word page. Do not put it back on the sidebar or on the
player's Files page: it was removed from both for simplicity.

## The colour scheme is a deliberate constraint — ask before adding a colour

The palette is intentionally narrow, and that narrowness is a design decision,
not an oversight to be corrected. The spec above has no hue and no accent: the
picker offers Monochrome (the spec's dark tokens) and eReader - Contrast (the
same semantic tokens over paper white, for e-ink), and the cream Default and
warm Dark blocks are retired. Selection is shown by inversion, status by
weight, a destructive action by a confirm step rather than red; a coloured
chart reads as steps of one grey. Those are accepted limitations, not bugs.

**Images, video and canvas are shown as drawn.** The `#mono-quantize` /
`#contrast-quantize` SVG filters that collapsed them to the scheme's inks were
removed: they are content, not chrome, and the chrome carries no hue for them
to clash with. Do not reintroduce a filter over content.

**There are exactly two deliberate exceptions in the chrome, and neither is an
opening.**

**One: the flag SVGs.**
They keep their own hues at `filter: saturate(0.5)` on every surface — the
site's `.flag-svg` rule in `client/src/index.css` and the extension's four flag surfaces, `popup.css`, `mined.css`,
`player.css` and `content.css`, and the aligner's language picker (`aligner.css`), where the same filter replaced a
`grayscale(1)` and keeps its `opacity: 0.8`. A flag is a national mark rather
than UI accent; the half strength is what keeps it a quiet mark beside monochrome chrome
instead of a bold sticker. The six copies of that value are one decision —
change them in the same commit. Nothing else on any surface gets this
treatment: an accent that wants colour is still the question below.

**Two: the desktop aligner's status icons** — a green check, a yellow warning
and a red alert, declared as `--status-good` / `--status-check` / `--status-bad`
on `.page` in `desktop/src/renderer/aligner.css`. Asked for explicitly, red
included, and narrower than the flags: these three inks exist on one surface.
It holds because the status is read as a traffic light down a column of
twenty-six episodes. The aligner is a local view of the companion's own, drawn
beside the site's sidebar but never rendered by kazura.io, so the inks are
scoped to it and nothing in `client/src`, the extension or the player may use
them. **The shape carries the status and the ink repeats it**: on eReader -
Contrast all three stand down to the text ink and it still reads, so never
replace the icons with coloured dots. Reasoning in the stylesheet and in
`docs/desktop-companion.md`.

So do **not** introduce a new colour on your own — not a hex or hsl literal,
not a Tailwind palette class, not a "just this once" accent on a badge or a
chart, not a re-enabled scheme in the picker — anywhere in `client/src`, the
extension, the local player or the desktop app. If a task seems to need one,
finish everything that does not, then state which surface wants the colour and
why, and **confirm with the user before adding it**. When they say yes, it goes
in as a token in `extension/ui-tokens.css` (and its synced copies) that both
schemes declare, plus the palette-class remap in `client/src/index.css` if a
Tailwind class is unavoidable. A hard-coded colour breaks the spec silently,
which is why this is a question rather than a judgement call.

## Word status comes from the store, not from a parse

`extension/word-states.js` (and its browser-side twin
`client/src/lib/word-states.ts`) holds the user's four `user_words` arrays for
one (user, language) and is the answer to "does this user know this word?" on
every surface — the reader, Quick Reader, the streaming card and the local
player. A parse response's `is_known` / `is_learning` / `is_pre_learned`
/ `is_blocked` / `should_underline` are a snapshot taken when the line was
fetched, and both surfaces cache a window of parsed lines — so those booleans
are wrong on every other cached line the moment a word's status changes.

When you touch this: read status through the store, write optimistic changes
into it (`localToggle`) and never into a parse object, and leave `background.js`
as the only writer of the `kazura_word_states` mirror. Never reconcile word
status by refetching a sentence — `fetch-sentence` and `parse-sentence` are both
quota-metered, and that is exactly the cost this store exists to remove.

The derivation of `should_underline` / `is_blocked` lives in three places
(`routes.py` `word_state_arrays`, `word-states.js` `apply()`, `word-states.ts`
`resolveWordStatus`). They are one rule; change them in the same commit. Full
reasoning in the traps section of `docs/project-overview.md`.

## Subtitle cues are tokenized in the browser; the LLM is bought by a press

`extension/tokenize-local.js` turns a whole primary subtitle track into words
with no network request, on all four video surfaces. That is what makes a track
clickable, underlined and dictionary-searchable, and it means **painting a video's
subtitles and their known state costs nothing and writes nothing to our
database.**

Nothing here reaches the model by accident. Two deliberate presses do, and they
are different asks:

| Gesture | Endpoint | Writes to the database |
|---|---|---|
| Watching, scrolling, seeking | none | no |
| Clicking a word | `POST /api/word-frequencies` — read-only, free, the "Common" pill | no — the pop-up is otherwise built from the local parse and the local dictionary bundle, and this lookup mints nothing, not even a `dictionary_base_words` row |
| Pressing the pop-up's **fuzzed gloss** | `POST /api/video/gloss-cue` — a gloss and a reading for every token in the cue, **using the tokens the client sends** | yes, a `sentences` row with `llm_tokenized` **false** |
| Pressing the toolbar's **robot** | `POST /api/video/parse-cue` — the full parse, the LLM choosing the boundaries too | yes, a `sentences` row with `llm_tokenized` **true** |

The distinction between those last two is the whole design. `gloss-cue` takes
the tokenization as given, so the line the user is looking at does not re-cut
under them and the answer aligns with the spans already painted; `parse-cue` is
the escape hatch for when those boundaries are wrong, which is why the robot
says "Re-parse line with LLM" and greys out to "Line parsed by LLM" once the
line has been through it. Do not wire playback or a plain word click back to
either.

Both are cache-first against `sentences` + `translated_sentences`, keyed by
(text, language, prior-context) — so a line glossed by one viewer is free for
every viewer after. **They share that row but not its cache rule, and that is
what keeps them independent.** `parse-cue` passes `require_llm_tokenized`, so a
row it did not tokenize is *not* a hit for it: glossing a line never takes the
re-parse away, and the robot always delivers the LLM's own cut. `llm_tokenized`
is therefore the switch on the whole design — false saves future gloss lookups,
true saves future high-effort re-parses.

The robot's press is charged Gemini quota even though this surface's ordinary
misses are unmetered, because a forced re-parse always spends. It settles after
one success (`llm_tokenized` true → every later press answers free → the button
greys). Two things it deliberately does not do: it does not fire on the
whitespace languages, where `cheap_tokenize` IS the canonical tokenization and
`tokenize-local.js` is an exact port of it, so
`tokenization.llm_retokenization_available` returns false and the button greys
with no call; and it does not throw the glosses away when the re-parse lands on
the *same* token array, since glosses are positional and unmoved positions stay
valid — that is the one thing separating `upgrade_tokenization` from
`force_reparse`, which discards them unconditionally because the reader presses
it when the glosses themselves may be wrong.

A re-parse that fails the health check falls back to the local analyzer, or to
the cheap tokenizer for a language that has none, and stores `llm_tokenized`
false. The row is usable and the button stays live, so a line the model cannot
cut cleanly will re-attempt on every press — deliberate, and the reason
`_local_fallback_analysis` never silently marks a fallback as the LLM's work. A client's supplied tokens are validated server-side
exactly as an LLM parse is (they must reconstruct the line, and must not glue
punctuation onto a word) and are ignored on a cache hit: the row someone else
already parsed is the shared answer, not a later client's opinion.

Mining needs a meaning and a word click no longer buys one, so both mine paths
await `contextGlossFor` (`ensureCueGloss` underneath, memoized per cue) and pass
the result as the `contextGloss` argument to `mineCard` / `mineYouTubeCard`.
Await it rather than reading it off the panel — a double-click quick mine can
outrun the panel's own lookup.

The per-word `/api/define-in-context` route this replaced is **gone**. It stored
nothing, so every re-click of every word was a fresh Gemini call; glossing the
whole cue in one shot costs one call for the whole line and leaves a row behind.
Do not reintroduce a per-word gloss route.

`extension/lemma-index.js` is the lemmatize step between the two, and it is a
**precomputed table, not rules**. One JSON per language, listed in
`LEMMA_TABLE_URLS` in `extension/config.js` and served from a public, **versioned** URL, surface form → lemma. The URL is the
cache key — a replacement table ships as a new filename (`Chinese.json.gz` →
`Chinese.v2.json.gz`), because overwriting bytes at an unchanged URL ships nothing:
every client already has that URL cached in `chrome.storage.local`. Do not
reintroduce suffix rules: they cannot express `bigger`→`big` or `went`→`go`, and
a rule that fires wrong is invisible because it just fails to match. Format and
validator: `docs/lemma-index-format.md`, `tools/check_lemma_index.py`.

For Japanese/Mandarin/Korean the same table also drives **segmentation** —
`segmentTokensWithLemmas` scans longest-first for spans the table knows and
overrides ICU, because ICU cuts 食べました into 食/べ/ま/した and no lemmatization
rescues a token that was never a word. So table coverage sets segmentation
quality for those three, and the Chinese table's identity rows are load-bearing:
segmentation is driven by key presence, not by the lemma.

**Do not add a Japanese or Korean table.** Both are agglutinative — endings
stack productively — so the surface-form space is unbounded and a finite table
covers the common forms and fails silently on the tail. Those two get a real
morphological analyzer instead (see below). Russian and Hindi are fusional and
*are* table languages, they simply have no upstream file and must be generated.

Two positional shapes exist and disagree about slot 0: the 5-slot alphabetic
`[lemma, pos, pronunciation, gender, labels]`, and the 4-slot Chinese
`[scriptPair, pinyin, pos, otherScript]` whose slot 0 is `"简体 繁體"` — arity is
what tells them apart, and a 4-slot entry takes its lemma from the key.

Three consequences to respect: the hosts must **await**
`KazuraLemmaIndex.load()` before tokenizing; `localParse` must not cache a
segmented cue before the index loads; and a language with no table degrades to
exact-match rather than failing.

### The table is built once per browser session, not once per page

`lemma-index.js` runs in two roles and the difference is the whole reason a
subtitle track paints promptly. **The offscreen document is the store**: it
builds the entire table — and Spanish is 5.18 million keys, 148 MB of JSON,
about 14 seconds and 2.3 GB of heap. **Every other extension context is
primed**: it sends the strings its track will look up and gets back only those
entries, which for a 2000-cue film is tens of milliseconds and a Map of
thousands.

That split is not an optimization detail, it is the fix for a real regression.
Before it, every content script built the whole table on the page's main thread,
on every page load, from a `chrome.storage.local` copy that had to be
serialized and structure-cloned across the process boundary first — so the
cache made it slower than re-downloading, and a Spanish track sat unclickable
for well over ten seconds every single time.

Four rules keep it working:

- **`transport.prime` is what selects the role.** Set (the extension default) is
  primed; null is the store. The offscreen document nulls it on its first line
  (`offscreen.js`) and the website nulls it in `configureOnce`
  (`client/src/lib/lemma-index.ts`) — the website for the opposite reason, that
  it has no long-lived context to prime from. A context that neither nulls it
  nor passes a probe request still gets the full build, so forgetting is slow,
  never wrong.
- **The probe set must be knowable before the table is.** It is, differently per
  route, and `KazuraLocalTokenize.lemmaProbeRequest` is the one place that
  knows how: the whitespace languages send their **tokens** (a pure function of
  the text — `preservingWordTokens` never consults the table), the segmented
  languages send their **lines** and the store scans the substrings itself,
  because for them the table is what chooses the boundaries and the caller
  cannot know what to ask for. Do not let a new caller probe the index with a
  string that came from outside the track — a primed surface has no entry for
  it and will answer "unknown" rather than "not primed".
- **A prime is merged, and a failed prime is not cached.** A page outlives a
  track, and a store that was mid-build must be retried by the next track rather
  than leave the language permanently unlemmatized. Same rule as the analyzer.
- **`hasTable()` reads `present`, not the entry count.** A track can legitimately
  hold zero of a real table's five million entries, and reading that as "no
  table" would stop the segmenter consulting the index halfway through a
  language that has one.

`background.js` warms the store's build in `warmLanguageAssets`, behind the
analyzer and ahead of the dictionaries. Without that warm the cost does not go
away, it just moves onto the first video of the session.

## Japanese and Korean get an analyzer, not a table

`extension/analyzer.js` + `analyzer-worker.js` + `kiwi-sandbox.js` are the
lemmatize step for the two languages `lemma-index.js` cannot serve. Both are
agglutinative, so no finite table reaches them: ICU alone shatters 食べました into
食/べ/ま/した — four fragments, none of them a word — and leaves 한국어를 glued so
it never matches 한국어.

The engines are the ones the server runs, deliberately: **kuromoji over IPADIC**
for Japanese and **kiwi-nlp** for Korean, the wasm build of the same Kiwi that
`kiwipiepy` wraps. That is what keeps a locally painted line and its annotated
parse cutting at the same boundaries. `python-server/tokenization.py` runs the
same two engines with the same grouping rules, and
`python-server/tests/test_analyzer_parity.py` fails if the two drift.

Four things here are load-bearing and not obvious:

- **Kiwi lives in a sandboxed page.** Its embind glue builds invokers with
  `new Function`, which the MV3 extension-page CSP forbids, so it runs nowhere
  else — not the service worker, not a worker, not the offscreen document.
  kuromoji has no eval and runs in the offscreen worker, where a Viterbi
  belongs. The sandbox has no chrome APIs and a null origin, so offscreen
  fetches its models and transfers the buffers in.
- **Kiwi's `str` is the morpheme, not the substring.** 했 is 하 + 었, and
  allomorph integration rewrites 았 to 었, so a surface rebuilt from `str` holds
  characters the line never had. Surfaces come from slicing `position`/`length`,
  and morphemes sharing a span merge into one token.
- **Both sides are pinned to Kiwi 0.21.0.** 0.22 replaced the 36 MB `sj.knlm`
  with a 72 MB neural `cong.mdl` that cannot be omitted, for output that matched
  on every line tested. `extension/vendor/kiwi/` and the `kiwipiepy>=0.21.0,<0.22`
  pin move together — and that pin is written twice, in `pyproject.toml` (which
  `uv lock` resolves from, so it is the one that decides what deploys) and in
  `python-server/requirements.txt`. An upper bound present in only one of them
  is not a pin: the next `uv lock --upgrade` walks the unbounded side onto a
  model the extension does not ship.
- **The whole track is analyzed once, when it is adopted.** `parse()` runs per
  cue while painting and cannot await, so it reads a cache; a cue the analyzer
  never saw falls back to ICU. Both hosts therefore refuse to *cache* a cue
  tokenized before the analyzer answered, or 食/べ/ま/した would be kept for the
  life of the track.
- **`tokenizeTrackLocally()` is the only thing that awaits any of it, and a
  surface that skips it fails quietly.** It is the single place the word-state
  store, the lemma table and the analyzer are loaded. Skip it and the cue still
  paints — for Mandarin from an ICU cut `localParseCue` deliberately does not
  cache — so `track.parsed[]` stays empty and everything keyed off the cached
  parse answers "no": `cueGlossable` goes false and the word pop-up shows "No
  translation available" instead of its fuzzed robot. The local player has six
  entrances that change the primary track, so it calls `ensureLocalTokenization()`
  from the overlay's sync pass, keyed by `(parseGen, track.id, language)`, rather
  than from each of them. Add an entrance, not a call.

Dictionaries and models are hosted, not shipped — 17 MB of IPADIC and 41.6 MB of
Kiwi model, listed in `ANALYZER_ASSET_URLS` in `extension/config.js` and staged
by `tools/fetch_analyzer_assets.py`. The Japanese objects must **not** carry
`Content-Encoding: gzip`: kuromoji gunzips them itself and `fetch` would beat it
to it. That is the opposite of the lemma tables, and it fails silently.

`extension/analyzer-assets.js` is where those bytes live between sessions — the
Cache API, keyed by URL, the analyzer's equivalent of the `chrome.storage.local`
table cache in `lemma-index.js`, and keyed by URL for the same reason: a new
model is a new prefix, and overwriting bytes at an unchanged URL ships nothing.
What goes in is the **decoded** body under no headers; putting the original
`Response` in would cache its `Content-Encoding` and inflate twice on read.
kuromoji fetches its own dictionary and cannot be handed a loader, so
`analyzer-worker.js` shims its global `fetch` for that prefix.

`background.js` warms the download on install, on browser startup and on a
language change, and runs it in the **offscreen document** — an MV3 service
worker is torn down on idle and 41.6 MB does not fit inside that. Warming stores
the bytes and does not build the engine; that is why the download's terminal
progress frame is `stored` and not `ready`. `extension/analyzer-status.js` is the
single description of that download for all three surfaces that report it, and
the reason its transport is split: **a `runtime.sendMessage` broadcast never
reaches a content script**, so the streaming card polls while the popup and the
player subscribe. Reasoning in the traps section of `docs/project-overview.md`.

`apply()` writes a resolved lemma back into `parsed.base_forms`, which is what
makes the toggle and the mined card use it. `user_words` holds `text[]` of base
forms, so that array IS the identity — there is no vocab id anywhere.

Three rules hold the tokenizer together:

- **The whitespace branch is an exact port of `_preserving_word_tokens`**
  (`python-server/tokenization.py`) and must stay one. If the two disagree, the
  line visibly re-cuts itself under the user at the moment they click it.
  Change them in the same commit — including the character classes, which carry
  `\p{M}` so a Devanagari word does not come apart at its vowel signs.
- **Tokens must tile the line exactly** and be NFKC-normalized first, because
  `surface_form_start_char` / `_end_char` index into that string on every
  surface — and because that is what lets `remapIndex` find the clicked word in
  the server's differently-cut tokens.
- **An upgrade mutates the parse object in place**, never rebinds it. An open
  pop-up, a mining draft and the painted line all hold that reference.

The old sliding-window pipeline is commented out in `content.js` and
`player.js`, with restore instructions, rather than deleted. Leave it that way.

Full detail: `docs/tokenization-routing.md`.

## Mandarin segmentation is one vocabulary, two implementations

The browser cuts Mandarin with `Intl.Segmenter` corrected by the lemma table
(`segmentTokensWithLemmas`); the server falls back to the **table half of that
same algorithm** — longest match over the same hosted `Chinese.json.gz`
(`TokenizerRouter._analyze_mandarin`, `python-server/lemma_table.py`). Do not
reintroduce jieba, or any second segmenter with its own dictionary: agreement
with the browser is what matters here, not isolated accuracy, because a
disagreement re-cuts the line under the user as they click it. Measured
numbers, the PyICU dead end, and the runbook for re-testing jieba
experimentally are in `_analyze_mandarin`'s docstring and
`docs/tokenization-routing.md`.

The table URL in `lemma_table.py` mirrors `LEMMA_TABLE_URLS` in
`extension/config.js`. A new table filename must land in both in the same
commit.

## The Quick Reader is cut in the browser, and only meanings are bought

`client/src/pages/quick-reader.tsx` is the fifth surface of the local route and
the only reading one. A paste is split, cut by `extension/tokenize-local.js` —
the same file the four video surfaces paint from — and painted with the
reader's own vocabulary and free readings, for **nothing**. It used to send
every sentence through `/api/quick-reader/parse-sentence`, one metered Gemini
call each, three at a time, which was the whole latency of the page.

The ladder, and what may spend:

| Gesture | Endpoint | Cost |
|---|---|---|
| Pasting, painting, scrolling, clicking a word | none | nothing |
| The free SQL sweep over the whole passage | `cached-sentences` | nothing, and strictly richer than a local cut — keep it |
| The focused sentence **and the one after it** | `quick-reader/gloss-sentence` | one metered Gemini call each, on a miss |
| Listen | `quick-reader/sentence-tts` | TTS quota only, and it works on an unglossed line |

`gloss-sentence` is `parse_single_sentence_response` with the same
`accept_tokens` switch the video gloss route uses, so the rows, the cache key
and the `llm_tokenized` rule are shared — a line glossed here is free on a
video surface and the other way round. Do not give this page a second parse
implementation.

Five things hold it together:

- **The auto-gloss is the only thing that spends without a press, and it is
  metered.** `/api/video/gloss-cue` is unmetered because a viewer presses a
  fuzzed gloss to buy it; this page glosses on *focus*, so arrow-keying a pasted
  novel would otherwise be unbounded. A failure suspends it for the rest of the
  passage and says so, rather than firing one doomed request per sentence.
- **Readings are opt-in at the tokenizer.** `parse(text, language, { readings:
  true })` is this surface and no other: the video surfaces deliberately show no
  reading until a cue is glossed, and switching that on for them changes what a
  cue looks like. Japanese takes kuromoji's kana (hiragana for a kanji-bearing
  surface, katakana left alone — `kanaReading`), Mandarin the lemma table's
  pinyin converted to tone marks (`pinyinWithToneMarks`, because the table
  stores `xue2 xi2` and a gloss would overwrite it with `xuéxí`).
- **This page has no robot, and a locally cut line is never re-cut.** The
  "Re-parse line" control was removed: a line the local tokenizer got wrong
  stays as cut, and the only thing bought here is meanings. The route it
  pressed, `POST /api/quick-reader/reparse-sentence`, is still served and no
  client calls it, and the parse responses still carry `llm_reparse_available`,
  which this page ignores. If a re-cut control ever comes back, draw it from
  that flag rather than from a client-side copy of the whitespace-language
  list — folding that rule into the server's answer is the whole reason the
  flag exists.
- **The content hash is computed in the browser** (`contentHashFor`, sha256 over
  the raw trimmed line, which is what the server hashes). Under this route most
  sentences have no `sentences` row, so there is nothing to read a hash off —
  and Listen, the audio cache and the gloss call are all keyed by it. Hash the
  raw line, not `sentence_display`: the NFKC form is what offsets index into and
  what gets painted, and hashing it would key one sentence two ways.
- **`sentence-tts` accepts the text.** A play button must not depend on a Gemini
  call having happened first, so with no row the route takes the line from the
  client and checks it against the hash. Keep that check: storing audio under a
  hash its text does not produce would put one sentence's voice under another's
  key for every reader after.

One behaviour follows from the route and is correct: **the word pop-up's
Pickaxe appears with the gloss, not with the word.** Mining saves a word
against its sentence's `sentences` row, and a locally cut sentence has no row
and no `sentence_id` until it is glossed — `WordSegment` already draws an empty
slot rather than an inert button for that case. Clicking a word selects its
sentence, which is what triggers the gloss, so the control fills in a moment
later. Do not work around it by letting a save invent a row.

The document reader is deliberately **not** on this route. A book arrives one
sentence at a time from a cache that already holds glosses; a Quick Reader
passage arrives all at once.

### The website hosts the local route, and nothing is forked to do it

`tokenize-local.js`, `analyzer.js`, `analyzer-worker.js`, `analyzer-assets.js`,
`analyzer-status.js`, `kiwi-sandbox.js` and `lemma-index.js` all run on
kazura.io, with the plumbing swapped and nothing else — `analyzer.js` gained
a `configure({ send })` hook exactly like `lemma-index.js`'s, and
`kiwi-sandbox.js` picks `self` over `window`/`parent` so the same file is the
MV3 sandbox frame *and* a module worker on the site (MV3 needs the frame for
embind's `new Function`; the site has no CSP, and a worker keeps the Viterbi off
the thread drawing the reader). The hosts are
`client/src/lib/analyzer-host.ts` and `client/src/lib/local-tokenize.ts`.
Extend the hook; do not fork the file. The site, the extension and the server's
own parse have to agree about where the boundaries are.

**One rule differs between the two hosts, deliberately.** The extension awaits
the lemma table for every language before cutting a track, because the probe
path makes it nearly free. The website has no long-lived context to prime from,
so a table is a full build (14s for Spanish), and it therefore awaits the table
only where the table *chooses* the tokens — Mandarin — and otherwise paints
first and folds the lemmas in when it lands (`resolveLocalLemmas` in
`client/src/lib/word-states.ts`, the twin of `lemmaAt` in
`extension/word-states.js`).

**The site warms the Japanese/Korean analyzer at load.** `layout/header.tsx`
calls `warmAnalyzer` for the studied language on every page, because without the
analyzer Japanese and Korean cannot be cut into words at all, so the Quick Reader
has nothing to show. It stores bytes and builds no engine, and it is once per
language for the life of the browser profile, not once per visit.

## A reading is for logographic scripts only

`READING_LANGUAGES` is `{Japanese, Mandarin}` and lives in three files that
must move together:

- `python-server/gemini_client.py` — asks for it (prompt **and** JSON schema)
- `client/src/lib/languages.tsx` — `languageHasReading()`, used by the reader
  and Quick Reader through `WordSegment`
- `extension/word-popup.js` — `hasReading`, used by the two video surfaces

Two places now **produce** a reading without asking the model, and they are the
same set: `kanaReading` in `extension/analyzer-worker.js` (Japanese, from
kuromoji's own 読み) and `localReading` in `extension/tokenize-local.js`
(Mandarin, from the lemma table's pinyin slot). They exist for the Quick
Reader's cheap route and are reached only through `parse()`'s `readings` opt-in.
Adding a language to the set above means asking whether it has a free reading
too — and if it has none, the local row stays empty rather than being filled
with something the gloss would contradict.

Everywhere else a reading was noise: the Latin-script languages were asked to
repeat the surface form verbatim, and Korean got a romanization of a script
that already spells out its pronunciation.

The client-side halves are **not** redundant with the server's. `sentences`
rows are content-hashed and shared, so a line parsed before this rule existed
still carries readings and is never re-parsed — the display test is the only
thing that stops it painting one.

`reading` was also part of the retry trigger in `translate_with_tokens`, so an
empty one used to buy two extra correction calls on the strong model. Adding a
per-token field to that call means deciding whether it belongs in `missing`
too. Both instructions must keep saying what the reading is *not*. Mandarin's says
Hanyu Pinyin **with tone marks** — asked for plain "pinyin" the model drifts
between marks, numbers and toneless. That is also why the Quick Reader's free
Mandarin reading is converted rather than passed through: the lemma table holds
CC-CEDICT's `xue2 xi2`, and painting that until a gloss landed and `xuéxí`
afterwards would be two notations for one word on one surface. Japanese's says **kana, never rōmaji**, and
kana rather than hiragana: a romanized reading is the very thing the other
languages lost their readings for, and a katakana word asked for in hiragana
comes back as こーひー.

The note type's `Reading` field (v1.1) is filled for these two languages and
left blank for the rest, so changing this set means checking
`docs/anki-note-types.md` too — it records which fill route may read the live
parse and which must read a snapshot. Full reasoning in the traps section of
`docs/project-overview.md`.
## The cog is one component, two video surfaces

`extension/video-settings.js` + `video-settings.css` are the settings panel both
the streaming card and the local player open — same reasoning as the word pop-up
below, and the same failure mode if they are split again (the player grew a
Translation line control the card never got; the card's toggles stayed
checkboxes while the popup's became switches). Its three sections run
Translation line, Playback, Subtitle display — what appears on screen at all
before how big it is. It opens in the corner with nothing dimmed, so the
subtitle being changed stays in view. Its "Playback" switches are
the *same* `user_preferences` rows the extension popup's Settings writes, so all
three surfaces have to agree — including on which language row they write, which
is the account's language and not the caption track's. See the traps section of
`docs/project-overview.md`.

## Watch time is one component, four video surfaces

`extension/watch-time.js` counts seconds of *playing* video for the streaming
card and the local player alike. Each location has its own `daily_stats` column
and every read adds the four together into one "video" figure. Its three-stage
funnel (page → service worker → one batched POST) and the rules that keep it
honest are in the traps section of `docs/project-overview.md`. Change the
sampling on one surface and you change it for the other three, so change the
shared file rather than special-casing a host.

## Hovering a YouTube title translates it — and that is MT's only home here

`extension/title-translate.js` shows a title's translation on Shift/Ctrl-hover,
anywhere on youtube.com (`POST /api/quick-translate`). It is the one surface
where a whole-line machine translation is the product rather than a shortcut:
a browse page has no cue to parse and nothing to mine, only a wall of titles
between the learner and choosing a video. Everywhere else — reader, Quick
Reader, video card — the model is parse the line, look up the word, mark what
you know. Do not port this panel onto a surface that has a parse, and do not
drop the modifier requirement: an unmodified hover must cost nothing, because
the pointer crosses dozens of titles and each new one is a Gemini quota unit.
Reasoning and the caching rules are in the traps section of
`docs/project-overview.md`.

## Shift-drag on a subtitle overrides the lemma, and nothing else

`extension/word-selection.js` is the manual correction for a line the tokenizer
cut wrong: hold Shift, drag across the string the user considers the word, and
the pop-up opens on **that** string — dictionary, pronunciation, community rank,
the four `user_words` lists, and the base form a mined card carries. Both video
surfaces bind it (`bindSubSelection` in `player.js`, `enableSubtitleSelection`
in `content.js`); change one and change the other, as with every other shared
video component here.

Holding Shift is a **mode**: `watchShift` marks the overlay (`sntc-shift` on
the card's `#kazura-video-overlay`, on the player's `<html>`) and both
stylesheets turn the line into text for as long as it is there — I-beam cursor,
no per-word hover wash, because the word boundaries are the thing being
overridden. The drag is forgiving to match (press slop around the plate, the
pointer projected into the line before it is hit-tested, a mouseup accepted
after Shift is released). Those live in one file and two stylesheets; keep the
card and the player identical.

It must never write to the parse. `sentences` rows are content-hashed and shared
by every viewer of the line, and the painted line, an open mining draft and the
word-state store all hold that same object — a correction written into
`base_forms` would re-cut the line under the user and publish one person's
opinion of the boundaries to everyone. The override lives on the open panel
(`selection` in `KazuraWordPopup.open`) and on the card it mines
(`wordOverride` in `mining.js`), and dies with them. Because the parse is not the
answer for the overridden lemma, the panel reads its word state from
`KazuraWordStates.stateFor` and its frequency from a one-word
`/api/word-frequencies` call rather than from the parse's arrays.

Nothing about the selection reaches the model either: `gloss-cue` and
`parse-cue` are always sent the parse's own tokens. The meaning of a span is
assembled from them instead — `spanGloss` joins every token the selection
touches, and the panel and the mined card call the same function so they cannot
disagree. The drag itself is anchored and extended by `begin` rather than by the
browser — a browser reads Shift+mousedown as "extend what is already selected",
which on a video page starts the span at the first character of the cue and puts
the middle of a line out of reach. Full reasoning, including that, why the anchor
is recomputed from the span rather than by `remapIndex` when a parse lands, why a
reading is kept only for an exact-span selection, and why four handlers have to
agree about Shift, is in the traps section of `docs/project-overview.md`.

## The word pop-up is one component, three surfaces

`extension/word-popup.js` + `word-popup.css` are a port of the reader's popover
(the `<Popover>` inside `WordSegment` in `client/src/pages/document-reader.tsx`).
The YouTube card and the local player both open it, so a word click looks and
behaves the same on all three surfaces. Change the reader and this together, or
they drift — that is exactly how the two extension surfaces ended up with three
different panels before.

Left of the close button is the word's page (`/dict/<code>/<word>`), an
external-link icon that always opens a **new tab** — on the reader as an
`<a target="_blank">`, in the extension through `background.js`
(`OPEN_WORD_PAGE`), the one context that knows `KAZURA_API_BASE`. Its
language → code table there mirrors `client/src/lib/word-url.ts`; change them
together. The website's way in is the sidebar's **Dictionary** row
(`/word-lookup`, whose headwords link to the page).

Three things about it that are not obvious from the code:

The gloss line is the panel's one paid element, and it says so. On the two video
surfaces the host passes `onRequestGloss` and the line opens **fuzzed behind a
small robot** instead of reading "No translation available" — 6px blur, the same
treatment as the subtitle overlay's blurred translation line, over filler text
rather than over a hidden answer (there is none yet). Pressing it puts the
standard `.sntc-skel` wipe on the gloss, the reading and the base-form rows
together, because one press glosses the whole cue and fills all three. A press
that comes back with nothing lands on a retry line rather than back on the
untouched fuzz — a silent revert is indistinguishable from a click that never
registered, and the host logs the real reason to the console. The
reader and Quick Reader pass no callback and keep the plain "No translation
available": there the cue arrives parsed, so an empty gloss means the word has
none, and offering to buy one would be a lie. Do not blur that.

On YouTube the panel is mounted on `<body>`, not inside the card. The card is
`overflow: hidden` and about four subtitle rows tall, so a panel this size would
be clipped on every axis — the website's popover is portalled for the same
reason. The player mounts it in `.player__stage` instead, because a
body-mounted node disappears when the stage goes fullscreen.

It carries its own token block rather than inheriting the host's, since the
`<body>` mount escapes `#kazura-card`'s scope. Its `--swp-*` names are
aliases of `extension/ui-tokens.css` (which the manifest injects first), like
every other extension token block — change the spec, not the alias.

The video word pop-up has a fixed 90%-opaque dark background with no backdrop
blur. Its appearance intentionally does not track subtitle-background opacity:
the local player, YouTube, Netflix, and Bilibili must present the same modal.

On the reader and Quick Reader the panel stays between the window's top edge and
the bottom dock: `client/src/lib/word-popover-placement.ts` picks the side with
room and the panel squashes to it, its body scrolling. Do not hand the side back
to Radix's flip — a squashed panel always "fits", so it never flips back.

A word always opens the panel on click — there is no hover-to-open mode. Every
panel carries a close button in its top-right corner (`.swp__close` here, the
same control on the reader's popover), because the two surfaces answer a
re-click differently:

- **Extension surfaces** (content.js, player.js) — clicking the word that is
  already open dismisses it, same as clicking anywhere else outside the panel.
  That toggle relies on `ignoreSelector` in `KazuraWordPopup.open()`
  (`.s-word-open` / `.subov__w.-open`): the outside-click listener that closes
  the panel runs on `mousedown`, before the anchor's own `click` handler, so
  without exempting the still-open anchor a re-click would look like opening a
  fresh popup rather than closing the existing one.
- **Reader and Quick Reader** (`WordSegment` in `document-reader.tsx`) — one
  press on a word opens the panel, and a second press inside 200ms plays the
  word *instead*, with no panel at all. So the open is deferred by that window
  and a re-press must never close anything. Radix's `PopoverTrigger` toggle is
  suppressed by `preventDefault()` on the span's own `onClick` (Slot runs the
  child's handler first, and `composeEventHandlers` skips `onOpenToggle` once
  the event is default-prevented), and pressing the trigger does not
  outside-dismiss either — `PopoverContentNonModal` prevents that itself. The
  close button and clicking elsewhere are what dismiss it.

Every network call goes through `background.js`, including from the player,
which could fetch directly. On YouTube a content-script fetch to kazura.io
is an ordinary cross-origin request that `host_permissions` does not cover, and
routing both surfaces the same way keeps them on identical code.

## Both apps carry the site's UI — a deploy no longer reaches them

Full detail: `docs/app-releases.md`. `npm run build:app` builds `client/` into
`dist/app`, which ships inside the installer and the APK and is answered **at
kazura.io's own address** (`desktop/src/main/site-bundle.js`,
`SiteAssets.kt`). Only `/api` and the asset bucket use the network.

- **Keep the origin.** The session cookie, `localStorage` and the OPFS
  dictionaries belong to it. No private scheme, no `file://`, no app-only branch
  in `client/src`.
- **`/api` has old callers.** People put updates off, so do not remove or
  repurpose a route or field in the commit that stops using it, and deploy the
  server before releasing an app.
- **The desktop replays every other https request and must restore `Origin`**, or
  `_check_origin` 403s every write while reads keep working. `npm run test:site`
  is the test.
- **Releasing is a deliberate press** (Run workflow, tick the box), never a push,
  and never something to do unasked. **Installed apps offer, unasked, only a higher major
  version** (`desktop/package.json`, `kazuraVersion` in `Android/gradle.properties`),
  so raising a major is the user's decision too: it puts a pop-up in front of every user.
- **The update messages carry nothing but their type.** What is downloaded, and
  from where, is the app's decision and never the page's.

## The desktop companion embeds the Quick Reader — never reimplement it

Full runbook: `docs/desktop-companion.md`. `desktop/` is an Electron app that
grabs a region of the screen, OCRs it with Google Lens and drops the text into
the Quick Reader — for a game or a visual novel, where the text is pixels and
there is no caption track to read.

**It is a window around the existing reader, not a fourth reading surface.** The
content area is a `WebContentsView` loading kazura.io's own
`/quick-reader`, so the word pop-up, the dictionary lookups, the `user_words`
store and the user's settings are all the site's (from the copy built into the
app, see above). Do not put reading UI in `desktop/src/renderer/` — the only things
that belong there are the window's title bar and the region picker. Do
not add a "desktop mode" stylesheet to the site either: the sidebar already
collapses to a 64px icon rail below the `md` breakpoint
(`client/src/components/layout/header.tsx`), so a floating-window width gets a
compact layout for free, with every route still reachable.

Four rules hold it together:

- **Parse Text and Word Lookup are one pipeline with two destinations.** The
  sidebar's two buttons (and their hotkeys, `captureHotkey` / `lookupHotkey`) run
  the same capture and OCR; Word Lookup delivers to the site's `/word-lookup`
  page (`client/src/pages/word-lookup.tsx`) as a `lookup` message instead of a
  `text` one. That page lemmatizes with Pre-Learn's free split
  (`POST /api/word-lookup/analyze` for CJK, the browser lemma table for the
  whitespace languages) and looks up through `memoLookupLemma` — never a
  Gemini call, never a `sentences` row.
- **The text bridge is one protocol in two files.**
  `desktop/src/shared/messages.js` and `client/src/lib/desktop-companion.ts`
  declare the same constants; change them in the same commit. The page is
  remote content, so its preload exposes **nothing** — no `contextBridge`, no
  `ipcRenderer` — and the crossing is `window.postMessage`, the way a Chrome
  content script talks to a page. Drift is silent: captured text just stops
  arriving. Behind it is a **compatibility path** for builds of the site older
  than the bridge (the preload fills the reader's own input and presses Parse),
  which is why `quick-reader.tsx` carries `data-quick-reader-input` and
  `data-quick-reader-parse`: removing them does not break it, it makes it guess.
- **The overlay measures its own viewport; nothing assumes `display.size`.**
  Both ends of the CSS-to-image ratio are measured — the captured image's real
  size over the overlay window's real CSS size, reported back with the rect —
  because `display.size` is a rounded derived number that disagrees with the
  window by a pixel or more on a scaled display, which silently offsets both
  the undimmed region and the crop.
- **The site draws the desktop sidebar; the app does the work.** The app's
  only view is an opaque **title bar** (pin, –, □, ×, the capture notice); a press
  anywhere on it that is not an icon moves the window. The page's rectangle
  starts where the bar ends (`BAR_HEIGHT`, `floating-window.js`), so never lay
  the bar over the page and never pad a page of the site to clear it.
  Inside the companion (`isDesktopCompanion()`) the
  site's sidebar grows **Watch Video** and **Parse Text / Word Lookup**, and its
  Settings page grows a "Desktop app" group (`components/desktop-app.tsx`).
  Every press is a page message the host acts on (`ipc.js`), and every payload
  that crosses — a capture mode, a settings patch, a Lens or OCR body, a
  Comics token, an OCR Reader control — is REBUILT FIELD BY FIELD by the site
  preload (`pageMessageFor`) and re-checked in the main process; a settings
  patch against `PAGE_WRITABLE`. `siteUrl`, the debug dump and the window's
  bounds are not writable from the page, and a value the list refuses is
  dropped rather than saved (a bad value in `settings.json` falls back to the
  *default*). **A type whose fields that function does not name arrives with
  none of them**, which is not a refusal anything reports: the OCR Reader and
  the local OCR engine were both dead on the desktop and working on Android —
  whose bridge passes the object through — until their fields were listed
  there. A new `PAGE_MESSAGES` entry needs a branch in `pageMessageFor` in the
  same change. One sidebar with a desktop variant, not two copies — the nav,
  the language picker and Resume are shared.
- **The crop never goes through kazura.io.** It is sent from the user's
  machine straight to the OCR engine. A screen grab can hold anything that was
  on screen, and routing that through our infrastructure would be a bandwidth
  bill and a promise we should not make. Do not centralise Lens behind a Flask
  route.
- **Lens speaks protobuf, and the HTML route is gone.** `lens.js` posts a
  `LensOverlayServerRequest` to `lensfrontend-pa.googleapis.com/v1/crupload`
  with Chromium's own Lens API key — the route owocr and GameSentenceMiner
  take. The older community route (`lens.google.com/v3/upload`, scraping
  `AF_initDataCallback` out of the HTML) now answers **403** to everything and
  was deleted rather than kept as a fallback that cannot work; do not
  reintroduce it. Field numbers come from Chromium's `components/lens/proto/`
  and live in one named table at the top of `lens.js`. `protobuf.js` is ~150
  lines of wire format rather than a dependency, and keeps unknown fields so a
  field Google adds cannot disturb the ones being read. `windows-ocr.js` is the
  second engine behind it, and `debugDumpResponses` in `settings.json` (no UI control) dumps the raw
  request and response bytes.
- **The CSS-to-physical-pixel conversion happens exactly once**, in
  `capture.js`. Scaling twice reads the wrong pixels rather than failing.

**The video player is the extension's, hosted — never copied.** The sidebar's
**Watch Video** (desktop only) opens `extension/player.html` itself: `src/main/extension-host.js`
serves `extension/` unchanged over `kazura-ext://`, runs `background.js` and
the offscreen document as hidden windows, and `src/main/preload/extension.js` is
their `window.chrome`. Do not fork a player, popup or background file into
`desktop/` to make something work there; extend the adapter. Any `chrome.*` it
does not implement rejects with "not available in Kazura Desktop" — that is
what keeps the streaming-only calls in `background.js` from killing it, and it
also means a newly used API fails quietly here until it is added. Local videos
only: the streaming surfaces stay in the browser extension. Details in
`docs/desktop-companion.md`, "The video player".

`tools/build_icons.py` generates the icons (see the icon section above) and
`.github/workflows/desktop-app.yml` tests every pull request, and every push to `beta` or `main`, touching
`desktop/`, `extension/` or `client/`. It builds the .exe **only from Run workflow**,
publishing it as the rolling `desktop-latest-prerelease` release.
Like the extension zip, **CI does not commit the binary back**. New Electron
dependencies go in `desktop/package.json`, which is its own package root —
nothing there touches `pyproject.toml` or the Railway deploy.

## The Android app is two WebViews — never reimplement either tab

Full runbook: `Android/README.md`. `Android/` is a Kotlin app with two tabs:
**Read** is kazura.io in a WebView, and **Watch** is
`extension/player.html` itself, synced from `../extension` into the APK's
assets on every build (`syncExtension` in `app/build.gradle.kts`) and run on a
`chrome.*` adapter. The same rule as the desktop companion: do not put reading
UI or a forked player under `Android/`; extend the adapter.

Five rules hold it together:

- **The app draws no tab bar, and must not grow one.** The way to the player is
  the site's sidebar — its **Watch Video** row, the same row the desktop
  companion grows, arriving as an `open-player` message whose whole payload is
  its own type (`AppBridge.kt`, Read tab only; `openAndroidPlayer` in
  `client/src/lib/android-app.ts`). Same rule as everything else the two apps
  add to the UI: the site draws it and the app does the work, so a navigation of
  our own would have stood beside the one the site already has and cost a row of
  a phone's page for the whole session. The back gesture is what leaves the
  player. One consequence, accepted: the sidebar only exists once the Read tab
  has a site session, so signing in to the player's splash alone no longer
  reaches it. A `BottomNavigationView` with Read and Watch on it is what this
  replaced — add a sidebar row in
  `client/src/components/layout/header.tsx` instead of putting it back.
- **The Watch tab's pages live on `https://kazura.io/__kazura_android__/`**,
  answered from the APK by `ExtensionAssets.kt` before the request reaches the
  network. That makes every `/api` call same-origin and keeps the asset
  bucket's existing CORS rule sufficient — a WebView cannot rewrite a POST's
  `Origin` the way the desktop does. Do not add an Android origin to `app.py`'s
  CORS list or the bucket to fix a failure there; the URL layout is the fix.
- **The Watch tab is its own WebView profile** (`kazura-extension`), because
  on the site's origin the extension's dictionary worker and the site's would
  share the `kazura-dictionaries` OPFS pool and its exclusive handles.
- **The adapter is `assets/kazura-host/`: `host.js` is the top frame and
  every extension page is an iframe of it, `chrome.js` is injected into each
  page's `<head>`.** It keeps Chrome's messaging rules exactly as
  `desktop/src/main/extension-host.js` does, and only strings cross between
  frames (another realm's object fails `instanceof`). `Android/test/host-smoke.mjs`
  drives it against the real `background.js` in headless Chromium, and serves
  the same URLs with the same injection as `ExtensionAssets.kt` — change the
  two together.
- **A page reaches the app through one message channel**, `window.KazuraAndroid`
  (`AppBridge.kt`), never `addJavascriptInterface` — the Read tab is remote
  content. It carries a download the app itself started (nonce-gated), from
  the Watch tab's top frame only a URL to open outside it, and from the Read
  tab's top frame the Comics page's Lens requests (see the Comics section),
  the OCR Reader's four messages, the two `update-*` ones, and `open-player`. Its page-side twin is
  `client/src/lib/android-app.ts`.

`.github/workflows/android-app.yml` runs the adapter test on every pull request, and every push to
`beta` or `main`, touching `Android/`, `extension/`, `client/` or `tools/build_icons.py`. It builds the
APK **only from Run workflow**,
publishing it as the rolling `android-latest-prerelease` release. Like the
extension zip and the desktop installer, **CI does not commit the APK back**.
Release signing comes from four `ANDROID_*` repository secrets; without them
each build is signed with a throwaway debug key and will not install over the
last. Android dependencies go in `Android/app/build.gradle.kts`, which has
nothing to do with `pyproject.toml` or the Railway deploy.

## Comics is Fushi's OCR-and-tap — the site parses, the apps only relay

Full detail: the "Comics" trap in `docs/project-overview.md`.
`client/src/pages/comic-reader.tsx` opens a comic's page images, has each read by
Google Lens, lays a transparent box over every character, and opens the word
under a tap. It is a port of Fushi's manga reader
(github.com/hajisensai/Fushi) and is offered only inside the desktop companion
and the Android app (`comicOcrAvailable()`), because Lens's endpoint is
Chromium's own and a browser cannot reach it.

- **One parser, in the site** — `client/src/lib/comic-lens.ts`, the port of
  Fushi's `google_lens_protocol.dart`: the request, and the response read as
  blocks with per-character boxes and UTF-16 offsets. The hosts carry bytes
  and nothing else: `desktop/src/main/ocr/lens-relay.js` and
  `Android/.../LensRelay.kt` are twins (fixed endpoint, same caps, same error
  codes) and must not grow a parse of their own. The page image goes from the
  user's device straight to Google — never through kazura.io, the same
  promise as the desktop's screen grabs. The message pair is `lens-request` /
  `lens-result`, declared in `desktop/src/shared/messages.js` +
  `client/src/lib/desktop-companion.ts` and in `AppBridge.kt` +
  `client/src/lib/android-app.ts`; change each pair together.
- **A tap is resolved by the local tokenizer, not by a second segmenter.** Each
  block's text is cut by `@/lib/local-tokenize` exactly as the Quick Reader
  cuts a paste, so a comic's words break where every other surface breaks
  them, and the tap takes the token around the tapped character. Fushi's own
  method — the longest dictionary match forward from the character — is only
  the fallback for a block the tokenizer could not cut.
- **The pop-up is the Dictionary page's card plus the reader's word buttons,
  and only the Pickaxe spends.** `WordEntries` (word, pronunciation,
  dictionaries) with an `actions` row: learning / known / blocked, written
  through the word-state store exactly as `WordSegment` does, and the Pickaxe.
  There is no meaning-in-context line. Mining saves against a `sentences` row
  and an OCR'd bubble has none, so the Pickaxe does what the Quick Reader does
  for a locally cut line: **on the press**, it glosses that one bubble through
  `/api/quick-reader/gloss-sentence` (metered, cache-first, the tokens already
  on screen, no prior context), which writes the shared row, then saves with
  `/api/user-sentences/save` and a crop of the bubble as the card image. Do
  not let a save invent a row, and do not gloss on tap or on page turn —
  reading a comic must stay free.

**Comics are a section of the Library, and it points at the user's files.** The
section (`components/library-comics.tsx`, on `/r`) has the documents' shape — rows
with a cover and progress that open on a click, and an Add Comic dialog behind
New Document — and `/comics/read/:id`
(`pages/comic-reader.tsx`) opens a volume at the page last read and saves the
page on every turn. A volume is a **reference to the user's own file, never a
copy**: Add Comic asks the app for its native picker, the app remembers each
picked file under an opaque token, and the page reads byte ranges by token
(`client/src/lib/comic-files.ts`; hosts `desktop/src/main/comic-files.js` and
`Android/.../ComicFiles.kt`, which holds a persisted read grant). The message
set is `comic-pick` / `comic-read` / `comic-stat` / `comic-forget`, answered by
`comic-result`. **The page never sees or sends a path** — the OS picker is the
only thing that mints one, the aligner's rule — so do not add a message that
carries a path or a URI, and do not fall back to `<input type=file>`: a File
from an input dies with the page, and a library built on one cannot resume. A
moved file is reported ("File not found") and re-pointed with **Locate file**,
keeping the place. `client/src/lib/comic-library.ts` keeps only the tokens, the
progress and a 240px cover in IndexedDB; Comics only runs in the two apps, so
the library has no server half: no table, no route.

A volume is loose images (picked together or as a folder) or a **.cbz /
.zip**, read by `client/src/lib/comic-archive.ts` — a dependency-free ZIP
reader (stored and deflate via the browser's `DecompressionStream`, ZIP64
included) over a random-access `ByteSource`, so it reads only the central
directory up front and each page when it is shown, a range at a time over the
app's bridge; a large volume is never read whole. It refuses a zip with no page images (a
dictionary zip) by name rather than opening an empty volume. CBR and CB7 are
RAR and 7z and would need a WebAssembly extractor; they are not supported.
Pinned by `comic-archive.test.ts` (`node --test`).

**Turning and fullscreen are Fushi's.** The page follows a drag and turns past
25% of the width or on a fling over 0.6 px/ms, springing back otherwise and
damped to 30% where there is no page beyond; the outer quarter on each side is
a tap zone (mirrored right to left, switchable in the cog); `F` and the title
row's button enter fullscreen, which hides all chrome but a faint exit button
and the page number. **Fullscreen is the whole document
(`document.documentElement.requestFullscreen()`) with the reader as a fixed
layer, never the page's own element** — element fullscreen shows only that
subtree, and the word pop-up's dictionary menu is portalled to `<body>`
(`browse-picker.tsx`, and it must stay there), so it would open invisibly.

Pages are cached in IndexedDB keyed by the image's SHA-256, the language and
`COMIC_PARSER_VERSION` — bump the version when the parse's output changes. The
selected word is drawn with `backdrop-filter: invert(1)` on the page's own
pixels, so the overlay adds no ink to either scheme.

## The OCR Reader is two panes, and the camera is the whole gesture

Some text is pixels: a webtoon strip, a scanned page, a game. `/ocr-reader`
(`client/src/pages/ocr-reader.tsx`) is the way into reading it, offered only
inside the desktop companion and the Android app (`ocrReaderAvailable()`), and it opens from **the Library's
Webtoons section** (`components/library-webtoons.tsx`): an entry is an address
kept on the account (`/api/webtoons`, `lib/webtoon-library.ts`), and it follows the
reader along its own site only: a page elsewhere is never sent to the server. There is no sidebar row for it or for Comics; do not add one back.

Two panes, split by a divider the reader drags:

| | |
|---|---|
| top | the host's **browse pane**, a native view of whatever site the reader navigated to. An ordinary browser: every gesture is the SITE'S until the camera is pressed |
| bottom | the **reader pane**, which is the page above: a chrome row, and under it the Quick Reader or the Dictionary, rendered as themselves |

**NOTHING IS TAKEN FROM THE BROWSE PANE UNTIL THE CAMERA IS PRESSED.**
`desktop/src/shared/ocr-select.js` is injected into it and is ONE FILE FOR BOTH
HOSTS — the desktop's preload requires it, and `syncOcrSelect` in
`Android/app/build.gradle.kts` copies it into the APK's assets. It is not part
of the browser extension and is not in the published zip. A click, a drag and a
scroll there are all the site's, on **every input device**: the chrome row's
camera button arms exactly one box through the host, one-shot, and unarmed the
selector does nothing with the listeners it binds.

A **mouse** drag used to draw the box directly, once the pointer had travelled
past a slop threshold — and that is the thing it cost, because scrolling a
webtoon strip, flicking a carousel or selecting the page's own text all spent
themselves on a crop instead. A **touch** drag was already left alone for
precisely that reason (a vertical strip cannot be read if a drag is not a
scroll), and the asymmetry was the bug rather than the design. Do not
reintroduce a drag that selects without arming, and do not reintroduce
`SLOP_PX`.

**The host crops; the site recognises.** The box is reported as FRACTIONS of the
browse pane's own viewport, the host grabs that pane (`capturePage()` on the
desktop, `PixelCopy` against the window on Android, since `View.draw(Canvas)` on
a hardware-accelerated WebView comes back blank) and cuts the crop from those
fractions. Both ends of the ratio are measured, which is the rule the capture
overlay already keeps — a page's CSS pixel is not the view's device pixel,
because a WebView applies its own initial scale to a site that declares no
viewport meta. `resolveFractionRect` in `desktop/src/shared/geometry.js` is that
crossing point, pinned by `desktop/test/geometry.test.js`. The crop goes from
the device straight to the chosen OCR engine — never through kazura.io, the
same promise the desktop's screen grabs keep.

**The reader pane is the Quick Reader and the Dictionary, imported, not
reimplemented.** `@/pages/quick-reader` and `@/pages/word-lookup` each take two
new optional props — `feed`, where text arrives from when it is not the
companion's bridge (`@/lib/text-feed`), and `embedded`, which drops the page
heading **and the input box with its Parse / Clear controls (the Dictionary's search box)**,
because every row spent on chrome in a third of a window is a row of the
sentence being read, and here the camera IS the input — each crop replaces the
passage, so a Clear would only clear what the next crop replaces. Nothing else
differs: the word
pop-up, the dictionaries, the word-state store, the free local parse and the
whole ladder of what costs a Gemini call are the site's and follow the site. A
feed REPLACES the bridge rather than joining it, or a capture pressed in the
floating window would land in this pane instead. Do not put reading UI in this
page, and do not grow `embedded` into a compact mode with a layout of its own.

**A crop reaches the Quick Reader as one run of text, never as lines.** The
Quick Reader's splitter treats a line break as a hard sentence boundary (right
for a paste), but a break between OCR blocks is the engine's layout, not the
writer's — a sentence wrapped across two balloons came out as two
half-sentences. So `onRegion` joins the blocks with `needsWordGap` (a space only
where a space-delimited word would be glued to the next, the rule the engines
join a block's own lines by) and leaves sentence boundaries to the splitter.
The Dictionary destination keeps one block per line: it looks words up, and a
line is a fair unit for that.

**ONE site view, resized — never a second one.** The host shrinks the site view
into the reader pane and gives the browse pane the rest; both are live at once,
which is what lets the strip be scrolled with the reader pane live below it. A
second view of kazura.io would stand up a second dictionary worker and
fight the first for the `kazura-dictionaries` OPFS pool's exclusive handles —
the collision that put the Android app's Watch tab on its own profile, and a
separate profile here would mean no login and no dictionaries.

**While a word pop-up is open, the site view is stretched over the browse
pane.** The pane is a third of a window and the pop-up is 380px, so inside the
pane alone it was cut off. The page watches for an open
`.reader-word-popover` and sends `ocr-reader-split` with `overlay: true`; the
host grows the site view up over the browse view (on the
desktop, up to the title bar) and makes it
see-through, and the page pads the stretch with a transparent spacer —
`calc(100dvh - var(--ocr-reader-pane))`, the pane's height measured just before
asking — so the divider, the chrome row and the passage do not move, in the
same layout pass as the resize. `html.ocr-reader` leaves the document's own
ground transparent, and the page paints `bg-background` on what it draws. The
pop-up may cover anything except the dock's pills
(`useWordPopoverPlacement`, the same rule on every surface that draws the dock).
`overlay: false` goes the moment no pop-up is open. **The trade is real and
accepted:** while a pop-up is open a press on the strip lands on the site view —
which dismisses the pop-up — so the strip cannot be scrolled with a word open.
Keep the overlay scoped to an open pop-up; never leave it on.

**The chrome row is the site's, and the divider has to be.** The reader pane's
viewport IS the pane, so its top edge is the only edge of it the document can
reach — which is why the divider is drawn there rather than between two panes we
own. The divider is drawn 16px everywhere, but on a touch screen (`pointer: coarse`)
it catches a press across 32px — a bare band below the bar that reads as the
chrome row's padding — because a 16px strip is a third of a finger. The reader pane never shrinks past
its chrome row (`MIN_READER_PX` 56 on the desktop, `MIN_READER_DP` 72 on Android,
where the taller divider is part of that row — grow one and grow the other), so collapsing the reader always leaves a way back, and the
host answers with the fraction it ACTUALLY applied — that is what makes the
collapse restorable.

**The drag of it is ABSOLUTE, and the pane above finishes it.**
`ocr-reader-split` carries `fy`, the pointer as a fraction of the page's own
viewport, offset by wherever in the handle the reader grabbed it, and
`splitFromPointer` (`desktop/src/shared/geometry.js`, pure, pinned by
`desktop/test/geometry.test.js`) resolves it against the pane's measured height
— both ends measured, the same rule the crop's fractions keep. Every event says
where the divider belongs NOW rather than how far the pointer moved, which is
what keeps it steady while the pane resizes underneath it; an incremental `dy`
stood here and could not, because it snapped the divider's top edge to the
pointer and so parked it exactly on the pane's own border, where **the next
pixel of an upward drag is outside the pane — and a pane is as far as a
document's pointer events reach.** So the split message also carries
`dragging`, which has the host tell the browse pane's selector to report the
same gesture (`ocr-divider-move` / `ocr-divider-end`, `fy` of ITS viewport)
while the pointer is over it. That half is dormant whenever the reader pane
keeps the pointer — a touch stream does by platform rule — and it carries no
state: an absolute answer from either pane cannot disagree with the other. Do
not make the drag incremental again, and do not have either pane report a
pointer when no drag is live (`buttons` is the only witness a mouse released
over a third view leaves behind).

**One chevron, and its direction is the whole label.** `^^` while the reader
pane is collapsed (press to spring the parse section back out, to wherever the
divider last was), `vv` while it is showing (press to collapse it to the chrome
row) — the same toggle and the same double chevron as the streaming card's and
the local player's toolbar (`s-collapse-btn` in `content.css`, which rotates one
glyph between the two states). The arrow always names where the pane is about to
go. There were two double-chevron buttons here — "fill the window with the
reader" as well — and that half is now a drag of the divider: it is the rarer
one, and it is the one that takes the strip being read off the screen. Do not
reintroduce a second button, and do not make the one control cycle three states.

**Which way it points is MEASURED, not read off the fraction.** A collapsed
pane's own fraction is `MIN_READER_PX` over the window height — a real number
well above zero, and on a tall window well above any band a constant could name
— so testing it read a shut pane as open: the glyph stayed down and a second
press re-sent a collapse the pane was already in. The page therefore watches
its own room with a `ResizeObserver` (`COLLAPSED_PX` in
`client/src/pages/ocr-reader.tsx`) and the position to come back to is written
when the reader lets go of the divider or presses the chevron to collapse,
both moments where the pane can be measured as it stands. Do not derive either
from the fraction as it arrives.

**A collapsed pane still has a viewport, so a `position: fixed` layer in it is
not clipped.** The page's own column is `overflow: hidden` and everything in
the flow goes with the collapse, but a fixed layer just re-anchors to the
chrome row and comes to rest on the address bar and the chevron that shut it —
which is what the Quick Reader's bottom dock (`.reader-dock-layer`) did. The
page carries `ocr-reader-collapsed` on `<html>` while its measurement says the
pane is shut and `client/src/index.css` hides the dock under it. On the
document rather than as a prop on purpose: it is a fact about the viewport, so
it answers for anything else fixed that is mounted in there, and the dock
belongs to the reader pages this surface renders as themselves.

Three message sets move in pairs, as every other bridge here does:
`ocr-reader-mode` / `ocr-reader-split` / `ocr-reader-nav` / `ocr-reader-select`
out, and `ocr-reader-region` / `ocr-reader-state` back, declared in
`desktop/src/shared/messages.js` + `client/src/lib/desktop-companion.ts` and in
`AppBridge.kt` + `client/src/lib/android-app.ts`; `@/lib/ocr-reader` is the
host-neutral half. `ocr-reader-mode` does one extra thing on Android: its reply
proxy is **retained**, because a `WebMessageListener` can only answer on the
proxy of a message it received — the site opening the surface is what gives the
app a voice, and leaving drops it.

The selector's own channel is a fourth set and does not go through either
bridge, because the browse pane is somebody else's page: `ocr-select-region` /
`ocr-select-cancel` / `ocr-divider-move` / `ocr-divider-end` out of
`ocr-select.js`, and `__kazuraOcrArm` / `__kazuraOcrDivider` in. Both
hosts answer the same four and install the same two — change them together, as
with every other twin here.

**The address bar is the site's too, and it is the only URL that crosses.** It
sends `ocr-reader-nav`, re-checked by the host exactly as the `browseUrl`
setting is (http(s) only; a bare word is a search, as an address bar behaves
everywhere else), and where the pane ends up is remembered — `browseUrl` on the
desktop, SharedPreferences on Android — so reopening comes back to it. The
browse pane has no chrome of its own on either platform any more.

**What this replaced, so it is not re-derived.** The first version of this
surface swallowed every single tap on the browse pane and answered it with a
word pop-up. That meant a perceptual hash of each screenful, a cache of parses
under those hashes, a speculative read when scrolling stopped, and raising the
site view over the browse view to show the pop-up and lowering it to let a
scroll through. **All of it is gone**, and none of it should come back — the
pop-up overlay above is not that: it is asked for by an open pop-up alone, never
by a tap on the strip, and never to let a scroll through. A region
is asked for by hand and read once, and `readComicPage` already keeps its answer
in IndexedDB under the image's own digest, so re-reading the same crop is free
without any of that machinery. The arithmetic hit test that went with it is gone
from `client/src/lib/comic-tap.ts` as well; what is left there is `tokenAt`, for
the Comics reader, whose character boxes are DOM spans.

**An app link stays on the site, and never opens an app.** A browse pane is an
embedded web view, which implements http(s) and a few local schemes and nothing
else — no app launching, not even `mailto:`. So `intent://`, `market://`,
`navertoon://` and `kakaolink://` used to answer with
`net::ERR_UNKNOWN_URL_SCHEME`, on exactly the sites a reader browses. The
navigation is now cancelled, and the only thing that may happen instead is
**the same site's web page in the same pane**: the intent's own data URI, then
`browser_fallback_url` on the host the pane is already on, then nothing at all.
`desktop/src/shared/web-links.js` holds the rule and the reasoning (pure,
pinned by `desktop/test/web-links.test.js`); `WebLinks.kt` is its twin, a thin
wrapper over `Intent.parseUri`, and the two agree down to requiring the `end`
terminator and a data URI with a real host. Do not make this launch the app or
follow a cross-host fallback URL — a reader mid-strip with a word open below
loses both to an app switch and to a Play Store listing — and do not let the
Kotlin half start the `Intent` it parses. The Read tab is the opposite case and
stays as it is: an external link there is a real link and goes to the OS.

**There is no Pickaxe on this surface, and that is deliberate.** Mining saves a
word against a `sentences` row, and the Quick Reader's own answer to a locally
cut line already applies: the control appears when the gloss does. Nothing here
needs a special case for it.

## There are two OCR engines now, and the user picks

Settings grows a "Comics and OCR Reader" group (`client/src/components/comic-settings.tsx`)
with one control — **OCR Option**: Local, or Google Lens. It is stored per
device (`kazura_comics_ocr_engine` in `localStorage`, like the reader's other
preferences) because the local engine IS the device's, and it is part of
`readComicPage`'s cache key as well as the parser version: the two engines
disagree about where the text is, so a page read by one is not an answer for the
other.

It is a setting rather than a default we picked because the trade runs both
ways. Lens is markedly better on vertical Japanese and on text over art — what
`desktop/src/main/ocr/index.js` already says of the capture pipeline. The local
engines answer in tens of milliseconds instead of a network round trip, which in
the OCR Reader is the difference between text that lands in the reader pane as
the finger lifts and text that arrives a second later. A Korean webtoon —
horizontal Hangul, clean balloons, generous size — is close to the best case for
a local model; a vertical Japanese page with furigana is close to the worst.

**A local engine is the one place a host returns text rather than relaying
bytes, and it has to be** — the engine is native, so there is nothing for the
page to parse. Both hosts answer a NEUTRAL SHAPE instead (lines of cells, each
cell a recognized string and its box, normalized to the image exactly as Lens's
are) and `blocksFromCells` in `client/src/lib/comic-ocr.ts` assembles the text
and the UTF-16 offsets from it. **The text is built FROM the cells**, so an
offset can never disagree with a box, and a cell whose NFKC form runs long
(㌔ → キロ) simply has a box covering all of it. Do not grow a parse, a
normalization or a reading-order rule into `OcrEngine.kt` or
`windows-ocr.js`; `normalizeLine` is exported from `comic-lens.ts` so both
engines join their lines by the one rule.

The engines are per SCRIPT, not per language, and a language with no model says
so (`no-language`) rather than guessing: Android is ML Kit, with the **unbundled**
`play-services-mlkit-text-recognition-*` artifacts so no model is in the APK, and
it has no Cyrillic model at all — Russian is refused rather than read with the
Latin one. The desktop is `Windows.Media.Ocr`, whose smallest unit is the WORD
rather than the character, so a cell there can cover several characters; it needs
the OCR language pack for the script, and a missing one is reported as
`no-language` too.

## Bulk Align Subtitles is a port of the retimer, and the half that is not is why it exists

Full runbook: `docs/desktop-companion.md`, "Bulk Align Subtitles". The sidebar's
**Tools** section ends, on the desktop only, with **Bulk Align Subtitles**, which takes a folder of videos and a folder of
subtitles, works out which subtitle belongs to which video by listening to the
video, retimes it against that video's audio and muxes it back in.

**By default it rewrites the user's own videos**, so `embed_video` builds each one
in a staging folder, checks it and only then moves it over the original. Never
point ffmpeg at the original, and never drop the check.

**`desktop/python/align_subs.py`'s retiming half is a port of
`subs_retimer_fixed\code\retime.py` and must stay one.** Same ffmpeg and engine
arguments, same `0`/`1`/`2` engine encoding, same condensed-audio technique, so
a subtitle aligned in the app and one aligned by that `run.bat` get the same
timings — change one and change the other in the same commit. That repo is
outside this one, so nothing enforces it. **`run_autosubsync` is ahead of it**: it
fits on the spoken cues alone and keeps an answer autosubsync calls a low fit
(its exit 1), so do not "restore" the exit-code check.

**The track names and their order are the app's own**, deliberately not the
retimer's: `Aligned (method 1)` is ffsubsync, `(method 2)` alass, `(method 3)`
autosubsync, plus `Untimed-Original`. `ENGINE_ORDER` / `ENGINE_LABELS` in
`align_subs.py` are the one declaration; `METHODS` in `renderer/aligner.js`
follows it.

**The video player has an align button too, and only on the desktop.** Left of
the robot, it aligns the primary track against the audio with all three methods
(`single` mode of the same script) and switches to method 1. The player reaches
it through `window.KazuraDesktop` (`preload/extension.js`), which is absent in
Chrome and on Android, so the button is not drawn there: do not make it a
`chrome.*` name, which the adapters answer for whether or not it exists. The
page hands over the `File` it is playing and never sees a path. The tracks live
in `state.subTracks` and nothing is written to the video or kept on disk.

The pairing half is **not** a port, and that is the point: the retimer pairs the
Nth subtitle with the Nth video by sort order, which is useless for a season
pulled from two places. Each video is transcribed **whole** and each candidate
subtitle scored **whole** against that transcript — the percentage of its lines
heard anywhere in the video. Four rules hold it together:

- **Cue timings play no part, and must not.** The file is mistimed by
  assumption. An earlier version transcribed a five-minute window and scored
  only cues timed near it, which then needed a slack, a sliding slice to undo
  the ceiling that slack imposed, a minimum slice size, and a retry for windows
  with no dialogue — four interlocking constants compensating for not having
  listened to the whole thing. **Do not reintroduce a window** to save
  transcription time; the saving is real and the four numbers are untunable
  without a season to measure against.
- **The score is shared character n-grams against the whole transcript**, not a
  string distance and not line-to-line, so a cue whisper merged or split still
  matches. **`NGRAM` is 6, and there is a cliff on each side of it** — swept
  from 2 to 30 over both shows. Short runs are defeated by formulaic speech: on
  bigrams, where Team Rocket's motto recurs verbatim, wrong candidates reached
  69% and a correct answer was once 1.8 points clear of a wrong one. Long runs
  are defeated by ASR error: twenty correct characters in a row is rare, so by
  n=20 correct pairings score under 5% and by n=25 the RANKING fails on 8 of 22
  videos. **Longer is not safer.** The sweep table is in
  `docs/desktop-companion.md`. `normalize_for_match` is a Unicode category
  test, never a character class — the class it replaced held 〜 (U+301C) and not
  ～ (U+FF5E), which is the one in the sample season's own filenames.
  `[\p{L}\p{N}]` after NFKC is the same rule `python-server/word_filter.py` uses.
- **The CUDA fallback wraps the transcription, not the model load.** A machine
  with an NVIDIA driver and no CUBLAS builds a `cuda` WhisperModel happily and
  fails on the first decode — and `transcribe` returns a lazy generator, so even
  that does not raise until something iterates it. Catching construction alone
  leaves every video with an empty transcript and every subtitle at 0%.
- **The GAP decides acceptance, not the score, and the numbers are measured
  over two shows.** 18 Pokemon episodes × 117 candidates plus 3 Cautious Hero
  × 12, each also scored against a folder its own subtitle had been removed
  from — 22 positives, 23 negatives. A correct pairing scored 23.7–56.8% and
  stood 22.1–55.6 points and 10.3–48× clear of the runner-up; a wrong one scored
  0.3–3.4% and stood 0.0–0.6 points and 1.00–1.54× clear. **Every axis separates
  on its own**, so `MIN_SCORE` (10%), `MIN_MARGIN` (8) and `MIN_SCORE_RATIO` (3)
  each sit between the regimes and all three must pass — a rule resting on one
  feature is one unusual show away from failing. **Do not reintroduce an
  "accept on a high enough score alone" route.** Two calibrations died that
  way: an absolute score depends on the show, on how much of the subtitle track
  is songs and signs, and on how well the ASR coped. Shipped result across both
  shows: 22/22 ranked correctly, 22/22 accepted, 23/23 refused.
- **Duplicate candidate files are merged before scoring** (`dedupe_candidates`,
  by content overlap, not by filename). Acceptance turns on the winner standing
  clear of the runner-up, so two copies of one subtitle refuse each other and
  the correct file is lost — measured, an exact duplicate, a 90% copy and a 15%
  subset all scored within 0.5 points of the original and all three were
  rejected. Different episodes overlap by at most 0.125; duplicates and subsets
  by 1.000, so the 0.5 threshold has room on both sides.
- **Assignment is greedy over the whole score matrix, not per-video argmax**,
  and a video `accept()` refuses is skipped rather than paired with its best
  guess. Argmax gives one subtitle to two videos as soon as one episode's
  transcript scores highest against a neighbour's file, and no subtitle beats a
  wrong one muxed in as the default track.

Whisper and the retiming engines **share one audio extraction** — the WAV
`extract_audio_reference` writes. Do not add a second decode of the same track.

`desktop/python/test_align_subs.py` pins all of that
(`cd desktop\python && python -m unittest test_align_subs`). It is not in
`npm test`, which is bare `node --test`. Run it when you touch the matching:
the retiming half fails loudly, while a broken match finishes the batch and
puts the wrong subtitles on the right videos.

**It fills the main pane, and it is still local: the exception to "the site
draws it".** The sidebar row is a route, `/align-subtitles`, but
`client/src/pages/align-subtitles.tsx` is an empty pane. The aligner is folder
paths, a process that runs for tens of minutes and gigabytes of file I/O, and
the embedded page is remote content, so what fills the pane is a local view with
its own preload (`src/main/aligner.js`, `showPane` in `floating-window.js`).
**Do not move the aligner's controls onto the site, do not give it a window of
its own again, and do not add a page message that carries a path.** The three
there are say where the pane starts (`open-aligner`), that the page has gone
(`close-aligner`), and that a menu of the site's needs to be on top
(`aligner-overlay`). `pickFolder` (the OS picker) is the only thing that takes
a path from the user; the main process holds the folders, and the renderer never sends a path at all. Leaving the page hides the view and a run carries on; only Cancel and
closing the app stop it.

Being local is not licence to look local. It is built from the site's own pieces
and nothing else: a serif page title, the Settings page's grouped rows
(`client/src/components/desktop-app.tsx`) with its switch and its Advanced fold,
and the dictionary row's progress bar. It has no app bar, because the site's sidebar is
beside it. The one thing it does not take from the site
is the three status inks — see the colour section above, which
is where that exception is recorded. It wears whichever scheme the site is showing,
over `tokens.css`, and loads Inter and Literata
from the extension's own `fonts/ui.css`, out of the copy electron-builder
already ships as an extraResource — so no font is duplicated into `desktop/`.
That last one needs `font-src 'self'` in `aligner.html`'s CSP; without it the
faces are blocked silently and the view falls back to Georgia and Segoe UI.

**The aligner's Python dependencies are `desktop/python/requirements.txt`, and
that file has nothing to do with `pyproject.toml`.** It is installed into a venv
under `<userData>\align-tools\`, in the background after sign-in (`warm-aligner`,
a bare message; `warm` in `aligner.js`) or when the window opens, whichever is
first; both share the one install in `python-env.js` — the server's lists in
`pyproject.toml` / `python-server/requirements.txt` never see it, and it never
reaches the Railway deploy. Two lines there are load-bearing: **no torch**
(faster-whisper runs on CTranslate2, and leaving torch out is what makes the
first run ~400 MB instead of ~2.5 GB), and **`huggingface-hub<2` with
`requests`** (faster-whisper 1.2.0 imports `requests` and declares no dependency
on it; hub 2.0 dropped it, so without both the install succeeds and the first
transcription fails). `desktop/python/` is an `extraResources` entry rather than
part of `files`, because the script is read by an external `python.exe` and an
asar is one opaque file to every other process.

**The CUDA libraries are not in that file.** They are 1.3 GB, so they live in
`requirements-gpu.txt` and are installed only by a run with **Use graphics card**
on (Advanced, off by default). Never merge the two lists.

## Anki note types are versioned — never edit a released one in place

Full runbook: `docs/anki-note-types.md`. The rule that matters:

There is **one note type per supported language** (`Kazura Mandarin v1.2` and
its siblings), all structurally identical — same single template, same eleven
fields — differing only in font stack and `lang` attribute. Two implementations
build them and must agree exactly: `pre_learn_export.py` (`.apkg` exports, which
`mined_export.py` also uses) and `extension/mine-anki.js` (AnkiConnect).

Keep it at two. The website's own AnkiConnect route — Pre-Learn's "Send to
Anki" — is served by `pre_learn_export.note_type_spec()`, which hands the
browser the note type in AnkiConnect's `createModel` shape;
`client/src/lib/anki-connect.ts` passes it through as opaque data and holds no
templates of its own. A third copy in `client/src` would be one more thing a
version bump could leave behind, and `tools/anki_note_types.py` cannot see it.

Anki keys a note type by its **model ID**, not its name, so re-importing under
an existing ID rewrites the note type the user's existing cards are attached to —
dropped fields, replaced templates, no undo. The version is therefore baked into
the ID as well as the name. Whenever fields, templates or CSS change:

1. bump `MODEL_VERSION` in `python-server/pre_learn_export.py` by 0.1, and
   `ANKI_MODEL_VERSION` in `extension/mine-anki.js` to match, in the same commit
2. run `python tools/anki_note_types.py` — it fails loudly if the two sides have
   drifted, and regenerates the catalog table in `docs/anki-note-types.md`

Adding a language is not a version bump: give it the next free `slot` in
`_VARIANTS` / `ANKI_VARIANTS`. Never renumber an existing slot or reuse a
retired model ID.

## Dictionaries

How bundles are built, hosted and catalogued is `kazura-server`'s. This is the
client half.

**`user_dictionaries.priority` is a dense 1-based rank per (user, language) and
it is what the word pop-up reads.** The pop-up's header is the name of the
dictionary the entry came from — `dictionaries.title`, the catalog's own text,
so correcting a name is an `UPDATE` and not a rebuild and re-upload of a 75 MB
bundle — and its dropdown offers the others. The bundle's `meta.title` is now
only the fallback the worker still answers with.

That title is read **once, when the dictionary is picked up**, off the listings
the extension's warm and both settings panes already fetch, and mirrored under
`kazura_dictionary_names` — `chrome.storage.local` in the extension,
`localStorage` on the website, same split and same reason as the priority order:
a word click must not cost a round-trip. Do not fetch a name on the click path.
The same mirror holds the user's own **rename**, and it stays client-side
deliberately: it is a label on someone's own copy, `dictionaries` is a shared
catalog row, and there is no column for it. Clearing the field restores the
catalog's title. It is typed in **the Dictionaries settings lists** — click a
row's name in the extension popup's list or in the website's Settings page —
and nowhere else: the word pop-up's header only *displays* the name, styled as
the section heading it is, because typing over a heading mid-read was a gesture
nobody went looking for. Do not put an edit control back on that header. When
the extension is the store answering the website's lookups its names come back
with the results and the website's mirror stands aside, so one account never
sees two names for one dictionary. Both settings lists keep the catalog's title
on the tooltip. It
opens on the lowest-numbered dictionary that has *that word*: the workers drop a
dictionary with no entry for the lemma from `results` entirely, so `results[0]`
is already the answer and neither client re-ranks. The user sets that order by
dragging the rows in either settings pane (`dictionary-settings.tsx`, the
extension popup's Dictionaries list); a new install lands at MAX + 1, which is
why seeding in rank order is enough to make a fresh account's order right.

**The dropdown that switches dictionary is one component, and the Dictionary
page browses with it too.** `client/src/components/browse-picker.tsx` is the
pop-up's switcher (`dictionary-senses.tsx`) and both of the entries card's
controls (`word-entries.tsx`): which dictionary, and ‹ 1/5 › over that
dictionary's entries, whose count is itself a dropdown listing them by headword
and first gloss. That card shows one entry at a time rather than stacking every
entry of every dictionary — a sense is part of what an entry means, the entry
dropdown is where the alternatives are. Do not grow a second dropdown beside
this one; extend the shared file, and keep its portal to `<body>`, its
`data-dictionary-picker` attribute and its `mousedown` dismissal (all three are
load-bearing — reasons in the traps section of `docs/project-overview.md`).

The order lives on the server and is **mirrored client-side** under
`kazura_dictionary_order`, because a word click must not pay a round-trip —
`chrome.storage.local` for the extension (`dictionaryPriorityOrder` in
`background.js`, applied in `lookupDictionary` so both the extension's own
surfaces and kazura.io borrowing the store get the same answer) and
`localStorage` on the website (`getDictionaryPriorityOrder`). Both are keyed by
language, since priority is per-language while OPFS holds every language's
bundles at once. A missing mirror degrades to OPFS order — arbitrary but
complete — never to "no results". Changing the order drops the website's lemma
memo, exactly as installing or removing one does, and so does changing language.

**A lookup never crosses languages, and it takes two mechanisms to promise
that.** A lemma is a bare string, so a Chinese bundle answers 生 for a Japanese
reader as confidently as a Japanese one — every shared-script pair does. So each
mirror answers with the **studied language's list alone** (do not append the
other languages "so the ordering degrades gracefully": that does not degrade the
ordering, it changes the answer, and it is how CC-CEDICT came to hit on Japanese
words in the reader), and every lookup also carries the language, which the
worker checks against each bundle's own `meta.word_language`. Keep both: the
mirror scopes what is asked for, while the worker's deliberate "fall back to
everything installed when the requested list comes out empty" is the other route
a foreign bundle takes, and only the bundle's own declaration can close it. A
bundle that declares no language is let through, and an unknown studied language
filters nothing — neither may degrade to "no results". This also makes
`meta.word_language` load-bearing at lookup time: a bundle built under the wrong
spelling now answers nobody.

**A non-null `recommended_rank` installs itself; null is install-by-id only.**
The rank's value orders the "Add recommended dictionaries" list and the priority
the seeded rows land in — it does not decide whether a dictionary ships. Ranking
a dictionary at all is therefore the decision to spend every user of that
language's bandwidth on it; anything niche keeps a null rank.
`warmRecommendedDictionaries` runs behind `warmAnalyzerAssets` in
`warmLanguageAssets` — deliberately sequential and second, because without the
analyzer a CJK subtitle cannot be cut into words at all, while a dictionary only
enriches a pop-up that already works from the contextual gloss. Two halves, and
only one repeats: anything on the account but missing locally is downloaded on
every warm (that is the sync, and it is safe to repeat), while *attaching* the
top-ranked dictionaries to the account happens once per (user, language) behind
`kazura_dictionary_seeded` in `chrome.storage.local`. That flag is
load-bearing — an uninstall is a hard row delete, so "removed it" and "never had
it" look identical from the catalog, and without it every browser start would
undo a user's removal. All installs, background and popup alike, go through
`installDictionaryOnce`, which shares one in-flight promise per id: two
concurrent installs would both unlink and re-import the same OPFS file, and the
SAH pool holds exclusive handles on it.

That warm swallows every failure by design, so the popup's main pane carries an
**"Install recommended dictionaries?"** banner (`#dict-recommend`) for the case
where it did not finish: it is painted from the catalog listing the Dictionaries
list already fetches, so it costs no extra request. Its "Not now" is remembered
per (user, language) in `kazura_dictionary_recommend_dismissed` — the same
reasoning as `kazura_dictionary_seeded`, since a hard row delete makes
"removed it" and "never had it" identical from the catalog and an unremembered
banner would nag at every launch. Installing clears the flag. Do not add a
status line for the download itself: the row already grows a progress bar under
it.

**An installing row shows a progress bar and no button, on both lists.** A row
not on this device offers **Add**; pressing it drops the button entirely for the
length of the download, leaving the bar as the whole report; **Remove** appears
only once the bundle is in. That is one behaviour in two files —
`buildDictRow` in `extension/popup.js` and the row in
`client/src/components/dictionary-settings.tsx` — so change them together. Do
not put a disabled "Working…" (or otherwise greyed) button back: for a 75 MB
bundle it sits there for a minute looking pressable while saying in words what
the bar is already saying in pixels.

**The website installs missing recommended dictionaries itself.** Shortly after
load with a signed-in user, `layout/header.tsx` runs
`installRecommendedDictionaries` (`client/src/lib/dictionary-store.ts`), unless
the extension is the store (it does this itself) or `dictionaryPresence()`
answers null, "could not tell". Five rules:

- It uses the account's own `lastLanguage`, never the header's
  `selectedLanguage`, whose Japanese default would download the wrong language
  for a new user who is still in onboarding.
- Two halves, as in the extension's warm: a dictionary on the account but not in
  this browser is downloaded on every load; the recommended ones are *added to
  the account* once per (user, language), behind `kazura_dictionary_seeded` in
  `localStorage`, so a removed one stays removed.
- The exception to that flag, by decision: a browser left with no dictionary at
  all gets the recommended ones again on the next load.
- Every install goes through `installDictionary`, which shares one in-flight
  promise per id, and Settings draws a download it did not start as installing.
- One tab at a time, by a Web Lock; another tab answers `busy` and stays quiet.

Only when that fails, or the language has nothing recommended, and the browser
has no dictionary for any language, does it raise the
"No dictionaries installed" pop-up, with **Install recommended** (left out when
there are none) and **Upload your own**, which opens Settings. Two flags keep it
from nagging, `kazura_dictionary_nudge_shown` (sessionStorage, one per tab) and
`kazura_dictionary_nudge_dismissed` (localStorage, set by going to Settings);
neither stops the install. It is a toast with `dim`, which is for a toast that
asks something: do not dim the page for a report.

`BUNDLE_SCHEMA_VERSION` is declared in `Dictionary_Conversion/build_dictionary.py`,
`python-server/dictionary_json.py`, `extension/dictionary-worker.js` and
`client/src/lib/dictionary-worker.ts`. All four move together, and bumping it
means every client re-downloads — and strands every user upload, which is stored
as a bundle, until its owner uploads it again.
