# Kazura — Chrome Extension

Adds a Kazura reader card above the comments on every YouTube watch page.
The extension grabs the video's captions, keeps each cleaned subtitle cue as
the reading/mining chunk, and lets you read cue-by-cue while the video stays in
sync — clicking a cue seeks the player, the active cue updates as the video
plays.

## Installing a build

The newest build is always the `latest-prerelease` release asset, which
`.github/workflows/extension-zip.yml` rebuilds on every push to `main` that touches this
directory:

<https://github.com/SagaSkoyer/Kazura/releases/download/latest-prerelease/kazura-extension.zip>

Unzip it, then load the folder at `chrome://extensions` with Developer mode on.
That tag always points at the newest build of `main` and is not a stable release.
The `beta` branch has its own, which talks to beta.kazura.io:

<https://github.com/SagaSkoyer/Kazura/releases/download/latest-prerelease-beta/kazura-extension.zip>

The two share an extension ID, so remove one before loading the other.

Step by step, including pointing it at another backend:
`docs/extension-install.txt`. To package a local copy, run
`python tools/build_zip.py`; its output, `Extension_zip/`, is git-ignored.

## Files

- `manifest.json` — MV3 manifest, permissions and content-script registration.
- `background.js` — service worker. Handles username/password sessions and
  proxies API calls to the
  Kazura backend so we don't fight CORS from YouTube's origin.
- `content.js` — runs on `youtube.com`. Detects watch pages, mounts the
  card, fetches captions, cleans them into timed cues, and renders the
  reader UI.
- `mining.js` / `mine-anki.js` — shared YouTube/local-player card capture,
  local queueing, AnkiConnect delivery, and Kazura fallback storage.
  `mine-anki.js` also holds the extension's copy of the versioned, per-language
  note type table — the mirror of `python-server/pre_learn_export.py`. Changing
  a card layout means bumping the version on both sides; see
  `docs/anki-note-types.md`.
- `offscreen.html` / `offscreen.js` — owns the extension dictionary worker and
  records short tab-audio clips without muting YouTube's normal output.
- `injected.js` — small bridge injected into the page's MAIN world so we
  can read `ytInitialPlayerResponse` and control the `<video>` element. Also
  hosts the Netflix player interface card mining records through (`netflixCapture`: seek-then-
  play against Netflix's own player API, hide the player chrome for the
  screenshot).
