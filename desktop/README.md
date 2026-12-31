# Kazura Desktop Companion

Grab text off the screen of something that is not a browser — a game, a visual
novel, a launcher — and read it in the Quick Reader.

    hotkey  ->  drag a box  ->  Google Lens  ->  Quick Reader

The sidebar's **Watch Video** opens the extension's local video player — the
extension's own `player.html`, hosted unchanged.

**Full documentation: [`docs/desktop-companion.md`](../docs/desktop-companion.md).**
It covers the pipeline, the Lens parser's fragility and how to fix it, the
bridge protocol, and the decisions that are easy to undo by accident. Read it
before changing anything here.

## Install

Download from the rolling **`desktop-latest-prerelease`** release. `Setup`
installs to your user profile and adds a Start-menu entry; `Portable` is a
single .exe that keeps its settings in `%APPDATA%`. The build is unsigned, so
SmartScreen warns on first run — *More info* → *Run anyway*. The `beta` branch
publishes its own under `desktop-latest-prerelease-beta`, which talks to
beta.kazura.io and installs beside this one.

Once installed it offers new versions itself; `docs/app-releases.md` is how one
is released.

Signed out, the window opens on the site's sign-in panel alone, without the
front page a browser gets (`client/src/pages/login.tsx`). Sign in once, in the
window, and the session persists across restarts.

Default hotkeys, all changeable on the Settings page's **Desktop app** group (the
sidebar's capture buttons, behind the chevron at its foot, show their own on hover):

| | |
|---|---|
| `Alt+Shift+Q` | **Parse Text** — capture a region and read it in the Quick Reader |
| `Alt+Shift+W` | **Word Lookup** — capture a region and list its words' entries in your installed dictionaries |
| `Alt+Shift+H` | show / hide the window |

For it to float over a game, run the game in **borderless windowed**. An
exclusive-fullscreen game covers every overlay, including this one.

## Develop

```bash
(cd .. && npm ci && npm run build:app)   # the site's UI, which the app carries
npm install
npm start                 # that UI, against the live server
npm test                  # pure modules — runs anywhere, any Node
npm run test:electron     # needs a display: xvfb-run -a npm run test:electron
npm run test:site         # needs a display and openssl
npm run test:audio        # needs a display: audio track switching, by ear
npm run dist              # the .exe — Windows only
```

Set `siteUrl` in `%APPDATA%\Kazura Desktop\settings.json` to
`http://localhost:5173` to work against a local `npm run dev`. It has no
control in the Settings panel; restart the app after editing the file.

## Layout

| | |
|---|---|
| `src/main/main.js` | the capture pipeline, end to end |
| `src/main/capture.js` | freeze the displays, crop the selection |
| `src/main/overlay.js` + `renderer/overlay.*` | the region picker |
| `src/main/comic-files.js` | the Comics library's file references: the OS dialog, tokens, byte-range reads |
| `src/main/ocr/` | the engines — `lens.js` (protobuf to Google Lens), `windows-ocr.js`, `protobuf.js`, and the registry — plus `lens-relay.js`, which posts the Comics page's own Lens requests and hands the bytes back |
| `src/main/site-bundle.js` + `shared/site-paths.js` | the site's UI, answered from the app's own files at kazura.io's address |
| `src/main/updates.js` | the "new version available" state behind the site's pop-up |
| `src/main/floating-window.js` + `renderer/controls.*` | the title bar (pin, –, □, ×, notice; it drags the window), the embedded site below it, the text bridge |
| `src/main/ipc.js` | every IPC channel, shared with the integration test |
| `src/main/extension-host.js` + `preload/extension.js` + `extension-storage.js` | the `chrome.*` adapter that runs `extension/player.html` and its background as-is |
| `src/main/aligner.js` + `preload/aligner.js` + `renderer/aligner.*` | the Bulk Align Subtitles view, in the site's main pane — folders in, retimed videos out |
| `src/main/python-env.js` | the aligner's one-time venv + alass install, under `<userData>\align-tools\` |
| `python/align_subs.py` | the aligner's worker: match by speech, retime, mux. A port of `subs_retimer_fixed\code\retime.py` — change both together |
| `python/test_align_subs.py` | the matching tests (`python -m unittest test_align_subs`; not in `npm test`) |
| `test-electron/aligner.js` | the aligner view's integration test (`npm run test:aligner`) — fakes the toolchain, so it needs no venv |
| `src/shared/` | Electron-free and unit-tested: rects, settings schema, protocol |
| `test/` | unit tests — pure, no Electron |
| `test-electron/` | the integration smoke test — needs a real Electron |
| `src/main/app-icon.js` | the taskbar/tray icon's black-or-white ink, following the taskbar's theme |
| `src/assets/` | generated icons — `python tools/build_icons.py` |

`src/renderer/tokens.css` mirrors the token block at the top of
`extension/popup.css` and `extension/player.css`. All three move together.
