"""Copy the UI spec (extension/ui-tokens.css) to the surfaces that cannot read it.

The extension is the most constrained package (everything it loads must be
inside extension/), so the canonical file lives there and the website and the
desktop renderer carry byte-identical copies. Android ships extension/ as is.

    python tools/sync_ui_tokens.py          # write the copies
    python tools/sync_ui_tokens.py --check  # fail if a copy has drifted

See docs/design-system.md.
"""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "extension" / "ui-tokens.css"
COPIES = [
    ROOT / "client" / "src" / "ui-tokens.css",
    ROOT / "desktop" / "src" / "renderer" / "ui-tokens.css",
]


def main() -> int:
    check = "--check" in sys.argv[1:]
    source = SOURCE.read_bytes()
    stale = []
    for copy in COPIES:
        if copy.exists() and copy.read_bytes() == source:
            continue
        if check:
            stale.append(copy)
        else:
            copy.write_bytes(source)
            print(f"wrote {copy.relative_to(ROOT)}")
    if stale:
        for copy in stale:
            print(f"stale: {copy.relative_to(ROOT)} differs from extension/ui-tokens.css")
        print("run: python tools/sync_ui_tokens.py")
        return 1
    if check:
        print("ui-tokens.css copies are in sync")
    return 0


if __name__ == "__main__":
    sys.exit(main())