- `source-audio.js` — caption generation's source audio, a port of the
  Working Addon's tiers in its order: SABR replay, then the 16x media-buffer
  capture on YouTube (its youtubei.js tier is deliberately not ported — it
  evaluates YouTube's player JS). A
  content script loaded before `mining.js`; `content.js` calls
  `KazuraSourceAudio.downloadYoutubeAudio`.
- `site-audio.js` — caption generation's source audio on Netflix and Bilibili:
  `KazuraSiteAudio.downloadNetflixAudio` / `downloadBilibiliAudio`.
- `sabr-replay.js` — injected into the YouTube page (MAIN world) by
  `content.js`; replays the player's own SABR media requests audio-only and
  answers `source-audio.js` over `KazuraSabrSend` / `KazuraSabrResponse`
  DOM events.
- `audio-capture-background.js` / `audio-capture-bridge.js` /
  `mgk-hijack.js` / `mgk-capture-worker.js` / `mgk-stitch.js` /
  `mgk-sabr-early.js` — the media-buffer capture tier. `background.js` calls
  `initAudioCapture()`, which owns the `AUDIO_CAPTURE_*` messages: it opens
  small windows that play one slice of the video each, muted at 16x, registers
  the `mgk-*` scripts into them with `chrome.scripting` (hence the `scripting`
  and `system.display` permissions), records their MSE buffers and stitches
  the slices back into one track. `audio-capture-bridge.js` runs at
  `document_start` on youtube.com and marks a capture window
  (`window.__kazuraIsCaptureWorker`) so `content.js` stays out of it.
- `vendor/webm-duration-fix.js` — writes the duration Chrome's `MediaRecorder`
  leaves out of a WebM header; the Netflix recorder (`offscreen.js`) imports
  it on demand so the clip is seekable.
- `ui-tokens.css` — the UI spec: every colour, type step, radius and spacing
  value for every surface (see `docs/design-system.md`). Linked first by the
  extension pages and first in the content-script CSS; the website and the
  desktop app carry synced copies (`python tools/sync_ui_tokens.py`).
- `popup.html` / `popup.js` / `popup.css` — the toolbar popup
  (`action.default_popup`): sign-in / sign-out, the Local Player and Reader
  launchers, and the Settings view. A bezel hanging off the toolbar, square
  across the top and rounded along the bottom. Its glassmorphic look is painted
  rather than blurred — a popup has no backdrop to sample. See the traps section
  of `docs/project-overview.md`.
  Two language controls, and they are opposite ends of the same pair: the flag
  in the app bar picks the language being **learned** (`users.last_language`),
  while Settings → **UI Language** at the bottom picks the language everything is
  translated **into** (`users.native_language`) — glosses, sentence meanings,
  subtitle translations and hovered YouTube titles. The second one is the only
  place in the product that sets that column; the website reads it but has no
  control for it.
- `mined.html` / `mined.js` / `mined.css` — the **mined-cards window**: the
  queue of cards that could not reach Anki when they were mined, opened from
  the popup's "Mined cards / Saved for later" tile as a wide modal in a window
  of its own. It lists the server-saved cards and the local IndexedDB queue
  together, shows whether AnkiConnect is up, and sends the selected cards to a
  deck you pick. There is deliberately no page for this on kazura.io and no
  .apkg path here — see "Mined cards" below.
- `word-popup.js` / `word-popup.css` — the word pop-up, one component shared by
  the streaming card and the local player (a port of the website reader's
  popover). See `CLAUDE.md`.
- `word-selection.js` — **shift-drag a span of subtitle to look it up as the
  base form.** The manual override for a line the tokenizer cut wrong: hold
  Shift and drag across exactly the string you consider the word, and the
  pop-up opens on that string — dictionary, pronunciation, community rank, the
  four word-state lists, and the base form a mined card carries. It does not
  touch the parse: the line stays tokenized as it was, nothing is re-cut under
  the pointer, and nothing is written to the shared `sentences` row. The
  meaning shown and mined is assembled from the tokens the span covers
  (`spanGloss`), since the gloss routes are positional and are never told about
  a selection. Used by both video surfaces, from the same gesture; the reader is
  deliberately not wired to it. See the traps section of
  `docs/project-overview.md`.
- `title-translate.js` / `title-translate.css` — **hover-to-translate for
  YouTube titles.** Hold Shift or Ctrl and hover any video title on any YouTube
  page (home feed, search, sidebar, channel, watch) and a small two-line panel
  opens under it: the title as written, and its translation into your own
  language below in a muted tone, with a wipe animation while the call is in
  flight. YouTube-only and independent of the card — it runs on browse pages,
  where there is no player to mount into. One Gemini quota unit per *new* title;
  `background.js` caches by (text, language) so the same video in the feed, the
  sidebar and the results costs one call between them. See the traps section of
  `docs/project-overview.md` for why the modifier is required and why this is
  the only place whole-line machine translation belongs.
- `tokenize-local.js` — **subtitle tokenization, in the browser.** Turns a cue
  into a parse-shaped object with no network request, so a whole primary track
  is segmented, underlined, clickable and dictionary-searchable the moment its
  cues are in hand, and nothing is written to our database. A port of the
  server's cheap tokenizer for the eight whitespace languages (identical tokens,
  by contract) and `Intl.Segmenter` for Japanese, Mandarin and Korean. The
  annotated parse is bought by one of two deliberate presses, never by playback
  and never by a word click: the word pop-up's fuzzed gloss, which glosses the
  cue's existing tokens (`POST /api/video/gloss-cue`, stored `llm_tokenized`
  false), and the toolbar's robot, which hands the line back to the LLM to
  re-tokenize as well (`POST /api/video/parse-cue`, `llm_tokenized` true).
  Glossing never takes the re-parse away — `parse-cue` refuses to answer from a
  row it did not tokenize — and the robot greys out on the response's
  `llm_reparse_available`, which is false once the LLM has cut the line or on a
  language whose cheap tokenization is already canonical.
  Loaded first of all the content scripts. See `docs/tokenization-routing.md`
  for the routes and the accuracy trade.
