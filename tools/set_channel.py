"""Turn this checkout into the beta build of the extension and both apps.

    python tools/set_channel.py beta

CI runs this on the `beta` branch just before it builds; `main` builds are the
source as committed. NEVER COMMIT ITS OUTPUT: `beta` is merged into `main`, so
the two branches have to hold the same source, and a committed beta address
would ship to everyone.

A beta build talks to beta.kazura.io, is named "Beta", and has its own app IDs,
so the desktop and Android betas install beside the real apps. Its update feed
is a folder nothing publishes to: with the real one it would offer to replace
itself with the production app.

The extension keeps its ID, because the server and the private bucket's CORS
rule both name it. So Chrome holds one of the two at a time.

Every replacement states how many times it must match. When a file changes
shape this fails, rather than shipping a beta that is half production.
"""

import os
import sys

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

KOTLIN = "Android/app/src/main/java/io/kazura/android"

# (file, old, new, exact number of matches)
BETA = [
    ("extension/config.js", '"https://kazura.io"', '"https://beta.kazura.io"', 1),
    ("extension/manifest.json", '"https://kazura.io/*"', '"https://beta.kazura.io/*"', 2),
    ("extension/manifest.json", '"name": "Kazura"', '"name": "Kazura Beta"', 1),
    ("extension/manifest.json", '"default_title": "Kazura"', '"default_title": "Kazura Beta"', 1),

    ("desktop/src/shared/settings-schema.js", "'https://kazura.io'", "'https://beta.kazura.io'", 1),
    ("desktop/src/shared/site-paths.js", "'https://kazura.io'", "'https://beta.kazura.io'", 1),
    # `name` is what Electron names the settings folder after.
    ("desktop/package.json", '"name": "kazura-desktop"', '"name": "kazura-desktop-beta"', 1),
    ("desktop/package.json", '"appId": "io.kazura.desktop"', '"appId": "io.kazura.desktop.beta"', 1),
    ("desktop/package.json", '"productName": "Kazura Desktop"', '"productName": "Kazura Desktop Beta"', 1),
    ("desktop/package.json", '"shortcutName": "Kazura Desktop"', '"shortcutName": "Kazura Desktop Beta"', 1),
    ("desktop/package.json", "/app-releases/desktop", "/app-releases/beta/desktop", 2),

    ("Android/app/build.gradle.kts", 'applicationId = "io.kazura.android"', 'applicationId = "io.kazura.android.beta"', 1),
    ("Android/app/src/main/res/values/strings.xml", '"app_name">Kazura<', '"app_name">Kazura Beta<', 1),
    ("Android/app/src/main/AndroidManifest.xml", 'android:host="kazura.io"', 'android:host="beta.kazura.io"', 1),
    (f"{KOTLIN}/ExtensionAssets.kt", '"kazura.io"', '"beta.kazura.io"', 1),
    (f"{KOTLIN}/MainActivity.kt", '"https://kazura.io/"', '"https://beta.kazura.io/"', 1),
    (f"{KOTLIN}/MainActivity.kt", '(uri.host == "kazura.io" || uri.host == "www.kazura.io")', 'uri.host == "beta.kazura.io"', 1),
    (f"{KOTLIN}/Updates.kt", "/app-releases/android", "/app-releases/beta/android", 1),
]


def main():
    if sys.argv[1:] != ["beta"]:
        print("usage: python tools/set_channel.py beta", file=sys.stderr)
        return 2

    texts = {}
    problems = []
    for name, old, new, expected in BETA:
        if name not in texts:
            with open(os.path.join(REPO, name), encoding="utf-8", newline="") as f:
                texts[name] = f.read()
        found = texts[name].count(old)
        if found != expected:
            problems.append(f"{name}: expected {expected} of {old!r}, found {found}")
        texts[name] = texts[name].replace(old, new)

    # All or nothing: half a channel is the one outcome worth preventing.
    if problems:
        print("Nothing written. " + "\n".join(problems), file=sys.stderr)
        return 1
    for name, text in texts.items():
        with open(os.path.join(REPO, name), "w", encoding="utf-8", newline="") as f:
            f.write(text)
    print(f"beta: rewrote {len(texts)} files. Do not commit them.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
