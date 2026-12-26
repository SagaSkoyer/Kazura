#!/usr/bin/env python3
"""Stage the Japanese and Korean analyzer assets for upload.

`extension/analyzer-worker.js` runs kuromoji (IPADIC) for Japanese and Kiwi for
Korean. The code ships in the extension; the dictionary and model files are far
too large for that and are fetched at runtime from the same public bucket the
lemma tables use.

This downloads them from their upstream registries, verifies them, and writes
them into a staging directory along with the exact upload commands. It does not
touch S3 itself.

    python tools/fetch_analyzer_assets.py [--out DIR]

Two constraints that are easy to get wrong and silent when you do:

* **Do not set `Content-Encoding: gzip` on the Japanese files.** kuromoji
  fetches `.dat.gz` and gunzips them itself with fflate. If S3 advertises the
  encoding, `fetch` inflates them first and fflate then fails on plain bytes.
  The files are already compressed; that is the whole point of the `.gz`.
* **Korean is pinned to 0.21.0 on both sides.** 0.22 swapped the 36 MB
  `sj.knlm` for a 72 MB neural `cong.mdl` that cannot be left out, taking the
  model set from 41 MB to 104 MB for no measured gain. `kiwi-nlp` in
  `extension/vendor/kiwi/` and `kiwipiepy` in `python-server/requirements.txt`
  must stay on the matching release or the two sides analyse differently.
"""
import argparse
import io
import json
import pathlib
import shutil
import sys
import tarfile
import urllib.request

BUCKET = "sentencio-public-asset"
KUROMOJI = "https://registry.npmjs.org/@sglkc/kuromoji/-/kuromoji-1.1.0.tgz"
KIWI_MODEL_VERSION = "0.21.0"

# Exactly what analyzer-worker.js asks Kiwi for. multi.dict (12 MB) and
# skipbigram.mdl are deliberately absent: the first is proper nouns from
# Wikipedia/Namuwiki that subtitles do not need, the second only matters for
# modelType 'sbg', and neither changed the output on the lines tested.
KIWI_FILES = [
    "sj.knlm", "sj.morph", "default.dict",
    "combiningRule.txt", "extract.mdl", "typo.dict",
]


def fetch(url: str) -> bytes:
    sys.stderr.write(f"  fetching {url}\n")
    with urllib.request.urlopen(url, timeout=300) as response:
        return response.read()


def stage_japanese(out: pathlib.Path) -> list[pathlib.Path]:
    blob = fetch(KUROMOJI)
    written = []
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as tar:
        for member in tar.getmembers():
            name = pathlib.PurePosixPath(member.name).name
            if not member.isfile() or not name.endswith(".dat.gz"):
                continue
            source = tar.extractfile(member)
            if source is None:
                continue
            target = out / "ja" / name
            target.write_bytes(source.read())
            written.append(target)
    return written


def stage_korean(out: pathlib.Path) -> list[pathlib.Path]:
    meta = json.loads(fetch(
        f"https://pypi.org/pypi/kiwipiepy_model/{KIWI_MODEL_VERSION}/json").decode())
    blob = fetch(meta["urls"][0]["url"])
    wanted = set(KIWI_FILES)
    written = []
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as tar:
        for member in tar.getmembers():
            name = pathlib.PurePosixPath(member.name).name
            if not member.isfile() or name not in wanted:
                continue
            source = tar.extractfile(member)
            if source is None:
                continue
            target = out / "ko" / name
            target.write_bytes(source.read())
            written.append(target)
    missing = wanted - {p.name for p in written}
    if missing:
        raise SystemExit(f"kiwipiepy_model {KIWI_MODEL_VERSION} is missing {sorted(missing)}")
    return written


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", default="analyzer-assets",
                        help="staging directory (default: ./analyzer-assets)")
    args = parser.parse_args()

    out = pathlib.Path(args.out).resolve()
    if out.exists():
        shutil.rmtree(out)
    (out / "ja").mkdir(parents=True)
    (out / "ko").mkdir(parents=True)

    print("Japanese — kuromoji IPADIC")
    ja = stage_japanese(out)
    print("Korean — Kiwi", KIWI_MODEL_VERSION)
    ko = stage_korean(out)

    for label, files in (("ja", ja), ("ko", ko)):
        total = sum(f.stat().st_size for f in files)
        print(f"\n{label}/  {len(files)} files, {total / 1048576:.1f} MB")
        for f in sorted(files):
            print(f"    {f.stat().st_size / 1048576:7.2f} MB  {f.name}")

    print(f"""
Staged in {out}

Upload — note the ABSENT --content-encoding, which would break kuromoji:

  aws s3 cp {out}/ja s3://{BUCKET}/analyzers/ja/ --recursive \\
    --cache-control "public, max-age=31536000, immutable"

  aws s3 cp {out}/ko s3://{BUCKET}/analyzers/ko/ --recursive \\
    --cache-control "public, max-age=31536000, immutable"

The bucket policy already covers lemma-tables/ only. Widen it to the
analyzers/ prefix, or add a second statement, or these will 403.""")


if __name__ == "__main__":
    main()