- `lemma-index.js` — **surface form → base lemma.** The step between tokenizing
  and painting; without it every inflected word paints as unknown (食べました
  against a known 食べる, `hablamos` against `hablar`). A precomputed table per
  language in `lemma/<code>.json`, not a set of rules, which could
  not handle `bigger`→`big` or `went`→`go`. For Japanese/Mandarin/Korean the
  same table also chooses token boundaries, since ICU cuts 食べました into
  食/べ/ま/した. Format: `docs/lemma-index-format.md`.
- `lemma/` — those tables. **Ships empty**; a language without one has no
  lemmatization and falls back to exact-match. See `lemma/README.md`.
- `analyzer-assets.js` — **where the Japanese and Korean dictionaries live
  between sessions.** 17 MB of IPADIC and 41.6 MB of Kiwi model, held in the
  Cache API keyed by URL, exactly as `lemma-index.js` keys its tables. Before
  this the two load paths used a plain `fetch()` and leaned on the HTTP cache,
  so the first video of a session commonly waited close to a minute for a
  download it had already done. Imported by `background.js`, `offscreen.js` and
  `analyzer-worker.js` — the third because kuromoji fetches its own dictionary
  and a Cache entry is invisible to a plain `fetch`, so its global is shimmed.
  See `docs/tokenization-routing.md`.
- `analyzer-status.js` — the one-time analyzer download **described in words**,
  shared by all three surfaces that report it: the popup's banner and progress
  bar, the streaming card's toolbar status line, and the local player's stage
  pill. They render it differently — a settings panel is not a subtitle overlay
  — but the wording and the arithmetic live here so they cannot disagree about
  whether the download has finished. In an extension page it subscribes to the
  offscreen document's broadcast; in a content script, which a runtime broadcast
  never reaches, it polls the service worker instead.
- `word-states.js` — the user's four vocabulary lists (known / blocked /
  learning / pre-learned) for one language, held in memory and mirrored into
  `chrome.storage.local`. Every "does the user know this word?" question on
  both video surfaces is answered from here against the parse's
  `base_forms`, rather than from the booleans a parse response carried when it
  was fetched — those age the moment the word's status changes, and both
  surfaces cache the whole tokenized track. The lists are `text[]` of base
  forms, so a locally tokenized cue needs nothing extra to be painted: its
  tokens and the lists are the same kind of thing. Loaded right after
  `tokenize-local.js`, since the others call it while rendering.
- `video-settings.js` / `video-settings.css` — the cog's settings panel, shared
  the same way, in this order: Translation line (show / blur / hide, once for
  lines with new words and once for lines the reader fully knows), Playback
  ("Pause after each line" and "Pause on subtitle hover") and Subtitle display
  (sizes, plate, position and, local player only, Shift subtitles: the manual sync offset
  Alt+Left/Alt+Right also nudge — see player.js). It opens beside the subtitle
  with no dimming, so a change is seen as it is made. Both video
  surfaces open the identical panel; the streaming card's config never supplies
  a `timing` accessor, which is what keeps that row off its cog. The
  pause switches are the same account preferences the popup's Settings writes.
- `watch-time.js` — the watch-time tracker, shared by the streaming card and the
  local player. Counts seconds of video that were actually *playing* (paused
  time is worth nothing), buffers them in the page, hands them to
  `background.js` roughly every 30 watched seconds, and `background.js` posts
  the total to `/api/user/<id>/video-stats` about every two minutes. Each
  surface reports its own `source` and each source has its own `daily_stats`
  column (`youtube_seconds`, `bilibili_seconds`, `netflix_seconds`,
  `local_player_seconds`); the site's Stats page adds them into one "video"
  figure. See the header comment in the file.
