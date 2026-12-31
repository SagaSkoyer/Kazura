# Kazura for Android

Two surfaces:

| Surface | What it is |
|---|---|
| **Read** | kazura.io itself, in a WebView, drawn from the copy of the site built into the APK. The library, the document reader, the Quick Reader, **Comics**, settings, all of it. |
| **Watch** | the extension's local video player, `extension/player.html`, served from the APK on a `chrome.*` adapter. Pick a video and its subtitles from the phone's storage. |

Nothing is reimplemented. This is the same choice the desktop companion makes
(`docs/desktop-companion.md`): the reader, the word pop-up, the dictionaries and
the word-state store are the site's, and the player is the extension's. A change
to either needs no change under `Android/`, but it does need a new APK: both are
built into it. `docs/app-releases.md` covers that, the update pop-up and how a
version is released.

**The app draws no tab bar.** The way to the player is the site's own
sidebar — its **Watch Video** row, the same row the desktop companion grows,
which arrives as an `open-player` message on the bridge (`AppBridge.kt`, and
`client/src/lib/android-app.ts` on the page side). The site draws the UI and
the app does the work, here as everywhere else in both apps; a bar of our own
would have been a second navigation standing beside the one the site already
has, and on a phone it cost a row of the page for the whole session. The back
gesture leaves the player and the Read tab is where it was, so nothing needs
a control to get back.

There used to be a `BottomNavigationView` with Read and Watch on it. Do not
put one back — add a row to the sidebar in
`client/src/components/layout/header.tsx` instead, as Watch Video is.

## Install

Download **`Kazura-Android.apk`** from the rolling
**`android-latest-prerelease`** release on the phone and open it. Android asks
once to allow installs from whatever opened it (the browser or the file
manager).

    https://github.com/SagaSkoyer/Kazura/releases/download/android-latest-prerelease/Kazura-Android.apk

The `beta` branch publishes its own under `android-latest-prerelease-beta`. It
talks to beta.kazura.io and installs beside this one.

It needs Android 10 or newer, and an up-to-date **Android System WebView**
(Play Store). The WebView matters more than the Android version: it is the
browser everything here runs in.

