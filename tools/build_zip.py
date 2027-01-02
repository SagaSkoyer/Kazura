"""Build Extension_zip/kazura-extension.zip from extension/.

.github/workflows/extension-zip.yml runs this on every push that touches
extension/ and publishes the result as the rolling `latest-prerelease` release.
Run it by hand only to test a package locally: Extension_zip/ is git-ignored.

Run from anywhere:  python tools/build_zip.py

Why not `zip -r`: the `zip` binary is not installed in this machine's git-bash.
Why not PowerShell's System.IO.Compression: it works, but needs two assemblies
loaded and manual separator rewriting, and the path-safety guardrail trips on the
separator-swap literal. zipfile writes forward-slash entry names natively, which
is what matters — manifest.json and fonts/fonts.css both reference subdirectories
and would break if Chrome saw backslashes.

Also copies extension/{manifest.json,config.js} beside the zip, for the release
assets that users drop into their own extension folder.
"""

import os
import shutil
import sys
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, ".."))
EXT = os.path.join(REPO, "extension")
OUT_DIR = os.path.join(REPO, "Extension_zip")
OUT = os.path.join(OUT_DIR, "kazura-extension.zip")

# Top-level files that ship. README.md deliberately does not.
TOP = [
    "background.js", "config.js", "content.css", "content.js", "injected.js",
    "manifest.json", "popup.css", "popup.html", "popup.js", "ui-tokens.css",
    "player.html", "player.js", "player.css", "mining.js", "mine-anki.js",
    "mined.html", "mined.js", "mined.css",
    "pcm-worklet.js", "ffmpeg-client.js", "ffmpeg-worker.js",
    # Caption generation's source audio (source-audio.js is a content script;
    # sabr-replay.js is injected into the YouTube page) and the 16x media-
    # buffer capture: its background half, the document_start bridge and the
    # three page-world scripts it registers in the capture windows.
    "source-audio.js", "site-audio.js", "sabr-replay.js",
    "audio-capture-background.js", "audio-capture-bridge.js",
    "mgk-capture-worker.js", "mgk-hijack.js", "mgk-sabr-early.js", "mgk-stitch.js",
    "offscreen.html", "offscreen.js", "dictionary-worker.js",
    "word-popup.js", "word-popup.css",
    "word-selection.js",
    "word-states.js", "tokenize-local.js", "lemma-index.js",
    "analyzer.js", "analyzer-worker.js", "analyzer-assets.js",
    "analyzer-status.js",
    "kiwi-sandbox.html", "kiwi-sandbox.js",
    "video-settings.js", "video-settings.css",
    "watch-time.js",
    "title-translate.js", "title-translate.css",
]
# `lemma/` holds the surface-form -> base-lemma tables, one JSON per language
# (see docs/lemma-index-format.md). Shipping none of them is a valid build —
# a language without a table simply has no lemmatization — so unlike the DIRS
# above this one is allowed to be empty or absent.
DIRS = ["icons", "vendor", "fonts", "lemma"]

# Taken from the repository root, so there is no second copy in extension/.
LEGAL = ["LICENSE", "licenses.txt"]