- `content.css` — styles for the in-page card.
- `config.js` — backend URL.
- `player.html` / `player.js` / `player.css` — standalone **Local Player**
  page (opened in its own tab from the popup). Drag in / pick a local video
  and its subtitle file(s); the video plays in a `<video>` element and the
  subtitles are parsed into normalized `{start, end, text}` cues. Modeled on
  local player. See the "Local Player" section below.

## Setup

1. **Point the extension at your Kazura backend.**
   - Edit `KAZURA_API_BASE` in `extension/config.js`. The production default
     is `https://kazura.io`.
   - If you change the host, also add it to `host_permissions` in
     `manifest.json`.

2. **Load the extension.**
   - Open `chrome://extensions`, enable Developer mode.
   - "Load unpacked" → select the `extension/` folder.

3. **Sign in or create an account.** Click the extension icon; the first
   screen is just "Create Account" and "Sign In". Sign In is the existing
   username/email + password form. Create Account is a study-language picker
   (which pre-pulls that language's analyzer assets and becomes
   `users.last_language` on success) plus username, password and
   confirm password (never an email) — both flows post straight to `/api/auth/register` or
   `/api/auth/login`, the same endpoints the website's own signup form uses.

   The response carries a session token (the extension sends
   `X-Kazura-Client: extension`, which is what makes the server return the
   raw token instead of setting a cookie). It is stored in
   `chrome.storage.local` and replayed as `Authorization: Bearer` on every API
   call — `apiFetch()` in `background.js` is the single place that attaches it,
   and a 401 clears the stored session so the popup falls back to signed-out.
   The API takes the user from that token, so an unsigned request is simply
   rejected; there is no degraded signed-out mode.

4. **Watch a video.** Open any YouTube video. A "Kazura Reader" card
   appears just above the comments. Primary Subtitle opens on **None** — the
   video plays with the site's own captions until you pick a track from that
   dropdown, so the extension never takes a video over on its own. Once a
   track is picked its cues are tokenized in the browser (word segmentation,
   known/learning underlines, dictionary lookups) with no request at all,
   just like Quick Reader.

## Caption Generation

"Generate" on the Primary Subtitle dropdown produces a whole track for a video
with none, by transcribing its audio (`POST /api/video-transcribe`, Whisper).
How the audio reaches that endpoint is per-site, and is a different question
from mining's real-time tab capture above:

YouTube's method (`source-audio.js`) is a port of the Working Addon's and keeps
its tier order. Netflix and Bilibili (`site-audio.js`) are Kazura's own code:
both sites list plain audio URLs. Encrypted files and anything over 256 MB are
refused.

Audio is uploaded in 16 MB parts (`transcribeAudioFile` in `mining.js`). Whisper
takes 25 MB at most, so the server cuts longer audio at silences, transcribes the
pieces and joins them (`python-server/audio_split.py`).

- **Bilibili** — `GET_BILIBILI_IDS` returns an `aid`/`cid` pair taken whole from
  one page source, then `x/player/playurl` lists the DASH audio, tried smallest
  first and downloaded in 4 MB byte ranges without credentials (the CDN answers
  with a wildcard CORS header, which a credentialed request cannot use). `/bangumi/` pages fall back to `pgc/player/web/playurl`. A preview-only
  answer is refused, since it would be cached as the whole episode.
- **YouTube** runs two tiers in the Working Addon's order
  (`KazuraSourceAudio.downloadYoutubeAudio`), the second only when the
  first returns nothing:
  1. **SABR replay** (`sabr-replay.js`, in the page) — replays the player's
     own media requests audio-only, validates coverage and completeness, and
     retries once before giving the tier up.
  2. **Media-buffer capture** (`audio-capture-background.js` and the `mgk-*`
     scripts) — asks the user's consent once, then plays the video muted at
     16x in small capture windows and records the MSE buffers, stitched back
     into one track (`mgk-stitch.js`). Slower, but needs no cipher and no
     stream URL at all.

  The Working Addon's middle tier — downloading the DASH audio through
  youtubei.js, which means evaluating YouTube's own signature/n-parameter
  transform — is deliberately not ported. `vendor/youtubei.bundle.js` is still
  loaded on YouTube, for reading transcripts only (`GET_TRANSCRIPT_INNERTUBE`);
  that session installs no eval shim and never deciphers anything.