Sign in twice, once per surface, the same split as the desktop app. The Read tab
signs in with the site's own form, and its session cookie persists. The
Watch tab's player signs in through the extension's popup ("Sign in" on the
player's splash), which stores the extension's Bearer token.

Sign in to the **Read** tab first: the sidebar that carries **Watch Video** is
the site's, and the site draws no sidebar until it has a session, so the
player's own splash cannot be reached on its own. That is the one thing the
removed tab bar could do that the sidebar cannot.

## How it is built

`.github/workflows/android-app.yml` builds the APK **only when asked**: Actions →
**Android app** → *Run workflow*. From `beta` or `main` that republishes the
rolling release; from any other branch the APK is a one-day workflow artifact. Like the extension zip and the desktop installer, **the APK is never
committed back**.

The workflow's first job runs `test/host-smoke.mjs`: the Watch tab's adapter
against the real `background.js`, offscreen document, popup and `mined.html`,
in headless Chromium. That job also runs by itself on pull requests and on pushes
to `beta` or `main` that touch the app; it does not compile the Kotlin. A build
starts only if it passes.

### Signing

Android only installs an update over an existing app when both are signed with
the same key. Without a key in the repository's secrets, every CI build is
signed with the runner's throwaway debug key. It installs, but to update you
uninstall first, which loses both sign-ins and every downloaded dictionary.
Generate a release key once, keep it somewhere safe (lose it and no future
build can update the installed app), and add four repository secrets:

```bash
keytool -genkeypair -v -keystore kazura-release.jks -alias kazura -keyalg RSA -keysize 4096 -validity 10000
```

```bash
base64 -w0 kazura-release.jks
```

| Secret | Value |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | the base64 output above |
| `ANDROID_KEYSTORE_PASSWORD` | the keystore password |
| `ANDROID_KEY_ALIAS` | `kazura` (or whatever `-alias` was) |
| `ANDROID_KEY_PASSWORD` | the key password |

`app/build.gradle.kts` reads the same four from `KAZURA_KEYSTORE_FILE`,
`KAZURA_KEYSTORE_PASSWORD`, `KAZURA_KEY_ALIAS` and
`KAZURA_KEY_PASSWORD` for a local signed build.

## Develop

Needs JDK 17+ and the Android SDK (`ANDROID_HOME`, platform 35). Android Studio
opens `Android/` directly. The build stops if the site's UI has not been built
first, at the repository root:

```bash
npm ci && npm run build:app
```

```bash
./gradlew assembleDebug
```

```bash
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Debug builds enable WebView remote debugging. With the phone on USB, open
`chrome://inspect` in desktop Chrome to get DevTools for both tabs and for every
extension frame inside the Watch tab.

The adapter test needs only Node and Playwright, with no SDK and no device:

```bash
npm install --no-save --prefix test playwright@1.49.1
```

```bash
npx --prefix test playwright install chromium
```

```bash
node test/host-smoke.mjs
```

## Layout

| | |
|---|---|
| `app/src/main/java/io/kazura/android/MainActivity.kt` | the two WebViews, back, fullscreen video, the file picker, renderer recovery |
| `.../ExtensionAssets.kt` | serves `extension/` and `kazura-host/` under `https://kazura.io/__kazura_android__/`, injecting `chrome.js` into each page |
| `.../SiteAssets.kt` | serves the site's UI (`dist/app`) to the Read tab at kazura.io's own address; twin of `desktop/src/shared/site-paths.js` |
| `.../Updates.kt` | finds, downloads, checks and hands over a new version, behind the site's pop-up |
| `.../AppBridge.kt` | the one message channel a page has into the app (`window.KazuraAndroid`) |
| `.../LensRelay.kt` | posts the Comics page's Lens requests to Google and hands the bytes back |
| `.../ComicFiles.kt` | the Comics library's files: the system picker, persisted read grants, byte-range reads by token |
| `.../Downloads.kt` | saves page downloads, including Blob ones, to Downloads |
| `app/src/main/assets/kazura-host/host.js` | the Watch tab's top frame: holds every extension page as an iframe, routes `chrome.runtime` messages, stores `chrome.storage.local` |
| `.../chrome.js` | `window.chrome` in each extension frame, the twin of `desktop/src/main/preload/extension.js` |
| `.../host.html`, `host.css`, `background.html` | the frame stack, and the page `background.js` runs in |
| `app/build.gradle.kts` | includes the `syncExtension` task that copies `../extension` into the APK's assets on every build |
| `res/mipmap-*/ic_launcher_*.png` | generated by `python tools/build_icons.py`; do not edit |
| `test/host-smoke.mjs` | the adapter test |

## Comics, in the Read tab

The **Comics** section of the site's Library shows only inside this app and the
desktop companion. **New Document**, then **Comic**, opens the system file
picker — a `.cbz` / `.zip`, page images, or a folder of them — and the library
points at those files where they are: nothing is copied, and the library
resumes each one at the page you left it on. `ComicFiles.kt` takes a
**persisted read grant** on what was picked (on the folder's tree for a
folder), so a volume still opens after a restart, and hands the page an opaque
token in place of the URI. A file moved or deleted since shows "File not found"
and is re-pointed with **Locate file**. Nothing about the library reaches the
server. It reads each page image with Google Lens
and lays a transparent box over every character; tapping one opens the word's
pronunciation and dictionary entries. A port of Fushi's manga OCR — the page
builds the Lens request and parses the answer (`client/src/lib/comic-lens.ts`);
the app only carries it:

    page  --lens-request {id, body}-->  AppBridge.kt  -->  LensRelay.kt  -->  Google Lens
    page  <--lens-result {id, ok, body | error}--  (same channel, UI thread)

`LensRelay.kt` is the twin of `desktop/src/main/ocr/lens-relay.js`: one fixed
endpoint, the same size caps, at most three in flight, the same error codes.
The page image goes from the phone to Google and never through kazura.io.
Only the Read tab's channel answers `lens-request`, and only from its top
frame. The page's half is `client/src/lib/android-app.ts`; change the message
types together.

## The OCR Reader, in the Read tab

A webtoon in the site's **Library** opens the OCR Reader: a **third WebView** — `OcrReaderHost.kt` —
showing whatever site the reader navigates to, and `MainActivity` splits
`pages` in two: that WebView takes the top pane and the Read tab's own
WebView — the site — becomes the **reader pane** at the bottom, where
`/ocr-reader` draws its chrome row and renders the Quick Reader or the
Dictionary under it. The browse view keeps no UI of its own at all; the address
bar, the divider and the Read/Dictionary toggle are all the site's.

The browsed page is remote content on an origin we cannot know in advance, so
it gets `AppBridge` not at all: its own channel, `KazuraOcr`, accepts four
message shapes and answers nothing.

| Piece | Where | What it does |
|---|---|---|
| The region selector | `desktop/src/shared/ocr-select.js` | leaves every gesture to the site until the host arms it, then turns one press into a box, reported as fractions of its own viewport. **Shared with the desktop app**; `syncOcrSelect` in `app/build.gradle.kts` copies it into `assets/kazura-ocr/` on every build |
| The browse view | `OcrReaderHost.kt` | the WebView, the injection, the navigation, and the crops |
| App links | `WebLinks.kt` | what to do with a navigation the WebView cannot load: stay on the site. Twin of `desktop/src/shared/web-links.js` |
| The layout | `MainActivity.applyPaneLayout()` | both panes' rectangles, the divider's clamp, and hiding the browse view when it is not the Read tab's turn |
| The grab | `PixelCopy.request(window, …)` | the only way to read a hardware-accelerated WebView's pixels — `View.draw(Canvas)` on one comes back blank or partial. Our own window, so no MediaProjection and no cast consent |
| Local OCR | `OcrEngine.kt` | ML Kit, the "Local" OCR Option |

Six things worth not re-deriving:

- **An app link stays in the pane; `ERR_UNKNOWN_URL_SCHEME` is what it looked
  like before.** A WebView loads http(s) and a few local schemes and nothing
  else — unlike Chrome it has no app-launching logic at all, not even for
  `mailto:` — so Naver's `navertoon://`, Kakao's `kakaolink://`, Line Manga's
  `line://` and every `intent://…#Intent;…;end` "open in app" interstitial used
  to land on the WebView's own error page, which is why the pane looked broken
  on some sites and fine on others. `WebLinks.kt` is the rule:
  `shouldOverrideUrlLoading` takes over anything the view cannot load, and the
  only thing that may happen instead is the SAME SITE'S web page in the same
  pane — the intent's own data URI, or `browser_fallback_url` on the host the
  pane is already on (that extra is also where a Play Store listing lives).
  Anything else is dropped and the reader stays put; a subframe's app link is
  dropped outright, since an ad does not get to move the pane. The parsed
  `Intent` is only read and never started, which is the whole of the usual
  `intent://` hazard in a WebView. The twin is
  `desktop/src/shared/web-links.js`, which is pure and carries the test
  (`desktop/test/web-links.test.js`) — change the two together. Note this is
  the browse pane's rule only: the Read tab's own external links are real links
  and still go to the OS (`MainActivity.openExternally`).
- **The site view is resized, not layered or duplicated.** The chrome row and
  the reader are the site's, and there can be only one copy of kazura.io
  running: a second would stand up a second dictionary worker and fight the
  first for the `kazura-dictionaries` OPFS pool's exclusive handles — the
  same collision that put the Watch tab on its own profile, and a separate
  profile here would mean no login and no dictionaries. Both panes are live at
  once, which is what lets the strip be scrolled with the reader pane live below
  it; the surface this replaced could not, because it set the Read WebView
  `INVISIBLE` while browsing and raised it again to show a pop-up on every tap.
- **While a word pop-up is open, the Read WebView covers the browse view too.**
  The page sends `ocr-reader-split` with `overlay: true` while a
  `.reader-word-popover` is open and `false` the moment none is;
  `OcrReaderHost.setSplit` passes it to `Panes.overlay`, and
  `MainActivity.applyPaneLayout` gives the Read WebView the whole of `pages`
  (brought above the browse view if a renderer restart reordered them) while
  the browse view keeps its rectangle underneath. The Read WebView is
  transparent (`Color.TRANSPARENT`) for as long as the OCR Reader is open —
  the page paints its own ground and leaves a see-through spacer over the
  strip, so nothing it draws moves — and goes back to `mono_background` when it
  closes. While the overlay holds, a tap on the strip dismisses the pop-up
  rather than scrolling: the accepted cost, and why it is never left on.
  `close()` drops it.
- **A touch drag is a scroll unless the camera button armed a selection.** A
  vertical strip cannot be read otherwise. The arming is one-shot, so the
  reader gets their scroll back without pressing anything, and a single tap is
  always the site's — there is no mode to toggle. This was always the rule
  here; what changed is that the desktop's mouse now follows it too, so the
  shared selector has one way in on every device and no slop threshold.
- **The crop is cut from the fractions, never from a derived scale.** A WebView
  applies its own initial scale to a page that declares no viewport meta, so
  CSS pixels and device pixels are not one ratio; the fractions are measured in
  the viewport they describe and resolved against the grab's own size. The
  divider's drag keeps the same rule — the page sends `fy`, the pointer as a
  fraction of its own viewport, and `OcrReaderHost.applyDividerPointer` resolves
  it against the pane's measured height in device pixels. That drag is
  ABSOLUTE: every event says where the divider belongs now rather than how far
  the pointer moved, so `fy` may be negative or over 1 and the clamp in
  `Panes.want` is the only clamp. Negative is ordinary here — a touch gesture
  stays with the view that received its DOWN, so the reader pane keeps a drag
  that has left its own rectangle, which is also why the `dragging` flag and
  the browse pane's `ocr-divider-move` reply are a dormant backstop on this
  platform (a mouse or stylus in desktop mode is not bound to that rule, and
  the desktop twin needs them). The twin of the arithmetic is
  `splitFromPointer` in `desktop/src/shared/geometry.js`, which carries the
  test.
- **The divider catches 32px here, and the floor is 72dp.** The site draws the
  bar 16px everywhere, but under `pointer: coarse` the element that takes the
  press is 32px, the lower half bare — a 16px strip is a third of a fingertip
  and was hard to catch. That strip is part of the chrome row
  the reader pane may never shrink below, so `MIN_READER_DP` in
  `MainActivity` is 72 rather than the desktop's 56: grow the divider and grow
  the floor, or a collapsed pane clips its own address bar and chevron.
- **`ocr-reader-mode`'s reply proxy is retained.** A `WebMessageListener` can
  only answer on the proxy of a message it received, so the app cannot speak to
  a page unprompted — and the crops and the browse-pane state are exactly that.
  The site opening the OCR Reader is what gives the app a voice
  (`AppBridge.pushToSite`); leaving drops it.
- **The pane layout re-applies on the height, not on every layout pass.**
  `applyPaneLayout` assigns `layoutParams`, which requests a layout, and the
  listener that calls it runs on every layout of `pages` — children's included.
  It is guarded on `pages.height` changing, which is what a rotation, a
  split-screen resize or the keyboard coming up actually changes.

There is **no cache and no prefetch here**: a region is asked for by hand and
read once, and `readComicPage` already keeps its answer in IndexedDB under the
image's own digest.

`.github/workflows/android-app.yml` triggers on `desktop/src/shared/ocr-select.js`
as well as on `Android/**` and `extension/**`, since that one file from `desktop/`
is synced into the APK. The trigger runs the adapter test only; a gesture fixed
on the desktop reaches this app with the next manual build.

ML Kit's models are per SCRIPT and **unbundled** — the artifacts are the
`com.google.android.gms:play-services-mlkit-text-recognition-*` ones, so no
model ships in the APK and Play services downloads the one for a script the
first time it is used. There is no Cyrillic model, so Russian answers
`no-language` rather than being read with the Latin one.

## How the Watch tab works

The desktop app gives each extension page its own Electron window over a
private scheme, and rewrites every outgoing `Origin` to the extension's. A
WebView can do neither: there is one WebView per tab, and it cannot rewrite the
`Origin` of a POST. So:

**The pages live on kazura.io's origin, under a path the real site never
serves** (`/__kazura_android__/`). `ExtensionAssets` answers that path from
the APK in `shouldInterceptRequest`, and lets everything else reach the network.
Every `/api` call the player makes is then same-origin, and the public asset
bucket already allows the site's origin. **No server or bucket change was
needed**, and none should be: if something here wants a CORS rule, the URL
layout is wrong.

**Storage is separated by profile, not by origin.** The Watch WebView runs in
its own WebView profile (`kazura-extension`), so its OPFS, IndexedDB, Cache
API and cookies are not the Read tab's. That is load-bearing: the site and the
extension both keep dictionaries in an OPFS SQLite pool named
`kazura-dictionaries`, which holds exclusive handles. On a WebView too old
for profiles (`WebViewFeature.MULTI_PROFILE`), the two tabs share storage and
their dictionary workers can lock each other out. Updating Android System
WebView fixes it.

**Every extension page is an iframe of one host page** (`_android/host.html`),
all on one origin:

| Frame | Stands in for |
|---|---|
| `_android/background.html` | the service worker: `background.js` as a module, hidden |
| `offscreen.html` | the offscreen document, hidden, opened when `background.js` asks |
| `player.html` | the tab at the bottom of the stack: the Watch tab itself |
| `mined.html`, any page opened as a tab or window | stacked over the player, with a back bar |
| `popup.html` | a sheet over everything, for `chrome.action.openPopup` |

`host.js` routes `chrome.runtime.sendMessage` between them with Chrome's rules,
the same rules `desktop/src/main/extension-host.js` keeps: a message goes to
every *other* context, the first `sendResponse` wins, `return true` holds the
channel, an all-decline is Chrome's own "message port closed" wording, and a
message to a frame still loading waits for it. `chrome.storage.local` is
IndexedDB, one record per key, holding each value's JSON text.

**Only strings cross a frame boundary.** An object built in the host's realm
is not an `Object` or an `Array` in a frame's realm, so `instanceof` fails
across frames. `chrome.js` encodes every argument and decodes every answer in
its own realm. That JSON round trip is also exactly what Chrome does to a
message or a storage value.

**An unimplemented `chrome.*` call rejects with "not available in Kazura
Android"**, and an unimplemented event never fires. `background.js` registers
streaming-site content scripts and tab capture at startup, and those calls
fall into catch blocks it already has. When the player or `background.js`
starts using an API the adapter lacks, it fails quietly here, as it would on
the desktop. Add it to `handlers` in `host.js` and the namespace in `chrome.js`
in the same change as the desktop adapter.

## Limits

Known, and each one is the WebView rather than a bug to fix in `extension/`:

- **Memory.** The offscreen document builds a whole lemma table: Spanish
  needs ~2.3 GB of heap on a desktop. A phone's renderer may be killed for
  it. The app restarts the Watch tab when that happens, but on a phone with
  little memory a large-table language may never finish. The real fix is in
  `lemma-index.js`'s store, not here.
- **No "Choose folder".** Android has no `webkitdirectory`. The player's folder
  button opens a multi-file picker; select the video and its subtitles
  together.
- **Touch.** The player was built for a mouse. Tapping a word opens the pop-up,
  but Shift-drag lemma override (`word-selection.js`) and hover affordances have
  no touch equivalent.
- **Anki.** There is no desktop AnkiConnect on a phone. The
  [AnkiConnect Android](https://github.com/KamWithK/AnkiconnectAndroid) app
  serves the same API on `127.0.0.1:8765`, which the app's network config
  allows. Its CORS list has to include `https://kazura.io`, not the
  `chrome-extension://` origin the player's help text names, because that is
  the Watch tab's origin. The `.apkg` export works regardless: it lands in
  Downloads.
- **The Read tab cannot borrow the Watch tab's dictionaries.** On the desktop
  browser, kazura.io asks the extension for its installed dictionaries over
  `externally_connectable` (`EXTERNAL_OPS` in `background.js`). The two tabs
  here are separate WebView profiles with no such channel, so a dictionary is
  downloaded once per tab.
- **Links out of the player** (a word's page, "Open library") open in the Read
  tab when they are kazura.io, and in the phone's browser otherwise.
- **Not yet verified on a device.** The adapter is tested against the real
  extension in Chromium (`test/host-smoke.mjs`), and the APK builds and passes
  lint. The WebView-only behaviours have not run on a phone yet: request
  interception for module workers and the Kiwi sandbox, the bundled site in the
  Read tab, the update install, the profile split,
  fullscreen, the file picker and Blob downloads. Check them first on a new
  device or WebView version.
