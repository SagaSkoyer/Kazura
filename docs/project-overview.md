# Kazura clients — project overview

How the clients fit together, and the decisions that are expensive to
rediscover. `CLAUDE.md` holds the rules that must be followed.

## Repo layout

| Path | |
|---|---|
| `client/` | The website (React 18, TypeScript, Vite, Tailwind). Also built into both apps |
| `extension/` | Chrome MV3 extension: the streaming card and the local player. The website and both apps import or host files from here |
| `desktop/` | The Windows companion (Electron) — `desktop/README.md`, `docs/desktop-companion.md` |
| `Android/` | The Android app (Kotlin, two WebViews) — `Android/README.md` |
| `Extension_zip/` | Output of `tools/build_zip.py` — git-ignored; CI publishes the zip as a release |
| `tools/` | Extension zip, icons, UI tokens, lemma and analyzer assets |
| `docs/` | These docs |

The API, the database and the deploy are in a separate private repository,
`kazura-server`. It builds the website from a commit of this one.

```bash
npm ci
npm run dev        # Vite on :5173, proxying /api to a server on :5001
npm run check      # tsc
npm run build      # the website -> dist/public
npm run build:app  # the copy both apps carry -> dist/app
```

## The three surfaces

The same reading model is delivered three ways, and knowing which one a change
affects saves a lot of confusion:

1. **Website** (`kazura.io`) — the full app. Reading happens at
   `/r/read/:id` (`document-reader.tsx`), which is also where the canonical word
   pop-up lives.
2. **YouTube card** — `extension/content.js` injects a sentence-by-sentence card
   under the player, fed by the video's captions.
3. **Local player** — `extension/player.html` + `player.js`, an extension page
   that plays a local video file with subtitle mining into Anki.

The extension also carries one thing that is not a reading surface:
`title-translate.js` translates a YouTube title on Shift/Ctrl-hover, anywhere on
youtube.com. It exists to get someone *to* a video, not to read one — see the
traps section.

**There is a fourth delivery, and it is deliberately not a fourth surface.**
`desktop/` is a Windows app that grabs a region of the screen, OCRs it with
Google Lens and drops the text into the Quick Reader (or, from its Word Lookup
button, into the site's `/word-lookup` page (the sidebar's Dictionary), which lists the user's installed
dictionaries' entries for it) — for a game or a visual novel, where the text is
pixels and there is no caption track to read. It does
not reimplement anything: the floating window loads kazura.io's own
`/quick-reader` in a `WebContentsView`, so the reader, the word pop-up, the
dictionary lookups and the word-state store are all surface 1's, and they stay
surface 1's as it changes (from the copy of the site built into the app:
`docs/app-releases.md`). It also hosts the extension's local video player —
`extension/player.html` itself, on a `chrome.*` adapter, not a fifth surface.
Full detail: `docs/desktop-companion.md`.

**`Android/` is a fifth delivery, built the same way.** An Android app of two
tabs: **Read** is kazura.io in a WebView (its UI built into the APK), and **Watch** is
`extension/player.html` on a second `chrome.*` adapter, served out of the APK.
Neither tab reimplements anything. Full detail: `Android/README.md`, and the
trap "The Android app's player lives on kazura.io's origin" below.

Routes: `/` dashboard, `/r` library, `/r/read/:id` reader, `/quick-reader`,
`/comics/read/:id` comic reader and `/ocr-reader` (the two apps only; `/comics`
redirects to `/r`),
`/my-vocabulary`, `/stats`, `/saved-sentences`, `/pre-learn/:id`. `/dict/:lang/:word`,
`/downloads`, `/privacy` and `/about-me` also open signed out.

The Quick Reader is labelled **Quick Translate** in the UI. The route, the
`/api/quick-reader/*` endpoints, the code and these docs keep the old name.

## Traps worth knowing before you hit them

**The extension zip is a build artifact.** CI builds and publishes it on every push
to `beta` or `main` touching `extension/`; it is never committed. New top-level files must be
added to `TOP` in `tools/build_zip.py` or they silently do not ship. See `CLAUDE.md`.

**The desktop companion embeds the Quick Reader; it does not reimplement it.**
`desktop/` is an Electron window whose content area is a `WebContentsView`
loading kazura.io's own `/quick-reader`. Everything the reader does — the
word pop-up, the dictionary lookups, the `user_words` store, the user's
settings — is the site's, from the copy built into the app, so a change to
`client/` reaches both apps with their next release and not with a deploy
(`docs/app-releases.md`). Two
consequences worth not undoing. First, **do not give the site a "desktop mode"
stylesheet**: the sidebar already collapses to a 64px icon rail below the `md`
breakpoint (`components/layout/header.tsx`), so a floating-window width gets a
compact layout for free, with every route still reachable — a second layout
would be one more thing to keep in step for no gain. Second, do not add reading
UI to `desktop/src/renderer/`; the only thing that belongs there is the frame
(the title bar and the region picker — the desktop sidebar and the app's settings are the site's own, see `docs/desktop-companion.md`). Full reasoning:
`docs/desktop-companion.md`.

**The companion's video player is the extension's, on a `chrome.*` adapter.**
`desktop/src/main/extension-host.js` serves `extension/` unchanged and runs
`background.js`, the offscreen document and the player as Electron windows;
`desktop/src/main/preload/extension.js` is their `window.chrome`. Do not copy
or fork a player file into `desktop/` to make something work there — extend the
adapter instead. The trap is the other direction: a `chrome.*` call the
extension starts using and the adapter does not implement fails *quietly* in the
desktop app (it rejects with "not available in Kazura Desktop", by design, so
the streaming-only calls in `background.js` do not kill it). Add it to the
adapter in the same change. Full detail: `docs/desktop-companion.md`.

**The companion's text bridge is one protocol declared in two files.**
`desktop/src/shared/messages.js` (host) and `client/src/lib/desktop-companion.ts`
(page) hold the same constants and must change in the same commit. The page is
remote content, so its preload exposes *nothing* — no `contextBridge`, no
`ipcRenderer` — and the crossing is `window.postMessage`, the way a Chrome
content script talks to a page. The failure mode when the two drift is silent:
captured text stops arriving, with no error on either side. The host also
**holds** recognised text until the page announces `quick-reader-ready` (or
`word-lookup-ready` on `/word-lookup`), because
a grab can land during a page load or while the user is signed out, and text
that vanishes with no error is the worst available outcome.

**Google Lens has no OCR API, so `lens.js` speaks the protobuf Chromium's own
Lens overlay sends** — a `LensOverlayServerRequest` to
`lensfrontend-pa.googleapis.com/v1/crupload`, with field numbers from
Chromium's `components/lens/proto/` in one named table. The older HTML route
(`lens.google.com/v3/upload`, scraping `AF_initDataCallback`) answers 403 and
was deleted; `windows-ocr.js` stands behind Lens as a second engine. When it
does break, set `debugDumpResponses` to `true` in `settings.json` (there is no
control for it anywhere) and read the dump. Related and just as silent: **the CSS-to-physical-pixel
conversion for a crop happens exactly once**, in `capture.js`, with a factor
*measured* off the captured image rather than read from `display.scaleFactor`.
Scaling twice reads the wrong pixels instead of failing.