- **Netflix** — `GET_NETFLIX_AUDIO_SOURCE` returns the track that is playing, from
  the live player's manifest. Its language must match the one being generated and
  is part of the transcript cache key, because one title has many dubs. The
  smallest stream of at least 64 kbps is fetched in one plain request and checked
  against its listed size. Streams marked `isDrm`, or whose MP4 header declares
  encryption, are refused; nothing is decrypted. Mining still records the tab —
  see "YouTube Mining" below.

Netflix **subtitle tracks** come from the TTML the player already holds in
`MediaSession` first, and from the manifest's download URL second. Furigana is
dropped from both.

## How YouTube Cues Are Timestamped

YouTube delivers captions as timed cues, often broken mid-sentence. Kazura
now preserves those cues as the primary reading/mining unit instead of forcing
sentence boundaries.

Each cue is cleaned to remove subtitle metadata such as sound-effect brackets,
speaker labels, and music markers. The cue's original **start** and **end**
timestamps are kept.

If a cue happens to be a full sentence, it reads like one. If it is a phrase or
line fragment, Kazura keeps it as that cue rather than reshaping it.

## YouTube Mining

Single-clicking the word pop-up's pickaxe opens a centered editor over the video
before anything is delivered. Double-clicking the same pickaxe quick-mines the
selected cue as captured, with no editor. The editor can revise card text, preview
the video-only frame, trim sentence audio by dragging the edges of its waveform,
and preview or reselect word audio. A clip captured for the editor is cut with an
extra half-second on each side, and the handles open on the cue's own boundaries,
so there is material to drag into when a cue's timings clip a syllable — the
delivered card is still the trimmed window. Quick mines get the cue as-is.
Closing the editor — saved or cancelled — rewinds the video to the start of the
cue that was mined, on every site and in the local player, so the line that
prompted the card can be picked up from the top; playback is left paused or
playing exactly as the editor found it. Its
range-based media workflow follows asbplayer's card editor:
<https://github.com/asbplayer/asbplayer>.

Pressing the pickaxe starts the parts of the mine that do not depend on which
gesture it turns out to be, so the editor has less left to do once the 200 ms
double-click window closes: the word-audio fetch (which both mine paths want)
and the AnkiConnect handshake that fills the deck picker. The media capture is
not prewarmed — it moves the video and writes to IndexedDB, so a speculative
one could not be taken back invisibly.

YouTube uses the same single spoken-line overlay as the local player. It is
mounted inside the video, replaces YouTube's native caption display while
active, and keeps lookup, mining, navigation, translation, and caption-source
settings on that one surface instead of rendering a transcript card below the
player.

YouTube's own autoplay is left alone — the card does not pause a video that
starts playing on load. The local player still starts paused, since its
`<video>` deliberately carries no `autoplay` attribute.

Streaming-site mining relies exclusively on Chrome tab capture. Kazura records
the playing tab's audio for the selected cue in real time and crops a visible-tab
screenshot to the video's content box. It does not download or decipher YouTube
source media, and all executable extension code ships inside the extension.

YouTube and Bilibili use the AudioWorklet/WAV recorder in the offscreen
document, and capture only the short window selected for the flash card.