# Entries Chrome will fail on if they are missing or misnamed.
SANITY = [
    *LEGAL,
    "manifest.json", "ui-tokens.css", "popup.html", "popup.css", "player.html", "player.css",
    # The mined-cards window the popup opens; without these the queue has
    # nowhere to be drained from.
    "mined.html", "mined.js", "mined.css",
    # The shared word pop-up: a content-script entry and a player.html <script>.
    # Missing either one and clicking a word throws instead of opening.
    "word-popup.js", "word-popup.css",
    # Shift-drag a span of subtitle to look it up as the base form. Loaded by
    # both video surfaces, which call KazuraWordSelection from a mouseup and
    # from every word's click handler — missing it and clicking a word throws.
    "word-selection.js",
    # Netflix and Bilibili caption generation; content.js calls it by name.
    "site-audio.js",
    # The word-state store, likewise loaded by both surfaces — and loaded FIRST,
    # since content.js and player.js call KazuraWordStates while rendering a
    # line. Missing it and every subtitle line throws on paint.
    "word-states.js",
    # The local tokenizer, loaded FIRST of all on both video surfaces: it is
    # what turns a subtitle cue into words at all now, with no server call.
    # Missing it and no line is ever segmented, underlined or clickable.
    "tokenize-local.js",
    # Surface form -> base lemma, the step between tokenizing and painting.
    # Missing it and every inflected word paints as unknown.
    "lemma-index.js",
    # Japanese and Korean morphological analysis. The lemma table cannot serve
    # either language, so without these two a Japanese cue is shattered into
    # single characters and a Korean one keeps its particles glued to the stem.
    "analyzer.js", "analyzer-worker.js",
    # The store that keeps the 17 MB / 41.6 MB of downloaded dictionary between
    # sessions, imported by background.js, offscreen.js AND analyzer-worker.js.
    # Missing it and all three fail to load as modules — no analysis, and no
    # dictionary store either, since offscreen.js is what hosts it.
    "analyzer-assets.js",
    # The shared description of that download: a content-script entry, a
    # player.html <script> and a popup.html <script>. Missing it and all three
    # surfaces silently stop reporting the one-time setup.
    "analyzer-status.js",
    "vendor/kuromoji/kuromoji.js",
    "vendor/kiwi/kiwi-wasm.wasm", "vendor/kiwi/build/kiwi-wasm.js",
    # Korean only runs inside this sandboxed page: embind builds its invokers
    # with new Function(), which the extension-page CSP forbids.
    "kiwi-sandbox.html", "kiwi-sandbox.js",
    # The shared video settings panel, likewise a content-script entry and a
    # player.html <script>. Missing either and the cog throws instead of
    # opening.
    "video-settings.js", "video-settings.css",
    # The shared watch-time tracker: a content-script entry and a player.html
    # <script>. Missing it and both video surfaces throw on construction.
    "watch-time.js",
    # Hover-to-translate on YouTube titles. A content-script entry only (no
    # player equivalent — there are no titles to hover on a local video).
    "title-translate.js", "title-translate.css",
    "icons/icon16.png", "icons/icon32.png", "icons/icon48.png",
    "icons/icon128.png", "icons/logo-cream.png",
    "fonts/fonts.css", "fonts/ui.css",
    # index.mjs resolves sqlite3.wasm off its own import.meta.url, so the two
    # must ship together in this directory or the dictionary store fails to init.
    "vendor/sqlite/index.mjs", "vendor/sqlite/sqlite3.wasm",
]


def build():
    os.makedirs(OUT_DIR, exist_ok=True)
    if os.path.exists(OUT):
        os.remove(OUT)

    missing = []
    count = 0
    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as z:
        for name in TOP:
            path = os.path.join(EXT, name)
            if not os.path.isfile(path):
                missing.append(name)
                continue
            z.write(path, name)
            count += 1
        for d in DIRS:
            root_dir = os.path.join(EXT, d)
            if not os.path.isdir(root_dir):
                # lemma/ is optional: no table means no lemmatization for that
                # language, which is a degraded build rather than a broken one.
                if d != "lemma":
                    missing.append(d + "/")
                continue
            for root, _, files in os.walk(root_dir):
                for f in sorted(files):
                    # Documentation never ships; lemma/README.md explains the
                    # directory to us, not to Chrome.
                    if f == "README.md":
                        continue
                    full = os.path.join(root, f)
                    rel = os.path.relpath(full, EXT).replace(os.sep, "/")
                    z.write(full, rel)
                    count += 1

    with zipfile.ZipFile(OUT, "a", zipfile.ZIP_DEFLATED) as z:
        for name in LEGAL:
            z.write(os.path.join(REPO, name), name)
            count += 1

    for name in ("manifest.json", "config.js"):
        shutil.copyfile(os.path.join(EXT, name), os.path.join(OUT_DIR, name))

    print(f"{count} entries, {os.path.getsize(OUT) / 1048576:.2f} MB -> {OUT}")
    print("synced loose Extension_zip/manifest.json + config.js")

    with zipfile.ZipFile(OUT) as z:
        if z.testzip() is not None:
            missing.append("CORRUPT: " + str(z.testzip()))
        names = set(z.namelist())
        missing += [f"entry {n}" for n in SANITY if n not in names]
        missing += [f"backslash in {n}" for n in names if "\\" in n]

    if missing:
        print("PROBLEMS:", ", ".join(missing), file=sys.stderr)
        return 1
    print("ok — all expected entries present, forward slashes only")
    return 0


if __name__ == "__main__":
    raise SystemExit(build())