**`MediaRecorder` cannot encode to WAV, and passing an unsupported `mimeType`
throws at construction rather than falling back.** Netflix's mining recorder
(`NetflixTabRecorder` in `offscreen.js` — see the next entry) constructs with
`{ mimetype: "audio/wav" }` — mistyped (lowercase `t`), so the browser silently
ignored it and recorded its own default (WebM/Opus) while the code went on to
label the result `audio/wav` anyway. Every Netflix-mined card's audio file was
therefore WebM bytes under a `.wav` name — unplayable in anything that trusts
the extension over the content. The fix read the real negotiated type off
`mediaRecorder.mimeType` (or the delivered chunk's own `.type`) instead of
asserting one. The same mismatch existed server-side: `routes.py`'s mined-card
upload hardcoded `audio/wav` as the S3 `Content-Type` regardless of the
filename's actual extension — it now derives the content type from the
extension instead. The rule still binds every recorder that remains
(`offscreen.js`'s per-cue and whole-track captures): keep the reported type and
the file extension (`extForMime` in `mining.js`) derived from what the recorder
actually negotiated, never asserted.

**Netflix mining records the tab through the Working Addon's own sequence,
and keeps the TTS reading as the fallback for an empty recording.** Netflix's
audio and video are both EME/DRM-backed, and a first port of this recorder
(September 2026) came back with empty audio and black frames from two hosts —
the offscreen document and a real extension tab named as `consumerTabId` — so
the capture was dropped for a while in favour of TTS alone. It is back as a
closer port of Migaku's Netflix path, and the pieces that were missing the
first time are the ones to keep: `ENABLE_NETFLIX_AUDIO_CAPTURE` holds the tab
stream **once per tab** and reuses it for every card (`ensureThisTabIsRecording`;
`netflix-status` is how `background.js` learns the tab is already held, and a
failed segment stops only the `MediaRecorder`, never the stream);
`injected.js`'s `netflixCapture` seeks through **Netflix's own player API**
with the seek deferred until `getBusy()` clears, pauses first, waits for the
player to finish loading and for playback to actually resume before recording
begins (`NETFLIX_SEEK_THEN_PLAY`), and hides the player chrome for the
screenshot (`NETFLIX_HIDE_VIDEO_UI`, restored on the next pointer movement);
the tab screenshot is PNG, cropped with the letterbox math from a player-data
snapshot taken **before** the seek; and `body.kazura-is-recording` hides
Kazura's own overlay and pop-up while it records. The recording still
replays the cue in real time under the viewer; a video they had paused is
paused again and put back at the cue's end afterwards
(`repositionAfterRecording`).

`captureNetflixMedia` (`mining.js`) wraps that and decides the card's audio:
whatever the recorder returned when it has any bytes, otherwise
`synthesizeNetflixMedia` — the cue **spoken by TTS in the language being
learned** (`FETCH_SENTENCE_TTS` → `/api/sentence-tts`, `method: "sentence-tts"`),
with any screenshot the recorder did produce kept alongside it. It speaks
`card.sentence` — the display string the card itself carries, not `cue.text` —
so the audio matches the card and lands on the same `tts` row the reader's own
sentence audio would. Word audio is untouched by any of this: it is still
`fetchWordAudioCached` (Forvo first, `/api/word-tts` otherwise) and still
whatever the card editor's picker is set to. A TTS failure degrades to a media
warning rather than stopping the mine, the way a failed screenshot does
elsewhere. A refused `tabCapture` is the one error that propagates, so the
caller can ask for permission and replay the mine.

`/api/sentence-tts` exists because `/api/quick-reader/sentence-tts` answers the
same question only for a line that already has a `sentences` row to look up by
hash, and a subtitle cue is tokenized in the browser and stored only if someone
presses the gloss or the robot. Both routes, `/api/translation-tts` and
`pre_learn_export`'s audio specs key the `tts` table the same way — plain
`sha256` of the RAW text plus the content language, never NFKC-normalized — so
the same line spoken on two surfaces is one cached synthesis. `_tts_for_text`
in `routes.py` is that shared body; keep new text-to-speech routes going
through it rather than re-deriving the key.

The recorder lives in the offscreen document (`NetflixTabRecorder`), not in a
recorder window — there is no `netflix-recorder.html`. Subtitle reading, word
status, the pop-up and the gloss are untouched by any of it.

**A bare `document.querySelector("video")` fallback finds whichever `<video>`
happens first in DOM order, not the one actually playing.** `content.js`'s
`runMine` / `runMineForEdit` picked the mining target with
`document.querySelector("video.html5-main-video, video")` — a YouTube-specific
class with a bare `video` fallback for everyone else, Netflix included. Netflix
routinely has more than one `<video>` on a watch page (autoplaying preview
thumbnails in "Because you watched" rows are the common case), so that fallback
could silently grab the wrong element: a screenshot cropped against the wrong
`getBoundingClientRect()`/`videoWidth`/`videoHeight`, or a `playbackRate` read
off an element nobody was seeking. Meanwhile `pageCall`'s SEEK/PLAY/PAUSE were
correctly hitting the *right* video the whole time, because `injected.js`'s
`getVideoEl()` already scopes to the player container per site
(`.watch-video--player-view video, [data-uia="video-canvas"] video, video` for
Netflix). `content.js`'s `getMainVideoEl()` now mirrors that same lookup, so
an isolated-world DOM query and injected.js's MAIN-world one resolve to the
same element. Any new call site that needs "the video actually playing" should
use `getMainVideoEl()`, never a bare selector.

**A parse's word statuses are a snapshot; the extension's word-state store is
the live answer.** `is_known` / `is_blocked` / `is_learning` / `is_pre_learned`
/ `should_underline` are computed on the server when the sentence is fetched,
and the video surfaces cache a window of parsed lines around the playhead — so
the moment a word's status changes, every *other* cached line containing that
word is wrong. Silent for an underline; destructive for mining, because the
toggle above would then be asked for the state the word is already in and would
remove it, undoing the graduation that just happened.

`extension/word-states.js` holds the four `user_words` arrays for one (user,
language) in memory and mirrors them into `chrome.storage.local`;
`KazuraWordStates.apply(parsed)` re-derives those five arrays from the store
immediately before a line is painted or mined. So a cached parse never goes
stale and there is no invalidation to get right — `content.js` and `player.js`
used to throw the parse away and refetch it after a graduation, which also
spent a Gemini quota unit (the parse route is metered) to rediscover a status
the client already knew.

Three rules hold it together:

- **The store is loaded for the language the lines are PARSED in** (the caption
  track's), not `prefsLanguage()` — a parse's `base_forms` are lemmas of that
  language's `dictionary_base_words` rows. `apply()` refuses a parse from
  another language rather than reporting every word as unknown. The video and
  mining *preferences* still key on the account's language; the two answers are
  different on purpose.
- **background.js is the only writer of the mirror.** Every mutation goes
  through `TOGGLE_WORD`, whose response carries the whole updated `user_words`
  row, and background writes that back — so a wrong mirror can only survive
  until the next round trip. Surfaces update their own memory optimistically
  (`localToggle`, `ingestRow`) but never the mirror, which keeps one order of
  writes and makes the server's answer always the last one.
- **Optimistic flips go into the store, never into a parse.** A repaint
  re-derives from the store, so a flip written only to the parse would be undone
  by the very repaint meant to show it. The word pop-up keeps its old in-place
  flip solely as the no-store fallback (signed out, or the lists never loaded),
  which is also what `apply()` degrades to — the server's booleans, exactly as
  before this store existed.

**`apply()` writes the resolved lemma back into `base_forms`.** On a locally
tokenized cue `base_forms[i]` starts as the *surface* form, and `apply()` asks
the lemma index to turn it into a lemma. The winner is written back into the
array, and that write-back is load-bearing: the pop-up's Base Form row, the
word-state toggle and the mined card all read `base_forms`, so resolving there
is what makes them all send 食べる instead of 食べました. It is idempotent — a
resolved lemma resolves to itself next paint.

**The website holds the same lists, the same way.**
`client/src/lib/word-states.ts` is the browser-side twin of the extension
store: same endpoint, same derivation (`resolveWordStatus` ↔ `apply`), same
"optimistic writes go to the store, the server's row is the last word" rule. It
lives in the React Query cache rather than in a module global, so it gets
focus-revalidation and devtools for free, and `WordSegment` paints from it.

It was not a correctness fix there — both readers kept themselves honest by
*refetching* — but that reconciliation performed repeated server work for a
state the client already knew. Sentence endpoints are now cache-first: complete
rows return before quota accounting, Quick Reader charges Gemini only on a
miss, and the dedicated video cue endpoint is not quota-counted. Both readers'
old refetch-on-toggle paths are gone; `onWordUpdate` went with them.

The two copies (extension and website) do not talk to each other — the
extension's mirror lives in `chrome.storage`, which the website cannot read.
Each is corrected by the server on its own writes, and both revalidate when
their window regains focus, so a change made in one shows up in the other on
the next focus rather than instantly. Bridging them properly would mean routing
the website's toggles through `externally_connectable`, which is not worth the
coupling.

**`scrollIntoView` scrolls every scrollable ancestor**, not just the nearest one.
Using it inside the YouTube card dragged the whole YouTube page. `content.js` has
`_scrollListTo` / `_scrollListIntoViewNearest` instead.

**OPFS is origin-scoped**, and Chrome partitions third-party storage, so an
iframe does not bridge it. Cross-origin sharing needs explicit messaging.

**Streaming *mining* is tab-capture only** — this is narrower than it used to
read, so the distinction matters. Do not add source-media download or
player-deciphering code to the per-cue mining path (`mining.js`'s
`captureYoutubeTabMedia`). Chrome requires a user
invocation before `tabCapture` can open a stream, so the toolbar permission
prompt and automatic mine replay are part of that product flow, and a several-
second clip has no real download to fall back to anyway. Caption *generation*
is the opposite of mining here for both streaming sites — YouTube and
Bilibili both download the actual source audio (see below) rather than
capturing tab audio in real time, and neither has a tab-capture fallback: a
video the download fails on simply gets no generated captions.

**A credentialed fetch against a wildcard-CORS response is silently thrown
away by the browser, not by the server.** Bilibili's video CDN answers a
DASH audio segment with `Access-Control-Allow-Origin: *`, which the Fetch
spec forbids combining with `credentials: "include"` — so a request that
includes cookies gets a perfectly good response from Bilibili and then has
that response discarded by the browser's own CORS check, which reads from the
caller as an opaque failure indistinguishable from the URL being dead.
`KazuraSiteAudio.downloadBilibiliAudio` (`site-audio.js`) sends credentials
only on the initial playurl API call (which needs the account's cookies) and not
on the per-track CDN fetch that follows.

**YouTube caption generation does not decipher anything, and `ensureInnertube`
installs no eval shim.** The audio for a video with no captions comes from
`source-audio.js`, a port of the Working Addon's tiers in its order minus one:
SABR replay (`sabr-replay.js`, replaying the player's own media requests
audio-only) first, and the 16x media-buffer capture
(`audio-capture-background.js` + the `mgk-*` scripts, behind a one-time
consent) when that returns nothing. The Working Addon's middle tier — DASH
download through youtubei.js's `.download()`, which evaluates the
signature/n-parameter transform extracted from YouTube's own player script —
was ported once (a `Platform.shim.eval` hook forwarding the code to a
sandboxed `yt-decipher-sandbox.html`, a four-client ladder, a muxed-stream
ffmpeg fallback) and then removed in favour of the two tiers above, which need
no cipher and no stream URL. Two findings from that round still matter if
anyone reaches for it again: YouTube refused the Working Addon's own `TV` and
`TV_EMBEDDED` clients outright with playability verdicts (September 2026), and
youtubei.js's transform code carries a top-level `return`, so it runs only as
a function body, never under `eval`. The history around this section has the
full version.

`ensureInnertube` (`injected.js`) is therefore caption reading's alone:
`fetchCaptions` forces `fmt=json3&c=WEB` and appends a BotGuard-minted PoToken
(`getPoToken`); YouTube answering with an empty 200 means the token was
rejected or missing, and `GET_TRANSCRIPT_INNERTUBE` picks it up from there,
trying each InnerTube client's `getInfo()`/`getTranscript()` in turn — no
signature deciphering, no eval shim. `content.js`'s `injectPageScript()` loads
`vendor/bgutils.bundle.js` then `vendor/youtubei.bundle.js` before
`injected.js` on YouTube (only) so `window.BG` / `window.Innertube` exist
first, and `sabr-replay.js` on its own ahead of them. Do not add a shim or a
download path back onto that session.

**A rung of a fallback ladder must not log its own failure — only the rung that
runs out of ladder does.** BotGuard hands back `PMD:Undefined` or `VM not found`
whenever YouTube rotates its challenge payload, timedtext answers the resulting
tokenless request with an empty 200, and the InnerTube transcript fallback picks
it up. When each step warned as it went, one recovered caption load printed three
separate failures, and `chrome://extensions` collects `console.warn` into the
same panel as real errors — so a page that worked looked broken. The convention:
a step that has somewhere to fall back to carries its reason forward in the value
it returns or throws (`getPoToken`'s message rides the
`EMPTY_CAPTION_RESPONSE (PoToken: …)` string, `itError` rides the empty-state
detail), and only the terminal branch logs, once, with the whole chain in it.

**`mineAudioWindow` is async, and every call site has to await it.** The cue
padding is an account preference (`mining_pad_start` / `mining_pad_end`) rather
than a constant, so the window is derived from a `chrome.storage.local` read.
It looks like a pure function of the cue and reads like one at the call sites —
it is not.

**A quick mine and an editor mine of the same cue produce different clip
lengths, on purpose.** `mineAudioWindow(cue, forEditor)` adds
`MINE_AUDIO_EDIT_HEADROOM` on each side for the editor and records where the
standard window sits inside the result as `card.trimStart` / `card.trimEnd`;
`openMiningCardEditor` seeds its trim handles from those rather than from the
clip's own bounds. Reading the editor alone suggests the handles always start at
full width, which is true only for clips from the real-time recorders — those get
no headroom, because unlike ffmpeg they pay for every extra second in wall-clock
time.

**Closing the card editor rewinds the video to the mined cue's start.** Both
video surfaces do it — `rewindToCueStart` in `content.js` (all three streaming
sites) and the same-named function in `player.js` — and both do it whether the
card was saved or the edit was cancelled, because it is the capture and the
minute spent in the editor that moved the viewer away from the line, not the
outcome. It is a seek only: a video that was paused stays paused, and auto-pause
is re-armed (`_autoPauseCueIndex` / `autoPauseCueIndex` back to `-1`, and the
player also drops any pending `replayStopAt`) so playing on from there stops at
the end of the line the way the first pass through it would have. Quick mines
deliberately do **not** rewind — they take a second and hand the line straight
back.

**Sending a mined card is not part of the gesture.** Pressing "Send to Anki"
in the card editor (and a quick mine's capture finishing) is the end of the
user's decision; everything after it — trimming the clip, base64-ing a
screenshot and up to four audio files, the translation-TTS fetch, AnkiConnect's
several sequential round trips — is machine work, and it used to hold the modal
open over the video for seconds. `sendMinedCardInBackground`
(`extension/mining.js`) takes the finished card, closes the surface immediately
and reports through a toast (`.smce-toasts`, `word-popup.css`) that outlives
both the editor and the word pop-up, either of which may be gone by the time
Anki answers. That toast is the save glyph and nothing else — no
plate, no sentence — and only the ring around it changes: a spinning amber
circle while the card is in flight, a checkmark badge once it has landed. One
icon in two states reads as *this card* progressing, where a colour-changing
dot only read as "something happened", and a panel of chrome over the video to
carry three words was furniture rather than report. The label stays in the DOM,
clipped, so the `aria-live` region still announces it. Two cases put the panel
and the words back (`-error`, `-detail`): a failed send, and a success that
still carries a warning — a card that lost its screenshot, an Anki setup
notice — because an icon cannot say *why*, and those are the only messages here
the user has to act on. Two rules make the background send safe and both are
load-bearing:

- **Deliveries are serialized** through `queueMineDelivery`. Mining again while
  one is in flight is now the normal case, and two cards talking to AnkiConnect
  at once would race `ensureAnkiCollection` into creating the same deck and note
  type twice.
- **The card is written to the local queue before the send** and removed only
  once it has landed in Anki or on the server. Nothing holds the user on the
  page any more, so a tab closed or navigated mid-send would otherwise drop the
  card silently; queued, the mined-cards window's "Send to Anki"
  (`flushQueueToAnki`) picks it up. The snapshot is retaken after the editor's
  media step, because trimming renames the clip (a trimmed cue is a `.wav`
  whatever it was cut from) and a safety copy naming files the store no longer
  holds is not a safety copy.

The word's graduation (`toggleMinedWord`) fires on the press, deliberately ahead
of the delivery: mining the word is what says the user has met it, all three
destinations count, and the repaint belongs to the gesture that asked for it.
Early is the right way to be wrong there — the only send that would take it back
is one whose card is sitting in the local queue waiting to be retried anyway.
The mine-count badge is refreshed twice, on the press and on the delivery,
because the send queues the card as it starts and drops it again once it lands.

The editor reads its fields off the overlay while it is still mounted and leaves
the media work to the background step — `resolveWordAudio` included, which reads
one of those fields but only ever queries the editor's own (by then detached,
still live) DOM.

**The pickaxe prewarms on `mousedown`, and only work that is safe to throw
away may go there.** The gesture is not known until the 200 ms double-click
window closes, so `prewarmMining` starts the card-independent parts of the mine
early: the `FETCH_WORD_AUDIO` round trip (keyed on base form + language, and
wanted by both mine paths, so it is never wasted) and AnkiConnect's
`version`/`deckNames` handshake, which otherwise would not start until the
editor overlay mounts — after the capture. The capture itself is deliberately
excluded: it seeks and plays the video and writes blobs to IndexedDB, so a
speculative one would have to be visibly undone on the gesture that turned out
to be the other one. Neither prewarm caches a failure, so Anki being started
between the press and the editor is not remembered as "not connected".

**`minedWordForms` exists so the prewarm and the mine agree on the base form.**
It is the cache key for the prewarmed word audio; if the two derived it
differently the cache would never hit and the fetch would quietly run twice
instead of failing loudly.

**`tsconfig.json` sets no `target`**, so it defaults to ES5 and `for…of` or
spread over a `Map`/`Set` fails with TS2802. Use `Array.from` / `.forEach`.

**`npm run check` is clean** — it was not always (this note used to record ~19
pre-existing errors around `user.lastLanguage`), so a new error is yours. Run
`npm install` first: a bare checkout has only `typescript` in `node_modules`,
and `tsc` then reports three missing-type-definition errors that say nothing
about the code.

**The Quick Reader is cut in the browser; only meanings are bought.** It is the
local route's fifth surface and its only non-video one. A paste is split
(`/api/quick-reader/split`), cut by `extension/tokenize-local.js` — the same
file the four video surfaces paint from — swept for free against every row
anyone has already parsed (`/api/quick-reader/cached-sentences`), and painted
with the reader's own vocabulary and free readings. None of that costs a
request to the model or writes a row. Meanings are then bought one sentence at
a time: the **focused sentence and the one after it** go through
`/api/quick-reader/gloss-sentence`, which takes the browser's tokens as given
and returns a gloss and a reading for each plus the sentence translation. It
used to send *every* sentence of a passage through
`/api/quick-reader/parse-sentence`, a metered call each, which was the whole
latency of the page.

There is **no robot on this page**. The "Re-parse line" control was removed, so
a line the local tokenizer got wrong stays as cut and nothing here re-cuts it;
the escape hatch lives only on the video surfaces. The route it pressed,
`/api/quick-reader/reparse-sentence`, is still served and no client calls it,
and the parse responses still carry `llm_reparse_available`, which this page
ignores — if a re-cut control ever returns, draw it from that flag rather than
from a client-side copy of the whitespace-language list.

Three things about it that are not obvious:

- **The auto-gloss is metered, unlike `/api/video/gloss-cue`.** A viewer
  presses a fuzzed gloss to buy one; this page glosses on *focus*, so
  arrow-keying a pasted novel would otherwise be an unbounded number of
  unpressed calls. A failure (an exhausted quota, usually) suspends it for the
  rest of the passage and says so in the status line, rather than firing one
  doomed request per sentence as the reader scrolls. The passage stays readable
  either way — the words, their lemmas and the reader's own vocabulary are all
  local — so the status line is a note rather than an error state.
- **The content hash is computed client-side** (`contentHashFor`, sha256 over
  the raw trimmed line — what the server hashes, not the NFKC display form).
  Under this route most sentences have no `sentences` row to read one off, and
  the gloss call, Listen and the audio cache are all keyed by it.
- **`/api/quick-reader/sentence-tts` accepts the text.** It looked the line up
  by hash and 404'd without a row, which under this route is most of them — so
  Listen would have depended on a Gemini call having happened first. With no
  row it takes the text from the client and checks it against the hash; that
  check is load-bearing, since audio stored under a hash its text does not
  produce would be served to every later reader of the real line.

Two things in the pop-up wait for the gloss, and both are honest about it. The
**frequency stars** come from the parse's `frequency_community_dictionary`,
which `word_state_arrays` fills — so a locally cut sentence shows no "Common"
pill until it is glossed. (The video surfaces fill theirs from a free
`/api/word-frequencies` call on click instead; this page has not been given
that, because the sentence under the pointer is the one being glossed anyway.)
The other is **the Pickaxe**. Mining saves a word against its sentence's
`sentences` row, and a locally cut sentence has no row and no `sentence_id`
until it is glossed. `WordSegment` already draws an empty slot rather than an
inert button when `sentenceId` is missing, so this needed no change — and since
clicking a word selects its sentence, which is what triggers the gloss, the
control fills in a moment later. A word in a sentence the reader never focused
cannot be mined until they focus it. Do not work around this by letting a save
invent a row: `sentences` rows are shared and content-hashed, and the saved
row's snapshot columns exist precisely because a parse it points at can be
re-parsed by anyone.

**The website hosts the local route, with hooks rather than forks.**
`analyzer.js` gained a `configure({ send })` transport hook exactly like the one
`lemma-index.js` already had, and `kiwi-sandbox.js` chooses `self` over
`window`/`parent` so one file is both the MV3 sandbox frame and a module worker
on the site — MV3 needs the frame for embind's `new Function`, kazura.io
sends no CSP, and a worker keeps Kiwi's Viterbi off the thread drawing the
reader. Hosts: `client/src/lib/analyzer-host.ts`,
`client/src/lib/local-tokenize.ts`. One rule differs between them: the
extension awaits the lemma table for every language (the probe path makes it
nearly free), while the website has nothing to prime from and a table is a full
build — 5.18 million keys and ~14s for Spanish — so it awaits the table only
where the table *chooses* the tokens (Mandarin) and otherwise paints first and
folds the lemmas in when it lands (`resolveLocalLemmas` in
`client/src/lib/word-states.ts`). The site also warms the Japanese/Korean
analyzer at load for the studied language, which is the one place it spends
bandwidth speculatively: without it those two languages cannot be cut into
words at all, so the Quick Reader would have nothing to paint.

**Reader audio is local-first and has one strict priority pipeline.** Binary
audio lives in the browser's Cache Storage (`client/src/lib/audio-cache.ts`),
not `localStorage`, which is string-only and too small for media. As soon as a
sentence paints, the reader fully downloads and persists its sentence TTS,
then resolves and persists every real token's first-choice word clip (the first
Forvo pronunciation, or Kore TTS when Forvo has none). Only after both stages
finish does an idle task fetch following-sentence TTS, followed by those
sentences' word clips. A generation guard stops stale lazy work after a page
turn. Cache keys use NFKC lemma + language, with the parsed surface as fallback.

Quick Reader runs the same pipeline over the selected sentence and the next
one (`fetchQuickReaderSentenceAudioBlob`, through
`/api/quick-reader/sentence-tts`), and its play button reads from the same
cache. Every sentence has a content hash from the moment it paints now — the
page computes it rather than waiting for a parse to return one — so the gate is
no longer "parsed or served from the cache"; the raw line travels with the
request so an unglossed sentence can still be synthesized.

**Its two halves now qualify on different things, because only one of them is
keyed by a lemma.** Sentence TTS needs the content hash, which is final at
paint time, so it warms immediately. Word clips are keyed by lemma and fall
back to `/api/word-tts`, which *synthesizes* under that key against the TTS
quota — and a locally cut whitespace-language sentence carries the surface form
in `base_forms` as a stand-in, so warming it buys a metered clip for
`hablamos` and then buys `hablar` again once the lemma table folds. So the word
half waits for lemmas that are final: `localLemmasAreFinal` (the three CJK
languages, resolved at cut time — Japanese and Korean by the analyzer, Mandarin
because it does not inflect), the table having folded for the other eight, or
the sentence having been glossed. The focused sentence is glossed within a
moment, so this is a short delay rather than a withheld feature — and for
Russian and Hindi, which have no lemma table at all, the gloss is the only
thing that ever settles it. Sentence keys are language + content hash on both pages, so a line
heard in one is a local hit in the other. The window is deliberately two
sentences, not the whole paste: a TTS miss is quota-metered, so warming further
ahead would spend on lines the user may never play. One difference from the
reader: a failed sentence prefetch (quota exhausted, say) does not stop the
word clips behind it.

`client/src/lib/word-audio.ts` owns the one word resolver and player.
`useForvoPronunciations.playFirst` (the pop-up's primary, non-dropdown speaker)
and `playSelectedWord` (the word navigator's speaker) both call
`playWordAudio`, so neither control builds a separate network-backed `Audio`.
The pronunciation list still fetches metadata when the pop-up opens and can
play a specifically selected alternate recording. WordSegment queries are not
started merely by painting the sentence; that would race the word tier ahead
of the higher-priority sentence TTS.

**The reader's ← / → navigator selects without automatically speaking.**
Stepping onto a word opens its pop-up through the `isSelectedForWordNav` effect
in `WordSegment`; its bottom-right speaker (or Space) is the explicit playback
gesture and cuts any word audio already playing. `wordAudioSeqRef` invalidates
a resolve that was still in flight when something newer took over, so a slow
lookup cannot start playing after the user has moved on.

**The selection IS the open pop-up, however it was opened.** Both readers hold
it as one `wordSelection` — (sentence, token index) — and `WordSegment` reports
its own panel opening and closing through `onOpenChange`, so a word opened by a
click claims the selection exactly as an arrow press does. That is what makes ←
/ → continue from the word on screen instead of restarting at the first word of
the sentence, and what makes the dock's speaker (and Space) play the word the
reader is actually looking at. With no pop-up open *either* arrow opens the
sentence's first word rather than ← opening the last; the arrows and Space are
therefore live whenever a pop-up is open, whether or not the word-by-word
toggle is on. A close gives the selection up only if it is still that word's —
stepping on closes the old panel *after* the new one has claimed it, and every
word segment mounts closed, so `WordSegment` stays silent until it has been
open once.

`document-reader.tsx` and `quick-reader.tsx` carry the same block and have to
move together; the parts that can be shared already are (`wordLookupFor`,
`lib/word-audio`).

**A word in the reader is two gestures, and the pop-up deliberately waits
200ms.** `WordSegment` handles `pointerdown` rather than click, on touch and
mouse alike. One press opens the pop-up and plays nothing; a second press within
`DOUBLE_PRESS_MS` (200ms) plays the word and the pop-up never appears at all —
"what is this word" and "how does it sound" are separate questions, so the audio
gesture does not also put a panel over the sentence. That means the open cannot
be optimistic: it is scheduled on the first press and cancelled by the second
(and on unmount, since the sentence can change under it).

The wait is what makes the delay invisible. The first press prewarms both
outcomes: `prefetchDictionaryLookup` resolves the lemma through the session memo
in `dictionary-store.ts` (`memoLookupLemma` / `peekLemma`), and
`prefetchWordAudio` reads the clip through the same persistent audio cache used
by the priority pipeline. Normally both are already local by the time the user
presses; this remains a user-gesture fallback for an unusually early action.
The dictionary memo is dropped whenever `rememberInstalledIds` sees the
installed set change, or `rememberDictionaryOrder` sees the priority order
change, because either is what changes a lemma's answer — the second decides
which dictionary leads it.

Radix would otherwise fight the whole arrangement: see the word-pop-up section
of `CLAUDE.md` for the two toggles that have to be suppressed. The `P` / `A`
hover hotkey is unchanged, and the video surfaces keep their own
click-to-toggle behaviour.

**The reader has one view mode, and `single_sentence_view` is now vestigial.**
Single-sentence view is the only mode the reader offers — the toggle is gone
from both the website's Settings page and the extension popup, and
`document-reader.tsx` no longer reads the preference. The column still exists
(with whatever value each row last held) and `POST /api/user-preferences` still
accepts `singleSentenceView`, so an extension build older than this change can
keep writing it without erroring; nothing reads it back. `MultiSentenceView`
keeps its `singleMode={false}` branch, but nothing selects it. Don't wire a new
surface to the column expecting it to mean anything.

**Reader dock buttons never hold a colour.** The bar at the bottom of the
reader (`.reader-dock`) is a row of neutral controls: no hover fill (see the
rule in `client/src/index.css`), no primary-painted play button, and no filled
state on the translation toggle while a translation is showing — the
translation on screen is what says it is on. The entire feedback for a press is
`.reader-dock-btn-flash`, a ~260ms wash of the accent at low opacity driven by
`useDockPressFlash`. It is deliberately time-based rather than `:hover`/
`:focus`-driven: both stick after a tap on a touchscreen, and a stuck highlight
reads as the button having latched rather than having been pressed. If a dock
button ever needs to show state, find another channel — colour there now means
"you just clicked this".

The Quick Reader (and so the desktop companion, which embeds it) renders the
same dock — it imports `BottomNavigationBar` from `document-reader.tsx` rather
than keeping a bar of its own, which had drifted into a full-width strip with
outline buttons and the position count inside it. Position is not a dock
control on either page: the reader shows "Sentence N of M" under its title and
a progress bar on the bottom edge of its sticky header (where it is the
header's only divider — there is no border line), and the Quick Reader shows the same pair above
its sentences. Change the dock once and both pages follow.

**The dock is centred on the body column, not on the window, and `--body-inset`
is how it knows the difference.** It is `position: fixed` (`.reader-dock-layer`
in `client/src/index.css`), so nothing in the flex row that holds the sidebar
can centre it — a viewport-wide layer centres it on the *window*, which puts it
half a sidebar left of the text it controls. `App.tsx` marks the shell
`app-has-sidebar` on every route that draws one, which sets `--body-inset` to
the sidebar's own width (`4rem`, `15rem` from `md` — keep those in step with
`.site-sidebar`'s `w-16 md:w-60` in `components/layout/header.tsx`), and the
layer starts there. The routes that hide the sidebar — the document reader,
Pre-Learn results — leave the variable unset, and the `0px` fallback is the
old full-width behaviour, which is the right one there.

The offset is a couple of pixels of wrong on a maximised browser window and
unmissable in the desktop companion, where the collapsed 64px rail is a sixth
of the window: that is the surface this was found on. The layer also wraps
`wrap-reverse` with a `0.5rem` row gap, so when the word-by-word navigator's
second pill will not fit the column it moves *above* the main pill instead of
off its edge — the narrowed column reaches that case at the companion's 360px
minimum width, and the layer is anchored by its bottom, so plain `wrap` would
push the second row off the bottom of the window.

**The dock and the word pop-up have no outline on the dark scheme.** They
separate from the page by tone (`index.css`, beside the flat-chrome rules);
eReader - Contrast keeps the line, because there both are white on white,
and the extension's `.swp` keeps it because it lies over video, not a page ground.

**The word pop-up is squashed between the window's top edge and the dock.** It is
380px tall where there is room and shorter where there is not, never clipped by
the window and never over the dock's pills. `useWordPopoverPlacement`
(`client/src/lib/word-popover-placement.ts`) picks the side — above the word if
the whole panel fits, else whichever side has more room — and measures the dock
into Radix's `collisionPadding`; the height is capped at
`--radix-popover-content-available-height`. The side is not left to Radix's flip:
flip only asks whether the panel fits, a squashed one always does, and it would
stay squashed after a resize had opened up the other side.

**The reader's header toggle is painted in a fixed layer, not in the header.**
It collapses the header, so rendering it *inside* the header meant it had
nowhere to live once collapsed and jumped to the viewport corner. It is now its
own `fixed inset-x-0 top-0` row that repeats the header's `container mx-auto
px-4 py-3`, so it lands on the same pixel in both states, and the header row
holds an empty `w-10 h-10` box where it would have sat. The glyph is the *double*
chevron — lucide's `ChevronsUp` / `ChevronsDown`, whose paths are exactly
`DOUBLE_CHEVRON_SVG` in `extension/content.js` (the YouTube card's collapse
button); the local player draws the same shape as `ICON_DOUBLE_V`. It points up
while the header is showing and down once it is hidden, so the icon always shows
what clicking it will do — same convention as the video surfaces, which rotate
one glyph 180° instead of swapping two.

**The sidebar's sections are Read, Tools and Progress, and the apps add to them.**
Read is Library, Quick Reader and Create Material; comics and webtoons are
sections of the Library, not rows. Tools is Pre-Learn and Dictionary, with Bulk Align
Subtitles last on the desktop. Both apps also get a Watch section (Watch Video)
above Read. A new row goes in the section for what the user does there, not for
which host draws it. The footer holds the language picker, Downloads and Settings.

**The Library is one page with a section per kind of content, and the kinds live in
different places.** `/r` (`pages/assisted-reader.tsx`) lists Books, Comics,
Webtoons and Text, and New Document asks "What will you be reading?"
(`components/new-content-dialog.tsx`) before opening that kind's own dialog.
Books and Text are both server documents, told apart by `content_type`, which the
server sets from the filename a paste is uploaded under (`pasted-text.txt`; keep
it). Webtoons (`lib/webtoon-library.ts`) are rows on the account, per language.
Comics (`lib/comic-library.ts`) are references kept on the device. Comics and
webtoons open only in the two apps, so the website draws neither section and
greys their boxes.

A webtoon is an address and the last page read on that site. The OCR Reader
opens it from `?webtoon=<id>` and saves (`PATCH /api/webtoons/<id>`) each page the
browse pane rests on for a second, but
only on the entry's own site, and not the first address the host reports: that
can be the page the pane was left on last time, from before the entry's loads.

**The sidebar's mobile rail is a different list from the desktop one.** Below
`md` the sidebar collapses to a 64px icon rail (`w-16 md:w-60`, every label
`hidden md:inline`), and three destinations — Pre-Learn, Saved and Vocabulary —
are pulled out of that list into a hamburger group that sits directly above the
footer's divider. They are rendered twice in `header.tsx`: once `hidden md:*`
in their normal nav positions, once inside the collapsible group under
`md:hidden`. Add a nav row and you have to decide which of the two lists it
belongs to; change one copy's route or label and change the other. The
hamburger carries the active highlight for the routes it hides, and a
`location` effect collapses it after a link inside it navigates.

The group and the footer share a single `mt-auto` wrapper on purpose. Two
sibling elements that both set `margin-top: auto` in a flex column *split* the
free space between them rather than each falling to the bottom, so giving the
hamburger its own `mt-auto` would strand it mid-rail. Because the wrapper's
bottom edge is what is pinned, expanding the group grows it upward into the
free space and the divider below does not move.

**Reader text size scales via a CSS variable on `:root`, not props.**
`--reader-text-scale` (`client/src/lib/reader-text-scale.ts`) is set on
`document.documentElement` at startup (`main.tsx`, from the device store) and
again on every drag tick of the Settings slider, and the sentence text / word pop-up read it back through
`text-[calc(<base-rem>*var(--reader-text-scale,1))]` classes. The pop-up is
Radix-portalled to `<body>` on open, which escapes any ancestor's React tree
and local CSS scope but not `:root`, so a root-level custom property is the
one thing both the in-page reader text and the portalled pop-up can read
without threading the value through props. Follow the same pattern rather
than prop-drilling if another setting needs to reach the pop-up.

**Colour scheme and reader text size are device-local, and that is the one
split in the settings model.** Everything else the Settings page writes is
`user_preferences` (per user and language); these two are not, because each is
about the screen being read rather than the account — a laptop read at night
should not drag a desktop into eReader - Contrast, and a phone's 200% text is
not a setting a 27" monitor wants. They are also not per-language, for the same
reason: the screen does not change when the language does.

The scheme lives in `localStorage` under `kazura-color-scheme`, written by
`ColorSchemeProvider`, which has always held that copy — until the move, the
preferences row was a *second* writer that raced it on every page load and won,
which is what produced the scheme flash. Reader text size lives beside it under
`kazura-reader-text-size` (`loadReaderTextSize` / `saveReaderTextSize` in
`reader-text-scale.ts`). Both are read synchronously before the first paint —
that is the whole point of moving them — so a blocked or throwing
`localStorage` degrades to the default rather than to a blank page, and both
sides swallow.

The extension has no scheme at all. Its surfaces are one flattened greyscale
token block, and the popup's Color Scheme select was removed with the column:
it wrote the shared row, and device-local storage is per-origin, so it could
not reach kazura.io even if it were kept. The card's overlay used to stamp
`dataset.theme` from the same value and no extension stylesheet ever read that
attribute; that stamp is gone too. Do not add a scheme control back to the
extension without giving its stylesheets real `[data-theme]` blocks first — a
control that stores a value nothing reads is worse than no control.

**Only the two greyscale schemes are offered.** The cream Default, warm Dark
and black-and-white eReader keep their token blocks in `index.css` but are
retired from the picker, and a legacy stored value maps on the way in —
`ereader` and `bw` to `contrast`, anything else to `mono` — in
`normalizeColorScheme` (`color-scheme-provider.tsx`), which is now the only
reader of the stored value. That normalization used to sit in `header.tsx` on
the way out of the row; with the row gone, nothing else stands between
localStorage and the `<html>` class. Adding a scheme touches three places in
one commit: the token block in `client/src/index.css`, the `ColorScheme` union
and class list in `color-scheme-provider.tsx`, and the picker in `header.tsx`.
There is no longer a server validation or a CHECK constraint to update.

**Both schemes are drawn from one UI spec.** `extension/ui-tokens.css` (copied
byte-for-byte to `client/src/ui-tokens.css` and `desktop/src/renderer/` by
`tools/sync_ui_tokens.py`) declares eight neutrals, `#101010` to `#F0F0F0`, and
the semantic tokens built on them; eReader - Contrast redefines only the
semantic tokens, over paper white. `client/src/index.css` maps the shadcn names
onto the semantic tokens ONCE, on `.color-scheme-mono, .color-scheme-contrast`
— on the scheme selectors and not on `:root`, because a `var()` inside a custom
property is resolved where it is declared, and on `:root` it would freeze the
dark values before the contrast class could change them. Every extension and
desktop stylesheet keeps its own token names as aliases of the same file. Full
spec, contrast table and type scale: `docs/design-system.md`.

There is no hue anywhere in the chrome. The palette-class remap below is
written once for both schemes and reads `--status-quiet`, `--status-loud` and
`--status-wash`, so a Tailwind palette class still used inline
(`text-red-600`, `text-emerald-500`, `border-green-500`, …) lands on a spec ink.
The brand gradients and fills components used to hard-code are tokens
(`--hero-gradient`, `--logo-gradient`, `--book-edge`, `--coverage-fill`,
`--hero-accent-text`, `--discord`) for the same reason. A new hard-coded colour
anywhere breaks the spec silently, so prefer a token, and a new hue is
confirmed with the user first (see `CLAUDE.md`).

**Images, video and canvas are no longer quantized.** The `#mono-quantize` and
`#contrast-quantize` SVG filters in `client/index.html` used to collapse every
image to the scheme's six (or three) inks. They were removed when the spec
landed: an image is content rather than chrome, the chrome has no hue for it to
clash with, and the quantize posterized thumbnails and covers into blotches.
That also retired the comic-page exemption that existed only to escape it.

**The flag SVGs keep a half-strength hue on every scheme and every surface.**
`.flag-svg` in `index.css` carries `filter: saturate(0.5)` and nothing else — no shadow, glow or ring — and
the extension's four flag surfaces (`popup.css` `.lang-flag`, `mined.css`
`.lang-flag`, `player.css` `.playerlang__flag`, `content.css` `.s-flag-icon`) and the desktop aligner's `.flag`
carry the same `saturate(0.5)` over their existing `opacity: 0.8`, where it
replaced a `grayscale(1)`. The reasoning: a flag is a national mark and not UI
accent — it is the one element on the page whose whole job is to be recognised
at a glance — and the one hued graphic the chrome itself draws. Half saturation is what keeps the exception from becoming a licence:
recognisable, but quiet enough to sit beside monochrome chrome. Three
consequences. The value lives in six files and is one decision, so change
them together. `filter` does not compose across rules, so the site's dark
variant (`.color-scheme-dark .flag-svg, .color-scheme-mono .flag-svg`) repeats
the saturate alongside its glow rather than inheriting it, and eReader -
Contrast deliberately falls through to the base rule because its ground is
white and the glow would be invisible there. And this is the only exemption:
an image, a thumbnail or a chart that wants a hue is still the confirm-first
question in `CLAUDE.md`, not a second precedent. The
scheme used to live only in `localStorage` — the extension popup wrote the
column and nothing on the website ever read it — so the Settings page now
loads and persists it like every other preference.

**Settings live where the user expects to manage that surface.** The website's
Settings page still owns website reader preferences. The extension popup owns
extension-wide settings: language, YouTube/video behavior, reader
mirrors, dictionaries, and the SRS - Vocabulary Mining block. The YouTube card's toolbar (top of the overlay, a bar
like the local player's, collapsible to a bare chevron) owns caption source and
track selection: a Primary Subtitle dropdown (None, real tracks, or generate
from audio — it opens on **None**, see the trap above), a Secondary Subtitle
dropdown (None, or translate the primary text — greyed out until a primary is
loaded, and itself on None until then), and a language flag. The
local player has no flag in its bar: its study language is picked on its Files
page, and a web video has no such page. To the right of those dropdowns sit two controls,
in this order on both the card and the local player: the **robot**, which is the
only way to ask for the line's full annotated parse and therefore the only thing
that writes it to the database (lucide's `Bot`, the same glyph as the reader's
re-parse control; disabled once the line is parsed, pulsing while it is in
flight), and the **cog**, which opens the shared video settings panel — see
below. In the desktop companion the player has one more, left of the robot: the
**align button**, which retimes the primary track against the audio and shifts
the secondary by the same amount
(`docs/desktop-companion.md`, "The align button").

The exception is the settings that describe *how the reader reads*, which have
to mean the same thing on all three surfaces. Those live in `user_preferences`
(per user **and** language) and are set from the website's Settings page:

| Column | Setting | Honoured by |
|---|---|---|
| `hide_underline` | Hide Text Underline | reader, Quick Reader, YouTube card, local player |
| `hide_reading`, `word_by_word` | reading aids | reader, Quick Reader |
| `video_pause_after_line`, `video_pause_on_hover` | video controls | YouTube card, local player |
| `reader_pause_audio_on_popup` | Reader audio/popup interaction | reader |
| `mining_translation_tts` | Generate translation-language TTS for mined/exported cards | saved-sentence export, pre-learn export, all three mining surfaces |
| `mining_unknown_target`, `mining_pre_learned_target`, `mining_learning_target` | Where a mined word goes, one destination per starting state (`NONE`/`LEARNING`/`KNOWN`) | all three mining surfaces |
| `mining_pad_start`, `mining_pad_end` | Seconds of audio kept either side of a mined cue (0–3, tenths, default 0.3 each) | every mining capture path, via `mineAudioPads()` |

The "SRS - Vocabulary Mining" block is the exception to the exception: it is set
from the *extension* popup's Settings rather than the website's dialog, because
mining is an extension activity — but it is stored per user and language like
the rest, since the website's exports honour the TTS flag too. Both export
dialogs read it through `useMiningTranslationTts`
(`client/src/hooks/use-mining-translation-tts.ts`) instead of carrying their own
"Add Sentence Translation TTS Audio" / "Add Vocab Definition TTS Audio"
checkboxes, which were four separate answers to one question — and no answer at
all for a mined card, which has no dialog.

A mined card gets that audio at **delivery** time, not at mine time. The
screenshot and the cue clip come out of the user's own video and exist nowhere
else, so mining has to capture them there and then; the spoken gloss and
sentence meaning are derived from text the card already carries and are cached
server-side by content hash, so they are fetched when the card actually goes to
Anki. `loadTranslationTtsMedia` (`extension/mining.js`) is the one place that
reads the preference, and the two delivery paths both call it —
`deliverCardToAnki` (`extension/mine-anki.js`, which is where the local queue,
the YouTube card and the mined-cards window all meet) and `exportMinedApkg`, the
offline `.apkg` path. So the audio never has to be stored in IndexedDB or in
`mined_media` on S3, and a card mined *before* the setting was switched on still
picks it up when it is sent.
Those describe what a mine *means*, so no surface gets its own answer:
`minedWordDestination` (`extension/mining.js`, mirrored in `background.js`) is
the single rule, and the player's mined-cards pane no longer carries a "Mined
word goes to" picker.

The three graduation settings are one dropdown each — Unknown, Pre-Learned and
Learning — rather than toggles with a qualifier, because "don't graduate" is
just another destination (`NONE`) and a toggle plus a target was two controls
answering one question. One trap they have to respect:
`/api/user-words/toggle` really toggles, so asking for the state a word is
already in *removes* it. `minedWordDestination` therefore returns `""` for
Learning → Learning rather than un-learning the word.

`user_preferences` rows are keyed per user **and language**, so surfaces that
share a setting have to agree on which language they mean. They all use the
*account's* language (`users.last_language`), which is what the extension
popup's Settings writes. Keying the video preferences by the caption track's
language instead — which is right for glosses, and is what `popupLanguage()` in
`content.js` still reports — meant watching an English-subtitled video read and
wrote a different row from the one the popup's switches were writing, and the
two silently disagreed. `prefsLanguage()` in both `content.js` and `player.js`
is the one answer to that question.

The extension reaches them through `background.js` (`GET_USER_PREFS` /
`SET_USER_PREFS`), which mirrors the row into `chrome.storage.local` under
`kazura_prefs`. Surfaces paint from that mirror on their first frame and
re-stamp live from `storage.onChanged`, so a flip in the card's cog reaches an
open player tab without a reload. Adding another shared setting means touching
all of: the column, `upsert_user_preferences`, the POST validation, the Settings
page (`pages/settings.tsx`), `document-reader.tsx`, `quick-reader.tsx`, and `prefsFromRow` in
`background.js`. Both website pages also listen for a `<name>Changed` window
event the Settings page dispatches, so a flip applies without a reload.

### Signed out, two routes show the Get Started page

The front page has no form. Its **Get started** (`/start`) opens
`client/src/pages/get-started.tsx`, a page of its own with none of the app behind
it, in two steps: the language, then the username and password (`ENTRY_ROUTES`
in `client/src/App.tsx`). The front page has no Sign in button: a returning user
presses "Already have an account? Sign in" on the first step. `/sign-in` opens
the page on that side. There is no guest account: nothing works until the
account exists. The account is created first and the language saved second, so if
the second fails the page stays open on the language alone, and `AppLayout` shows
that same step, on any route, to an account with no language. The desktop
companion still opens on a bare sign-in panel (`login.tsx`), whose look this page
shares.

### Opening a document is one loading state, and the batch window waits

`document-reader.tsx` runs two reads on mount: an index-less
`fetch-sentence` that answers "which sentence is this document resumed at",
and a `useQueries` batch of five around `batchStartIndex`. `batchStartIndex`
starts at 1 and is only moved onto the resume sentence once the first read
comes back, so for one commit the batch window points somewhere the user did
not ask for. Letting it fetch and paint there produced the flash the reader
used to open with: sentence 1 appeared, was replaced by a "Loading sentences…"
line when the window moved, and the real sentence arrived third.

`batchInitialized` is the fix and is doing two jobs — it is the once-only guard
on the init effect (which must not re-run after manual navigation) *and* the
`enabled` gate on the window query. Both are set in the same commit as
`batchStartIndex`, so the request never sees the default window. The five
visible sentences now arrive from one contextual SQL lookup, saving four HTTP
requests per page. Note that a disabled
React Query reports `isLoading: false`, so the loading state has to test
`!batchInitialized` itself rather than leaning on `isSingleSelectedLoading` —
otherwise the gap paints "No sentences available".

The whole approach to the first sentence — document read, window placement,
sentence fetch — is one `showLoadingState`. The reader shell renders
immediately with `typedSentenceData` optional-chained throughout; the sentence's
slot holds a `.reader-skeleton` wipe (`index.css`), the header title and
position hold two small ones, and `BottomNavigationBar` takes `disabled` to sit
at half opacity with `pointer-events: none`. The keyboard shortcuts read
`controlsLockedRef` and go inert for the same span, since every one of them acts
on a sentence that is not on screen yet. There is deliberately no full-page
loading return any more: each one was a layout the page had to swap out of.

`.reader-skeleton` is the website's copy of the extension's mine-card skeleton
(`.smce__skel` / `.sntc-skel` in `word-popup.css`) — same wipe, same 1.4s, but
built from theme tokens because this surface has four colour schemes and the
extension only ever paints on dark. Under `.color-scheme-bw` the animation is
off: e-ink ghosts under anything that loops. If the treatment changes, move both.

### The cog is one component, both video surfaces

`extension/video-settings.js` + `video-settings.css` are to the cog what
`word-popup.js` is to a word click: one panel, opened identically by the
streaming card (`content.js`) and the local player (`player.js`). It carries
three sections, in this order — Translation line, Playback (the two pause
switches) and Subtitle display (sizes, plate opacity, the player's Shift subtitles,
reset position):
what appears on screen at all before how big it is. Each host passes
accessors rather than values, because the same setting is stored differently on
each: the card keys its subtitle sizes by site (`youtubeSubScale`,
`netflixSubScale`…) while the player uses the bare names.

It opens in the top right corner under the bar, **with nothing behind it dimmed
or blurred**: most of what it changes is the subtitle, and a centred, blurred
modal meant setting a size without seeing it. The backdrop is still there,
invisible, to close the panel on an outside press and to keep that press from
YouTube. Its rows are the site's Settings page's.

Translation line is *two* show/blur/hide controls, not one: `translationMode`
("Lines with new words") is the default, and `translationModeNoUnknown` takes over on a line whose words
the user has already marked known or ignored. Which one a cue gets is decided
per paint by the host, from `KazuraWordStates.hasUnknownWords(parsed)` —
never from the parse's own booleans, for the reason the whole store exists (a
word graduating changes the answer on every cached line at once).

**An undecided line takes the more CONCEALING of the two modes, and the blur
itself is applied with no transition.** Both are about the same failure. That
call returns `null` while the cue is not tokenized yet or the word-state store
has not loaded, and falling back to `translationMode` there painted a line
destined for "blur" plainly for a frame or two first; the `transition: filter`
that used to sit on `.-blur` itself then ran on the way *in* as well, adding
120ms more of legible text. Between them a short translation was readable every
time — a free glimpse of exactly what the mode exists to withhold. Concealing
late is the only mistake that costs anything here (revealing late is invisible),
so `translationModeFor` ranks the three modes by concealment
(`TRANSLATION_CONCEALMENT`: off > blur > on) and takes the stricter of the two
while undecided, and the transition lives on the `:hover` rule alone so only the
deliberate reveal fades. `translationModeFor` and the `.-blur` rule are each
written twice — `content.js`/`content.css` and `player.js`/`player.css` — and
all four move together.

Two of those are not local at all. Both translation modes live in the one
`kazura_player_opts` key **both** surfaces write, so a flip on one lands on
the other through `storage.onChanged`; each side takes only those keys out of
the changed object, and back-fills the second from the first for options saved
before the split. The two pause switches are account
preferences, so they round-trip through `background.js` and match what the
extension popup's Settings shows — the switch even paints back whatever the
write returns, so a failed save snaps back rather than lying.

The panel's own close is `.swp__close` copied across — a bare X in the top-right
corner, no box — since dismissing this and dismissing a word pop-up are the same
gesture on the same surfaces. It is a child of `.svs`, not of the `.svs__scroll`
element inside it that actually scrolls, so it stays in that corner (and clear of
that element's scrollbar) rather than scrolling away on a short player.

The card re-renders its overlay wholesale, so it calls `build()` and appends the
result inside its own `render()`; the player mounts once and uses
`open()`/`close()`. Same DOM either way.

### The arrow keys step by subtitle line, and have to be taken by force

Left/Right move a line at a time on all four video surfaces — the local player
(`installCueHotkeys` in `player.js`) and the streaming card (`installCueHotkeys`
+ `KazuraOverlay.stepCue` in `content.js`, so YouTube, Bilibili and Netflix).
Right goes to the next line's start; Left restarts the current line, or steps
back one if you are within `CUE_REPLAY_GRACE` (0.4s, declared in both files —
keep them equal) of the line's own start. Without that window you could never
replay a line: Left would always skip past it.

**Left is a replay, not a bare seek.** It runs the replay button's own action on
the line it lands on — `playCueToItsEnd` in `player.js`, `playLineToItsEnd` in
`content.js`, the functions the toolbar button now calls too — so the line plays
from its start and stops `AUTO_PAUSE_LEAD_S` before its own end, with the words
still on screen. That stop is what makes the key repeatable: pausing that far
short of the end leaves the playhead well outside `CUE_REPLAY_GRACE`, so the
next press resolves to the *same* line and hears it again, however many times
you press it. Before this, Left seeked and left playback as it found it, so
re-hearing a line was a press and then a play, and a second press stepped
backwards instead of repeating.

Two consequences worth keeping: Left is the only direction that *replays* —
Right is a step to the next line's start with no stop point of its own — and
each press re-arms "Pause after each subtitle line" for that cue
(`autoPauseCueIndex` / `_autoPauseCueIndex` back to `-1`) so the replayed line
stops at its end the way the first pass through it would have. Left before the
first line still just rewinds to the top — there is no line back there to
replay — and on the card that case still falls through to the site's own seek.

**Right resumes a paused video, and only a paused one.** A step forward from a
stopped line — "Pause after each subtitle line" has fired, the hover pause
holds it, a Left replay ran out — is a request to hear the next line, not just
to look at it, so both surfaces start playback after the seek when the video is
paused. A playing video is left playing, and nothing is ever paused by Right.
In the player that is `video.paused` checked right after the seek, and the
`play` listener in `enableHoverPause` releases the hover's claim on the pause
as it does for any other resume. On the card the state comes from the last
`GET_TIME` sample (`_lastPlaying`), and the resume is sent as `PLAY` with the
seek target in its payload — one round trip to the page world, for the same
reason the replay branch hands `PLAY_RANGE` the seek rather than issuing a
`SEEK` first — with `_hoverPaused` cleared by hand, since the card has no
`play` event to hear. Right also drops any pending `replayStopAt` in the
player: a stop point left by a Left replay belongs to the line just left, and
with playback resumed it would pause the new line on its first frame.

**The player has to take focus back from the native controls**
(`keepKeysOnVideo` in `player.js`). Once a native button such as Play has been
clicked, Chromium keeps every key event inside the `<video>`'s shadow tree, so
no listener on the page sees it, capture phase included: the arrows only light
up the button. The click is hidden the same way, so focus returns to the
`<video>` on the control's effect (`play`, `pause`, `seeked`, `volumechange`,
`ratechange`). Not on `pointermove`: that closes the ⋮ menu under the pointer.

Three things about the card's half are not obvious.

- The listener is on **`window`, capture phase**. All three sites bind their own
  arrow handling on `document` or on the player element, and the window's
  capture phase is the first stop on the propagation path no matter who
  registered first — `document` capture is not early enough.
- It calls **`stopImmediatePropagation()`**, not just `preventDefault()`. These
  handlers seek by assigning `video.currentTime` themselves, so preventing the
  default does nothing to them; without stopping propagation you get the
  extension's line step *and* the site's ±5s (YouTube, Bilibili) / ±10s
  (Netflix) jump. That is the symptom to look for if this ever regresses.
- Because propagation stops, the page world's `keydown` listeners never run —
  including the one that releases the autoplay hold. `injected.js` therefore
  releases the hold inside `SEEK` itself, which is right anyway: moving the
  playhead is as deliberate as clicking the scrubber.

On the card, `stepCue(-1)` tells `selectSentence` **not** to seek and hands the
line to `playLineToItsEnd` instead: `PLAY_RANGE` seeks itself, and a `SEEK`
first would only be a second round trip to the page world for the same
playhead.

`stepCue()` returns false rather than swallowing the key when there is nowhere
to go (past the last line, or before the first), so the arrow falls through to
the site's own seek instead of appearing dead. It also estimates the playhead
forward from the last `GET_TIME` sample and writes the seek target back into
that estimate: the watcher only polls every 200ms across a page-world round
trip, so a held arrow would otherwise resolve several presses against the same
stale reading and land them all on the same line.

The mining card editor is exempt while it is open (tested by the presence of
`.smce-overlay`, not by event target — it is a modal), because its waveform trim
handles nudge by 0.05s with the same two keys.

While it is open the editor also takes every key on `window` in the capture
phase (`isolateMiningEditorInput` in `mining.js`), so Space typed into a field
never reaches the player. **A `keydown` listener added to an element inside the
editor therefore never fires**: register it with `input.onKeydown(el, handler)`.

### The line that is drawn and the line that is selected are two questions

Both video surfaces answer them separately, and collapsing them into one is
what made the card's subtitles drift out of step with the video.

- **Which line is playing right now** — `findActiveCueIndex()`, the same
  function by the same name in `content.js` and `player.js`. It returns `-1`
  in the gap between two lines, and that is what the drawn subtitle paints
  from: a line that has finished is hidden (`.s-line-hidden` on the card,
  `.hidden` in the player) rather than left sitting over the video through the
  silence that follows it. YouTube's own caption would have gone by then, and
  ours claiming that moment is what reads as a desync.
- **Which line the viewer is on** — `findSentenceForTime()` on the card, which
  stays on the last line that started instead of ever answering "none". Mining,
  the parse window, the word pop-up and the arrow keys all need an anchor, so
  this one is never `-1` once a line has started. `this._activeIdx` vs
  `this.selected` is that distinction; `_applyLineVisibility()` is where the
  two meet.

Both lookups binary-search the cue array, so both depend on `normalizeCues()`
(`content.js`) having sorted it by start and **clamped each cue's end at the
next cue's start**. Raw YouTube captions satisfy neither: an auto-generated
track routinely runs a cue's `dDurationMs` past the next cue's `tStartMs` —
that overlap is how the rolling two-line effect is drawn — and json3 can
interleave simultaneous cue windows. While the spans overlapped, "which line
is playing" had two valid answers, and the card's old first-match-wins scan
took the *older* one, so the drawn line lagged the audio by the full width of
the overlap (seconds, on a typical ASR track) and re-selected the same stale
line on the next tick, because the scan was anchored on the previous
selection. The player never had the bug: it always took the last cue to have
started.

`normalizeCues()` is also the only place cue text is cleaned (`stripNonSpeech`)
and malformed cues are dropped, and every caption source goes through it — a
real track, the InnerTube transcript fallback, Whisper-generated captions and
the secondary track alike. It no longer stitches cues into sentence-shaped
spans (each cue is its own mining unit), which is why it is no longer called
`splitCuesIntoSentences`.

### "Pause after each subtitle line" stops *before* the line ends

`AUTO_PAUSE_LEAD_S` (0.1s, declared in both `content.js` and `player.js` — keep
them equal) is subtracted from the cue's end, on the auto-pause, on the replay
button and on the Left hotkey alike (the last two are one function per surface —
see the arrow-keys section above). Stopping on `end` exactly pauses on an empty subtitle box,
which is useless for reading back the line you just heard.

Why *before* the end matters is two things, not one: the words have to still be
clickable (the pause is for reading and mining the line), and both replay
gestures read the cue the playhead is inside — pause a hair past the end and a
second press replays the *next* line instead of repeating this one.

Two things make this harder than it looks. The playhead is sampled, not
watched — 200ms in the card's time watcher, an animation frame in the player —
so both surfaces also seek back to the stop point when a sample lands past it
(`STOP_SNAP_TOLERANCE_S` in `player.js`). The player used to sample on
`timeupdate`, which fires about four times a second: a 0.1s lead was then
noticed a quarter of a second late, i.e. after the line had already gone, so
the replay button reliably paused on an empty box. Its `timeupdate` handler
still runs the same check as a backstop, because a background tab throttles
`requestAnimationFrame` to a crawl. The card's replay does not need any of this
— `PLAY_RANGE` in `injected.js` watches its own stop point per frame in the
page world. And on
the card the check has to run *before* the playhead is allowed to select a new
cue: YouTube's cues are usually back-to-back, so by the time a tick sees
`t >= cue.end` the selection has already advanced, and testing against the new
cue's end (which is seconds away) meant the pause simply never happened. That
was the bug where the setting looked like it did nothing.

### "Pause on subtitle hover" owns its pause, and gives it back

`video_pause_on_hover` (the column was `video_pause_on_popup`, and the setting
was "Pause when word pop-up opens") stops playback while the pointer is over
the subtitle box and starts it again on the way out. Opening the word pop-up no
longer pauses anything on either surface: reaching a word means the pointer is
already on the box, so the hover has stopped the video before the click lands.

Three rules keep the resume honest, and they are the same in `content.js` and
`player.js`:

- Only a video the hover actually paused is ever resumed. `content.js` asks the
  page world (`GET_TIME`) before pausing, `player.js` reads `currentVideo.paused`
  — hovering an already-paused video must not arm a play the viewer never asked
  for.
- The resume is deferred by `HOVER_RESUME_GRACE_MS` (150ms, declared in both —
  keep them equal) rather than fired on `mouseleave`. The box is a column of
  lines with a 4px gap and the gap is `pointer-events: none`, so sliding from
  the subtitle to its translation genuinely leaves the element for a frame; an
  immediate resume reads as the video stuttering.
- While the word pop-up is open the pause is held, because the panel is mounted
  outside the box (on `<body>` on the card, in `.player__stage` in the player)
  and moving onto it counts as leaving. Closing the panel is what schedules the
  resume.

`POST /api/user-preferences` still accepts the old `videoPauseOnPopup` key as an
alias for `videoPauseOnHover`, so an extension build older than this change
keeps writing the same column instead of erroring.

### Watch time is counted in the page, buffered in the worker, written in batches

`daily_stats` counts seconds of video that were actually **playing**, one
column per location — `youtube_seconds`, `bilibili_seconds`, `netflix_seconds`
(all three from `content.js`) and `local_player_seconds` (from `player.js`).
Every read adds them together: the Stats page shows one "video" figure, and
`Storage.VIDEO_SECONDS_SUM` is the single expression that does the adding, so a
fifth surface means a column and one dict entry
(`Storage.VIDEO_SECONDS_COLUMNS`) and nothing else. The columns stay split
because a per-location breakdown cannot be recovered from a total — the API
hands it back as `videoBySource` for anything that wants it. `reading_seconds`
in the same row is the website reader's separate figure and is not part of the
sum.

The awkward part is that the thing that knows whether a video is playing is a
page that can be closed at any instant, and the thing that can reach the API is
a service worker Chrome kills whenever it goes idle. So it is a three-stage
funnel, and each stage exists to cut the update rate of the one below it:

| Stage | Cadence | Where |
|---|---|---|
| Sample play state, accumulate ms | 5s heartbeat (plus each host's own tick) | `extension/watch-time.js`, in the page |
| Hand whole seconds to the worker | every ~30 watched seconds, and on pagehide / overlay destroy | `REPORT_WATCH_TIME` |
| `POST /api/user/<id>/video-stats` | every ~2 min, or at 300s buffered | `background.js`, from `chrome.storage.local` |

Four things about it are load-bearing:

- **The buffer lives in `chrome.storage.local`, not in a variable.** An MV3
  worker is killed on idle, so seconds held in memory between a report and a
  flush are lost on a routine shutdown. For the same reason the flush is driven
  by a `chrome.alarms` tick (the `alarms` permission exists only for this) — an
  alarm wakes a dead worker, a `setTimeout` does not.
- **Time is wall-clock deltas between samples, capped at `MAX_DELTA_MS`
  (15s), not a count of ticks.** A hidden tab's timers are throttled to ~1Hz,
  so counting ticks would undercount every backgrounded video; the cap is what
  stops a laptop waking from sleep from crediting the whole night.
- **The endpoint is additive and has no idempotency key**, so a client that
  retries a flush it is not sure landed will double-count. `background.js`
  therefore clears its buffer only on a 2xx and merges the batch back in on any
  failure, `AuthExpiredError` included — the seconds wait for the next sign-in
  rather than being dropped.
- **Buckets are keyed by `(date, language, source)`,** because a flush can
  straddle midnight, a language change, or two sites at once. The date is the
  user's **local** day, matching what `document-reader.tsx` posts for
  `reading_seconds`, so both columns of a row split on the same midnight. Never
  take it from `toISOString()`: that is the UTC day, and it hid an American
  evening from the graphs, which end at the local today. `/stats` sends its own
  `today` with the request for the same reason. Rows written before this rule
  are still on UTC days and cannot be re-split. The route folds a batch
  down to one row per `(date, language)` before the SQL: two locations watched
  on one day are one row with two columns raised, and Postgres refuses an
  `ON CONFLICT DO UPDATE` whose own `VALUES` list hits the same row twice.

Signed-out time is not counted at all — there is no row to add it to, and
banking it would credit whoever signs in next.

### The stats graphs are bucketed in the browser, from the daily rows

`GET /api/stats/daily/<id>` sends one row per **active** day with running
cumulative totals, and that is all it sends. Everything the three progress
graphs on `/stats` show beyond that is derived in `client/src/lib/stats-buckets.ts`:

- a **calendar-continuous** axis — every day, week or month in the range gets a
  slot whether or not the user did anything, so a skipped day is a missing bar
  and a flat step in the line rather than a collapsed gap;
- the **per-period amount**, as the difference between the cumulative value at
  the end of one period and the end of the one before, drawn as bars on the
  right axis under the cumulative line on the left;
- the **period itself**, which follows the range dropdown: days for the last 30,
  Monday-to-Sunday weeks for the last 90 (first and last clipped and labelled
  partial), calendar months for all time. In the two rolled-up views the line
  is plotted once per period too, at the period's end, so the line, the bars
  and the hover all read the same slot.

Do not add a server-side aggregation for this. The daily rows are enough to
reconstruct any of the three views, and a second grouping on the server would
be one more place the week boundary (Monday, local time) has to agree.

### Two kazura.io tabs share one OPFS pool by taking turns, and a SharedWorker cannot help

The SQLite bundles are queried through the SAH pool VFS, which takes
*exclusive* sync access handles on its backing files and holds them for the life
of the context that opened them. That exclusivity is per **origin**, not per
tab. A second context opening the same pool name gets
`NoModificationAllowedError: Access Handles cannot be created if there is
another open Access Handle`, and from there it has no dictionaries whatsoever.

The extension never meets this: its worker lives in the single offscreen
document, so there is exactly one by construction. The website runs a dedicated
Worker, which is per tab — and a reader open in two tabs is a completely
ordinary thing for someone reading a book to do. The second tab is
dictionary-less for its whole life: no Dictionary block in the word pop-up, a
dash in every row of Pre-Learn's Definition column.

**The obvious fix is a SharedWorker, and it does not work.** One instance per
origin is exactly the shape the pool wants, and the script loads and answers
messages there quite happily — which is what makes it such an expensive dead
end. But `FileSystemFileHandle.prototype.createSyncAccessHandle` is **undefined
in a SharedWorker**: Chrome exposes OPFS sync access handles to dedicated
workers only. The pool then fails to open with "Missing required OPFS APIs" in
*every* tab, which is worse than the problem. Verified against Chrome 141 by
constructing both worker types and probing the API; do not re-attempt this
without re-running that probe.

Two things did come out of that attempt and are worth keeping in mind:

**Vite only emits a worker chunk for the inline URL form.** `new Worker(new
URL('./dictionary-worker.ts', import.meta.url))` is transformed; hoist that
`new URL` into a variable and it is not, and Vite emits the raw TypeScript as a
plain asset instead. The dev server serves TS on the fly and cannot tell the
difference — production ships a `.ts` file, every browser refuses it with
"Failed to fetch a worker script", and the store hangs on the first call rather
than failing. The store therefore uses the explicit `?worker` query import,
which no amount of refactoring can silently break.

**Nothing on this path may fail silently.** Every layer here degrades into
something that looks like a legitimate answer: the pop-up renders nothing for a
word no dictionary has, Pre-Learn's column treats a miss as an answer by design,
and Settings will list dictionaries as installed off a listing that came back
*failed* rather than empty. `hasAnyDictionary()` used to cache that failure as a
verified-empty store for the rest of the session, so a few seconds of tab
overlap disabled lookups until reload. It now retries, `ensurePool` no longer
latches contention (it clears when the other context goes away), the error names
the cause — "open in another tab of this site" — and the three swallowed catches
log.

**The fix is to borrow the pool rather than own it.** `pauseVfs()` unregisters
the VFS and drops the handles without touching the files; `unpauseVfs()` takes
them back. So a tab holds the pool for the milliseconds an operation needs and
leaves it free the rest of the time, and tabs take turns instead of one winning
for as long as it stays open. Three things make that work, and the middle one is
the non-obvious one:

- **A Web Lock around the whole lease**, not a retry loop. Retrying
  `installOpfsSAHPoolVfs` until it succeeds is the obvious approach and it is
  actively harmful: a failed open can leave handles acquired behind it, so a
  polling waiter starts blocking *itself* — measured, that kept failing for a
  full eight seconds against a pool the other tab had already released.
  `navigator.locks` queues the waiter, attempts nothing until the holder is
  done, and grants it the instant the holder lets go.
- **An idle delay sized from measurement, not intuition.** A warm lookup is
  ~7ms and a lookup straight after a pause is ~10ms, so the lease buys almost
  nothing — 250ms is enough to keep a burst (Pre-Learn's gloss column, a run of
  word clicks) inside one lease while making a tab switch imperceptible.
  Handover measures ~265ms.
- **A bound on the wait.** A tab importing a large bundle holds the lease for
  the whole import — 637ms for 26 MB, and a real bundle is bigger — so a click
  behind it waits rather than fails, but never unboundedly: past 20s it becomes
  the same "busy in another tab" message. Measured, a lookup during that import
  waited 336ms and answered.

Three invariants to preserve if you touch this. **A db object does not survive a
pause**: the release closes every open db, and `openDb` must never be called
across a lease boundary — which it cannot be, since every handler re-enters
`ensurePool` first. And **`activeOps` is what stops a release mid-operation**;
any new path that touches the pool outside the message dispatch has to count
itself in, or a long import can have the VFS pulled out from under it.

And the third, which cost real time to find: **one lock request per context,
however many callers are asking.** `takeLock` checks `releaseLock` to decide
whether the lease is already ours, and `releaseLock` is only set once the grant
has landed — so concurrent callers all see it null and all call
`locks.request`. Web Locks queue per *origin* and do not care that four
requests came from one worker: the first is granted and the other three queue
behind it. Those three are counted in `activeOps`, and both `releaseIfContended`
and `scheduleRelease` decline to release while `activeOps > 0` — so they are
blocked on a lock that is only released when they stop blocking. Nothing breaks
the cycle except the 20s abort, which then reports "busy in another tab" for a
lock this worker held the whole time.

That is not hypothetical: it is what the Vocabulary page's Definition column
did on every load. Its gate opened four lookups at once, three of them died 20s
later, and because the hook did not cache a failure those three words sat as
skeletons for as long as the page stayed open — a "definition that takes ten
minutes" with a single tab open and nothing contended. `takeLock` now shares the
in-flight request through `pendingLock`, and the gate is down to one because the
concurrency was never buying an answer any sooner — the worker is
single-threaded and every operation shares the one pool.

Do not "fix" this class of thing by moving `activeOps` past the acquire so a
waiter stops counting itself: that trades the deadlock for the idle timer
pausing the VFS under an operation that has already been granted the pool,
which is the second invariant above.

`diag` (alongside `ping`) reports the lease state — opened, paused, activeOps —
without acquiring anything, which is how the numbers above were taken.

### The website talks to AnkiConnect itself, and that is not an oversight

Pre-Learn's export dialog offers three destinations: a CSV, an `.apkg` to
import, and **Send to Anki**, which pushes the same deck straight into a running
Anki over the AnkiConnect add-on on `127.0.0.1:8765`. The extension has done
that for mined cards since the local player shipped
(`extension/mine-anki.js`), so the obvious move is to make the website ask the
extension. Do not.

`EXTERNAL_OPS` in `background.js` is an explicit allowlist — three dictionary
reads and a rename — and the comment above it says why: *"arbitrary Anki, auth,
storage, and install operations stay unreachable from website code."* Adding
`ANKI_INVOKE` to it would hand any script running on kazura.io the ability
to drive the user's collection, which is a strictly larger grant than the one
the user gave by installing a browser extension. And it would make a
website-only feature depend on the extension being installed, which pre-learn —
a flow that starts from a document upload — has no reason to require.

So `client/src/lib/anki-connect.ts` fetches `127.0.0.1` from the page. Three
things about that are worth knowing before it looks broken:

- **The user has to authorize the origin.** AnkiConnect checks the `Origin`
  header against its `webCorsOriginList`, which by default holds only
  `http://localhost`. `https://kazura.io` is not on it, and neither is a dev
  server's `http://localhost:5173` — the port matters. `ankiWebOrigin()` reads
  the live location so the checklist in the dialog always names the right one to
  paste.
- **A blocked request and a closed Anki look identical.** The browser rejects a
  disallowed cross-origin fetch without a readable status, so `ankiInvoke`
  reports `unreachable` for both and the checklist covers both fixes. Only the
  explicit `403` AnkiConnect returns on some versions is reported as `cors`.
  Mixed content is *not* the problem people assume: Chrome treats
  `http://127.0.0.1` as a potentially trustworthy origin, so an HTTPS page may
  reach it.
- **The card layout does not live in `client/src`.** `note_type_spec()` in
  `pre_learn_export.py` hands the browser the note type in AnkiConnect's own
  `createModel` shape and `anki-connect.ts` passes it through untouched, so the
  two implementations `tools/anki_note_types.py` version-checks stay two. See
  `docs/anki-note-types.md`.

The route is otherwise the `.apkg` route exactly: same rows, same
`/api/pre-learn/prepare-audio` poll, same `_render_note_rows` mapping them onto
the note type. `POST /api/pre-learn/anki-notes` is `/export-anki` with the deck
returned as JSON — notes keyed by field name, media base64 for `storeMediaFile`
— rather than zipped. Audio is a property of the cards and not of the container,
which is why the dialog's audio checkboxes are live for both Anki routes and
grey only for CSV.

A duplicate is not an error here. `addNotes` answers `null` for a note it
refused, and the overwhelming case is a word the user already exported, so the
rejected notes are re-asked through `canAddNotes`: one it would still refuse is
a duplicate (reported as "already there"), one it would accept failed for some
other reason and is worth showing.

### The Anki connection status is a checkmark or an X, on five surfaces

Five places probe AnkiConnect and report the verdict on one line, and all five
draw the same pair of glyphs: a **checkmark** for connected, an **X** for not.

| Surface | Element |
|---|---|
| Mined-cards window | `mined.html` `#conn-icon`, filled by `mined.js` `probeAnki` |
| Local player's mined pane | `player.js` `buildAnkiStatusRow`, `.minepanel__icon` |
| Mining editor footer | `mining.js` `probeAnkiForEditor`, `.smce__anki-state` |
| Pre-Learn export dialog | `pre-learn-export-dialog.tsx`, lucide `Check` / `X` |
| Vocabulary import's Anki tab | `vocabulary.tsx`, the same pair |

It used to be a green dot and a red one, and the greyscale move broke that
asymmetrically rather than all at once, which is why it survived as long as it
did. On the website the palette remap sends `bg-emerald-500` to `--status-loud`
and `bg-destructive` to the scheme's own `--destructive`: under Monochrome that
is `#CFCFCF` beside `#7D7D7D`, two greys a reader has no key for, and under
eReader - Contrast both are `#000000` — the same black in both states. In the
extension only the connected half was flattened (`--primary-strong` went to 0%
saturation) while `--danger` stayed red, leaving a grey dot next to a red one:
no longer a green/red pair, just two arbitrary inks.

Shape carries it now, which is the trade the rest of the palette already makes —
a status differing from its neighbour by form rather than hue. **Do not
reintroduce a colour to distinguish them**, and do not tint the two glyphs
differently: they take the surface's own text ink and differ only in outline.

A third glyph for "checking" or "not checked yet" is deliberately absent. Those
states leave the box empty — it keeps its width so the line does not shift
mid-probe — because the text beside it already says "Checking Anki…" and a
glyph in a verdict's slot reads as a verdict.

### The extension is exempt from CORS and the website is not, so the bucket is only half-tested

Everything either client downloads at runtime — dictionary bundles, lemma
tables, analyzer models — comes from one public S3 bucket, and both clients
fetch it with a plain `fetch()`. They are not equally exposed to how that
bucket is configured. The extension lists the bucket in `host_permissions`, so
its requests never go through CORS at all; a browser tab on kazura.io does,
and a bucket with no CORS configuration answers it with a response the page is
never shown.

The failure that produces is the least informative one the platform has: an
opaque `TypeError` — Chrome words it `Failed to fetch` — with no status, no
headers and no body, indistinguishable from being offline. So the shape to
recognize is *"the extension installs this dictionary and the website's cog
says Failed to fetch"*: that is not a download problem, it is the bucket
declining to say the site may read it, and no amount of client-side retry
reaches it. `download()` in `client/src/lib/dictionary-worker.ts` catches it and
says so, since the browser's own wording sends people to look at their wifi.

Two consequences worth holding on to. First, CORS is **bucket-wide**, so the
same missing header silently breaks the website's lemma tables too
(`client/src/lib/lemma-index.ts`) — and *that* one fails quietly: `load()`
returns false and Pre-Learn's whitespace languages fall back to a surface-only
map, which is not cached but is also not announced. The dictionary download is
simply the loudest of the three. Second, a header the site cannot read is a
header script does not have: `Content-Length` needs listing in `ExposeHeaders`
or the install progress bar has no total to count against.

The configuration, the `curl` that checks it without a browser, and the
`aws s3api` command that sets it are in the upload step of
`docs/adding-official-dictionaries.md`. Nothing in this repo applies it — it is
bucket state, so a fresh bucket starts out working for the extension and broken
for the website.

### The Japanese and Korean dictionaries are downloaded once and warmed early

Nine of the eleven study languages are painted from a lemma table. The other
two — Japanese and Korean — need a real morphological analyzer, and an analyzer
needs its dictionary before it can cut a single line: 17 MB of IPADIC or 41.6 MB
of Kiwi model. Until `extension/analyzer-assets.js` existed, that download
happened at the moment a user opened their first video of the session, because
both load paths used a plain `fetch()` and leaned on the HTTP cache — evictable,
opaque, and impossible to ask "do I already have this?" ahead of time. The
symptom was the first track of a session sitting unpainted for close to a
minute.

Three things changed, and they are separable on purpose:

**The bytes are stored, keyed by URL.** The Cache API rather than
`chrome.storage.local`, because a 41.6 MB model held as JSON would have to be
base64'd — a third larger, and a string that size to parse on every read. Keying
on the full URL makes this the same cache-invalidation story as the lemma
tables: a replacement model ships as a new prefix in `ANALYZER_ASSET_URLS`
(`analyzers/ko` → `analyzers/ko-v2`) and every client re-downloads; overwriting
bytes at an unchanged URL ships nothing, because every client already believes
it has that URL. `pruneAnalyzerCache()` is what stops a version bump leaving the
superseded 41.6 MB behind forever.

What is stored is the **decoded** body — the bytes `arrayBuffer()` produced,
replayed from a bare `new Response(bytes)`. Storing the original `Response`
would put its `Content-Encoding` in the cache and inflate a second time on read.
That is the same trap as the "do not gzip the Japanese objects" rule in
`tools/fetch_analyzer_assets.py`, one layer down, and it fails just as silently.

**The download is warmed before it is needed.** `background.js` checks on
install, on browser startup and whenever the study language changes. The check
is a Cache lookup and wakes nothing. The download itself runs in the **offscreen
document**, not the service worker: an MV3 worker is torn down on idle and
41.6 MB does not reliably fit inside that, while the offscreen document is
created with reason `WORKERS` and lives until something closes it, which nothing
does. Sharing that realm with the on-demand load path also means they share one
in-flight map, so a video opened mid-warm-up joins the download already running
instead of starting a second.

Warming stores the bytes and stops. It deliberately does **not** build the
engine: a 41.6 MB wasm heap for a video nobody has opened is memory spent on a
guess. That split is why the download's terminal progress frame is `stored`
rather than `ready` — on the load path an engine build still follows it, and a
surface told "ready" would stop reporting a wait the user is still having.

**Three surfaces report it, from one description.** `extension/analyzer-status.js`
owns the wording and the arithmetic; the popup draws a banner with a bar, the
streaming card puts it in its toolbar status line (a pill would cover the very
captions being waited for, in a card that is `overflow: hidden` and four rows
tall), and the local player puts a non-fading pill on its stage. The transport
differs too, and that catch is worth remembering: the popup and the player are
extension pages and receive the offscreen document's `runtime.sendMessage`
broadcast, but **a runtime broadcast never reaches a content script**. The card
polls the service worker once a second instead, which is cheaper than having the
worker enumerate tabs on every chunk.

A failure degrades rather than breaks: words stay clickable and a click still
buys a real server parse, but the line is cut by ICU and stops matching what the
user knows. The popup's banner is the one place it is retryable by hand;
everywhere else it retries on the next startup, the next language change, or the
next video opened in that language.

### The lemma table is built once per browser session, in the offscreen document

The lemma table is the analyzer's counterpart for the other nine languages, and
it has the same problem at a different scale: the Spanish table is 5.18 million
keys — 15 MB gzipped, 148 MB of JSON, about 14 seconds and 2.3 GB of heap to
turn into the `Map` that `lemma-index.js` looks words up in.

For a long time every content script did that itself, on the page's main thread,
on **every page load**. The `chrome.storage.local` cache did not help and made it
worse: it stored the parsed 5-million-key object, so a warm load paid a
serialize in the storage process, a structured clone across the process
boundary, and the full `buildTable` walk again — more than simply re-downloading
the 15 MB would have cost. That was the ten seconds before a subtitle track
became clickable, and it was paid per tab.

The offscreen document is now **the store**. It builds the table in full, once
per browser session, in a context that outlives every tab — the same document
and the same argument as the analyzer above. Everywhere else runs **primed**:
the surface names the strings its track will look up and gets back only those
entries.

| | store build, once per session | surface, per 2000-cue track |
|---|---|---|
| Spanish | ~14 s | ~47 ms |
| Mandarin | ~1.3 s | ~220 ms |

The thing that makes it work is that the probe set is knowable *before* the
table is, and `KazuraLocalTokenize.lemmaProbeRequest()` is the one place that
knows how — differently per route, which is the part that is easy to get wrong:

- **Whitespace languages send their tokens.** `preservingWordTokens` never
  consults the table, so the tokens are a pure function of the text and can be
  computed with no table in hand. This is the case that mattered: every big
  table is on this route, and a film's distinct tokens number in the thousands.
- **Segmented languages send their lines.** For them the table *chooses* the
  boundaries, so the caller cannot know what to ask for; the store walks the
  substrings itself, bounded by the longest key it actually holds — which makes
  the scan exact rather than merely cheap, since a longer span could not have
  matched anyway.

Consequences worth respecting. `transport.prime` is what selects the role: set
is primed, null is the store, and both the offscreen document and the website
null it explicitly — the website because it has no long-lived context to prime
from, so the full build is the cheapest thing available to it. A context that
does neither still gets the full build, so forgetting is slow rather than wrong.
A prime **merges** into what the page already holds, because a page outlives a
track. A **failed** prime is not cached as "no table", so a store that was
mid-build is retried by the next track instead of leaving the language
permanently unlemmatized — the same rule as the analyzer. And `hasTable()` reads
the store's answer rather than the entry count, because a track can legitimately
hold zero of a real table's five million entries.

`background.js` warms the build in `warmLanguageAssets`, behind the analyzer and
ahead of the dictionaries. Skip that and the cost does not disappear, it just
moves onto the first video of the session.

### Shift-drag on a subtitle overrides the lemma, and only for the pop-up

`extension/word-selection.js` is the manual correction for a line the tokenizer
cut wrong. Hold Shift, drag across exactly the string you consider the word, and
the pop-up opens on **that** string rather than on the token under the pointer:
dictionary, pronunciation, community rank, the four word-state lists and the
base form a mined card carries all read it. Both video surfaces bind the same
gesture (`bindSubSelection` in `player.js`, `enableSubtitleSelection` in
`content.js`), for the same reason the pop-up and the cog are shared components.

Eight things about it are load-bearing:

- **It never touches the parse.** `sentences` rows are content-hashed and
  shared by every viewer of the line, and the painted line, an open mining
  draft and the word-state store all hold that same object — so writing a
  correction into `base_forms` would re-cut the line under the user and publish
  one person's opinion of the boundaries to everyone. The override lives on the
  open panel (`selection` in `KazuraWordPopup.open`) and on the card it
  mines (`wordOverride` in `mining.js`), and dies with them.
- **The selection still needs a token.** The override replaces the lemma, not
  the position: the mining paths take a `wordIndex` and the panel has to hang
  off an element. The token the selection covers the most of is that position —
  greatest overlap rather than first, so a drag from the tail of one word into
  the body of the next lands where the user was reaching. A drag that overlaps
  no word token at all (punctuation only) is not a lookup and does nothing.
  When a parse lands under the open panel the anchor is recomputed from the
  SPAN (`anchorToken` against the new tokenization), not carried over by
  `remapIndex`: that follows the old token's start character, which is right
  for a clicked word and wrong here, since a selection cut out of a token would
  follow that token wherever the model's new cut put its first character.
  `remapIndex` stays the fallback for a re-cut with no word token under the
  span at all.
- **A reading is only kept when the span is exactly the token's.** A reading
  belongs to a string, not to a position: the token's kana is not the
  selection's unless the two are the same characters. Half a token, or two of
  them, gets a blank `Reading` field rather than furigana for a word that is
  not on the card. `wordOverride` therefore carries `exact` and not a reading:
  a mine awaits the cue's glosses, and those are what fill `word_readings`, so
  the value has to be read off the parse when the card is built rather than
  snapshotted when the pickaxe was pressed.
- **The meaning is assembled from the tokens, not asked for.** `gloss-cue` and
  `parse-cue` are sent the parse's own tokens (`ensureCueGloss` slices
  `surface_forms` / `base_forms`), never the selection — they are positional
  and share a `sentences` row with every other viewer of the line, and one
  viewer's manual span has no business keying that row. So the override never
  reaches the model at all, and a re-parse (the toolbar robot) upgrades the
  panel around it while the override survives untouched. The meaning of a span
  is instead built from what the model already said about the tokens under it:
  `spanGloss` joins EVERY token the selection touches with " + ", deduplicated
  — not just the anchor's, because a selection covering two tokens is exactly
  the case where the tokenizer split a word, and a card reading "look" for
  "look up" is wrong in a way nobody notices until they are reviewing it. It
  degenerates to the token's own gloss for a selection inside one token, which
  is the common case. The panel and `minedWordTranslation` in `mining.js` read
  the same function, and the card reads it at build time so it picks up the cue
  gloss the mine itself awaited.
- **The four word-state lists are answered from the store, not from the
  parse.** `user_words` holds base forms, so an overridden lemma toggles like
  any other — but the parse's `is_known[]` and friends are about the *token*,
  which is a different word. The panel keeps its own `overrideState` from
  `KazuraWordStates.stateFor` and flips that; the parse is left exactly as
  it was. Same for the frequency pill: the cue's own ranks say nothing about a
  string that is not one of its lemmas, so the panel asks
  `/api/word-frequencies` for the one word (free, read-only, mints nothing).
- **The drag is anchored and driven by us, not by the browser.**
  Shift+mousedown does not mean "start selecting here" to a browser — it means
  "extend the selection that already exists", and on a video page nothing is
  selected, so that base is the top of the document. Clipped to the line by
  `clampToRoot`, that produced a span which always began at the **first
  character of the cue** however far into the line the user pressed, which made
  picking out its middle impossible. Setting a collapsed selection from the
  mousedown handler does not fix it either: the browser applies its own
  shift-extend as that event's default action, after listeners have run.
  `KazuraWordSelection.begin` therefore cancels the default action and runs
  the drag itself — anchor at the press point (`caretRangeFromPoint`, or
  `caretPositionFromPoint` where that is the one on offer), `Selection.extend`
  to the pointer on each move, both ends clamped into the line the same way the
  finished range is. It decides for itself whether a press is its gesture, so
  the hosts can bind it to every mousedown and a plain click, a right-click and
  a shift-drag elsewhere on the page keep their ordinary behaviour. `read` is
  unchanged and still runs on mouseup: this only decides where the span starts.
- **Shift is a mode, and the surface says so.** Nothing about the gesture was
  discoverable while the line still presented itself as a row of buttons: the
  plate offers a grab cursor, every word lights up under the pointer, and a
  drag across that reads as mishandling a control rather than as selecting
  text. `KazuraWordSelection.watchShift` therefore marks the overlay with
  `sntc-shift` while the key is down — the card's `#kazura-video-overlay`,
  the player's `<html>` — and the two stylesheets turn the line into text for
  as long as it is there: an I-beam over the whole plate, and no per-word hover
  wash, since in this mode those boundaries are exactly what is being
  overridden (an open word keeps its wash; that one marks state, not the
  pointer). Held state is resynced from mouse events as well as from
  keydown/keyup, because a video page moves focus into fullscreen elements and
  iframes and a key event delivered there would leave the mode stuck on or
  never turn it on; the class also stays for the length of a drag the key
  started, so releasing Shift mid-drag does not flicker the line back.
- **The drag is forgiving at both ends, and it has to be.** A subtitle is a
  strip of text on a whole screen of video, so the pointer leaves it constantly
  and the press lands just off it constantly. Three things follow. The press
  counts from `PRESS_SLOP_PX` outside the plate — with Shift held there is
  nothing else on the overlay it could be for, and refusing it is worse than
  taking it, since the browser's own shift-extend then runs and silently starts
  the span at the first character of the cue. The pointer is projected into the
  line's box before it is hit-tested (`caretInRoot`), which turns "below the
  plate" into "its last row" and "past the last word" into "the end of that
  row"; hit-testing the raw point returns a caret in whatever the page has
  there, and the document-order clamp then answers correctly only when that
  stray node happens to lie on the same side of the line as the pointer does on
  screen — a node preceding the line in the document but to the right of it on
  screen sent the span back to the first character mid-drag. And the mouseup is
  accepted when it ends a drag `begin` took even if Shift is already up, since
  the span has been drawn for as long as it took to drag it and letting go of
  the key a beat early is not a cancel.
- **Shift is claimed by four handlers and they must agree.** The subtitle box
  is draggable, so both drag handlers stand down on `shiftKey` — their
  `preventDefault` on mousedown would stop a selection ever forming, and
  `begin`'s own mousedown handler is the one that takes that press instead. And a
  shift-drag that begins and ends inside one word span still fires that span's
  `click`, which would open the token's pop-up over the one the user just
  asked for; `KazuraWordSelection.claim()` / `.claimed()` is the timestamp
  that lets the click handler recognise the gesture as already handled.

The reader and Quick Reader are deliberately not wired to this. There, dragging
across a page of prose is how text is copied, and the cue arrives parsed by the
LLM rather than by an in-browser tokenizer — the boundaries being corrected here
are the ones `tokenize-local.js` drew.

### Japanese and Korean paint nothing until the analyzer answers

`Intl.Segmenter` is a real fallback for Mandarin and a placeholder for the other
two. ICU shatters 食べました into 食/べ/ま/した and leaves 한국어를 glued as one
eojeol, so for Japanese and Korean its output is not a worse cut — it is not a
cut. `localParse` therefore returns `null` for a cue the analyzer has not
answered for, and both hosts fall through to their existing "no parse" branch:
the line renders as plain, unclickable text.

The reason it is not merely cosmetic is that **an ICU token is clickable, and a
locally tokenized parse carries the surface form in `base_forms` as a
stand-in** so the word is still toggleable. `user_words` holds `text[]` of base
forms and that array IS the vocabulary identity — there is no id behind it. A
user who marks one of those fragments known writes 한국어를 into their
vocabulary permanently. The known-state painted across the rest of the track is
wrong for the same reason, with no click required.

Waiting costs nothing that was not already being waited for. `analyzeTrack` runs
over the whole track when it is adopted and `tokenizeTrackLocally` awaits it, so
the pre-download window was already unpainted; what this closes is the *other*
two ways ICU reached the screen — a cue the adoption pass never saw (a late
caption, a track swapped mid-load), and an analyzer that failed to load at all.
`analyzer-status.js`'s error copy had to change with it: it used to promise
"words will still be clickable".

Mandarin is deliberately untouched. There ICU plus the lemma table's
longest-first override is the genuine local route, not a placeholder for one.

### `tokenizeTrackLocally` is the only entrance, and the player has six ways in

`tokenizeTrackLocally` is not "a repaint that also tokenizes". It is the single
place that AWAITS the two things the tokenizer needs before it can cut a line:
the lemma table and the morphological analyzer. For the segmented languages
those do not merely annotate the tokens — they *choose* them
(`segmentTokensWithLemmas`, `KazuraAnalyzer`), which is why `localParseCue`
refuses to **cache** a cue tokenized before they land.

It used to await a third, `refreshWordStates()`, and that was wrong: the word
lists are a request to kazura.io, and a track does not need them to be cut,
only to be coloured — which the store's own change callback repaints when they
arrive. Awaiting them put a server round trip in front of the first painted cue
for no gain. They are still the segmenter's *second* authority for Mandarin and
Korean (a span the table does not know is accepted if the user has marked it
known), so their arrival drops the parse cache and re-pumps
(`recutForWordStates`) — about 70 ms for a feature-length track, no request and
no quota, and the cut ends up identical to one made with the lists in hand.

That refusal is what makes a missed entrance invisible rather than loud. The cue
still paints: for Mandarin `localParseCue` hands back ICU's provisional cut
without storing it, so the line looks right, the words are clickable, and
`track.parsed[]` stays empty for the life of the track. Everything keyed off
the cached parse then quietly answers "no": `cueGlossable` says the cue is not
glossable, so the word pop-up drops its fuzzed robot and shows **"No
translation available"** — the reader's copy, on a surface where it is a lie.
Japanese and Korean fail more honestly (plain unclickable text), and the
whitespace languages do not fail at all, because for them ICU's cut IS the
answer and gets cached. So the bug reads as "Mandarin lost its gloss button".

The player has six entrances that establish or change a primary track — a
dropped `.srt`, the Primary dropdown, an in-band track the browser exposes after
metadata, generated captions, a new video file, and a language change — and only
the last one ever called it. `ensureLocalTokenization()` is therefore called
from the overlay's own sync pass, keyed by `(parseGen, track.id, language)`:
every entrance already resets the parse state, `resetParseState` bumps
`parseGen`, and that is what turns a reset into a re-run. A seventh entrance
cannot forget. The streaming card has one entrance (`adoptTrack`) and calls it
directly.

`cueGlossable` and `ensureCueGloss` take the parse the caller is holding rather
than reading `track.parsed[]`, for the same reason: during the load window the
painted parse is one the cache does not have, and it is still perfectly
glossable — `/api/video/gloss-cue` is given the tokens anyway.

### An embedded subtitle track is chosen seconds before it exists

Pulling an embedded track out of a container is `ensureEmbeddedCues` → ffmpeg
`-map 0:s:N`, and that is a **linear demux of the whole file**: the subtitle
packets are interleaved across the entire timeline, so ffmpeg reads and discards
every video and audio packet to collect a few tens of KB of text. Tens of
seconds on a feature film, however small the answer is. WORKERFS keeps the file
out of wasm memory but does nothing about the scan.

`setPrimaryTrack` used to **await that before moving the slot**, which left the
dropdown on the *previous* track for the whole run. The click read as ignored —
which is exactly what makes people click again.

So the slot is committed first and the extraction runs behind it
(`fillEmbeddedTrackInBackground`). That inverts what `pendingPrimaryId` /
`pendingSecondaryId` mean: not "switching to", but "switched, still filling".
They now drive the dropdown's "— loading…" suffix and the overlay's pending
shimmer (the same `.sntc-skel` line that caption generation and subtitle
translation use), and they are what tells a finished extraction whether the slot
is still its to write to.

Generating a translated secondary track (`generateSecondarySubtitles`, and
`translateCurrentSubtitles` on the streaming card) puts the Secondary picker in
that same state without a pending id: `state.translatingSubtitles` reads
"Secondary: Loading…" and greys the button out on both surfaces, because the
track the run will land on does not exist yet — the slot is spoken for, and any
choice made from the menu would be overwritten the moment the translation
arrives. Progress still reports through the overlay's pending shimmer, so
disabling the menu hides nothing. Change one surface and change the other.

A translation can come back **partial** (`missingCount`). What succeeded is saved on
the server, and pressing translate again fills in only the missing lines, so
neither surface may call a partial one finished: both menus offer "Translate N
missing lines" and show the status line. Neither surface translates a
track that is already in the user's own language.

Generating captions from the audio (`generateLocalCaptions`,
`generateCaptions` on the streaming card) holds the **Primary** picker exactly
the same way and for the same reason — the generated track does not exist until
the cues land, and the run assigns the slot itself when they do — so
`state.creatingLocalCaptions` / `this.creatingCaptions` reads "Primary:
Loading…" and greys the button out on both surfaces.

Four things that fall out of committing early, none of them optional:

- **`ensureLocalTokenization` must refuse an empty track.** It memoizes on
  `parseGen:track.id:language`, and cues arriving change none of those three. Let
  it run over the empty track and it records that key forever: the track paints
  fine once the cues land and every cue reports itself unglossable, because
  `track.parsed[]` was never filled. The bail is on `track.cues.length`, before
  the key is recorded.
- **The ffmpeg worker is serial and each run blocks it synchronously**, so an
  extraction resolves in full even after the user has moved the slot elsewhere.
  Everything after the await is guarded on the slot still holding that id.
- **Failure has to hand the slot back.** The late commit used to make a failed
  extraction a clean no-op; now the revert is explicit, to `previousId` if it is
  still around and `NO_TRACK_ID` otherwise, with `state.subtitleError` carrying
  the reason.
- **`needsEmbeddedCues` is narrower than `kind === "embedded"`.** Browser-exposed
  in-band tracks (Safari, via `collectEmbeddedTextTracks`) are also that kind but
  arrive with cues and no `extractable` flag, and image-based streams (PGS,
  VobSub) can never be filled. Both would otherwise commit and instantly revert.

`ensureEmbeddedCues` awaits the one shared in-flight promise
(`embeddedSubtitlesPromise`, see below) rather than a per-track one now, so a
second click, the other picker, or a different track entirely all join the
same run instead of starting one; and the dropdown's item handler still
catches, so an action that throws repaints rather than leaving the bar on a
choice that did not happen.

**Both slots default to "None", and only a picker moves them off it.** A local
file's tracks arrive from three unrelated places — subtitle files sitting next
to the video, in-band tracks the browser exposes after metadata, and the
embedded streams the ffmpeg probe finds — so the old `applyDefaultTrackChoices`
was really picking "whichever source answered first", and it kept changing under
the user as the later two landed. `loadVideo` now assigns `NO_TRACK_ID` to both
(assigned rather than pruned: the Kazura pseudo-track is in every file's
list, so a stale secondary pointing at it would survive a prune into a video it
has nothing to say about), and what remains, `dropMissingTrackChoices`, only
lets go of a slot whose track has gone away. Dropping subtitle files onto a
playing video (`attachSubtitleFiles`) still selects them — that is the direct
result of the drop, not a default.

**But "None" is not shown until the track list is settled.** Defaulting to
"None" made the picker tell a lie for the first tens of seconds of every file:
an enabled dropdown reading "None" claims *these* are the tracks and you chose
none of them, while the probe had yet to add the embedded ones and the shared
extraction had yet to fill them — a user who opened the menu in that window saw
a short list and concluded the file had no subtitles. So both pickers now grey
out and read "Loading…" while `subtitleTracksSettling()` holds, exactly as they
already did for one track being demuxed: probe not yet reported (`probeState`
`idle` or `running`), or any track still `loading` / still needing cues. A
track whose extraction failed carries `extractError` and counts as processed,
or the pickers would never come back — and the `ffmpegSupported()` early return
in `probeWithFfmpeg` has to `refreshBar()` for the same reason, since nothing
else repaints that path.

`ensureSelectedEmbeddedCues`, called from the probe, is now the safety net for a
slot assigned directly rather than through a picker (nothing does that today for
an embedded track, since the pickers route through
`fillEmbeddedTrackInBackground` themselves). It matters because
`selectablePrimaryTracks` deliberately offers embedded tracks before they are
extracted: a slot holding an unfilled one paints nothing, with no way back —
re-picking that track from the dropdown returns early on an id that is already
selected, so the only recovery is to select a different track and then select
this one again.

**`NO_TRACK_ID` is `""`, and so is an idle `pendingPrimaryId`/
`pendingSecondaryId`.** That collision is what made "None" unselectable for a
while: both setters return early on `id === state.pendingPrimaryId`, meant as
"you re-picked the track already being filled", and with nothing being filled
every "None" pick matched it and never committed. The guard now only applies
while the pending field actually holds a track.

The remaining cost was the scan itself, and it has since been taken: every
`extractable` track is now pulled out together, `ensureAllEmbeddedSubtitles`
building one command with every `-map 0:s:N -c:s srt subN.srt` pair rather than
running one such command per track. This is the Working Addon's own approach —
its ffmpeg sandbox does the identical thing — and the reason is not merely
fewer worker round-trips: extracting even one stream from an interleaved
container already costs a full linear read of the file, so the *old* per-track
design was paying that same read again for every track a user tried before
settling on one, which is what turned "switch subtitle track" into a
multi-minute wait. One shared promise (`embeddedSubtitlesPromise`) now serves
every track; `ensureEmbeddedCues` just awaits it regardless of which track or
picker asked. It is still kicked off from the probe's own background flow, not
a click — the concern about stalling `ffmpegClipAudio` (mining's cue-audio cut,
on the same serial worker) is if anything smaller now: the worker is occupied
for roughly one file-read's worth of time regardless of track count, where it
used to be occupied once per track a user actually tried.

The outside-click dismissal in `toolbarDropdown` was registered with
`{ once: true }`, which is subtly wrong for a menu: `once` spends the listener
on the first document click of ANY kind, including one that lands *inside* the
control — the menu's padding, a divider, a disabled row — which dismisses
nothing but leaves the menu open with nothing left to close it. Closing from the
button never spends it either (the handler stops propagation), so each
open/close cycle leaked one stale listener. It is removed explicitly now.

### Hovering a YouTube title translates it, and that is the one place whole-line MT belongs

`extension/title-translate.js` puts a small panel under any YouTube title hovered
with Shift or Ctrl held: the title as written, and under it a translation into
the user's own language — `users.native_language`, see above (`POST
/api/quick-translate` → `GeminiClient.quick_translate`). It runs on every
YouTube page, not just watch pages — it is a content-script entry of its own, mounted on `<body>`, and does
not go through the card in `content.js`.

Three things about it are deliberate:

**The modifier is the feature.** An unmodified hover does nothing. The pointer
crosses dozens of titles on the way to anything on a YouTube page, and every
first translation of a title is a Gemini quota unit. Both Shift and Ctrl are
accepted because neither is free everywhere — Ctrl is the natural key on
Windows/Linux, Shift is the one that does not collide with macOS's Ctrl-click.
On top of that the modifier has to be *held over one title* for
`HOVER_DELAY_MS`, so sweeping across a feed with Shift down spends nothing.

**No source language is sent.** Unlike every other translation path here, the
prompt names only the target. A browse page mixes the learner's target language
with their own, and titles mix scripts inside one line
(`【4K】Tokyo Walk 東京散歩`); naming a source we only guessed makes the model
translate away from it. The prompt's "if it is already in the target language,
return it unchanged" rule covers the case where the guess would have been wrong.

**Whole-line machine translation is correct *here* and nowhere else in the
reading path.** Everywhere else — the reader, Quick Reader, the video card — the
model is parse the line, look up the word, mark what you know, and a one-shot
translation of the whole line short-circuits exactly the work that teaches. A
browse page is the one screen where none of that applies: there is no cue to
parse and nothing to mine yet, only a wall of titles standing between the
learner and deciding what to watch. Do not generalize this panel onto a surface
that has a parse.

`background.js` also caches per (text, target language) in the service worker
(`QUICK_TRANSLATE_CACHE_MAX`), which is what matters for the common case: the
same video appears in the feed, the sidebar and the search results, and
re-hovering it within a session must not spend a second unit or a round trip.

Server-side, `/api/quick-translate` reuses `sentences` / `translated_sentences`
— the same tables the reader's parse-and-translate flow uses — rather than a
table of its own. A row's `content_hash` is the title text; its
`sentence_language` is stored as the sentinel `'quick'` rather than a real
language, because `quick_translate` deliberately never guesses one (see
above), so there is nothing real to key the cache on besides the text.
`sentence_type='quick'` keeps these rows out of the reader/subtitle
pipelines, and `surface_forms` / `base_forms` stay empty since this route
never parses, only translates the whole line. This is what makes the same
title translated by a *different* user, or the same user in a new browser
session, a free lookup instead of a fresh Gemini call — the service-worker
cache above only covers one session.

### Subtitle generation loading state

On streaming sites, caption generation replaces the Primary Subtitle dropdown
value with `Loading` plus a rotating arrow; whole-subtitle translation does the
same inside the Secondary Subtitle dropdown. The subtitle box keeps showing any
real text already available and no longer adds a shimmer placeholder line.

The local player's separate subtitle controls still use their existing pending
placeholder. The mine-card editor skeleton remains defined in `word-popup.css`.

### The YouTube overlay has to outrank YouTube's own player layers

`#kazura-video-overlay` is appended into `#movie_player`, so it competes with
YouTube's chrome in the same stacking context. The numbers from
`www-player.css`, which are what the overlay's `z-index: 65` is chosen against:

| layer | z-index |
| --- | --- |
| `.ytp-chrome-top` (title / share / watch-later) | 58 |
| `.ytp-overlays-container` — `inset: 8px 12px 72px` | 59 |
| `.ytp-chrome-bottom` | 59 |
| `.ytp-progress-bar-container` (delhi-modern) | 60 |
| `.ytp-cards-teaser` | 61 |
| `.ytp-chrome-top .ytp-cards-button` | 62 |
| `.ytp-settings-menu` | 70 |
| `.ytp-tooltip` | 1003 |
| `.ytp-contextmenu` | 2300 |

`.ytp-overlays-container` is the one that actually collides with `.s-topbar`.
It is `pointer-events: none` itself, but its `.ytp-overlay-top-left` /
`-top-right` rows are full-width and their children (the chapter-title pill, the
cards button, the playlist button) set `pointer-events: auto` — so at the
overlay's original `z-index: 35` those pills sat over the toolbar and ate its
clicks, leaving only the topmost 8px (the container's own top inset) live. The
symptom reads as a hover bug rather than a stacking bug because YouTube shows
and hides that row with `.ytp-autohide`: whether a click reached a toolbar
button depended on how recently the mouse had moved.

Stay below 70 so YouTube's settings menu, tooltips and context menu still open
over the overlay. And because the overlay now paints above the player's controls
as well as its top chrome, the draggable subtitle box is clamped away from both
edges (`SUB_TOP_GUARD_PX` / `SUB_BOTTOM_GUARD_PX` in `content.js`, applied to a
stored position as well as to a live drag) — wherever that box lands, it takes
the clicks there, and parking it over the seek bar would make the video
unseekable.

### The toolbar popup's glass is painted, not sampled

`word-popup.css` frosts video for real, with `backdrop-filter`, and that works
because `word-popup.js` mounts into the host page's DOM: real page pixels sit
behind the panel in the same compositing context for the filter to sample.

The toolbar popup (`action.default_popup` → `popup.html`) cannot do this, and it
is a platform limit rather than a styling bug. The browser composites that
window as its own widget with nothing rendered behind its `<body>`, so
`backdrop-filter` is a silent no-op there and a translucent `background-color`
merely reveals the browser's opaque popup backing. Chrome exposes no way to make
that backing transparent.

So `popup.css` fakes it, with the same three ingredients the reader's popover
uses: `--popup-sheen` (the light on the top edge), `--popup-rim` (the inner
hairline, an inset box-shadow) and `--popup-glow` (the soft primary wash off the
top-left, the reader's `.swp__glow`). The glow is drawn as the app bar's own
`background-image` rather than on the shell, because the bar's fill is opaque
and would hide anything painted behind it. Do not "fix" the flat look by adding
`backdrop-filter` and lowering the tint — there is nothing behind it to blur.

**The root element must declare a non-transparent background.** CSS propagates
`body`'s background to the canvas when the root has none, and the canvas is
painted across the whole window with `body`'s `border-radius` ignored — which
flattens the bezel completely. Measured before the `html` rule existed: the
pixel outside the 340px body was identical to the pixel inside it. The shell is
square along the top where it meets the browser and rounded along the bottom, so
losing that radius loses the whole card.

This was once built the other way — no `default_popup`, with the click injecting
an iframe into the page so it could frost the site behind it. It worked in
Chromium under test but not in practice, and it cost a `<all_urls>`
web-accessible `popup.html`, a fallback window for `chrome://` and New Tab, and
an iframe that could not use `window.close()`. If it is ever revisited, note
that `color-scheme: dark` on the root makes Chrome paint an opaque dark base
canvas for a frame, which defeats iframe transparency on its own.

### Subtitle type is sized against the video, and the container costs a wrapper

Both video surfaces size the subtitle lines with `clamp(20px, 3.2cqw, 34px)` (and
`clamp(15px, 2.2cqw, 24px)` for the translation), times the user's scale slider.
`cqw` and not `vw`: the query container is the video box, so the same setting
reads the same on a 854px in-page YouTube player and on a fullscreened one. `vw`
would read the browser window, which on YouTube's default layout is more than
twice the width of the picture — fullscreen-sized captions over a small video.

The card used to use a flat `28px`/`19px` with a 640px media query stepping down
to 20/15px. At YouTube's default width `3.2cqw` is 27px, so the visible size did
not change; it simply stopped being frozen there while the picture grew. The
clamp floors are the numbers that media query used to set, and they now respond
to a narrow *video* rather than a narrow window, so the font-size half of that
query is gone.

**A query container is the containing block for its `position: fixed`
descendants**, and that decides where the declaration can go on each surface:

- The card puts `container-type: size` on `#kazura-video-overlay` itself.
  Safe there because nothing fixed lives inside it — the cog's panel mounts in
  the overlay but draws its backdrop absolutely (`fixed` is a per-host option in
  `video-settings.js`), and the word pop-up mounts on `<body>`.
- The player cannot put it on `.player__stage`, because the word pop-up *is*
  mounted inside the stage and `.swp` is `position: fixed`. Containing-block
  capture would quietly re-anchor and re-clip it. So `player.js` wraps the
  overlay in `.subov-frame` — a full-stage box whose only job is to be that
  container, holding `.subov` and nothing else.

`container-type` also applies layout containment, which creates a stacking
context, so `.subov`'s own `z-index: 5` stops counting outside the frame. The
frame carries that 5 instead: above the film, below the drop target (9) and the
pop-up (10). If a fixed-position child is ever added inside either container,
the fix is another wrapper, not removing the container.

### The player's fullscreen is the page root, never the `<video>`

The native fullscreen button enlarges the `<video>` alone, and an element
outside the fullscreen one is not drawn at all: the subtitles, the word pop-up
and the toolbar all disappeared. So the `<video>` carries
`controlslist="nofullscreen"`, `player.css` hides the greyed-out button that
leaves, and `toggleFullscreen` in `player.js` (our button in the browser's
control strip, F, and a double-click on the film) enlarges `#player-root`.
That button sits right of the three dots and is not an element: `player.css`
pads the strip's panel and draws the icon as the panel's background, and
`bindFullscreenCorner` reads the press off the `<video>`. An element laid over
the corner takes the pointer off the `<video>`, and Chrome fades the strip
the moment that happens. The sizes in `--fs-*` are Chrome's own, small and
large. The root rather than `.player__stage`, because Settings and
Mined cards mount on the root. Anything new that is appended to `<body>` has to
use `document.fullscreenElement || document.body`, as `mining.js` does.

The document reader's fullscreen button follows the same rule
(`client/src/hooks/use-document-fullscreen.ts`): the whole document, since its
pop-up and dialogs are portalled to `<body>`. It is drawn only with a mouse or
trackpad (`pointer: fine`), because a phone's toolbar has no room for it.

### One accent on video, on both surfaces

`--primary-on-video` (player) and `--s-primary` (card) are the same
`hsl(0, 0%, 80%)`, and the word wash both draw with it is the same 34%. They
were not: the player had a brighter `hsl(110, 32%, 62%)` at 32%, so clicking a
word looked different depending on where the video was playing. The page's own
`--primary` is a third value again (`hsl(0, 0%, 60%)`, or Monochrome's
`#CFCFCF` on the splash) and stays where it belongs — on the flat page, where it
is not competing with a picture.

All of those used to be the brand green (hue 110). The extension is now
monochrome to match the site's greyscale schemes: every `--primary*` token in
`player.css`, `popup.css`, `content.css`, `video-settings.css`,
`word-popup.css`, `mined.css` and `title-translate.css` is that green at 0%
saturation and a comparable lightness role, and the brand tile is gone (the app
bar draws the bare mark, as the sidebar does). Every flag SVG sits behind
`filter: saturate(0.5); opacity: 0.8` on its container — half-strength colour
rather than the `grayscale(1)` it used to be, matching the site's `.flag-svg`
rule and for the reason recorded there: a flag is a national mark, not an
accent. The amber/red status pair is unchanged. The toolbar icon, once a
green ink, is now the TwoTone mark (black over cream) — a contrast decision
against Chrome's toolbar, not an accent; see the icon section of `CLAUDE.md`. Do not reintroduce a hue on one surface: the whole point of the
shared tokens is that the two video surfaces and the settings panel move
together.

The same drift had reached the shared word pop-up: `player.css` overrode
`.swp__extra-status.-ok` to the on-video accent, so a mined-card confirmation in
the player was a different colour from the identical panel on YouTube. The
override is gone — the component's own `--swp-primary` answers on both — and the
`-error` override next to it was a no-op anyway (`--danger` and the pop-up's
error colour are both `hsl(0, 50%, 55%)`). Overriding a token inside a shared
component is how these two surfaces drift; if a value genuinely has to differ,
it belongs in the component beside its siblings.

The rest of the plate is now literally the same numbers on both: `0.92`/`0.86`
text-shadow alphas, 7px underline offset, 55% on the learning dash, 120ms word
wash, `min(90%, 980px)` measure, `overflow-wrap: anywhere`, and a default
resting position 72% down — the player used to rest at 50%, dead centre over the
picture, which is the one place a subtitle never sits.

### A surface that is a PAGE wears the site's scheme, not the shared block

The token block at the top of `popup.css`, `player.css` and
`desktop/src/renderer/tokens.css` is the site's **retired** warm Dark scheme.
It survives because two kinds of surface genuinely want it: a toolbar bezel
hanging off Chrome's own chrome, and a control surface lying over moving
picture. Anything that reads as a *page of the app* wants the inks the site
actually paints with, and three surfaces now take them the same way — by
redeclaring the same token names with `.color-scheme-mono` from
`client/src/index.css` and changing nothing else:

| Surface | How |
|---|---|
| the local player's splash | `:root:has(.splashpage)` in `extension/player.css` |
| the companion's title bar | `desktop/src/renderer/site-schemes.css`, with `data-scheme` set from what the site page under it is showing |
| the companion's Bulk Align Subtitles view | the same `site-schemes.css`, following the site it is drawn beside |

The failure this prevents is not subtle and is easy to miss in isolation: on
the warm block a page-shaped surface is visibly *brown*, and it only reads as
wrong next to the thing it is supposed to match. The aligner window shipped
that way, and nobody noticed until it was opened beside the companion's
embedded site view. So when a new companion or extension surface is a page,
reach for the site's scheme file rather than the shared block, and keep all
three in step with `client/src/index.css`.

Two consequences come with it. A window's `backgroundColor` in Electron is a
fourth copy of the ground and has to move too, or the window flashes the old
palette before it paints (`BACKGROUND` in `desktop/src/main/aligner.js`). And
**neither of the site's schemes has an amber or a red**, so a surface moving
onto them loses any status it was marking by hue — worse, Monochrome's muted
ink is the same `#CFCFCF` as its foreground, so "muted versus normal" is not a
distinction either. What is left is `--faint`, the body ink, and
`--primary-strong` with weight, and most statuses are fine on that: the
aligner's running states are drawn exactly that way.

The one place it was not enough is recorded as the product's second
colour exception, beside the flag SVGs: the aligner's **status icons** are green,
yellow and red (`--status-*`, scoped to `.page` in `aligner.css`). They are read
as a traffic light down a column of episodes. That is the shape such an
exception has to have to be grantable at all: a surface kazura.io **never**
renders, tokens scoped so no scheme can see them, a shape that says the same
thing without the colour, and the user asked for it. Anything that fails one of
those is still the question in `CLAUDE.md`, not a precedent.

### The player's top bar takes the overlay's palette, not the player's own

`player.css` opens with the site's dark tokens (`--bg`, `--card`, `--border`,
`--primary`) because the splash, the mining panel and the error card are site
chrome sitting on a flat page. The splash goes one step further and redeclares
those tokens with the site's own Monochrome inks (`.color-scheme-mono`), under
`:root:has(.splashpage)` so the body, the scrollbar and a mining panel opened
from it follow; the shared warm block, kept in step with `popup.css` and the
desktop's `tokens.css`, is what the player view still reads. The **toolbar is not**: like the streaming card's
`.s-topbar` it lies over moving picture, and the two are the same control on two
surfaces, so it has to look like one thing on both.

It used to not, and the reason is instructive rather than careless. Built from
the page tokens the bar came out as an opaque `--bg-2` strip with a 6px blur and
a solid `hsl(30,10%,22%)` rule under it, its dropdown menus flat `--bg-2`
panels, and its cog a filled `--card` chip — every one of those a value chosen
to sit *on* a dark page, so together they read as a panel dropped onto the film.
The card's bar is glass: a 72%-alpha near-black fill under a 14px blur, a
hairline in the *foreground* colour at 18% (so it lightens over dark frames
instead of drawing a black line), brighter text (`hsl(39,20%,92%)`), and buttons
that carry no chrome at all until hovered.

So `.player__bar` declares its own `--s-bar-*` block — fill, blur, border, text,
muted, primary — copied from the `#kazura-video-overlay` block at the top of
`content.css`, and everything inside the bar reads those instead of the page
tokens. Three details are load-bearing:

- **The dropdown menus mirror the bar's glass; the card's flag menu does not.**
  The subtitle pickers are part of the bar's own row of controls, so a menu
  opening out of one should read as the bar continuing, while the card's
  language menu (`.s-flag-menu`) is an ordinary popover and takes the flat panel
  fill, with no backdrop blur. The selected track is marked by a tick on both
  surfaces (`.player__dd-tick`, `.s-dd-item::before`).
- **The accent is the on-video tone** (`hsl(0,0%,80%)`), not the page's
  `--primary`, for the same reason `--primary-on-video` already exists in this
  file: the mid grey goes muddy against arbitrary film.
- **The peek chevron is unscoped.** `.player__peek` exists in the open bar and in
  `.player__peek-controls` over the bare video when the bar is collapsed, so
  `.player__peek-controls` declares the `--s-bar-*` block alongside
  `.player__bar` to reach it. It was scoped to the bar once, with a dimmed
  `rgba(255,255,255,0.5)` underneath for the collapsed case, and the result was
  a chevron that changed colour when the bar opened. Every icon in either bar is
  full-strength bar text; none is dimmed to mark it as secondary.

Change one bar's colours and change the other in the same commit.

**The local player's manual subtitle sync offset shifts lookups, never the cue
objects.** `opts.subOffsetMs` (`player.js`) corrects a `.srt` that is out of
sync with the video it was dropped alongside — Alt+Left/Alt+Right nudge it by
100ms during playback, and the cog's Shift subtitles row (local player only,
in seconds; see `video-settings.js`) edits it directly. Cue `start`/`end` are never
mutated: they are the identity used to key the translation cache
(`startMs`/`endMs` in the `TRANSLATE_SUBTITLES` request) and the window ffmpeg
cuts mining audio from, so shifting them would rewrite what a cue's own object
means everywhere else it's read. Instead, every place that turns the video's
playhead into a cue lookup subtracts `subOffsetSeconds()` first
(`findActiveCueIndex` calls in `syncOverlay`, `onCueHotkey`'s `t`), and every
place that turns a cue's own time into a video seek adds it back
(`seekIntoCue`, `playCueToItsEnd`, `rewindToCueStart`, the auto-pause
comparison in `applyStopPoints`). Get the sign wrong in just one of those and
the line desyncs from itself — the overlay shows one cue while the hotkeys
step through a different one. It is deliberately **not** one of the keys the
`storage.onChanged` listener adopts from `kazura_player_opts` (unlike the
two `translationMode` keys the streaming card shares): a mistimed file is a
property of what the user dropped into the local player, not something
YouTube/Bilibili's cog — which has no such control at all — should ever see
change under it.

**A word miner default prefers a loaded subtitle track's own translation over
the LLM's.** `player.js`'s `trackTranslationForCue` and `content.js`'s
`trackTranslationForCue` method (same name, same job, one per surface because
each host has its own track model) answer "does a real, cue-bearing secondary
track already carry a translation for this cue", and `mining.js`'s
`createMinedCardRecord`/`mineCard`/`mineYouTubeCard` use that answer — when
present — as `card.sentenceTranslation`'s default, ahead of
`parsed.sentence_translation`. Both values ride along on the card
(`sentenceTranslationTrack`, `sentenceTranslationLlm`,
`sentenceTranslationSource`) so the editor's swap button (beside the
Sentence translation label, `MINING_REFRESH_SVG`'s
looping-arrow glyph) can flip between them with no second fetch — it only
ever appears when a track translation exists, and falls back to the plain LLM
value with no button at all otherwise. A whole-track translation Kazura
generated counts as a track translation on both surfaces (the player's
`kind: "translated"` track, the streaming card's `"llm"` secondary mode); on
YouTube and Bilibili it is the only kind there is, so leaving it out means the
button never appears there. Never wire that button to a fresh
`ensureCueGloss`/`gloss-cue` call: the LLM half is already paid for by the
mine's own `contextGlossFor` await before the card is built, and the whole
point of a client-supplied `trackTranslation` is that it costs nothing to
read a second time.

### The toast viewport is a full-width invisible strip, and it must not take clicks

`ToastViewport` in `client/src/components/ui/toast.tsx` is `position: fixed`
with `z-[100]`, and it is mounted on every page by `<Toaster />` in `App.tsx`
whether or not a toast exists. With no children it is still **32px tall** —
that is `p-4` with nothing between the paddings — and it is `w-full` until the
`md` breakpoint adds `max-w-[420px]`. So below 768px it is a window-wide bar
lying over the page: across the **bottom** from `sm` up (`sm:bottom-0
sm:top-auto`), and across the **top** below `sm`, where the base `top-0` still
applies.

Without `pointer-events-none` on the viewport, that bar eats every click and
hover in the strip it covers. What it covered was the sidebar's own footer —
the bottom 16px of the **Settings** row, the last thing in the rail — and,
below `sm`, the rail's first row at the top. Nothing looked wrong, because there was
nothing to see: the row still painted, still took a hover on its upper half,
and went dead on the lower. The collapsed 64px rail is the normal state of the
desktop companion's floating window, which is why it showed up there first.

The fix is one class, and it is **half of a pair**: the viewport is
`pointer-events-none` and each toast re-enables them for itself with
`pointer-events-auto` in `toastVariants`. That second half was already there —
it is what gives the pairing away as the intended design — and it is what keeps
the toast body, its action button and Radix's swipe-to-dismiss working while
the empty space around them stays transparent. Drop either half and the
behaviour breaks in opposite directions: without the viewport's class the page
under the strip is dead, without the toast's the toast itself is.

Anything else that grows a page-wide fixed layer wants the same treatment. The
reader dock (`.reader-dock-layer`, `index.css`) is the other one, and it is
narrower only by luck of `--body-inset` starting it at the sidebar's right
edge.

### Every sidebar row is the same height, and the flag is 4px short of it

`navRow` in `client/src/components/layout/header.tsx` sets no height: a row is
as tall as its padding plus its tallest child. Every nav row's child is an 18px
lucide icon, so every row is 18 + 20 = 38px — except the language row, whose
child is a flag SVG at `h-3.5 w-[21px]`, the 3:2 ratio a flag wants. 14 + 20 is
34px.

That difference is invisible at `md`, where the row's label sets a 20px line
box that is taller than either icon and every row lands at 40px. It is only on
the **collapsed 64px rail** — where `hidden md:inline` takes the labels away —
that the language row is 4px shorter than its neighbours: a shorter hover pill
and a smaller target, on the one surface that always shows the rail, the
desktop companion. `my-0.5` on the flag buys back the 4px without touching its
aspect ratio, its `rounded-[2px]` or its ring.

Do not fix this by putting a `min-h` on `navRow` instead. That would add 2px to
all eleven rail rows to correct one of them, and the rail's height is what
decides when the sidebar starts scrolling behind a hidden scrollbar
(`.sidebar-scroll`) in a short companion window.

The sidebar footer is `flex flex-col gap-0.5` for the same family of reasons.
It used to be a plain block, which made these the only two rows in the sidebar
with no gap between their hover pills, and left the Settings `<Link>` as an
inline box wrapping a flex button rather than the blockified flex item every
other row's link is.

### Comics: one parser in the site, two relays in the apps

The comic reader is a port of Fushi's manga OCR (github.com/hajisensai/Fushi): a page
image goes to Google Lens, comes back as paragraphs of lines of words with
geometry, and becomes blocks of text with a box for **every character**,
carrying its UTF-16 range in the block's string. The boxes are laid over the
page, transparent; a tap lands on a character, and the block's text — cut by
the same local tokenizer the Quick Reader uses — says which word that is.

Three things are easy to undo by accident:

- **The parse lives once, in `client/src/lib/comic-lens.ts`, and the hosts only
  relay bytes.** Lens's endpoint is Chromium's, not a public API, so a browser
  cannot make the request; the desktop companion (`ocr/lens-relay.js`) and the
  Android app (`LensRelay.kt`) post what the page built and hand back what
  Lens said. Do not move the parse into either host: two parsers is two
  answers to "where is this word". The page image never touches kazura.io.
- **Offsets index the NFKC string.** Every surface's offsets do; the parse
  normalizes line and word text before taking any, and a character whose NFKC
  form changes length only costs its line the per-word cells.
- **Rotation is undone with the page's aspect ratio** (`rotatedBounds`). Lens
  normalizes x and y by different lengths but reports rotation in real pixels;
  mixing them is right only for a square page, and no comic page is square.

The Library's Comics section looks like its documents but lives on the device
(`comic-library.ts`), and a volume is a **reference to the user's own file**,
not a copy: the app picks it in its native picker and hands the page an opaque
token, and the page reads byte ranges by token (`comic-files.ts`, hosts
`desktop/src/main/comic-files.js` and `ComicFiles.kt`). The page never holds a
path. A moved file shows "File not found" and is re-pointed with Locate file.
The reader saves the page on every turn, and its library row opens there. There is no
server half — Comics only runs in the two apps and its pages never leave the
device.

A volume can be a **.cbz / .zip** (`comic-archive.ts`, pinned by
`comic-archive.test.ts`). Opening one reads only the ZIP's central directory;
each page's bytes are then read from the user's file when it is shown (a
stored one as-is, a deflated one through `DecompressionStream`), so a 300 MB
volume is not read to open it. A zip with no page images in it — a
dictionary, say — is refused by name. No RAR or 7z (CBR, CB7).

Turning follows Fushi's gesture machine: the page tracks a drag and commits
past a quarter of the width or on a 0.6 px/ms fling, the outer quarters are tap
zones mirrored for right to left, and fullscreen hides everything but a faint
exit button and the page number. Fullscreen is requested on
`document.documentElement`, with the reader laid over the app as a fixed
layer, and that is load-bearing: element fullscreen would show only the page's
subtree, and the pop-up's dictionary menu is portalled to `<body>`, so it would
open where nobody can see it. Where the browser refuses fullscreen, the layer
still fills the window.

The pop-up is the Dictionary page's card (`WordEntries`) — pronunciation and
the user's dictionaries — with the reader's learning / known / blocked buttons
and a Pickaxe. Reading and tapping cost nothing; only the Pickaxe spends. A
mined card needs a `sentences` row and a bubble has none, so the press glosses
that one bubble (`/api/quick-reader/gloss-sentence`, metered, cache-first, the
tokens on screen) and saves against the row it writes, with a crop of the
bubble as the card's image. Pages are cached in IndexedDB by the SHA-256 of the
image bytes, the language and `COMIC_PARSER_VERSION`; bump the version when
the parse changes what it produces. `comic-lens.test.ts` (`node --test`) pins
the parse. Comic pages, like every image on the site, are shown as drawn.

### The OCR Reader: two panes, and a camera for the text

Some text is pixels and no file of it exists — a webtoon strip on somebody's
website, a scanned page, a game. `/ocr-reader`
(`client/src/pages/ocr-reader.tsx`) is the way into reading it, offered only in
the two apps (`ocrReaderAvailable()`), and it opens from the
Library's Webtoons section.

It is two panes split by a divider the reader drags. The **top** is the host's
browse pane, a native view of whatever site the reader navigated to, and it
stays an ordinary browser — every gesture there is the site's until the chrome
row's camera is pressed, so menus, logins, the next-episode button and
scrolling a strip all work with no mode to toggle. The **bottom** is the reader
pane: a chrome row, and under it the Quick Reader or the Dictionary, rendered as
themselves.

**Nothing is ours until the camera is pressed.**
`desktop/src/shared/ocr-select.js` is injected into the browse pane (one file
for both hosts; `syncOcrSelect` copies it into the APK). A click, a drag and a
scroll there all belong to the site, on every input device, and the chrome
row's camera button arms exactly one box through the host — one-shot, so the
reader never has to press anything to get the pane back.

A mouse drag used to draw the box directly, once the pointer had travelled past
a slop threshold, and that is exactly what it cost: scrolling a webtoon strip,
flicking a carousel or selecting the page's own text each spent themselves on a
crop. A touch drag was already left alone for that reason — a vertical strip
cannot be read if a drag is not a scroll — and the asymmetry was the bug, not
the design. Both devices take it the same way now and `SLOP_PX` is gone.

**The host crops; the site recognises.** The box is reported as fractions of
the browse pane's own viewport; the host grabs that pane (`capturePage()` on
the desktop, `PixelCopy` against the window on Android, because
`View.draw(Canvas)` on a hardware-accelerated WebView comes back blank) and
cuts the crop from those fractions. Both ends of the ratio are measured, which
is the same rule the capture overlay keeps: a page's CSS pixel is not the
view's device pixel, since a WebView applies its own initial scale to a site
that declares no viewport meta. `resolveFractionRect`, `splitPanes` and
`splitFromPointer` in `desktop/src/shared/geometry.js` are the pieces of
arithmetic, pinned by `desktop/test/geometry.test.js`. The crop goes from the
device straight to the chosen OCR engine, never through kazura.io.

From there the chain is the Comics page's, minus the hit test: `comic-ocr.ts`
-> `comic-lens.ts` (or a local engine) -> blocks -> the blocks' text, joined a
line per block, pushed into the reader pane. There is nothing to hit-test any
more, which is why the arithmetic `hitTestPage` that used to live in
`comic-tap.ts` is gone; what is left there is `tokenAt`, for the Comics
reader's DOM spans.

Nine things carry the design:

- **An app link stays on the site; it never leaves the app.** A browse pane is
  an embedded web view, and one of those implements http(s) and a few local
  schemes and nothing else — no app launching, not even `mailto:`. Chrome
  resolves `intent://`, `market://`, `navertoon://`, `kakaolink://` against
  installed apps; a web view answers them with `net::ERR_UNKNOWN_URL_SCHEME`,
  which put an error page in the pane on exactly the sites a reader is likely
  to be on (Naver, Kakao, Line Manga, and every "open in app" interstitial
  Reddit, X, Instagram and Bilibili show). So the navigation is cancelled, and
  the only thing that may happen instead is **the same site's web page in the
  same pane**: the intent's own data URI first (`intent://host/path#Intent;
  scheme=https;…` is the canonical web URL for the same content), then
  `browser_fallback_url` but only on the host the pane is already on, because
  that extra is also where `play.google.com/store/apps/details` lives. Anything
  else is dropped and the reader stays where they were. A recovered URL equal
  to the current page is dropped too, or a site that fires its app link on load
  would re-fire it on the reload forever. The reasoning and the parity rules
  are in `desktop/src/shared/web-links.js`, pure and pinned by
  `desktop/test/web-links.test.js`, with `WebLinks.kt` as its twin — and
  **do not "fix" this by launching the app or following the fallback URL**: the
  reader is mid-strip with a word open in the pane below, and an app switch or
  a store listing is the one thing that loses it. (The Read tab is the opposite
  case and is correct as it is: a privacy policy or a Forvo credit there is a
  real external link and goes to the OS.)
- **The reader pane is the real pages, imported.** `@/pages/quick-reader` and
  `@/pages/word-lookup` each take `feed` (where text arrives from, when it is
  not the companion's bridge — `@/lib/text-feed`) and `embedded` (drop the page
  heading and the input box with its Parse / Clear controls, because a row of
  chrome in a third of a window is a row of the sentence being read, and the
  camera is the input — each crop replaces the passage). Nothing else differs,
  so the word pop-up,
  the dictionaries, the word-state store and the whole ladder of costs are the
  site's. A feed **replaces** the bridge rather than joining it, or a capture
  pressed in the floating window would land in this pane instead of that
  window.
- **A crop reaches the Quick Reader as one run of text.** The Quick Reader's
  splitter treats a line break as a hard sentence boundary, which is right for a
  paste and wrong for OCR: a break between blocks is the engine's layout, so a
  sentence wrapped across two balloons became two half-sentences. `onRegion`
  joins the blocks with `needsWordGap` instead and leaves the boundaries to the
  splitter. The Dictionary destination keeps one block per line.
- **One site view, resized — never a second one.** The host shrinks the site
  view into the reader pane and gives the browse pane the rest. Both are live
  at once, which is what lets the strip be scrolled with the reader pane live
  below it, and it is also why the old surface's raise-the-site-view-over-the-
  browse-view-on-every-tap dance is gone. A second view of kazura.io would
  fight the first for the dictionary pool's OPFS handles.
- **While a word pop-up is open, the site view stretches over the browse
  pane.** A 380px pop-up does not fit a third of a window. The page watches for
  an open `.reader-word-popover` and sends `ocr-reader-split` with
  `overlay: true`; the host grows the site view up over the browse view (on the
  desktop, up to the title bar) and makes it see-through, and the page pads the stretch with a
  transparent spacer, `calc(100dvh - var(--ocr-reader-pane))`, so nothing it
  draws moves — in the same layout pass as the resize. `html.ocr-reader`
  leaves the document's ground transparent; the page paints its own. The pop-up
  may cover anything but the dock's pills (`useWordPopoverPlacement`).
  `overlay: false` follows as soon as no pop-up is open, because while it holds
  a press on the strip lands on the site view (dismissing the pop-up) and the
  strip cannot be scrolled — the accepted trade. A host that ignores the field
  leaves the pop-up inside the pane, spacer at zero.
- **The divider has to be drawn by the page, at its own top edge.** The reader
  pane's viewport IS the pane, so that is the only edge the document can reach.
  The divider is drawn 16px everywhere, and under `pointer: coarse` it catches
  a press across 32px (a bare band below the bar, so it is not drawn chunkier),
  since a 16px strip is a third of a finger. The pane never shrinks past its chrome row
  (56px on the desktop, 72dp on Android, where the taller divider is part of
  that row — grow the divider and grow the floor), so collapsing the reader
  always leaves a way back, and the host answers with the fraction it actually
  applied — which is what makes the collapse restorable.
- **The drag of it is absolute, and the pane above finishes it.**
  `ocr-reader-split` carries `fy`, the pointer as a fraction of the page's own
  viewport offset by wherever in the handle it was grabbed, and
  `splitFromPointer` resolves that against the pane's measured height — both
  ends measured, as the crop's fractions are. Every event says where the
  divider belongs *now*, not how far the pointer moved, so nothing accumulates
  while the pane resizes underneath it. An incremental `dy` stood here and
  could not say that: it snapped the divider's top edge to the pointer, which
  parked the pointer exactly on the pane's own border — and the next pixel of
  an upward drag is then outside the pane, which is as far as a document's
  pointer events reach, so growing the reader stalled at once. The split
  message therefore also carries `dragging`: the host tells the browse pane's
  selector to report the same gesture (`ocr-divider-move` / `ocr-divider-end`,
  `fy` of its own viewport) for as long as the pointer is over it. That half is
  dormant whenever the reader pane keeps the pointer — which a touch stream
  does by platform rule, since a gesture stays with the view that received its
  DOWN — and it holds no state, because two absolute answers cannot disagree.
  Neither pane may report a pointer when no drag is live; `buttons` is the only
  witness a mouse released over a third view leaves behind.
- **One chevron, pointing where the pane is going.** `^^` while the reader pane
  is collapsed, and it springs the parse section back out to wherever the
  divider last was; `vv` while it is showing, and it collapses the pane to its
  chrome row. The sheet gesture, with the same double chevron the streaming
  card's and the player's toolbar use (`s-collapse-btn`, one glyph rotated),
  and the arrow is the whole label. Two double-chevron buttons stood here
  before — "fill the window with the reader" as well as the collapse — and
  that half is now a drag of the divider: it is the rarer of the two, and the
  one that takes the strip being read off the screen. Do not add a second
  button back, and do not make this one cycle three states.
- **Collapsed is measured, not read off the fraction.** A collapsed pane's own
  fraction is the chrome row's floor over the window height — a real number, and
  on a tall window a large enough one that testing it reported a shut pane as
  open: the chevron stayed pointing down and a second press re-sent a collapse
  the pane was already in. The page watches its own room with a
  `ResizeObserver` instead (`COLLAPSED_PX`), and the position the chevron
  springs back to is written when the reader releases the divider or presses
  the chevron to collapse — the two moments where the pane can be measured as
  it stands. A share small enough to *be* that collapsed fraction is also
  refused when the remembered split is read back at load (`MIN_SPLIT`), which
  is what repairs the one a buggy build stored.
- **A collapsed pane still has a viewport, so a fixed layer in it is not
  clipped.** Everything in the page's own column goes with the collapse — that
  column is `overflow: hidden` — but a `position: fixed` layer re-anchors to
  the chrome row and lands on the address bar and the chevron that shut it,
  which is what the Quick Reader's bottom dock did. The page carries
  `ocr-reader-collapsed` on `<html>` while it measures the pane as shut and
  `client/src/index.css` hides `.reader-dock-layer` under it. On the document
  rather than as a prop: it is a fact about the viewport, so it answers for
  anything else fixed that is mounted in the pane, and the dock belongs to the
  reader pages this surface renders as themselves.
- **No cache and no prefetch, deliberately.** The surface this replaced tapped
  single words on a whole screenful, so it hashed each screen, cached the parse
  under that hash and read the screen speculatively when scrolling stopped. A
  region is asked for by hand and read once, and `readComicPage` already keeps
  its answer in IndexedDB under the image's own digest — so re-reading the same
  crop is free with none of that. Do not bring it back.

### The Android app's player lives on kazura.io's origin

The Watch tab serves `extension/` out of the APK at
`https://kazura.io/__kazura_android__/` — a path the real site never
serves, answered by `shouldInterceptRequest` before it reaches the network
(`ExtensionAssets.kt`). That is not a convenience. The desktop app gets the
API and the asset bucket to accept its pages by rewriting every request's
`Origin` to the extension's; a WebView cannot rewrite the `Origin` of a POST,
so the pages are made same-origin with the API instead, and the bucket's CORS
rule already names the site. **Do not "fix" a CORS failure in the Watch tab by
adding an origin to `app.py` or the bucket** — a CORS failure there means a
page loaded from somewhere other than that prefix.

Two consequences. First, **the Watch tab must be its own WebView profile**:
on one origin and one profile, the extension's dictionary worker and the
site's would open the same `kazura-dictionaries` OPFS pool and fight over
its exclusive handles. Second, code that asks "am I an extension page?" must
keep comparing origins (`location.origin` against
`chrome.runtime.getURL("")`), as `analyzer-status.js` does, and never test
for a `chrome-extension:` protocol. That rule already exists for the desktop's
`kazura-ext:`; here the protocol is plain `https:`.

The adapter is `Android/app/src/main/assets/kazura-host/` — `host.js` is the
top frame holding every extension page as an iframe, `chrome.js` is each
frame's `window.chrome` — and it keeps Chrome's messaging rules exactly as
`desktop/src/main/extension-host.js` does. Only strings cross between its
frames, because an object made in another realm fails `instanceof`.

## Known issues before launch

- **The front page's "See it in action" demo pop-up is commented out.** In
  `client/src/pages/login.tsx`, the `FeatureCard` component no longer opens a
  demo, and the whole pop-up (state, effects, JSX) is block-commented rather
  than deleted. Restore it before launch, and when it comes back, only the
  card's "See it in action" link should open it — not a click anywhere on the
  card, which is how it worked before this was disabled.