**Netflix records the tab, the Working Addon's way, and speaks the line only
when that comes back empty.** `captureNetflixMedia` (`mining.js`) is the
sequence: `ENABLE_NETFLIX_AUDIO_CAPTURE` holds the tab's stream in the
offscreen document's `NetflixTabRecorder` once per tab (Migaku's
`ensureThisTabIsRecording`), `injected.js`'s `netflixCapture` hides the player
chrome, seeks through Netflix's own player API and waits for playback to
resume (`NETFLIX_SEEK_THEN_PLAY`), then `getNetflixRecordingResponse` starts
the `MediaRecorder`, screenshots the visible tab at the halfway tick
(`CAPTURE_TAB_SCREEN` as PNG, cropped to the letterboxed video rectangle from a
player-data snapshot taken before the seek) and stops at the second. While it
records, `body.kazura-is-recording` hides Kazura's own overlay and pop-up
so they are not in the frame. A video the viewer had paused is paused again and
put back at the end of the cue afterwards. An earlier attempt at this recorder
came back with empty audio and black frames (Netflix's media is EME/DRM-backed;
see the traps section of `docs/project-overview.md`), which is why the TTS path
stays: when the recording yields no audio, `synthesizeNetflixMedia` speaks the
card's sentence in the language being learned (`/api/sentence-tts`) and any
screenshot that did come back is kept. Word audio is unaffected — still Forvo
first, `/api/word-tts` otherwise, and still whatever the card editor's picker is
set to.

Chrome only provides the stream after the extension has been invoked on the tab,
so clicking the toolbar icon once grants the capture gesture. If capture is
refused, the mine stops before it builds anything rather than saving a silent card
or opening the editor on one. Two cues go up together: `Permission needed in
toolbar!` flashes beside the pickaxe that was clicked, and `background.js` blinks
the action badge that message points at. Clicking the icon clears the badge and
sends `CAPTURE_PERMISSION_READY` back to the page, and the pop-up replays the
exact mine that was refused — same swinging pickaxe, same status line — so the
user never re-finds the word. If the pop-up was closed while the mine was in
flight there is no pickaxe left to replay from, and a floating alert asks for the
mine again instead.

An open AnkiConnect bridge receives the card immediately. Otherwise the backend
stores the media as private S3 objects and saves only their keys and metadata in
`user_sentences.mined_media`; the saved-sentence export resolves those objects
when the user later downloads an Anki package. If both destinations are down,
the card remains in the extension's IndexedDB queue.

The editor keeps the captured draft in the extension's IndexedDB until the user
sends or cancels it. Sending follows the same Anki, private server storage, then
local queue fallback as quick mining.

Sending does not hold the video. The editor closes on the press (and a quick
mine hands the line back as soon as capture is over); trimming the clip, the
translation-TTS fetch and AnkiConnect's round trips carry on behind it, and a
small toast in the bottom-right corner reports where the card landed. Sends are
queued one at a time so two cards never talk to AnkiConnect at once, and each
card is written to the local queue before its send and removed once it has
landed, so a tab closed mid-send leaves the card recoverable from the mined-cards
window's "Send to Anki" instead of losing it.

Which vocabulary list the mined word ends up in is not a per-surface choice: it
follows the three "SRS - Vocabulary Mining" graduation dropdowns in the popup's
Settings — one per starting state, Unknown / Pre-Learned / Learning, each
sending the word to `No graduation`, `Learning` or `Known`. `minedWordDestination`
in `mining.js` is the one rule (mirrored in `background.js` for the web-editor
draft path). A word already Known stays put, since there is nowhere further to
go, and Learning → Learning is a deliberate no-op: `/api/user-words/toggle`
really toggles, so asking for the state a word is already in would remove it.

That last rule is only as good as the state it is given, which is why the
decision reads `word-states.js` rather than the parse. Both surfaces cache the
whole tokenized track, so the same word in another cached line still carries
whatever status it had when that line was painted — mining from it used to hand
the toggle a stale answer and silently undo the graduation. The store is
refreshed by every toggle response, so re-mining a word behaves the same
wherever it is mined from.

A mined card's meaning comes from the cue's glosses, and a word click no longer
buys those — `parsed.word_translation` is empty unless the pop-up's fuzzed gloss
or the toolbar's robot has been pressed on that line. So both mine paths await
`contextGlossFor`, which asks for the cue's glosses itself if nobody has yet.
It goes through `ensureCueGloss`, memoized per cue, so when the panel is already
fetching this is the same promise rather than a second request. The wait is
there for a double-click quick mine, which can outrun the panel's own lookup.

