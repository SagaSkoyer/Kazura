# The Desktop Companion

`desktop/` is a Windows app that grabs a region of the screen, runs OCR over it
and drops the text into the Quick Reader — or, from its **Word Lookup** button,
into the site's `/word-lookup` page (titled Dictionary, and the sidebar's
Dictionary row on the website), which lists every match the user's
installed dictionaries have for it. It exists for the one place the
extension cannot reach: text that is **pixels rather than a document** — a game,
a visual novel, a launcher, anything with no caption track and no DOM.

    hotkey  ->  drag a box  ->  Google Lens  ->  Quick Reader   (Parse Text)
                                             ->  Word Lookup    (Word Lookup)

Two more sidebar rows are the other half of the app. **Watch Video** sits under
**Watch** (the Android app has it too) and **Bulk Align Subtitles** under **Tools**
(desktop only):

* **Watch Video** hosts the extension's **local video player** — the same
  `extension/player.html`, unchanged, also on the tray's *Open video player*.
  See [The video player](#the-video-player).
* **Bulk Align Subtitles** assigns a folder of subtitle files to a folder of videos
  by listening to them, retimes each one against its video's audio and muxes
  the result back in. See [Bulk Align Subtitles](#bulk-align-subtitles).

Downloads: the rolling `desktop-latest-prerelease` release, built by
`.github/workflows/desktop-app.yml` **only when asked** (Actions → **Desktop
companion** → *Run workflow*). Pull requests, and pushes to `beta` or `main`, that
touch `desktop/`, `extension/` (the installer carries the extension folder for the
player) or `client/` (it carries the site's UI) run the tests alone. That release is for testing; how a build
reaches users, and the update pop-up, are in `docs/app-releases.md`.

---

## The one thing to understand first

**The reader is not reimplemented.** The floating window is a `WebContentsView`
that loads kazura.io's own `/quick-reader`, edge to edge, with a few small
views of our own laid over it (see [The window](#the-window-a-bar-and-the-page-below-it)). It is the same page a browser gets: the same word pop-up, the
same dictionary lookups, the same `user_words` store, the same settings, the
same everything. **Its files are built into the app** (`src/main/site-bundle.js`),
answered at the site's own address, so the window draws from the disk and only
`/api` and the asset bucket use the network. A change to the site reaches the
companion with its next release: see `docs/app-releases.md`.

That is the whole architectural decision, and it is why Electron was chosen
over a native toolkit. A Qt or WinUI companion would have needed a second copy
of the reader, the word pop-up, the dictionary lookup and the word-state store —
which is precisely the drift `CLAUDE.md` warns about for the three surfaces that
already exist. There is no fourth reading surface here. There is a window
around the first one.

The site's own responsive layout does the compact rendering for free: the
sidebar collapses to a 64px icon rail below the `md` breakpoint
(`client/src/components/layout/header.tsx`), so at floating-window widths the
page arrives as a rail plus content, with Settings, the language picker and
every route still reachable. **Do not add a "desktop mode" stylesheet to the
site.** It would be a second layout to keep in step with the first, to arrive at
what the responsive layout already does.

One thing the responsive layout cannot do for free is a `position: fixed`
element, which is centred on the window rather than on the column the rail
leaves: the Quick Reader's bottom dock sat half a rail to the left of the text
it controls, which is invisible on a maximised browser window and plain here,
where 64px is a sixth of the width. The fix is in the site, not here —
`--body-inset` on `.reader-dock-layer`, described in the reader-dock part of
`docs/project-overview.md` — and it is the shape any future fixed overlay on
these pages should take rather than a desktop-only rule.

---

## The window: a bar, and the page below it

The app's one view of its own is the **title bar** (`renderer/controls.*`): the
pin, minimise, maximise, close, and the notice a capture reports into. It is the window's
controls, so it is the app's — they have to work whatever the site is showing,
or failing to show. The site fills everything below it.

**Everything else the companion adds, the site draws.** Inside the companion
(`isDesktopCompanion()`, the user-agent suffix) the site's sidebar grows a
**Watch** section above Read, holding **Watch Video**, plus **Bulk Align Subtitles**
at the end of Tools and **Parse Text / Word Lookup** at its foot, below the divider
and above the language picker and Settings, and the Settings page grows a
**Desktop app** group beside the site's own settings
(`client/src/components/desktop-app.tsx`). The Watch section, heading
included, is drawn only in the two apps and Bulk Align Subtitles only in the
companion: Watch Video opens a window of the app's own, Bulk Align Subtitles is a
route whose main pane the app fills with a view of its own, and on the website
there is nothing listening to either. One sidebar with a desktop
variant rather than two copies: the nav, the language picker and Resume are
shared, and two copies would drift.

Each press is a page message (`PAGE_MESSAGES` in `src/shared/messages.js`, the
same protocol as captured text): `open-player`, `open-aligner` with a
`left` and a `language`, `close-aligner`, `aligner-overlay` with `on`, `capture` with
a `mode`, `desktop-state-request`, `desktop-settings-write` with a `patch`. The host
answers with `desktop-state` — the settings the page shows, and the OCR engines
available — on request and on every change, and with `desktop-status` so the
sidebar's buttons wait out a capture.

**The page is treated as remote content, so the bridge stays narrow.** Its files
ship with the app now, but it still renders whatever the server and the user's
own documents send it, and `siteUrl` can still point the window at a live site.
The site preload
forwards a message's type and rebuilds the payloads that type may carry, as
plain values (`pageMessageFor`). `ipc.js` re-checks them: a capture mode that is
not `lookup` is a read, and a settings patch passes `PAGE_WRITABLE` field by
field — a hotkey must be a valid accelerator, an engine must exist.

**Every field a type carries has to be named in `pageMessageFor`.** It rebuilds
rather than forwards, so a field nobody listed reaches the main process as
`undefined`, and nothing anywhere reports that. It is worth stating because it
has already cost two surfaces: the OCR Reader's four controls and the local OCR
engine's `ocr-request` were both silently dead on the desktop and fine on
Android — whose bridge passes the object through — because `on`, `fraction`,
`action`, `url`, `body` and `language` were not on the list, and `on` missing
meant "open the pane" read as "close it". A new `PAGE_MESSAGES` entry needs a
branch there in the same change, and its types go into the
`--kazura-protocol` argument beside `comicTypes`. A refused value is dropped,
not saved, because a bad value in `settings.json` falls back to the *default*
rather than the old value. `siteUrl`, `debugDumpResponses`, `alwaysOnTop` and
the window's bounds are not writable from the page, and `siteUrl` is not even
sent to it. A capture the page starts only opens the region picker; nothing is
grabbed until the user drags.

**The bar wears the site's scheme.** It sits against the site's page, so the site
preload reads the colour-scheme class off `<html>` and reports `mono` or
`contrast` (`kazura:scheme`), and the bar takes its colours from
`renderer/site-schemes.css` rather than from `tokens.css`. The Bulk Align Subtitles
view sits beside the site's sidebar, so it loads that same file and follows the
same report. Every view links `ui-tokens.css` first — the synced copy of
`extension/ui-tokens.css`, the one UI spec (`docs/design-system.md`) — and
`tokens.css` and `site-schemes.css` only alias its tokens under the names the
views already use; neither carries a colour of its own.

**The page starts where the bar ends, and nothing of it is ever underneath.**
`BAR_HEIGHT` in `floating-window.js` is where every site and browse rectangle
begins (`layout`), and `--bar-height` in `controls.css` is the same number; the
smoke test holds the two together. The bar was once a transparent strip laid
over a page that ran the full height of the window. The top rows of every page
showed through it but could not be clicked, page content slid under the icons,
and each page that noticed had to pad itself clear. Do not go back to that, and
do not pad a page of the site for the bar: the page's viewport already excludes
it.

The bar's height is fixed. A notice too long for one line makes the VIEW taller
for as long as it is up (`shell:height`, `setControlsHeight`), over the page;
the page does not move.

**The bar is two colours**, the sidebar's over the sidebar and the page's over
the rest, so each column runs to the top of the window. The site preload measures
`.site-sidebar` and reports only its width (`kazura:sidebar-width`); it is 0, and
the bar one colour, when signed out, under a fullscreen comic and in the OCR
Reader, whose browsed site is what the bar sits on.

**A press anywhere on the bar that is not an icon moves the window.** The
renderer captures the pointer and the main process follows the cursor
(`startDrag` / `endDrag`) rather than relying on `-webkit-app-region: drag`,
which is unreliable inside a child view. Each step sets the whole bounds, with
the size the drag started at: `setPosition` re-rounds the size on a fractionally
scaled Windows display, so the window grows as it is dragged. The bounds are
saved once, when the drag ends.

**The maximise button is `maximize()`, not fullscreen**, so the taskbar stays
reachable; pressed again it restores. What is saved is always
`getNormalBounds()`, so a maximized window never overwrites the size it goes back
to, and the app reopens at that size. Dragging the bar of a maximized window
pulls it loose at its restored size, under the cursor.

**Fullscreen is the page's to ask for**, from the document reader's toolbar and
from Comics. It is the one permission the site is granted
(`setPermissionRequestHandler`); Electron makes the window fullscreen, and the
bar is hidden and its height given to the page until the page leaves
(`siteFullscreen`, `barHeight` in `floating-window.js`).

**A site older than this has no buttons.** Its sidebar has no capture buttons
and no Watch Video, and its Settings is a dialog with no Desktop app group. The
hotkeys and the tray still capture and open the player, and the window still
moves and closes by its bar. A packaged build carries its
own copy of the site and cannot meet this; a `siteUrl` override still can.

---

## The pipeline

`src/main/main.js` is the only place it is spelled out end to end.

| Stage | File | Notes |
|---|---|---|
| Hotkey / button | `main.js`; the buttons are the site's (`components/desktop-app.tsx`) | `globalShortcut`, re-bound on every settings write |
| Freeze the screen | `main/capture.js` | `desktopCapturer`, one image per display, **before** the overlay opens |
| Drag the box | `main/overlay.js`, `renderer/overlay.*` | One overlay window per display, drawn on the frozen frame |
| Crop | `main/capture.js` | Out of the **original** image, at full resolution |
| Recognise | `main/ocr/` | Google Lens, with a fallback engine behind it |
| Deliver | `main/floating-window.js` | `postMessage` bridge into the page — `/quick-reader` or `/word-lookup` |

### Two buttons, one pipeline

The sidebar's **Parse Text (OCR)** and **Word Lookup (OCR)** run the same capture and OCR; they
differ only in where the text lands. `runCapture(mode)` in `main.js` carries a
`target`, `floatingWindow.deliverText` loads that route if the window is not
already on it, and the message type tells the two pages apart (`text` for the
Quick Reader, `lookup` for Word Lookup), so a Quick Reader that happens to be
listening never parses a lookup. Each has its own global hotkey
(`captureHotkey`, `lookupHotkey`), shown on the button's native `title`
tooltip. The two buttons are drawn as ordinary sidebar rows (the header's own
`navItem` class, passed in) so they look like Stats, Vocabulary and Pre-Learn;
on the 64px rail they are icons alone, which is also why Word Lookup's is a magnifier rather than a
second camera.
They are folded behind a chevron set into the divider at the sidebar's foot and
open below that line, which rises to make room, collapsed by default; the choice is kept per device (`kazura_desktop_capture_open` in
`localStorage`). The hotkeys work whether or not the rows are showing.
Word Lookup also always leaves the recognised text on the clipboard (`copy` in
`MODES`); Parse Text does so only when **Also copy to the clipboard** is on.

The Word Lookup page (`client/src/pages/word-lookup.tsx`, headed "Dictionary"
since it became the website's dictionary search too) is the site's, for
the same reason the reader is: it is the reader's own dictionary path
(`memoLookupLemma`, same priority order, never across languages). Bundles are
keyed by lemma, so the text is taken back to dictionary forms first with
Pre-Learn's cheap split — `POST /api/word-lookup/analyze` cuts it and
lemmatizes Japanese, Korean and Mandarin with the server's analyzers, and the
whitespace languages are lemmatized in the browser from the lemma table. No
Gemini call and no `sentences` row: a lookup is a question about a word, not a
parse of a line. Each word is tried under its lemma, then its surface, then the
surface lowercased; a short multi-word capture is also tried whole, since a
compound an analyzer splits is often a headword of its own.

### Why the screen is frozen first

The grab happens before the overlay opens, and the overlay draws that frozen
frame rather than letting the live desktop show through. Greenshot and ShareX
both work this way:

* the thing being read is usually moving — a subtitle, a cutscene — and what
  the user wants is the frame they pressed the key on, not the frame that is up
  when they finish dragging;
* the overlay cannot end up in its own screenshot;
* the selection is instant, because the pixels are already in hand.

The overlay is shown a **JPEG** of that frame purely so the freeze can be drawn
cheaply. The crop that goes to OCR comes out of the original `NativeImage`.
Encoding a 4K PNG data URL on every hotkey press is a visible pause, and the
preview's quality has no bearing on what is recognised.

### Two coordinate spaces, crossed exactly once

The overlay speaks **CSS pixels relative to its own viewport**.
`desktopCapturer` hands back **physical pixels**. `scaleRect` in
`src/shared/geometry.js` is the single crossing point and it is called once, in
`capture.js`. Scaling twice is the classic screenshot bug and it is silent — it
reads the wrong pixels rather than failing.

**Both ends of that ratio are measured, and that is the whole point.** The
numerator is the captured image's real size (`image.getSize()`, not
`display.size × scaleFactor`). The denominator is the overlay window's real CSS
size (`document.documentElement.clientWidth/Height`), reported back alongside
the rect, because only the renderer can see it.

> **This was a bug, and it is worth knowing what it looked like.** The overlay
> used to take the display's size from the main process and treat that as its
> coordinate space. `display.size` is physical pixels divided by a fractional
> scale factor and rounded, so it can differ from the window's actual viewport
> — by one pixel per axis even at scale factor 1 under Xvfb (1599×899 against a
> 1600×900 display), and by more on a scaled Windows monitor. Everything keyed
> off it drifted: the undimmed region sat slightly away from the crosshair, and
> the crop read a slightly different rectangle than the one drawn. The
> integration test asserts the viewport is *close to* the display size and
> explicitly not equal to it.

For the same reason the undimmed region's `clip-path` uses
`calc(100% - …)` for its right and bottom insets rather than arithmetic on a
width the renderer happens to hold: `100%` resolves against the clipped
element's own box, so it cannot drift from the marquee whatever the viewport
turns out to be.

### One overlay window per display

Not one window over the whole virtual desktop. A single window spanning two
monitors renders at one scale factor, so on a mixed-DPI setup the frozen frame
lands at the wrong size on the second monitor and every selection there is off
by that ratio. The cost is that a selection cannot span two displays, which for
reading a line of dialogue is not a real limitation.

Several windows also means focus moves between them, so **a picker window losing
focus must never cancel the capture**. It used to, and with two monitors the
second window took focus from the first and the picker closed the instant it
opened: a flash, and no error. Only the window on the pointer's display is
activated, and Escape is a global shortcut while the picker is open so that it
cancels whoever has the keyboard.

---

## OCR

### Google Lens is an undocumented endpoint, and that shapes everything

Lens publishes no OCR API. What Chrome's own Lens overlay has is
`lensfrontend-pa.googleapis.com/v1/crupload` — **binary protobuf in, binary
protobuf out**, authorised by the API key Chromium ships in its source. That is
the route `src/main/ocr/lens.js` takes, and the route owocr takes, and so
GameSentenceMiner.

> **An earlier version of this engine used a different route and it is gone.**
> It posted the image to `lens.google.com/v3/upload` and scraped the
> `AF_initDataCallback` payload out of the returned HTML — the older community
> approach. Google now answers that endpoint with a flat **403** for every
> request, whatever the headers, so the HTML path and the search-based parser
> that guarded it were deleted rather than left as a fallback that cannot work.
> Do not reintroduce them.

The protobuf field numbers come from Chromium's own
`components/lens/proto/` definitions and are named in one table (`F`) at the
top of `lens.js` rather than inlined, because a bare `3` at a call site is
unreviewable and those numbers are the single thing most likely to need
updating. They move only when Chromium's do, which is a far stabler contract
than the HTML ever was — but it is still not a promise, which is why
`windows-ocr.js` stands behind it and why `debugDumpResponses` writes the raw
request and response bytes to `<userData>\debug\`.

`src/main/ocr/protobuf.js` is ~150 lines of wire format rather than a
dependency — four wire types and a varint is the whole of what is needed, and
this app ships to users. The decoder deliberately keeps unknown fields and
descends by field number without a schema, so a field Google adds cannot
disturb the ones already being read.

**Word separators come from Lens, not from a guess.** Each recognised word
carries its own `text_separator`, so spacing *within* a line is Google's answer:
Japanese comes back unspaced and English spaced with no language setting
anywhere. `text.js` still decides how one line joins to the **next**, which
Lens says nothing about.

The language hint in Settings is exactly that — a hint. Lens detects the script
itself, which is what lets the companion be pointed at any language without
being told which.

**Verified against the live endpoint.** Latin and Japanese images were both
sent to Lens and came back correctly recognised, with the right detected
language and the right spacing (`これは日本語のテストです。` unspaced,
`The quick brown fox` spaced). If a capture ever reports "found no text" on an
image that plainly has text, set `debugDumpResponses` to `true` in `settings.json` and read the dumped
response; the field-number table is where a shape change would show up.

**A grab is capped at 3 megapixels** before it is sent (`MAX_OCR_PIXELS` in
`capture.js`, scaled by area so the result lands just under the cap whatever
the aspect ratio). Lens stops being reliable well before a full-screen 4K grab
of 8.3 MP, and owocr caps at the same figure. A selection around a line of
dialogue is nowhere near it; selecting a whole screen is, and that is exactly
the case that would otherwise fail with nothing useful to say.

### The crop never touches kazura.io

It goes straight from the user's machine to the OCR engine. A screen grab can
contain anything that was on screen — a password manager, a private message,
someone's bank — and routing that through our infrastructure would be both a
bandwidth bill and a promise we should not be making. Do not "centralise" this
behind a Flask route.

The same promise covers a comic page: the Comics page's Lens requests go out
through the companion too (see "Comics: the page parses, the app relays"
below), not through kazura.io.

### The fallback does not fire on an empty selection

`ocr/index.js` retries with the second engine on a network failure, an HTTP
error or a response nobody could parse. It does **not** retry on `no-text`:
both engines would be looking at the same empty crop, so the second run only
adds a delay before the same answer.

### The grab paints without a model call

The Quick Reader it delivers into now cuts a passage in the browser rather than
sending every sentence to Gemini, so a screen grab paints as fast as it is
split — which matters more here than anywhere else, since a visual novel's text
arrives a box at a time and the old pipeline put a metered call per sentence
between the grab and reading it. Nothing in `desktop/` changed for that: the
window loads the site's own `/quick-reader`.

Two consequences worth knowing while debugging a grab:

* **Japanese and Korean grabs depend on a download.** Those two languages are
  cut by kuromoji/Kiwi in the page, and until the model is stored the passage
  shows as plain, unclickable text with a progress line saying so. The site
  warms it at load for the studied language, so this is normally invisible —
  but a first run on a fresh profile, or a profile whose storage was cleared,
  has 17 MB or 41.6 MB to fetch before the first grab is clickable.
* **Meanings arrive per sentence, not per grab.** The focused sentence and the
  one after it are glossed automatically; the rest stay cut-but-unglossed until
  focused.
* **The word pop-up's Pickaxe appears with the gloss, not with the word.**
  Mining a word saves it against its sentence's `sentences` row, and a locally
  cut sentence has no row until it is glossed — `WordSegment` already draws an
  empty slot rather than an inert button in that case (`sentenceId ? … : …`).
  Clicking a word selects its sentence, which is what triggers the gloss, so in
  practice the control fills in a moment later. A word in a sentence the reader
  never focused cannot be mined until they do.

### Joining lines is a per-boundary decision

OCR answers with lines; the Quick Reader wants prose, and splits its own
sentences server-side. `ocr/text.js` puts the break back the way the writing
system would, **per boundary and by script**, because the companion does not
know what it is looking at and a grab can be mixed:

* Japanese and Chinese do not space their words, so a wrapped line is nothing
  at all — the break is dropped.
* **Korean is deliberately in the other group.** Hangul is CJK by Unicode block
  and space-separated by orthography; joining eojeol without a space glues two
  words into one token no analyzer can cut apart again.
* A Japanese line followed by an English one is still two words meeting, and
  keeps its space.

---

## The bridge into the page

The page is **remote content**. Its preload exposes nothing — no
`contextBridge`, no `ipcRenderer`, no API of any kind — because an XSS on
kazura.io would otherwise be an XSS on the user's machine. The crossing is
`window.postMessage`, which is delivered to the preload's isolated world and
the page's own world alike. Exactly the arrangement a Chrome content script
uses.

**The protocol is declared in two places and they are one protocol:**

| Side | File |
|---|---|
| Host | `desktop/src/shared/messages.js` |
| Page | `client/src/lib/desktop-companion.ts` |

Change them in the same commit. The failure mode when they drift is silent —
captured text simply stops arriving, with no error on either side. The
constants are spelled out on both sides rather than inferred, and the host's
copy reaches its sandboxed preload through `additionalArguments` rather than a
third copy.

### Two delivery paths

The companion used to load the live site, which ships on its own schedule, so it
**would** meet builds of kazura.io older than itself — including every build
made before the bridge existed. A packaged build now carries a matching site;
this stands for a `siteUrl` override and a checkout with no `dist/app`. On such a page
nothing answers the handshake, and posting into it loses the grab silently.
`preload/site.js` therefore has two ways in:

| | |
|---|---|
| **protocol** | The page announced `quick-reader-ready` (or `word-lookup-ready`), so it has the listener. `postMessage`, and the page decides what to do with the text. |
| **compat** | Nothing answered within the grace period, so the page predates the bridge. Fill the Quick Reader's own textarea (React's own value setter plus a bubbling `input` event) and press its own Parse button once it enables. |

The compat path drives our own site's UI from our own app. It is a fallback,
not the design: it knows about a textarea and a button, so it is what breaks
when the reader is redesigned. It prefers the `data-quick-reader-input` and
`data-quick-reader-parse` hooks the page now carries, falls back to matching on
shape for builds that have neither, never runs when the protocol answered, and
reports a failure back to the window's notice rather than into a console
nobody opens. A
**lookup** never takes the compat path: a site too old to speak the protocol is
too old to have `/word-lookup`, so the preload reports that instead of parsing
the lookup as a reading.

The host side guarantees only that a **document exists** to hand the text to: a
grab can land while the window is showing the library or mid page load, so text
is held until `did-finish-load` rather than posted into a document that is
still being replaced. `quick-reader-ready` remains the fast path and flushes
immediately — but the host no longer *waits* on it, because waiting on it is
what made an un-bridged page swallow every capture.

On the page side, subscribing *is* the announcement, so the listener is
attached before the announcement goes out
(`subscribeToDesktopText`, and `subscribeToDesktopLookup` on the Word Lookup
page).

### Comics: the page parses, the app relays

The site's comic reader (`client/src/pages/comic-reader.tsx`, opened from the
Library's Comics section, only inside the companion and the Android app) reads comic pages with Google Lens
the way Fushi does: per-character boxes laid over the page, a tap looks up the
word under it. A browser cannot reach Lens's endpoint, so the page asks the
app — and the app does as little as it can:

| | |
|---|---|
| `lens-request` (page → host) | `id` and `body`, a serialized Lens request the page built (base64). The preload lets through only an id matching `[A-Za-z0-9-]{1,64}` and a base64 body under 14 MB. |
| `lens-result` (host → page) | the same `id`, then `ok` and `body` (Lens's response, base64) or `error`, a fixed code. |

`ocr/lens-relay.js` posts the body to the one Lens endpoint with Chromium's key
and hands the bytes back. It does not parse them: the parse is the site's
(`client/src/lib/comic-lens.ts`), so the Android app — whose `LensRelay.kt` is
this file's twin, same caps and same error codes — cannot disagree with the
desktop about what a page says. The relay refuses a body that does not open
like a Lens request (`0x0a`, field 1), anything over 10 MB, and a fourth
request while three are out. That is the whole surface the page gets: a POST
to one Google URL, which it could already cause through a capture.

This is not the capture pipeline's `lens.js` and does not share its request
builder: that one reads text only, and the comic parse needs every word's
geometry. They are two readers of the same Chromium protos; if Google moves a
field, both move. Covered by `test/lens-relay.test.js` and the integration
test's "a Lens request from the page is relayed and answered".

### Comics: files read where they are

The Comics library keeps references to the user's own files, never copies, and
the page cannot hold onto a file itself — so the companion holds them
(`src/main/comic-files.js`, the twin of Android's `ComicFiles.kt`):

| | |
|---|---|
| `comic-pick` | `mode` `files` or `folder`. Opens the OS dialog; answers with `files: [{token, name, size}]`, empty when cancelled. A folder is listed a few levels down, names as `Folder/sub/page.png`. |
| `comic-read` | `token`, `start`, `end` (at most 8 MB). Answers with `body`, base64. |
| `comic-stat` | `token`. Answers with `exists` and `size`, which is how a moved file is noticed. |
| `comic-forget` | `token`. Not answered. |

All four are answered by `comic-result` with the request's id. **No path ever
crosses**: the preload lets through only an id, a mode, a 32-hex token and a
byte range, and the only way a path enters the module is the dialog the user
drives — the same rule as the aligner's `pickFolder`. Tokens persist in
`<userData>/comics/comic-files.json`, one per path. Covered by
`test/comic-files.test.js` and the integration test's "a comic file is picked
by token and read where it lies", which stubs the dialog.

### How the page knows it is in the companion

A **user-agent suffix** — `KazuraDesktop/<version>` — not a query parameter.
This is a single-page app: a `?desktop=1` survives exactly until the first
in-app navigation, while the UA suffix is true of every request the window will
ever make. `?desktop=1` is still honoured, for exercising the path in an
ordinary browser.

---

## The video player

The sidebar's **Watch Video** opens the extension's local player — for a film on disk,
with subtitles, rather than text on screen. **It is `extension/player.html`
itself, not a copy.** The extension folder ships beside the app (an
`extraResources` entry in `package.json`; the sibling folder in development) and
is served over a private `kazura-ext://extension/` scheme. Every change to
the player reaches the desktop app with no change under `desktop/`.

What the companion adds is the browser underneath it, in two files:

| File | Stands in for |
|---|---|
| `src/main/extension-host.js` | the extension's windows: `background.js` in a hidden page (it uses no service-worker globals), `offscreen.html` in a second hidden page when `chrome.offscreen.createDocument` asks, the player and `mined.html` as tabs, `popup.html` as a small window for `chrome.action.openPopup`; plus message routing and the tab/window calls |
| `src/main/preload/extension.js` | `window.chrome` in each of those pages |
| `src/main/extension-storage.js` | `chrome.storage.local`, one file per key under `<userData>\extension-storage\` |

The player, its dictionaries, the Japanese and Korean analyzers (Kiwi in its
sandbox iframe, as in Chrome), the lemma tables, sign-in and mining all run on
the extension's own code paths. `test-electron/smoke.js` drives a message
through the real `background.js`, a storage write, and a dictionary listing that
has to stand up the offscreen document and OPFS.

### The align button

Left of the robot in the player's bar, on the desktop only: **Align selected
primary subtitle track with video's audio track**. It runs the
[Bulk Align Subtitles](#bulk-align-subtitles) engines on the one track being watched, adds
`Aligned (method 1)` to `(method 3)` to the pickers and switches the primary to
method 1 (or the first method that worked). There is no pairing step, so no
speech model and no transcription. The icon is the state: the offer, a loading
circle until the first track is ready, then a checkmark. Pressing the checkmark
asks *Re-generate aligned subtitle tracks?* and replaces all three.

**The first track does not wait for the others.** The script sends each one as
it finishes. Until then methods 2 and 3 are in both pickers, disabled, as
`Aligned (method 2) - generating...` with a loading circle, and when they arrive
they only become selectable: they never move the primary slot.

    player.js  --File + SRT text-->  window.KazuraDesktop (preload/extension.js)
               -->  desktop.alignSubtitles (extension-host.js)
               -->  alignSingle (aligner.js)  -->  align_subs.py single
               <--  each retimed track, as text, when it is done

* **`window.KazuraDesktop` is the feature test.** Chrome and the Android app have
  no such global, and the button is not drawn there. It is not a `chrome.*` name
  because both adapters answer for every one of those, real or not.
* **The page never sees a path.** It passes the `File`, and the preload asks
  `webUtils.getPathForFile`, which only knows files the user picked or dropped.
* **Nothing is saved.** The tracks are entries in `state.subTracks` and go when
  the video is closed. The extracted audio is in a temp folder deleted at the
  end of the run, and the video itself is only read.
* **Re-generating starts from the original track**, even with an aligned one
  selected (`sourceTrackId`), so one engine's answer is never fed to another.
* **The audio is the track being played** (`state.audioTypeIndex`). On a
  dual-audio file, pick the audio the subtitles were written for first.
* **The secondary track moves with the primary.** It is not aligned itself: each
  of its cues takes the shift of the nearest primary cue (`cueShifts`,
  `shiftCues` in `player.js`), so it is right only if both files started with the
  same timing error. The result is a copy, `<name> - shifted with primary`; the
  original stays in the picker. Switching the primary to another method shifts it
  again for that method, and switching back to the original track undoes it.
  Another aligned track, and Kazura's own translation (which has no timings), are
  left alone. A secondary picked after the alignment is not shifted.
* **The manual timing offset is reset to 0** when the new tracks land: it was
  correcting the old timings.
* It has its own process, apart from the batch run's, and leaving the video or
  closing the player kills it. The first press runs the one-time install if that
  has not finished, with its progress in the button's tooltip.

`test-electron/smoke.js` presses the real button with stub engines behind the
real `align_subs.py`.

### Changing audio track

On the desktop the player changes audio track **in place**, at once and at any
file size. `extension-host.js` turns on Chromium's `video.audioTracks`
(`enableBlinkFeatures: 'AudioVideoTracks'`, off by default) and
`tryNativeAudioSwitch` in `player.js` uses it. In Chrome and on Android the
feature is absent and every switch takes the fallback.

The fallback (`remuxToAudioTrack`) has ffmpeg rebuild the whole file with the
chosen track, in memory: slow, capped at about 1.2 GB, and reported by a pop-up
with its progress or its error. On the desktop it still serves:

* a track Chromium cannot decode (AC3, E-AC3, DTS, TrueHD, ALAC), re-encoded to AAC;
* most dual-audio **mp4** files, because Chromium lists only an mp4's default
  track. Going back to that one is instant;
* a switch after which playback does not move on.

Three things are not obvious, all measured on Electron 31:

* **Flipping `enabled` alone stalls playback**, picture included, until something
  seeks. So the switch ends in a seek to the current position.
* **Flipped while paused, the next play stalls even after a seek**, so the choice
  is kept in `state.nativeAudioPending` and applied by the `play` event.
* **The element's track ids do not match ffmpeg's.** Undecodable tracks are left
  out and the rest renumbered. `nativeAudioTrackMap` matches by what is playable
  and by language, and answers null (the fallback) rather than guess.

`npm run test:audio` plays real files and listens to which track comes out. Run
it on every Electron upgrade.

### Rules the adapter keeps

* **Chrome's semantics, not convenient ones.** Messages and storage values are
  JSON round-tripped, as Chrome does. A message goes to every *other* extension
  page and the first `sendResponse` wins; a listener returning `true` holds the
  channel; when everyone declines the sender gets Chrome's own "message port
  closed" wording on `chrome.runtime.lastError`. Messages to a page that has not
  finished loading wait for it, as Chrome waits for a service worker to wake.
* **Unknown is "not available", never missing.** Any `chrome.*` the adapter
  does not implement is a function that rejects with *not available in Kazura
  Desktop*, or an event that never fires. `background.js` registers content
  scripts and tab-capture hooks for the streaming sites at startup; those fail
  into the catch blocks they already have rather than killing the page before it
  registers its message listener. Members that are properties rather than calls
  (`runtime.lastError`, `runtime.id`, `windows.WINDOW_ID_NONE`) are declared up
  front — a fabricated function would read as truthy.
* **The far end sees the extension.** Every http(s) request from these pages
  goes out with `Origin: chrome-extension://ilfgiliccoipajbkejmmjifbcgkbdhhf`, so
  the Flask CORS list and a user's AnkiConnect `webCorsOriginList` (which
  `mine-anki.js` tells them to fill in with exactly that) accept it unchanged.
  `webSecurity` is off on these pages as the stand-in for `host_permissions`;
  they only ever load the extension's own files.
* **The page's own protocol is `kazura-ext:`, not `chrome-extension:`.**
  Code that asks "am I an extension page or a content script?" must compare
  `location.origin` with `chrome.runtime.getURL("")`, never test for the
  `chrome-extension:` protocol. A protocol test reads every desktop page as a
  content script: `analyzer-status.js` did, so the popup polled for analyzer
  progress instead of listening for it and repainted the stale "language files
  ready ✓" frame every second — the banner flashed on and off indefinitely.
* **The hidden pages exist only while a visible one does.** Closing the last
  player or popup destroys the background and offscreen windows, the way Chrome
  idles a service worker. The offscreen document can hold a 2 GB lemma table,
  and the companion's main job has no use for it. Startup warming
  (`chrome.runtime.onStartup`) therefore runs when the player opens, not when the
  app does.
* **Sign-in is the extension's.** The player authenticates with the extension's
  Bearer token, not the Quick Reader view's cookie, so it is signed in through
  its own popup, once; the token lives in extension storage across restarts.

**When the player or `background.js` starts using a `chrome.*` call the adapter
does not implement, it will fail quietly in the desktop app** — through the
caller's own error path, with *not available in Kazura Desktop* in the
console. Add it to `handlers` in `extension-host.js` (and the namespace in the
preload) in the same change.

**The Android app hosts the same pages on a second adapter, and it keeps the
same rules** — `Android/app/src/main/assets/kazura-host/host.js` and
`chrome.js`, with every extension page an iframe of one host page rather than
a window of its own. A `chrome.*` call added here goes there too, with *not
available in Kazura Android* as its missing-API wording. Two things differ
on purpose: the pages live on `https://kazura.io/__kazura_android__/`
rather than a private scheme (a WebView cannot rewrite a POST's `Origin`, so
same-origin is how the API and the asset bucket accept it), and storage is kept
apart from the site by a WebView profile instead of an Electron partition.
`Android/README.md` has the detail.

## The OCR Reader

A webtoon in the site's **Library** opens the OCR Reader: a **browse view** — a second
`WebContentsView` in the floating window, ABOVE the site view, showing whatever
site the reader navigated to — and shrinks the site view into a **reader pane**
at the bottom. `src/main/ocr-reader.js` drives it and
`src/main/preload/ocr-browse.js` is the browse view's preload. The reader pane
is kazura.io's own `/ocr-reader` route, which draws the chrome row and
renders the Quick Reader or the Dictionary under it — the same rule as
everything else here: the site draws it, the app does the work.

| Piece | Where | What it does |
|---|---|---|
| The region selector | `src/shared/ocr-select.js` | leaves every gesture to the site until the host arms it, then turns one press into a box, reported as fractions of its own viewport. **Shared with the Android app**, which copies this exact file into its assets |
| The preload | `src/main/preload/ocr-browse.js` | gives that script one channel out and two calls in (arming a selection; saying a divider drag is live), and runs it. Exposes nothing to the page; not sandboxed only so it can `require` the shared script |
| The views | `floating-window.js` (`openBrowse`, `closeBrowse`, `setSplit`, `splitFraction`, `readerHeight`, `browseHeight`) | two panes that do not overlap, both below the title bar |
| The crop | `src/main/ocr-reader.js` | `capturePage()` and `NativeImage.crop`, then the `ocr-reader-region` message. `capturePage` reads the composited frame, so a reader that paints into a `<canvas>` is grabbed like any other — measured against Bilibili Manga, which has no page images at all |
| The arithmetic | `src/shared/geometry.js` (`resolveFractionRect`, `splitPanes`, `splitFromPointer`) | pure, and pinned by `test/geometry.test.js` |
| App links | `src/shared/web-links.js` (`isViewLoadable`, `webPageFor`) | what to do with a navigation the pane cannot load: stay on the site. Pure, pinned by `test/web-links.test.js`, twinned with Android's `WebLinks.kt` |

Nine things worth not re-deriving:

- **A scheme the view cannot load keeps the reader on the site.** `intent://`,
  `market://`, `navertoon://` and the rest are app links, and an embedded view
  has no app-launching logic — the navigation simply fails, which is an error
  page in the pane on precisely the comic and social sites readers browse.
  `shared/web-links.js` is the rule for both hosts: cancel it, and load the
  web page it names IN THIS PANE if one can be recovered (the intent's own
  data URI, then `browser_fallback_url` on the current host only — an app-store
  listing is the bounce this must never make), otherwise do nothing at all.
  `will-redirect` is handled beside `will-navigate` because a server can answer
  an ordinary link with one of these, and `setWindowOpenHandler` routes a
  non-loadable target the same way instead of `shell.openExternal`, which
  cannot do anything with an `intent:` URL anyway. Pure and pinned by
  `test/web-links.test.js`; the twin is `WebLinks.kt` in the Android app, which
  parses with `Intent.parseUri` — change the two together.
- **The script runs in the preload's isolated world, not the page's.** Isolated
  worlds share the DOM and the event path — the basis of a Chrome content script
  — so a capture-phase listener there can `preventDefault()` a drag before the
  page sees it, while the page can neither see nor call anything of ours,
  `__kazuraOcrArm` included.
- **Nothing in that pane is ours until the camera is pressed.** A click, a drag
  and a scroll are all the site's on every input device; the chrome row's camera
  button arms exactly one box, one-shot, so the pane comes back without
  anything being pressed again. A mouse drag used to draw the box directly once
  the pointer had travelled past a slop threshold, which meant that scrolling a
  strip, flicking a carousel or selecting the page's own text spent itself on a
  crop; a touch drag was already left alone for that exact reason, and the
  asymmetry was the bug. `SLOP_PX` is gone with it.
- **The site view is resized, not hidden or duplicated.** There is one copy of
  kazura.io in this app and there has to be: a second would stand up a
  second dictionary worker and fight the first for the
  `kazura-dictionaries` OPFS pool's exclusive handles. Both panes are
  therefore live at once, which is what lets the strip be scrolled with the
  reader pane live below it — the thing the surface this replaced could not
  do, because it raised the site view over the browse view on every tap and
  lowered it to let a scroll through.
- **While a word pop-up is open, the site view covers the browse view too.**
  `ocr-reader-split` with `overlay: true` (sent by the page while a
  `.reader-word-popover` is open, `false` the moment none is) makes
  `floatingWindow.setOverlay` stretch the site view from the bottom of the
  title bar to the bottom of the window, see-through
  (`setBackgroundColor('#00000000')`, set once and left), with the browse view
  untouched underneath. The page pads the stretch with a transparent spacer so
  nothing it draws moves, and the pop-up opens upwards over the strip. While it holds, a press on the strip dismisses the
  pop-up instead of scrolling — the accepted cost, and why the overlay is never
  left on. `pageMessageFor` names `overlay`, as it must every field.
- **A crop reaches the Quick Reader as one run of text.** The page joins the
  recognised blocks with `needsWordGap` rather than line breaks, because the
  Quick Reader's splitter treats a line break as a sentence boundary and an OCR
  block break is layout, not punctuation. The Dictionary keeps one per line.
- **The reader pane has no input box.** `embedded` drops the Quick Reader's and
  the Dictionary's box and their Clear: the camera is the input, and each crop
  replaces the last.
- **The crop's fractions come from the selector, never from the window or the
  display.** They are measured in the viewport they describe, by the thing that
  measured it — the same rule the capture overlay keeps, and for the same
  reason: a derived number disagrees by a pixel or more on a scaled display and
  silently offsets the crop. The divider's drag follows the same rule: the page
  sends `fy`, the pointer as a fraction of its own viewport, and
  `splitFromPointer` resolves it against the pane's measured height.
- **The reader pane never shrinks past its chrome row** (`MIN_READER_PX`, 56;
  Android's `MIN_READER_DP` is 72, because there the divider catches a press
  across 32px for a finger, though it is still drawn 16px), so collapsing the reader always leaves a way back; it may take the whole
  window, and the browse view is then hidden rather than given a zero-height
  rectangle. `View#setVisible` needs Electron 30; on an older one that case
  degrades to a zero-height view, which costs nothing visible.
- **The divider's drag is absolute, and the pane above finishes it.** Every
  event says where the divider belongs now — `fy`, offset by wherever in the
  handle it was grabbed — rather than how far the pointer moved, so nothing
  accumulates while the pane resizes underneath it. The incremental `dy` this
  replaced snapped the divider's top edge to the pointer, which parked the
  pointer on the pane's own border, and the next pixel of an upward drag is
  then over the browse view: a `WebContentsView` is as far as a document's
  pointer events can be relied on to reach, so growing the reader stalled.
  `ocr-reader-split` therefore also carries `dragging`, and while that holds the
  browse view's selector reports the same gesture over its own rectangle
  (`ocr-divider-move` / `ocr-divider-end`). It is dormant whenever the reader
  pane keeps the pointer and it holds no state of its own, because two absolute
  answers cannot disagree. `buttons` is what either side checks before reporting
  a move: a mouse released over the title bar leaves nothing else behind.
- **One chevron does the collapse, and its direction is the label.** `^^` while
  the reader pane is down to its chrome row — press to spring the parse section
  back out, to wherever the divider last was — and `vv` while it is showing;
  the same double chevron as the streaming card's toolbar. The host answers
  with the fraction it ACTUALLY applied, which is what makes the collapse
  restorable — but **which way the chevron points is measured in the page, not
  read off that fraction**, since a collapsed pane's fraction is
  `MIN_READER_PX` over the window height and reads as wide open on a tall
  window. Collapsing it hides the reader pages' bottom dock too
  (`ocr-reader-collapsed` on `<html>`): the pane is the document's viewport, so
  a `position: fixed` layer is not clipped by the collapse, and the pills would
  otherwise come to rest on the address bar. Two double-chevron buttons stood
  here, the second filling the window with the reader; that half is a drag of
  the divider now, being the rarer one
  and the one that takes the strip being read off the screen. Do not add it
  back as a button, and do not make the one control cycle three states.
- **`browseUrl` is page-writable although `siteUrl` is not.** `siteUrl` points
  the trusted view, the one carrying the site bridge; `browseUrl` only chooses
  which third-party page opens in a view that has no bridge on it and is treated
  as hostile either way. It is validated in `PAGE_WRITABLE` like everything
  else, and again in `ocr-reader.js` when the chrome row's address bar sends a
  `go`. A navigation inside the pane writes it back, so reopening the surface
  returns to where the reader left off. (It was called `webtoonUrl` while this
  surface was "webtoon mode"; `settings-schema.js` still reads that key so an
  existing `settings.json` keeps its address.)

There is **no cache and no prefetch here**, and that is a simplification rather
than an omission: a region is asked for by hand and read once, and
`readComicPage` already keeps its answer in IndexedDB under the image's own
digest.

### The local OCR engine

The "OCR Option" setting's Local half is `Windows.Media.Ocr`, read a second way:
`ocr/windows-ocr.js` gained `recognizeCells`, which runs the same PowerShell
script and reads its **word boxes** instead of its line text. Both readers share
one `runScript`, and the script now emits `lines`, `blocks` and the bitmap's own
size in one object.

It answers the neutral shape `client/src/lib/comic-ocr.ts` assembles a page from
— lines of cells, each a recognized string and its box normalized to the image.
That is the one place this host returns text rather than relaying bytes, and it
has to be: the engine is native, so there is nothing for the page to parse. Do
not grow a parse or a reading-order rule here.

Two limits are real. Windows OCR's smallest unit is the **word**, not the
character, so a cell can cover several characters — the page builds its text
from the cells, so that is true rather than a mis-offset. And it needs the OCR
language pack for the script being read; without one `TryCreateFromLanguage`
returns null, which is reported as `no-language` so the page can say what to
install rather than failing vaguely. A machine with no engine at all answers
`no-engine`.

## Bulk Align Subtitles

The last row of the sidebar's Tools section, desktop only. A folder of videos and a folder of subtitles go
in; each video gets its own subtitle identified, retimed by up to three engines
and muxed in as a selectable track, in the video itself or in a copy.

    videos\ + subs\  ->  listen to the whole of each video (faster-whisper)
                     ->  character-match the transcript against every subtitle
                     ->  retime the winner against the video's audio
                         (alass / ffsubsync / autosubsync)
                     ->  mux every retimed track + the original  (ffmpeg)
                     ->  the video itself, or Aligned Videos\

**It is a port of `subs_retimer_fixed\code\retime.py`, and the retiming half is
a port on purpose.** `extract_audio_reference`, the three engine runners,
`embed_video`, `make_condensed_audio` and `compute_shift_stats` in
`desktop/python/align_subs.py` carry that script's ffmpeg and engine arguments
and its `0`/`1`/`2` engine encoding, so a subtitle aligned here and one aligned
by that `run.bat` get the same timings. **Change one and change the other.**

**`embed_video` has moved on in what it writes to**, not in the timings: see "What
the view shows".

**autosubsync has moved on too** (`run_autosubsync`), and the
retimer needs the same two changes to match it again:

* **It is fitted on the spoken cues alone** (`spoken_cues_only`), and the whole
  file is then moved by the answer. It compares "somebody is speaking" with "a
  subtitle is showing", so a sound caption (`（ドアの音）`) or a `♪` line is a cue
  with no speech under it. The finished track keeps every caption.
* **A low fit is kept.** autosubsync exits 1 when its quality is under 0.75, its
  guess that the file is the wrong one. The pairing has already settled that, and
  over one season it threw away 11 answers of 12 that were within half a second
  of ffsubsync's. So shift and speed are read from its report; the fit goes to
  the log and the video is not marked. Only a run with no answer is a failure.

The track names and their order are the app's own (`ENGINE_ORDER` and
`ENGINE_LABELS`), and the video player's align button uses the same ones:

| Track | Engine |
|---|---|
| `Aligned (method 1)` | ffsubsync |
| `Aligned (method 2)` | alass |
| `Aligned (method 3)` | autosubsync |
| `Untimed-Original` | none; the file as supplied (batch only) |

Two things are not ports, and they are why the file exists.

### Pairing is done by listening, not by sort order

The retimer pairs the Nth subtitle with the Nth video and tells the user to
check it. That is fine for folders filled by hand and useless for a season
pulled from two places — which is the case in the retimer's own input folders,
where the subtitles are named with the Japanese episode titles and the videos
with the English ones.

So each video's chosen audio track is extracted whole as 16 kHz mono and
transcribed **in full** with faster-whisper — `small`, `beam_size=1`,
`vad_filter=True`, `condition_on_previous_text=False`, which are
`immersion-mpv`'s settings. Every candidate subtitle is then scored **in full**
against that transcript: a file's score is the share of its lines that were
heard anywhere in the video. The best-scoring pairs are taken first.

Four things about that are load-bearing:

* **Cue timings play no part.** The subtitle being matched is mistimed by
  assumption — that is the entire reason it is about to be retimed — so a
  question that never consults a timestamp cannot be wrong about one. This is
  worth stating because the obvious optimisation is to transcribe a window
  instead, and an earlier version did: it then needed a slack for the
  mistiming, a sliding slice to undo the ceiling that slack imposed
  (`window / (window + 2 × slack)`, which is 55% at five minutes and two), a
  minimum slice size to stop the slide inventing a score out of a lucky
  handful of cues, and a retry for windows that happened to hold no dialogue.
  Four interlocking constants, all of them compensating for not having
  listened to the whole thing. **Do not reintroduce a window.** The cost it
  saves is real — whole-file transcription is the long part of a run — but it
  is paid in four numbers nobody can tune without a season to measure against.
* **Shared character n-grams, not a string distance — and `NGRAM` is 6.**
  Whisper mishears a name, drops a particle and punctuates differently from a
  broadcast caption; a cue still shares most of its character runs with what
  was heard. Each cue is tested against the whole transcript rather than
  against a line of it, so a cue whisper merged — or split — still matches. A
  score is the share of the subtitle's **distinct character runs** that appear
  anywhere in the transcript; cues under `MIN_CUE_CHARS` are dropped because
  はい is in every episode.

  **Six is a measured choice with a cliff on each side.** Swept from 2 to 30
  over both shows (22 positives, 23 negatives):

  | n | worst correct | best wrong | |
  |---|---|---|---|
  | 2 | 38.8%, gap 1.8 | 69.3%, gap 19.4 | unusable |
  | 3 | 21.4%, gap 7.4 | 21.2%, gap 10.1 | regimes overlap |
  | 4 | 17.1%, gap 10.4 | 12.1%, gap 3.9 | works, little headroom |
  | **6** | **15.4%, gap 14.2** | **3.6%, gap 1.5** | **all three axes clear** |
  | 8 | 11.1%, gap 10.1 | 2.6%, gap 0.8 | good, lower scores |
  | 12 | 5.7%, gap 5.3 | 0.6%, gap 0.4 | correct matches near zero |
  | 20 | 0.5%, gap 0.5 | 0.0%, gap 0.0 | scores collapse |
  | 25 | — | — | **ranking breaks: 14/22** |

  **Short runs are defeated by formulaic speech.** Pokemon recites Team
  Rocket's motto, the narrator's framing lines and a dozen catchphrases
  verbatim in nearly every episode, so on bigrams *every* candidate scores well
  — wrong ones reached 69%, and one correct answer was 1.8 points clear of a
  wrong one.

  **Long runs are defeated by ASR error.** Twenty correct characters in a row is
  rare even in a good transcription, so by n=20 correct pairings score under 5%
  and by n=25 the *ranking itself* fails on 8 of 22 videos. **Longer is not
  safer** — past about 12, what is being measured is the transcriber's luck
  rather than the episode's identity. Six sits mid-band, and is where all three
  of score, gap and ratio separate the regimes independently.
* **The GAP decides whether to accept, not the score.** Measured over two
  shows at once — 18 Pokemon episodes × 117 candidates and 3 Cautious Hero
  episodes × 12 — with every video also scored against a folder its own
  subtitle had been removed from. 22 positives, 23 negatives:

  | | score | gap over runner-up | ratio |
  |---|---|---|---|
  | correct present | 23.7 – 56.8% | 22.1 – 55.6 pts | 10.3 – 48× |
  | correct **absent** | 0.3 – 3.4% | 0.0 – 0.6 pts | 1.00 – 1.54× |

  **Every axis separates on its own** — 7.0× on score, 37× on gap, 6.7× on
  ratio — so each of `MIN_SCORE` (10%), `MIN_MARGIN` (8 pts) and
  `MIN_SCORE_RATIO` (3×) sits between the two regimes, and all three must pass.
  That redundancy is the point: a rule resting on one feature is one unusual
  show away from failing, and two earlier ones did exactly that.
  `TIE_NOTE_MARGIN` (20 pts) is higher than `MIN_MARGIN`, so there is a band
  that is accepted *and* flagged to the user, as is one scoring under
  `GOOD_SCORE` (20%). `is_confident` is that second rule.

  **Two earlier calibrations failed the same way: an absolute score depends on
  the show.** `MIN_SCORE = 40` with a 2.5×
  fallback was tuned against five-minute sampling; whole-file transcription
  moved every number and that floor began admitting a wrong answer scoring
  44.7%. Its replacement, a 1.4× ratio on bigrams, then threw away **6 of 16**
  real matches on Pokemon, because formulaic dialogue lifts every candidate at
  once. The score depends on the show, on how much of the subtitle track is
  songs and signs, and on how well the ASR coped. The gap does not.
* **Duplicate files are merged before anything is scored.** Because acceptance
  turns on the winner standing clear of the runner-up, two copies of one
  subtitle defeat it outright — the gap is 0.0 and the *correct* file is
  refused. Measured before `dedupe_candidates` existed: an exact duplicate, a
  copy with 10% of its cues dropped and a 15% "signs only" subset all landed
  within 0.5 points of the original, and all three were rejected. A folder
  holding two releases of one episode is an ordinary thing to have.

  Files are grouped by **content**, not by name: the overlap coefficient
  `|a ∩ b| / min(|a|, |b|)`, which reads 1.0 when either file's runs contain
  the other's, so a subset counts as a duplicate where Jaccard would not. The
  fullest file in a group is the one kept and the rest become aliases. The
  threshold (0.5) is measured, not guessed — over 2000 pairs of this corpus's
  117 files, two *different* episodes overlapped by at most **0.125** (median
  0.036) while every same-episode variant scored **1.000**.

* **Assignment is greedy over the whole matrix, not per-video argmax.** Argmax
  hands one subtitle to two videos as soon as one episode's transcript scores
  highest against a neighbour's file — which silently retimes one video against
  the wrong script and leaves another with nothing. A video whose best
  candidate `accept()` refuses is reported and skipped: no subtitle is better
  than a wrong one muxed in as the default track.

One consequence of scoring by *distinct* runs is worth knowing: a subtitle
that matches the video perfectly scores near 100% (measured 98.4% when the
transcript was the subtitle text itself), and a subtitle whose content is
wholly contained in another is treated as the same subtitle rather than as a
rival. Neither case needs special handling — the first is just a high score,
and the second is what `dedupe_candidates` is for.

**The transcription and the retiming share one audio extraction.** The WAV
whisper reads is `extract_audio_reference`'s — the same mono 16 kHz file alass,
ffsubsync and autosubsync align against in the second half of the run. A
24-minute decode is the most expensive ffmpeg call here, and doing it once per
video rather than twice is most of an hour back on a long season. It costs about
46 MB of temp per video until the retime phase deletes that video's work
directory.

`normalize_for_match` is a **Unicode category test, not a character class**. It
was a class first and was wrong the way every such class is wrong: it held 〜
(U+301C WAVE DASH) and not ～ (U+FF5E FULLWIDTH TILDE), which is the one in
these subtitle filenames. `[\p{L}\p{N}]` after NFKC is also the rule
`python-server/word_filter.py` applies to decide whether a token is a word at
all, so the two agree about what a character is.

`desktop/python/test_align_subs.py` covers all of the above
(`cd desktop\python && python -m unittest test_align_subs`), and pins **both**
measured regimes — every correct pairing accepted, every leave-one-out winner
refused — because this failure is silent: a wrong subtitle muxed in as the
default track looks exactly like a right one until someone watches it.

Measured end to end on the shipped code, across both shows: **22/22 videos
ranked their own subtitle first, 22/22 correct pairings accepted, 23/23 wrong
ones refused.** Ranking held at 22/22 for every n-gram size from 2 to 20 and
every threshold tried, and only broke once the runs grew long enough to be
defeated by transcription error (14/22 at n=25, 2/22 at n=30). Within the
usable band identification is the robust half, and every calibration problem so
far has been in `accept()`.

A caution for anyone re-measuring: **the filenames lie, and that is the point of
the tool.** The Pokemon ground truth had to be established by comparing episode
titles, not file numbers. Netflix never carried the banned Porygon episode and
moved two others to the end of the season as 番外編 specials, so video 046 is
subtitle 044 and video 040 is subtitle **066**. Two separate runs were scored as
failures against the numbering before the titles were checked; both times the
matcher had been right. It is not in
`npm test`, which is bare `node --test` and cannot run Python. The retiming half
has no tests because it is ffmpeg and three external binaries — and because it
fails loudly, while a broken match finishes the batch and puts the wrong
subtitles on the right videos.

`npm run test:aligner` is the view's own test (`test-electron/aligner.js`): where
it is placed, the form, a run from its event stream, what goes over it, and that leaving keeps it. It
fakes the toolchain rather than building one — an empty file where the venv's
python goes is enough for `installNeeded()` to answer false, which is what stops
the page starting a real 400 MB install as it loads — so it needs no venv, no
model and no video. **Every assertion in it that reads a computed `display` is
there because of one bug**: `.panel` is `display: flex` and `.field` is
`display: grid`, and an author `display` outranks the UA's
`[hidden] { display: none }`, so the install panel, the subtitle-folder picker
and the condensed-audio padding were all on screen at once and every `hidden`
toggle in `aligner.js` did nothing visible. Reading the `hidden` *property*
passes throughout that, which is why these read the style instead.
`[hidden] { display: none !important }` in `aligner.css` is the fix; do not
remove it.

### It is drawn in the main pane, and it is still the app's own

The sidebar row is an ordinary route, `/align-subtitles`, and the aligner fills
that page's main pane in the same window. But the site does not draw it.
Everything else the companion adds to the UI, the site draws; the aligner is
folder paths, a process that runs for tens of minutes and gigabytes of
file I/O, and the embedded page is **remote content**. Drawing it there would
mean widening the bridge into one that accepts arbitrary filesystem paths and
starts processes with them.

So `client/src/pages/align-subtitles.tsx` is an empty pane, and what fills it is
a local `WebContentsView` with its own preload, laid over the site and below the
title bar (`showPane` in `floating-window.js`). Three messages, and none
carries a path:

* **`open-aligner`** with `left`, where the pane starts as a fraction of the
  page's viewport, and `language`, the name of the language being studied, which
  the language picker opens on. The page measures `left`, since the sidebar is a rail or a
  column by width, and sends it again whenever it moves.
* **`close-aligner`** when the page unmounts. A new document (a capture
  delivered to the Quick Reader, a reload) never runs that, so the host also
  hides the pane on `did-navigate`.
* **`aligner-overlay`** while a menu, dialog or toast of the site's is open. A
  view covers what is beneath it, so the pane goes to the bottom of the stack
  and shows through the site, whose `html.aligner-pane` has no ground. A press on
  the pane then dismisses the menu. The update card is left out on this page,
  as on the OCR Reader: it stays until answered and would block the pane.

**Leaving hides the view; it does not end the run.** One view is kept for the
life of the window, so going to read something and coming back finds the
folders, progress and results as they were. Cancel and closing the app are what
stop a run.

| File | What it is |
|---|---|
| `src/main/aligner.js` | the view, and the one place that talks to the worker |
| `src/main/preload/aligner.js` | `window.aligner` — a named API, no `ipcRenderer` |
| `src/renderer/aligner.*`, `flags.js` | the form, the run and what came of it |
| `src/shared/align-view.js` | which audio track each video uses and which status it gets; pure, `test/align-view.test.js` |
| `src/main/python-env.js` | the one-time toolchain install |
| `python/align_subs.py` | the work |

`pickFolder` opens the OS picker, and it is the only thing in that API that
reaches a path. The main process holds the two folders (`aligner` in
`settings.json`, so they and the Advanced options outlive the app), tells the
renderer what they are, and puts them into the job itself: **the renderer never
sends a path**. What a run writes goes inside the videos' folder. Choosing a
different video folder puts the subtitles back to their default, because they
belonged to the last season.

**stdout is the protocol.** `align_subs.py` writes one JSON object per line and
nothing else — its own diagnostics and every library's go to stderr, which the
view shows in its log pane. A line that does not parse is logged rather than
thrown, because the one thing that must not happen is a batch dying twenty
minutes in because a library printed a banner.

**The run is a child process, and Cancel kills the tree.** `taskkill /T`, not
`child.kill()`: python has an ffmpeg (or an alass, which has its own ffmpeg)
open as a grandchild, and terminating only the parent leaves a decode running
against the user's video for another ten minutes with nothing listening to it.
Closing the app cancels too.

### The toolchain installs itself, once

Nothing Python is bundled. `src/main/python-env.js` builds a venv under
`<userData>\align-tools\` and installs
`desktop/python/requirements.txt` into it, then downloads the pinned
`alass-windows64` release beside it.

**It starts in the background once someone is signed in.** The site's sidebar
sends `warm-aligner` (nothing but its type) and `warm()` in `aligner.js` starts
the install 20 seconds later, once per launch, on Windows only. A failure there,
such as no Python on the machine, is only logged. The window does the same check
as it opens, behind a *Setting up, one time only* bar, because nothing in it runs
until the install has finished (the folders can be chosen meanwhile): it
joins an install already running, and retries and reports one that failed.

**An interrupted install is redone, not repaired.** Quitting kills it
(`stop()` in `python-env.js`), and two files say whether it finished: the
requirements snapshot is written last and removed before pip touches the venv,
and the alass zip is deleted last. A venv with no snapshot is thrown away.

| | |
|---|---|
| `align-tools\venv\` | the interpreter and ~45 wheels, about 400 MB |
| `align-tools\.requirements.snapshot` | the `requirements.txt` this venv was built from |
| `align-tools\alass\` | the unpacked release — `alass-cli.exe` and an ffmpeg pair |
| `align-tools\whisper-models\` | faster-whisper's `download_root`, ~480 MB for `small` |

Deleting that directory is a clean uninstall and the next run rebuilds it. The
snapshot is a **byte comparison** against `requirements.txt`, so adding a line
there is what triggers a re-install — `python-env.js` never names a package.

**The graphics card's libraries are a second, optional install.** Whisper on an
NVIDIA card needs CUDA 12's cuBLAS and cuDNN, which no driver ships, and they are
1.3 GB of wheels. So they are in `requirements-gpu.txt`, installed into the same
venv by `ensureGpu` when a run has **Use graphics card** on and `nvidia-smi`
answers, with a snapshot of their own (`.requirements-gpu.snapshot`). Cancel stops
the download. No card, a failed install or a failed decode all mean the same
thing: a line in the log and a run on the CPU. `add_gpu_libraries` in
`align_subs.py` puts the DLLs on `PATH`, because CTranslate2 loads them by bare
name and nothing searches `site-packages\nvidia\*\bin`.

Five things here are deliberate:

* **No torch.** faster-whisper runs on CTranslate2, which carries its own CPU
  and CUDA kernels. The retimer's own `requirements.txt` pulls torch,
  stable-ts, stanza and openai-whisper because it once ran SubPlz, and SubPlz
  is disabled there. Leaving torch out is what turns a ~2.5 GB first run into a
  ~400 MB one. **Do not add it back to install something that imports it.**
* **`huggingface-hub<2` *and* `requests`.** faster-whisper 1.2.0 does
  `import requests` and declares no dependency on it: it used to arrive with
  the hub, and hub 2.0 moved to httpx and dropped it. Without both lines the
  install succeeds and the first transcription fails on an import. Removing
  either brings that back.
* **The CUDA fallback wraps the *transcription*, not the model load.** A machine
  with an NVIDIA driver and no CUBLAS — the normal state of a gaming PC that
  has never had the CUDA toolkit on it — builds a `cuda` model perfectly
  happily and then fails on the first decode with *Library cublas64_12.dll is
  not found*. And `model.transcribe` returns a **lazy generator**, so even the
  decode does not raise until something iterates it. Catching only
  construction (which is what this did first, and what reading
  `immersion-mpv`'s `whisper_ref.py` too quickly suggests) leaves every video
  with an empty transcript and every subtitle scoring 0%. A device that fails
  is struck off for the rest of the batch.
* **`python/` is an `extraResources` entry, not in `files`.** `align_subs.py` is
  read by an external `python.exe`, and an asar is one file to every other
  process on the machine — inside it, the script's path does not exist. Same
  two-case resolve as `extensionRoot()`: `process.resourcesPath` when packaged,
  the sibling folder in development.
* **The alass URL is pinned to the release, not to `latest`.** `latest` is a URL
  whose contents change, and an install that silently picks up a new binary
  cannot be reproduced when someone reports that their subtitles moved.

ffmpeg comes from PATH when the machine has it and from the alass release when
it does not, so nothing else has to be installed by hand.

### What the view shows

One of three things at a time: the form, the run, and what came of it.

**The form** needs one folder. Subtitles default to the videos' own folder.

* **Language**, what the videos are spoken in: the language whisper listens for,
  the audio track is found by, and the embedded subtitles are tagged with. It
  opens on the language being studied.
* **Audio track** shows what will be listened to. Many releases put the English
  dub first *and* mark it default, and aligning Japanese subtitles against it
  gives wildly wrong timings. **Every video is probed and each gets its own
  track** (`audioPlan`), because a season put together from two releases has its
  tracks in two orders: the row reads *Track 2 in 10 videos, track 1 in 2 videos*,
  and the job carries that map (`audioTracks`, file name to position), so what is
  shown is what is used. When no track is labelled with the language and there is
  a choice to make, the row warns and Align waits for one. A lone unlabelled
  track is simply used.
* **Advanced: Condensed audio**, off, with its padding (0.5s). A speech-only mp3
  per video, in an `Audio` folder, cut from the default track (the Condenser
  technique). It re-cuts and re-encodes the whole episode, so it roughly doubles
  a run.
* **Advanced: Timing method**. **All methods**, the default, adds all three and
  the video opens on method 1; choosing one makes and adds only that one. The
  original timing is added either way. Sent as the retimer's own `0`/`1`/`2`. The
  old *Include the other methods* switch is folded into it: settings saved with
  that on read as All methods (`asAligner`).
* **Advanced: Also save .srt files**, off, into an `Aligned Subtitles` folder. The
  tracks are embedded either way.
* **Advanced: Use graphics card**, off, which means the CPU and no attempt at
  CUDA. On, whisper listens on an NVIDIA card (see the toolchain section above).
* **Advanced: Create a copy into 'Aligned Videos' subfolder**, off: the tracks are
  added to the videos themselves.

All three folders are made inside the videos' folder.

**A run rewrites the user's own videos by default, so `embed_video` never writes
to one.** Each is built in `.kazura-aligning` inside the videos' folder (the same
drive, so the last step is a rename), probed by `holds_everything`, and only then
moved over the original. A failure, a cancel or a file open in a player leaves the
original as it was. `aligner.js` deletes the folder when the run ends, however it
ends. The check is not redundant with ffmpeg's exit code: an MPEG-TS accepts an
SRT, exits 0 and holds a data stream no player can read.

**A new run replaces the tracks of the last one**, found by name (`OUR_TRACKS`):
the three methods and `Untimed-Original`. All of them go, whichever methods this
run makes; any other subtitle track stays. **MP4 drops a track's `title`**, so
there the name is written to `handler_name` as well, and read from it. An MP4 made
before that carries no name ffprobe can see, so its tracks are not recognised.

**A run** replaces the form. The worker's `working` events (`phase`, `video`, `n`,
`total`) say which video it is on, and it has two steps: every video is listened
to, then each is retimed. One that ends with nothing to report, such as a folder
with no subtitles in it, goes back to the form with the reason beside the button.

**The result** lists the videos to look at first (*Check these*, red before
yellow), then the rest. How far the default track moved (median shift, range,
agreement) goes to the **log** as a `[shift]` line per video, never into the row.

Every log line starts with the local time. `[time]` lines give how long each
retiming method took on each video, then, at the end of the run, each method's
average and total, slowest first. They time the engine alone, not the audio
extraction the methods share, and a failed attempt is left out of the averages.

**Each video gets one of three icons, and its match percentage only on hover or
focus.** A percentage in the row misleads: only exact runs of dialogue count, so a
correct file scores 24–57% and looks like a failure.

| Icon | Means | When |
|---|---|---|
| green check, `hsl(110, 32%, 62%)` | saved | 20% or more, and at least 20 points clear of the next best file |
| yellow warning, `hsl(36, 75%, 58%)` | saved, worth a look | accepted under either of those, or a timing method failed |
| red alert, `hsl(4, 75%, 72%)` | nothing saved | `accept` refused every file, or the video failed on the way |

The line between yellow and red is whether a video was written. `verdict()` in
`shared/align-view.js` applies it, but every threshold is the worker's (`accept`,
`is_confident`). The inks are the product's second colour exception, scoped to
this view in `renderer/aligner.css`, and sit within 1.0 of each other's contrast
on the panel so none shouts loudest. **The shape is the status and the ink repeats
it**, which is what makes it hold for a colour-blind reader and on eReader -
Contrast. Do not swap the icons for coloured dots.

The speech model is fixed at `small` rather than offered. The transcript is
never shown, embedded or kept: it exists only to rank candidate subtitle files,
and a larger model would transcribe better and rank identically.

### It is local, and it still has to look like the site

Being the app's own is not licence to look like a utility. This is a page of
app chrome beside the site's own sidebar, so it has no app bar, and it
is assembled from the site's pieces and introduces none of its own:

| Part | What it is a copy of |
|---|---|
| page head | a page title with its icon (`PageTitle`, `pages/settings.tsx`) over a muted lede |
| a section | the Settings page's grouped rows: an uppercase sans label over a borderless `.soft-panel` box of hairline-separated rows (`client/src/components/desktop-app.tsx`, the site's own Desktop-app group) |
| toggles | `components/ui/switch.tsx` |
| Advanced, Log | the Settings page's Advanced fold |
| buttons, pickers | the site's primary and soft buttons. A picker is a button with a menu under its row, not a `<select>`, whose options hold neither a flag nor a second line |
| progress bar | the dictionary row's bar (`.dictrow__bar`), 3px and pill-ended |

**It wears the scheme the site is showing, not the shared token block.**
`renderer/tokens.css` carries the site's *retired* warm Dark scheme, so the view
layers `renderer/site-schemes.css` over it, the same file the title bar
takes. The scheme it opens under is in its URL, so there is no flash, and a
change arrives as `pane:scheme`. On eReader - Contrast the three status inks
stand down to the text ink and the icons' shapes carry them. `BACKGROUND` in
`src/main/aligner.js` is each scheme's `--ui-bg-primary`.

**The UI faces are the extension's, not a copy.** `aligner.html` links
`../../../extension/fonts/ui.css` — Inter and Literata, ~210 KB over six woff2
subsets — out of the `extension/` folder electron-builder already ships as an
extraResource. That relative hop resolves to the sibling folder in development
and to `resources/extension` when packaged, so nothing is duplicated into
`desktop/` and nothing is fetched at runtime. (The ~7 MB of woff2 that would be
the wrong thing to ship is `fonts.css`, the reading set of ~357 Noto subsets,
which no companion view wants.) This needs **`font-src 'self'`** in the page's
CSP: without it the faces fall back to `default-src 'none'` and are blocked
with nothing on screen to say so — the headings land in Georgia and the body in
Segoe UI, which is the exact "reads as a different product" this fixes.

## Development

```bash
npm ci && npm run build:app   # repository root: the UI the app carries
cd desktop
npm install
npm start                 # that UI, against the live server

npm test                  # the pure modules: parser, joining, rects, settings
npm run test:electron     # the three joins that need a real Electron
npm run test:site         # the bundled UI, and what still reaches the server
npm run test:audio        # changing audio track in the video player
npm run test:aligner      # the Bulk Align Subtitles view, no toolchain needed
npm run dist              # the .exe, Windows only

cd python && python -m unittest test_align_subs   # the subtitle matching
```

The Python tests are separate because `npm test` is bare `node --test`. They
need no venv and no model — the transcription is stubbed, and what is under
test is the matching (see [Bulk Align Subtitles](#bulk-align-subtitles)).

`npm start` uses whatever is in `dist/app`, so rebuild it after a change to
`client/`; with no `dist/app` the window loads the live site and says so in the
console. `npm run dist` refuses to run without it.

To work against a dev server, set `siteUrl` in
`%APPDATA%\Kazura Desktop\settings.json` to `http://localhost:5173` (or
wherever `npm run dev` is serving) and restart. It and `debugDumpResponses`
are file-only: the Settings page's Desktop app group does not show them, and
the page could not change them if it tried.

### The tests are split for a reason

`test/*.test.js` are pure and run anywhere. `test-electron/smoke.js` needs a
running Electron with a display, and covers the three joins that actually carry
a capture and that **all fail silently when they break**: that
`desktopCapturer` really returns an image and a crop really comes out at the
size the rect asked for; that the overlay's drag really resolves to a rect in
the coordinates `capture.js` expects; and that text really reaches a page
through the preload bridge, via the ready handshake, when the page is still
loading. It registers the app's **real** IPC handlers (`src/main/ipc.js`) — a
bridge that works in the test because the test wired up its own copy is worse
than no test.

On a headless box: `xvfb-run -a npm run test:electron`, which is what CI does.

**Every wait in the harness is bounded, and that is not tidiness.** It drives a
real windowing system through Xvfb, so when something does not come back — a
renderer that failed to bind its preload, an overlay that never loads — there is
nothing to observe it but a clock. Each check has its own 45s timeout, the suite
has a 180s watchdog, and both jobs carry `timeout-minutes`. Without them a hang
sits on a runner until GitHub's six-hour limit, which is exactly what happened
once.

> **The overlay-check hang, and what it turned out to be.** For a while the
> overlay checks would occasionally hang rather than fail, and the write-up here
> said so and left it open. It was two separate races, both real, and one of
> them was a product bug rather than a test one:
>
> 1. **A spurious blur cancelled the capture.** The overlay treated any `blur`
>    as "something else took over, give up" — including a blur delivered to a
>    window that had never had focus. The overlay is shown and focused
>    programmatically and whether that lands is up to the window manager, so on
>    an unlucky timing the capture aborted the instant it opened. In the harness
>    that destroyed the frame while `executeJavaScript` was in flight, leaving a
>    promise that could never settle. For a user it meant pressing the hotkey,
>    seeing a flicker, and getting nothing. Blur no longer cancels at
>    all ("One overlay window per display").
> 2. **The harness could grab the window before it had a page.** `selectRegion`
>    issues `loadFile` as its last statement, so there is a gap where the window
>    exists, its frame is an empty `about:blank`, and `isLoading()` is already
>    false. Readiness is now "showing overlay.html and finished loading", and
>    the driver is raced against the selection rather than awaited on its own,
>    so a torn-down frame can never hang it.
>
> Twelve consecutive clean runs after the fix, against four failures in the
> dozen before it. The timeouts above stay regardless — they are what turned
> this from a job that stalled for hours into a failure with a name on it, which
> is what made it findable.

Two details in those scripts are load-bearing and look like noise:

* **`npm test` takes no arguments.** Node 20 searches a directory argument but
  cannot glob; Node 22 globs but rejects a directory. Bare discovery is the one
  form both agree on, and it needs no shell globbing either, so it behaves the
  same in `cmd.exe`. This is also why the Electron harness sits in
  `test-electron/` — discovery sweeps *everything* under a directory named
  `test`, and it would find a file that only runs under Electron.
* **`--no-sandbox` is on the `test:electron` script, not in the harness.**
  Chromium checks it in its main delegate before any JavaScript runs, so
  `app.commandLine.appendSwitch` is too late. It belongs to the harness and not
  to the app: Ubuntu 23.10+ restricts the unprivileged user namespaces the
  sandbox needs, and containers often run as root. The shipped companion keeps
  its sandbox.

### The icons are generated

`desktop/src/assets/app.ico`, `app-light.ico` and `app-dark.ico` come out of
`tools/build_icons.py`, the same script that builds the extension's. Do not
edit them by hand:

```bash
python tools/build_icons.py
```

**They are the TwoTone mark** — `Logos/TwoTone.png`, black line work over a
cream fill, the same as the extension's toolbar icons. The Windows taskbar and
the notification area are surfaces we do not draw: near-black under a dark
theme, near-white under a light one. A bare ink clears only one of them, but
TwoTone clears both by itself — black lines on a light taskbar, a cream
silhouette on a dark one — so all three files are currently the same image.
The runtime swap below predates that and is kept so the two taskbar files can
diverge again without touching the app. Unlike
Chrome's manifest, a running Electron app can swap its icon, so
`src/main/app-icon.js` reads the **taskbar's** theme (`SystemUsesLightTheme` in
the registry — Windows keeps it apart from the apps' theme, and Windows 10's
default is a dark taskbar over light apps, which `nativeTheme` alone would get
wrong) and sets the window and tray icon to `app-dark.ico` (for a dark taskbar)
or `app-light.ico` (for a light one), again whenever
`nativeTheme` reports a change. The files are named for the surface they sit
on, not their ink.

`app.ico` is the static icon baked into the .exe, the installer and the
Start-menu shortcut, and is the program image the taskbar shows for a pinned
shortcut while the app is not running; once it runs, the window's own icon
takes over. Being TwoTone, it no longer depends on Explorer drawing it on
white.

The window draws no mark of its own, and neither does the site's sidebar, so there is no cream `logo.png`.

All of them live under `src/` rather than in a `build/` directory, and that is
load-bearing: electron-builder packages `src/**/*` into the asar, while
`directories.buildResources` is only read at packaging time and never ends up
inside the app. An icon kept there gives a correct installer and an **empty
tray icon at runtime** — the tray and window read these files at runtime.

Every .ico size is rendered from the source art rather than resampled out of
the 256. Pillow will happily downscale one image to fill the smaller entries,
and that is exactly the straight downsample that turns a 27px source stroke
into grey haze at 16px. `ICO_PLAN` in the script says what each size wants.

---

## Things that are the way they are on purpose

**`alwaysOnTop` is set at the `'screen-saver'` level.** Plain always-on-top does
not get above a borderless-fullscreen game. An **exclusive**-fullscreen game
will still cover the window; nothing short of an injected overlay changes that,
and the answer is to play in borderless windowed.

**A global hotkey needs a modifier.** `isValidAccelerator` refuses a bare key,
because `globalShortcut` is a system-wide grab — binding `Q` would take that key
away from every other program on the machine. Backspace in the settings field
clears a binding; there has to be a way to say "none".

**Everything read off `settings.json` is normalized before it reaches Electron.**
`globalShortcut.register` *throws* on a malformed accelerator, and the settings
file is a plain JSON file a user can hand-edit. A bad hotkey falls back to the
default rather than preventing the app from starting. A corrupt file is left on
disk rather than overwritten — whatever the user was trying to say is still
there to be fixed.

**The app's settings live on the site's Settings page.** There is one Settings,
the site's own entry at the foot of the sidebar. Inside the companion the page
shows a Desktop app group beside the site's settings — the site's follow the
account, the app's follow the machine — drawn by the site from `desktop-state`
and written back with `desktop-settings-write` (see
[The window](#the-window-a-bar-and-the-page-below-it) for what the host accepts). The group
holds the capture hotkeys; window opacity and text recognition (the OCR engine, its
fallback, the language hint) are in the page's Advanced fold. Keep-on-top is the
bar's pin, so it is not a row there. `siteUrl` and `debugDumpResponses` have
no control at all; they are edited in `settings.json` by hand.

**Every message fades by itself; nothing is dismissed by hand.** The notice is
a slim pill at the left end of the bar's icon row, with no close button —
a toast that wanted a click would be one more control in a bar that holds
only the window's own. So the timing carries the weight instead
(`LIFETIME` in `renderer/controls.js`): a lifetime scaled to the message's
length, with a longer floor and ceiling for a failure than for a receipt, and a
capture in progress staying until its result replaces it. The pill grows the
icon row leftwards along the bar, so `fitNotice()` narrows it to the room the
window leaves (`windowWidth` in the shell state) and it wraps rather than
running off the edge. A wrapped one hangs below the bar, over the page, until it
fades.

**The app quits when its window closes.** There is a tray icon, but a companion
that keeps global hotkeys bound after its window is gone is a program the user
cannot find to quit. An open video player keeps the app running until it, too,
is closed — it is a window the user can see.

---

## What is not built

* **macOS and Linux.** Nothing in the pipeline is Windows-specific except the
  `windows-ocr` fallback (which hides itself elsewhere) and the `.ico`, but
  `electron-builder` is only configured for `--win` and nothing has been tested
  on another platform. macOS additionally needs Screen Recording permission
  before `desktopCapturer` returns anything but black.
* **Code signing.** The build is unsigned, so SmartScreen warns on first run.
  Signing needs a certificate, which is a purchase and a decision, not a code
  change.
* **Offline use.** The UI is local; the library, the vocabulary and the glosses
  are the server's.
* **Mining a screen grab.** The embedded Quick Reader mines exactly as the
  website does, since it *is* the website, and the video player mines exactly
  as the extension's does. There is no screenshot-into-Anki path for an OCR
  capture like GameSentenceMiner's.
* **The streaming surfaces.** YouTube, Netflix and Bilibili stay in the browser
  extension; the companion hosts only the local player.