How much audio a card carries is the same kind of account-level choice. Subtitle
timings routinely clip the first or last syllable, so a clip is cut wider than
its cue on both ends: "Seconds to pad recording at beginning" and "Seconds to pad
at end" in the same Settings block (`mining_pad_start` / `mining_pad_end`,
default `+0.3` each, stepped in tenths between 0 and 3 seconds). Both are read
through `mineAudioPads()` in `mining.js`, so every capture path honours them —
the ffmpeg clip, the real-time recorders on YouTube and Bilibili, and the wider
window the card editor opens with.

## Mined cards

`mined.html` is where the fallback queue is drained. It opens as its own window
because the queue is an extension-only concept — part of it lives in
`chrome.storage` and IndexedDB, which kazura.io cannot see, and it is
delivered over AnkiConnect on `127.0.0.1`, which only the extension may reach.
The website's saved-sentences page has no mined view for the same reason.

When the probe cannot find Anki, both this window and the mining card editor
show the same pair of controls beside the status dot: a refresh glyph that runs
the probe again (bypassing the editor's 20-second handshake cache — the user has
just started Anki and is saying so), and an (i) whose hover tooltip is the
four-step setup checklist. That checklist is `fillAnkiSetupTip()` in
`mine-anki.js`, one copy for both surfaces, and it includes this extension's
`chrome-extension://` origin for `webCorsOriginList` because that is the one
value a user cannot guess. Each surface still keeps its own longer help block
for the specific failure it hit.

Two sources feed one list: saved rows on the server (`user_sentences` with
`mined_media`, media in S3) and the local queue. Delivery is AnkiConnect only —
the note type, field order, collection setup and tags are `mine-anki.js`'s, the
same ones a quick mine uses, so a drained card is indistinguishable from one
that went straight through. The note type follows the card's language
(`Kazura Mandarin v1.3` and its siblings) unless one is pinned in the
settings. Tags are three: `kazura`, the surface the card
was mined on (`kazura-youtube`, `kazura-bilibili`, `kazura-netflix`,
`kazura-local-video`, or `kazura-reader` for a card built on the website)
and the language as a plain word. The surface is read off the card — `source`
on a queue entry, `mined_media.surface` on a saved row — not off which list the
card came from. A delivered card leaves the queue: a local one is
dropped with its media, and a server one keeps its saved sentence but loses its
`mined_media`, which is what the popup's badge counts.

One asymmetry worth knowing: media captured on YouTube is written to the PAGE's
IndexedDB, because a content script lives in the page's storage origin. So a
card that fell all the way through to the local queue on YouTube still sends
from here, but without its clip. That is why the server fallback is tried
before the local one when a mine is delivered.

## Local Player (piece-by-piece build)

A standalone player page for the user's own video files, reverse-engineered
from the local player. Opened from the popup ("Open Local Player").

The desktop companion and the Android app both host this same page, unchanged,
on a `chrome.*` adapter — `desktop/src/main/extension-host.js` on the desktop,
`Android/app/src/main/assets/kazura-host/host.js` on Android. A `chrome.*`
API newly used by the player, the popup, `background.js` or `offscreen.js` has
to be added to both, or it fails quietly there — see `docs/desktop-companion.md`
and `Android/README.md`. Both builds copy this whole folder, so a new file here
reaches them with no change of theirs.

One control is the desktop's alone: the align button left of the robot, which
retimes the primary track against the video's audio and shifts the secondary
track by the same amount. It needs native tools, so
the page draws it only when the host provides `window.KazuraDesktop`. See "The
align button" in `docs/desktop-companion.md`.

Changing audio track is instant where the browser exposes `video.audioTracks`,
which the desktop app does. Everywhere else ffmpeg rebuilds the file with the
chosen track, behind a progress pop-up. See "Changing audio track" in
`docs/desktop-companion.md`.

Planned pieces:

1. **Drag videos/subtitles in** — *done*. Drag-and-drop (files or a folder),
   file picker, and folder picker. Accepts video `mp4, webm, m4v, mov, mkv,
   avi` and subtitle `srt, vtt, ass, ssa`. Videos are paired with subtitle
   files by filename stem; subtitles are parsed into `{start, end, text}`
   cues (one cue == one sentence) and the video plays in a `<video>`. `mkv`/
   `avi` may not decode natively — a clear error card is shown if playback
   fails (a remux step can be added later).
2. **Remember where the user left off** — *done*. Playback position is saved
   (throttled, plus on pause/back/tab-close) keyed by `filename::size` in
   `chrome.storage.local` (`kazura_player_progress`). Re-opening the same
   file auto-seeks back with a "Resumed at m:ss" toast. The Files
   page shows a "Continue watching" row for the most recent video
   (`kazura_player_last`); clicking it opens the file picker to re-select
   (local files have no persistable handle, so we can't silently re-open them).
3. **Primary/secondary subtitle overlay** — *first cut done*. Cues render as
   centered primary + secondary lines synced to the video (binary-search cue
   lookup on sorted starts). Still to come: word-level styling from piece 4,
   and the draggable box + opacity from piece 6.
4. Run each cue through Kazura's own `PARSE_SENTENCE` (translations,
   lemmas) — Kazura processing, overlay UI.
5. Each subtitle line is treated as a discrete sentence.
6. Draggable subtitle box + adjustable black-background opacity.
7. Noto Sans for the overlay text.

## Notes

- The local player goes fullscreen from its own button (right of the three dots
  in the video's control strip), F or a double-click on the film. The browser's button is switched off because it leaves the subtitles
  behind — see "The player's fullscreen is the page root" in
  `docs/project-overview.md`.
- The local player's Files page (Watch Video) is laid out like the site's
  Library and is the only place the player's study language is picked. A dropped
  subtitle file is named by its language in the Primary and Secondary pickers.
  Files are dragged in or picked as a folder. The first video by name opens, and
  with more than one the file name in the player's toolbar is a dropdown of the
  rest, each opening with its own subtitles and saved position. The Continue watching row
  is the only thing that opens the single-file picker. A Mined cards row
  appears while the local queue holds a card, and is the desktop and Android
  apps' only way to that queue.

- Left/Right step one subtitle line at a time on every video surface — the
  local player and the streaming card alike. Right goes to the next line, and
  starts the video again if it was paused (it never pauses a playing one);
  Left restarts the line you are in, or steps back one if you are already at
  its start. Left *plays* the line it lands on and pauses just before that
  line's own end, which is the replay button's action — so pressing Left again
  repeats the same line rather than stepping backwards, as many times as you
  like. On the streaming sites this replaces YouTube's and Bilibili's
  ±5s and Netflix's ±10s jump, which the card has to take by force — see
  "The arrow keys step by subtitle line" in `docs/project-overview.md`. The
  keys are left alone in text fields, when a modifier is held, and while the
  mining card editor is open (its trim handles use them).
- `manifest.json`'s `externally_connectable` lets kazura.io borrow this
  extension's dictionary store instead of downloading its own 75 MB copy.
  OPFS is origin-scoped and cannot be shared directly, so the website
  messages us and our offscreen worker answers. Match patterns cannot carry
  ports, hence bare localhost for the Vite dev server. (JSON has no comment
  syntax, and a `"//"` key in `manifest.json` trips Chrome's "unrecognized
  manifest key" warning, so this explanation lives here instead.)
- The extension calls Kazura APIs from the service worker, not the
  YouTube page. That keeps everything off-origin and means the user only
  needs to be signed into Kazura inside the extension — they don't
  need a Kazura tab open.
- Caption track URLs (`baseUrl`) are short-lived. We refetch them every
  time the user switches tracks or videos.
- TTS audio is fetched as a blob and ferried to the page as a `data:` URL
  to avoid blob-URL lifetime issues across the message boundary.
