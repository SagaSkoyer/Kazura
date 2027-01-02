#!/usr/bin/env python
r"""Bulk Align Subtitles — assign a folder of subtitles to a folder of videos, retime
each one against the video's own audio, and mux the results back in.

This is the worker behind the desktop app's **Bulk Align Subtitles** window
(`desktop/src/main/aligner.js`). It is a port of
`subs_retimer_fixed\code\retime.py`, and the retiming half is a port on purpose:
`extract_audio_reference`, `run_alass` / `run_ffsubsync` / `run_autosubsync`,
`embed_video`, `make_condensed_audio` and `compute_shift_stats` do what that
script does, with the same ffmpeg and engine arguments, so a subtitle retimed
here and one retimed by `run.bat` get the same timings. Change one and change
the other. `run_autosubsync` is the one that has moved on: it fits on the spoken
cues alone and keeps a fit autosubsync doubts. `embed_video` has too: it can add
the tracks to the video itself, and replaces those of an earlier run. The track NAMES and their order are this app's own (`ENGINE_ORDER`,
`ENGINE_LABELS`): "Aligned (method 1)" and so on, shared with the video player.

Two things are NOT ports, and they are why this file exists:

1. **Pairing.** The retimer pairs the Nth subtitle with the Nth video by sort
   order and tells the user to check it. That is fine for a folder someone just
   filled by hand and useless for a season pulled from two places, where the
   subtitle names are the Japanese episode titles and the video names are the
   English ones (which is exactly the case in the retimer's own INPUT_ folders).
   Here each video is transcribed in full with faster-whisper and the
   transcript's characters are matched against every candidate subtitle in full;
   a file's score is the share of its lines that were heard anywhere in the
   video, and the best-scoring pairs are taken first, one subtitle per video.
   Cue timings play no part — the file is mistimed by assumption. See
   `score_subtitle` and `match_subtitles`.

2. **It never asks.** The retimer prompts for an audio track on stdin. This one
   is driven by a JSON job on stdin and reports as newline-delimited JSON on
   stdout, so the window can draw progress and the audio track is a value in
   the job rather than a question.

STDOUT IS THE PROTOCOL. One JSON object per line, nothing else — every human
-readable line goes out as a `log` event or to stderr. `emit` is the only thing
that may write to it.

Usage:
    python align_subs.py probe   < job.json    # audio tracks of every video
    python align_subs.py run     < job.json    # the whole pipeline
    python align_subs.py single  < job.json    # one subtitle, one video, no mux
"""

import json
import os
import re
import shutil
import statistics
import subprocess
import sys
import sysconfig
import tempfile
import time
import unicodedata
from pathlib import Path

# ---------------------------------------------------------------------------
# stdout is the event stream; nothing else may touch it
# ---------------------------------------------------------------------------

_STDOUT = sys.stdout
# Anything that prints (a library's banner, a stray debug line) lands on stderr,
# where the host logs it, instead of corrupting a JSON line mid-stream.
sys.stdout = sys.stderr

# huggingface_hub prints a six-line warning, twice, about Windows symlinks
# needing Developer Mode. It is advice about disk usage for a cache that holds
# one model, and it arrives in the middle of the first transcription looking
# like the thing that went wrong. Nothing here needs the hub's telemetry
# either. `setdefault`, so a user who sets these themselves still wins.
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

for _stream in (_STDOUT, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def emit(event: str, **fields) -> None:
    """Write one event to the real stdout and flush it.

    Flushing every line is the point: the window's progress is this stream, and
    a buffered pipe would deliver a whole episode's worth of events at once.
    """
    _STDOUT.write(json.dumps({"event": event, **fields}, ensure_ascii=False) + "\n")
    _STDOUT.flush()


def log(message: str, level: str = "info") -> None:
    emit("log", level=level, message=str(message))


# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

MEDIA_EXTS = {".mkv", ".mp4", ".avi", ".m4v", ".mov", ".webm", ".flv", ".wmv", ".ts", ".m2ts"}
SUB_EXTS = {".srt", ".ass", ".ssa", ".vtt", ".sub"}

#: The order the tracks are made, muxed and listed in. The labels are what the
#: user sees in a player's subtitle menu, numbered in this order. The video
#: player's align button takes both from here (`do_single`), so one method has
#: one name everywhere.
ENGINE_ORDER = ["FFSUBSYNC", "ALASS", "AUTOSUBSYNC"]
ENGINE_LABELS = {
    "FFSUBSYNC": "Aligned (method 1)",
    "ALASS": "Aligned (method 2)",
    "AUTOSUBSYNC": "Aligned (method 3)",
}
ORIGINAL_LABEL = "Untimed-Original"
#: Every name a run gives a track. A new run replaces the tracks that have one.
OUR_TRACKS = {*ENGINE_LABELS.values(), ORIGINAL_LABEL}

#: Made inside the videos' folder, each only when its option is on.
COPIES_DIR = "Aligned Videos"
SUBTITLES_DIR = "Aligned Subtitles"
AUDIO_DIR = "Audio"

_LANG_NORM = {
    "jpn": "ja", "eng": "en", "zho": "zh", "chi": "zh", "cmn": "zh", "kor": "ko",
    "fre": "fr", "fra": "fr", "ger": "de", "deu": "de",
    "spa": "es", "ita": "it", "por": "pt", "rus": "ru", "hin": "hi",
}
_LANG_TO_3 = {
    "ja": "jpn", "en": "eng", "zh": "zho", "ko": "kor",
    "fr": "fra", "de": "deu", "es": "spa", "it": "ita", "pt": "por",
    "ru": "rus", "hi": "hin",
}


def norm_lang(tag: str) -> str:
    t = (tag or "").lower()
    return _LANG_NORM.get(t, t[:2] if len(t) >= 2 else t)


# ---------------------------------------------------------------------------
# ffmpeg / ffprobe
#
# The retimer calls bare `ffmpeg` and leans on it being on PATH. Here the host
# resolves both up front and passes them in the job, because the alass release
# the installer unpacks carries its own pair and that is the fallback when the
# user has no system ffmpeg.
# ---------------------------------------------------------------------------

FFMPEG = "ffmpeg"
FFPROBE = "ffprobe"


def run_quiet(cmd: list, **kwargs) -> subprocess.CompletedProcess:
    """subprocess.run with the flags every call here wants.

    `creationflags` keeps ffmpeg from flashing a console window on top of the
    app — the whole batch is dozens of ffmpeg invocations, and without it each
    one blinks a black rectangle over whatever the user is doing.
    """
    flags = 0
    if os.name == "nt":
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=flags,
        **kwargs,
    )


def probe(video: Path) -> dict:
    """ffprobe a file into the same dict shape `ffmpeg.probe` returns."""
    proc = run_quiet([
        FFPROBE, "-v", "error", "-show_format", "-show_streams",
        "-of", "json", str(video),
    ])
    if proc.returncode != 0:
        raise RuntimeError(f"ffprobe failed: {(proc.stderr or '')[-500:]}")
    return json.loads(proc.stdout or "{}")


def audio_streams_of(info: dict) -> list:
    return [s for s in info.get("streams", []) if s.get("codec_type") == "audio"]


def count_subtitle_streams(info: dict) -> int:
    return len([s for s in info.get("streams", []) if s.get("codec_type") == "subtitle"])


def duration_of(info: dict) -> float:
    try:
        return float(info.get("format", {}).get("duration") or 0.0)
    except (TypeError, ValueError):
        return 0.0


def track_matches_sub_lang(stream: dict, sub_lang: str) -> bool:
    tag = stream.get("tags", {}).get("language", "")
    if not tag:
        return False
    return norm_lang(tag) == norm_lang(sub_lang)


def recommended_ordinal(streams: list, sub_lang: str):
    """1-based ordinal of the first track tagged the subtitle language."""
    for i, s in enumerate(streams, 1):
        if track_matches_sub_lang(s, sub_lang):
            return i
    return None


def resolve_audio_index(streams: list, ordinal, sub_lang: str):
    """The absolute stream index to align against, by the retimer's rules.

    `ordinal` is a 1-based position among this video's AUDIO tracks. A file with
    fewer tracks than that falls back to language, then to the first track,
    rather than being skipped.
    """
    if not streams:
        return None
    if ordinal and ordinal <= len(streams):
        return streams[ordinal - 1].get("index")
    if ordinal:
        log(
            f"only {len(streams)} audio track(s) present; cannot use track "
            f"{ordinal}. Selecting by language instead.",
            "warn",
        )
    rec = recommended_ordinal(streams, sub_lang)
    return (streams[rec - 1] if rec else streams[0]).get("index")


# ---------------------------------------------------------------------------
# Subtitle reading
# ---------------------------------------------------------------------------

_SRT_TIME = re.compile(
    r"(\d\d):(\d\d):(\d\d)[,.](\d\d\d)\s*-->\s*(\d\d):(\d\d):(\d\d)[,.](\d\d\d)"
)
_SRT_BLOCK_TIME = _SRT_TIME


def _srt_to_seconds(h, m, s, ms) -> float:
    return int(h) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000.0


def _srt_to_ms(h, m, s, ms) -> int:
    return ((int(h) * 60 + int(m)) * 60 + int(s)) * 1000 + int(ms)


def srt_as_srt(sub: Path, work: Path) -> Path:
    """The supplied subtitle as .srt, converting with ffmpeg when it is not.

    Every engine takes SRT in, and so does the cue reader below.
    `srt_path_for_orig` in the retimer, with a name that says what it does.
    """
    if sub.suffix.lower() == ".srt":
        return sub
    converted = work / f"{sub.stem}.orig.srt"
    run_quiet([FFMPEG, "-y", "-i", str(sub), str(converted)])
    return converted if converted.exists() else sub


def parse_srt_cues(path: Path) -> list:
    """[(start_seconds, whitespace-stripped text), ...] — the retimer's reader."""
    cues = []
    text = path.read_text(encoding="utf-8", errors="replace")
    for block in re.split(r"\n\s*\n", text):
        m = _SRT_TIME.search(block)
        if not m:
            continue
        start = _srt_to_seconds(*m.group(1, 2, 3, 4))
        after = block[m.end():]
        norm = re.sub(r"\s+", "", re.sub(r"<[^>]+>", "", after))
        if norm:
            cues.append((start, norm))
    return cues


def parse_srt_periods_ms(srt_path: Path) -> list:
    periods = []
    text = srt_path.read_text(encoding="utf-8", errors="replace")
    for block in re.split(r"\n\s*\n", text):
        m = _SRT_BLOCK_TIME.search(block)
        if not m:
            continue
        if not block[m.end():].strip():
            continue
        periods.append([_srt_to_ms(*m.group(1, 2, 3, 4)), _srt_to_ms(*m.group(5, 6, 7, 8))])
    return periods


# ---------------------------------------------------------------------------
# FIRST GOAL: which subtitle belongs to which video
#
# faster-whisper transcribes the video's chosen audio track IN FULL, and the
# transcript's CHARACTERS are matched against each candidate subtitle IN FULL.
# A file's score is the percentage of its distinct character runs that were
# heard anywhere in the video, which is what the window prints per video. The
# transcript is never kept, shown or embedded; it exists only to answer "which
# of these files is this episode's".
#
# TIMING PLAYS NO PART IN THIS, DELIBERATELY. An earlier version transcribed a
# five-minute window and only scored cues timed near it, which needed a slack
# for the mistiming, a sliding slice to undo the ceiling that slack imposed, a
# minimum slice size to stop the slide inventing a score, and a retry for
# windows that happened to hold no dialogue — four interlocking numbers, all to
# compensate for not having listened to the whole thing. Whole against whole
# needs none of them: the subtitle being matched is mistimed by assumption, and
# a question that never consults a cue's timestamp cannot be wrong about it.
#
# The score is shared character n-grams rather than a string distance because:
#
#   * It survives ASR error. Whisper will mishear a name, drop a particle and
#     punctuate differently from a broadcast caption; a line still shares most
#     of its character runs with what was heard.
#   * It survives reordering and re-segmentation. Each cue is tested against the
#     whole transcript rather than against a line of it, so a cue whisper merged
#     with its neighbour, or split, still matches.
#   * It is linear. A season is 12 videos x 12 candidates = 144 comparisons, and
#     a set intersection per cue disappears next to the transcription feeding it.
# ---------------------------------------------------------------------------

#: How long a character run has to be to count as shared. SIX.
#:
#: This is the single highest-leverage number in the file, and it was tuned by
#: sweeping n from 2 to 30 over two shows (22 positives, 23 negatives, every
#: video also scored against a folder its own subtitle had been removed from):
#:
#:     n     worst correct      best wrong        verdict
#:     2     38.8%  gap  1.8    69.3%  gap 19.4   unusable
#:     3     21.4%  gap  7.4    21.2%  gap 10.1   regimes overlap
#:     4     17.1%  gap 10.4    12.1%  gap  3.9   works, little headroom
#:     6     15.4%  gap 14.2     3.6%  gap  1.5   <-- all three axes clear
#:     8     11.1%  gap 10.1     2.6%  gap  0.8   good, lower scores
#:    12      5.7%  gap  5.3     0.6%  gap  0.4   correct matches near zero
#:    20      0.5%  gap  0.5     0.0%  gap  0.0   scores collapse
#:    25     ranking breaks: 14/22 videos pick the wrong file
#:
#: Short runs are defeated by FORMULAIC SPEECH. Pokemon recites Team Rocket's
#: motto, the narrator's framing lines and a dozen catchphrases verbatim in
#: nearly every episode, so on bigrams every candidate scores well — wrong ones
#: reached 69%, and one correct answer was 1.8 points clear of a wrong one.
#:
#: Long runs are defeated by ASR ERROR. Twenty correct characters in a row is
#: rare even in a good transcription, so by n=20 correct pairings score under
#: 5% and by n=25 the ranking itself fails. Longer is NOT safer, and the
#: intuition that it should be is worth resisting: past about 12 the signal
#: being measured is the transcriber's luck, not the episode's identity.
#:
#: Six is in the middle of the usable band, and at six all three of score, gap
#: and ratio separate the two regimes on their own — so any one of them could
#: degrade on an unseen show and the other two would still refuse a wrong file.
NGRAM = 6

#: Cues shorter than this are dropped before scoring. "はい" shares everything it
#: has with any transcript containing it anywhere, so short lines match the
#: wrong episode as readily as the right one and only add noise. A cue between
#: this and `NGRAM` yields itself, so it becomes an exact-substring test.
MIN_CUE_CHARS = 4

# --- Accepting a winner ----------------------------------------------------
#
# Measured over two shows at once — 18 Pokemon episodes against 117 candidates
# and 3 Cautious Hero episodes against 12 — with every video also scored
# against a folder its own subtitle had been removed from. 22 positives, 23
# negatives, at the NGRAM above and the pooled metric in `score_subtitle`:
#
#                        score          gap over runner-up    ratio
#   correct present   23.7 - 56.8%        22.1 - 55.6 pts   10.3 - 48x
#   correct ABSENT     0.3 -  3.4%         0.0 -  0.6 pts   1.00 - 1.54x
#
# Every axis separates on its own — 7.0x on score, 37x on gap, 6.7x on ratio —
# so each threshold below sits between the two regimes and all three must pass.
# That redundancy is the point: a rule resting on one feature is one unusual
# show away from failing, and two earlier ones did exactly that.
#
# TWO EARLIER CALIBRATIONS FAILED BY TRUSTING AN ABSOLUTE SCORE. `MIN_SCORE =
# 40` with a 2.5x fallback was tuned against five-minute sampling; whole-file
# transcription moved every number and that floor began admitting a wrong
# answer scoring 44.7%. Its replacement, a 1.4x ratio on bigrams, threw away
# 6 of 16 real matches on Pokemon because formulaic dialogue lifts every
# candidate at once. A score depends on the show, on how much of the subtitle
# track is songs and signs, and on how well the ASR coped.

#: Below this, treat it as "nothing was heard" — a failed or near-empty
#: transcription makes every gap and ratio meaningless.
MIN_SCORE = 10.0

#: The winner must also beat the runner-up by this many points AND this ratio.
MIN_MARGIN = 8.0
MIN_SCORE_RATIO = 3.0

#: Two candidate files whose runs overlap this much are treated as one
#: subtitle, not as rivals (`dedupe_candidates`). Different episodes of this
#: corpus overlapped by at most 0.125; duplicates, trims and subsets by 1.000.
DUPLICATE_OVERLAP = 0.5

#: A winner this close to the runner-up is still used — it is still the best
#: evidence there is — but the window says so. Above `MIN_MARGIN`, so there is a
#: band that is accepted and flagged rather than silently taken.
TIE_NOTE_MARGIN = 20.0

#: Accepted, but scoring under this is flagged too. Just under the weakest
#: correct pairing measured (23.7%), so a flag should be rare.
GOOD_SCORE = 20.0


def normalize_for_match(text: str) -> str:
    """Strip everything that is a notation choice rather than speech.

    A caption writes 「ねえ、聞いてる?」 where whisper writes ねえ聞いてる, and
    neither spelling should cost the pairing anything. So: markup and ASS
    override blocks go, bracketed speaker labels and screen text go (they are
    the caption file describing the audio rather than transcribing it), and then
    everything that is not a letter, a mark or a digit goes.

    THE LAST STEP IS A UNICODE CATEGORY TEST, NOT A LIST OF CHARACTERS. It was
    a hand-written class first, and it was wrong in the way every such class is
    wrong: it held 〜 (U+301C WAVE DASH) and not ～ (U+FF5E FULLWIDTH TILDE),
    which is the one that appears in these very subtitle filenames. A list has
    to be complete to work and gives no sign when it is not — the cue just
    scores slightly lower against the right episode. `[\\p{L}\\p{N}]` after NFKC
    is also exactly the rule `python-server/word_filter.py` applies to decide
    whether a token is a word at all, so the two agree about what a character
    is, for the same reason.
    """
    text = re.sub(r"<[^>]+>", "", text)
    text = re.sub(r"\{[^}]*\}", "", text)            # ASS override blocks
    # NFKC first, so the bracket pass sees one width of each pair; 【】 and 〈〉
    # are not compatibility characters and have to be named anyway.
    text = unicodedata.normalize("NFKC", text)
    text = re.sub(r"[\(\[【〈][^\)\]】〉]*[\)\]】〉]", "", text)
    return "".join(c for c in text if unicodedata.category(c)[0] in "LMN")


def ngrams(text: str, n: int = NGRAM) -> set:
    """Every run of `n` characters in `text`.

    A string shorter than `n` yields itself, so a very short cue still has
    something to compare rather than an empty set that would divide by zero.
    """
    if len(text) < n:
        return {text} if text else set()
    return {text[i:i + n] for i in range(len(text) - n + 1)}


def add_gpu_libraries() -> None:
    """Let CTranslate2 find the CUDA DLLs that requirements-gpu.txt installed.

    The wheels unpack to site-packages/nvidia/<library>/bin, which nothing
    searches. CTranslate2 loads them by bare name in the middle of a decode, and
    that lookup reads PATH; `os.add_dll_directory` alone does not reach it.
    """
    root = Path(sysconfig.get_path("purelib")) / "nvidia"
    found = [str(folder) for folder in sorted(root.glob("*/bin")) if folder.is_dir()]
    if found:
        os.environ["PATH"] = os.pathsep.join([*found, os.environ.get("PATH", "")])


class Transcriber:
    """faster-whisper, loaded once for the whole batch.

    The model is the expensive thing here — a few seconds to build and a few
    hundred MB resident — and a batch is a season, so it is built on first use
    and kept. CUDA with float16 where there is a working GPU, CPU with int8
    otherwise; the pair is immersion-mpv's whisper_ref.py, and it is also why
    this needs no torch, since CTranslate2 carries its own kernels.

    THE FALLBACK HAS TO WRAP THE TRANSCRIPTION, NOT THE LOAD. A machine with an
    NVIDIA driver but no CUBLAS — which is the normal state of a gaming PC that
    has never had the CUDA toolkit on it — builds a cuda model perfectly
    happily and then fails on the first decode with "Library cublas64_12.dll is
    not found". Worse, `model.transcribe` returns a LAZY generator, so even the
    decode does not raise until something iterates it. Catching only
    construction (which is what this class did first, and what reading
    whisper_ref.py's `listen()` too quickly suggests) leaves every video with
    an empty transcript and every subtitle scoring 0%, with the real reason one
    line deep in a log nobody opens.
    """

    #: Most capable first. A device that fails is struck off for the rest of
    #: the batch rather than retried per video: the reason it failed is a
    #: missing library, and twelve episodes would each pay for the discovery.
    DEVICES = (("cuda", "float16"), ("cpu", "int8"))

    def __init__(self, model_name: str, download_root: Path, language: str, gpu: bool = False):
        self.model_name = model_name
        self.download_root = download_root
        self.language = language or None
        self._model = None
        #: "Use graphics card" off starts past the cuda entry.
        self._at = 0 if gpu else 1
        if gpu:
            add_gpu_libraries()

    def _load(self):
        """The model on the current device, building it if it is not up yet."""
        from faster_whisper import WhisperModel

        while self._model is None:
            if self._at >= len(self.DEVICES):
                raise RuntimeError("no usable device for speech recognition")
            device, compute = self.DEVICES[self._at]
            self.download_root.mkdir(parents=True, exist_ok=True)
            try:
                emit("stage", stage="model",
                     message=f"Loading the {self.model_name} speech model ({device})…")
                self._model = WhisperModel(
                    self.model_name,
                    device=device,
                    compute_type=compute,
                    download_root=str(self.download_root),
                )
                log(f"speech model {self.model_name} loaded on {device}/{compute}")
                emit("stage", stage="transcribe", message="Listening…")
            except Exception as error:
                log(f"{device} is unavailable ({error})", "info")
                self._at += 1
        return self._model

    def _demote(self, error: Exception) -> bool:
        """Drop to the next device down. False when there is none."""
        device = self.DEVICES[self._at][0]
        self._at += 1
        self._model = None
        if self._at >= len(self.DEVICES):
            log(f"transcription failed on the {device} and there is nothing to fall back to: "
                f"{error}", "error")
            return False
        log(f"transcription failed on the {device} ({error}); "
            f"switching to the {self.DEVICES[self._at][0]} for the rest of this run", "warn")
        return True

    def transcribe(self, wav: Path) -> str:
        """The window's speech as one normalized string of characters.

        `beam_size=1`, `vad_filter=True` and `condition_on_previous_text=False`
        are immersion-mpv's settings, and they suit this job for a second
        reason: nothing here reads the transcript, so beam search would buy
        fluency that the n-gram score cannot spend, and leaving the previous
        text out of the context stops one mishearing from propagating down the
        window.

        The generator is drained inside the try, which is the whole point —
        see the class docstring.
        """
        while True:
            try:
                model = self._load()
                segments, _info = model.transcribe(
                    str(wav),
                    language=self.language,
                    vad_filter=True,
                    condition_on_previous_text=False,
                    beam_size=1,
                )
                text = "".join(s.text or "" for s in segments)
                return normalize_for_match(text)
            except Exception as error:  # noqa: BLE001 — any failure means "try the CPU"
                if not self._demote(error):
                    raise


def score_subtitle(transcript_grams: set, wanted: set) -> dict:
    """What share of this subtitle's character runs were heard in the video.

    COUNT SHARED RUNS, DO NOT COUNT MATCHED LINES. An earlier version scored
    each cue separately — what fraction of ITS n-grams were present — and then
    counted the cues that cleared a threshold. That throws most of the signal
    away, because a cue is short: these average 13 characters, so at any useful
    n most cues hold only a handful of runs and the per-cue verdict is nearly
    binary. Pooling first roughly doubles the separation between a right answer
    and a wrong one (worst-case 2.9x -> 6.7x over the same two shows) and
    deletes a tuning parameter, since there is no per-cue threshold left.

    The n-grams are a SET, so a phrase repeated all season — Team Rocket's
    motto, the narrator's sign-off — contributes once however often it recurs.
    That is a second reason this beats counting lines: formulaic repetition
    stops being rewarded, for free.

    Pooled PER CUE rather than over the whole file joined together. Joining
    invents runs that span a cue boundary and exist in neither the subtitle nor
    the speech, and measurably scores slightly worse (6.6x against 6.7x).

    No timestamps are read. The subtitle being matched is mistimed by
    assumption — that is the whole reason it is about to be retimed — so a
    question that never consults a cue's timing cannot be wrong about it.
    """
    if not wanted:
        return {"considered": 0, "matched": 0, "percent": 0.0}
    heard = len(wanted & transcript_grams)
    return {
        "considered": len(wanted),
        "matched": heard,
        "percent": 100.0 * heard / len(wanted),
    }


def subtitle_grams(cues: list) -> set:
    """Every distinct character run in a subtitle file.

    Built once per file rather than once per (video, file): a season is 20
    videos against 117 candidates, and rebuilding these inside the scoring loop
    was 2340 set constructions where 117 do.
    """
    wanted = set()
    for _cue_start, raw in cues:
        text = normalize_for_match(raw)
        if len(text) < MIN_CUE_CHARS:
            continue
        wanted |= ngrams(text)
    return wanted


def overlap_coefficient(a: set, b: set) -> float:
    """|a & b| / min(|a|, |b|) — 1.0 when either set contains the other.

    Deliberately not Jaccard: a "signs only" track, or a file missing its last
    few cues, is a SUBSET of the full one rather than a near-equal of it, and
    Jaccard would score that pair low while overlap scores it 1.0.
    """
    if not a or not b:
        return 0.0
    return len(a & b) / min(len(a), len(b))


def dedupe_candidates(grams_by_sub: dict) -> list:
    """Group subtitle files that are the same subtitles, keeping the fullest.

    WHY THIS EXISTS. `accept` demands the winner stand clear of the runner-up,
    and two copies of one file stand clear of nothing — the gap is 0.0 and the
    correct subtitle is refused. Measured: an exact duplicate, a copy with 10%
    of its cues dropped, and a 15% subset all scored within 0.5 points of the
    original and all three were rejected. A folder holding two releases of the
    same episode is an ordinary thing to have, so this is a real failure and not
    a contrived one.

    The test is content, not filename. Over 2000 pairs of this corpus's 117
    files, two DIFFERENT episodes overlapped by at most 0.125 (median 0.036),
    while every same-episode variant above scored 1.000 — so the threshold has
    about 4x of room on one side and 2x on the other.

    Returns [(representative, [aliases])], fullest file first within a group.
    """
    order = sorted(grams_by_sub, key=lambda s: (-len(grams_by_sub[s]), s.name))
    groups = []
    for sub in order:
        for representative, aliases in groups:
            if overlap_coefficient(grams_by_sub[representative], grams_by_sub[sub]) >= DUPLICATE_OVERLAP:
                aliases.append(sub)
                break
        else:
            groups.append((sub, []))
    return groups


def listen(video: Path, entry: dict, transcriber: Transcriber, work_root: Path,
           label: str = "") -> str:
    """Transcribe the whole of `video`'s chosen audio track.

    The WAV it transcribes is `extract_audio_reference`'s — the same mono 16 kHz
    file the retiming engines align against later, written into this video's own
    work directory and left there. Whisper wants exactly what alass wants, and a
    24-minute decode is the most expensive ffmpeg call in the run; doing it once
    per video instead of twice is most of an hour back on a long season. The
    cost is about 46 MB of temp per video until the retime phase deletes it.
    """
    emit("stage", stage="transcribe",
         message=f"Listening to {video.name} {label} — transcribing the whole episode…")
    work = work_root / video.stem
    work.mkdir(parents=True, exist_ok=True)
    wav = extract_audio_reference(video, entry["audio_index"], work)
    if not wav:
        return ""
    try:
        return transcriber.transcribe(wav)
    except Exception as error:
        log(f"transcription failed for {video.name}: {error}", "error")
        return ""


def runner_up_for(rows: list, path: str) -> float:
    """The best score this video got from any subtitle file other than `path`.

    `rows` is sorted descending, so this is the second row when `path` is the
    top one and the top row otherwise — "what else in the folder looked this
    good", which is the comparison `accept` needs.
    """
    for row in rows:
        if row["path"] != path:
            return row["percent"]
    return 0.0


def accept(best: float, runner_up: float) -> bool:
    """Whether the best candidate is the answer, or the folder simply has none.

    One rule: it has to have heard something, and it has to stand apart from the
    rest of the folder by both an absolute gap and a ratio. The gap and the
    ratio are what identify it — see the measurements above the constants.
    """
    return (
        best >= MIN_SCORE
        and (best - runner_up) >= MIN_MARGIN
        and best >= runner_up * MIN_SCORE_RATIO
    )


def is_confident(best: float, runner_up: float) -> bool:
    """Whether an accepted pairing is one nobody needs to look at.

    The window's green check, against the yellow warning an accepted pairing
    gets otherwise. The rule lives here, beside `accept`, so the window holds no
    thresholds of its own.
    """
    return best >= GOOD_SCORE and (best - runner_up) >= TIE_NOTE_MARGIN


def match_subtitles(videos: list, subs: list, plan: dict, transcriber: Transcriber,
                    work_root: Path) -> dict:
    """{video path -> (subtitle path, score dict, scores for every candidate)}.

    Assignment is greedy over the whole score matrix rather than per-video
    argmax, and that is not a refinement — per-video argmax hands the same
    subtitle to two videos whenever one episode's transcript happens to score
    highest against a neighbour's file, and then one video is silently retimed
    against the wrong script while another gets nothing. Taking the strongest
    pair first and striking out both sides makes every assignment one-to-one.
    """
    sub_grams = {}
    for sub in subs:
        try:
            sub_grams[sub] = subtitle_grams(parse_srt_cues(srt_as_srt(sub, work_root)))
        except Exception as error:
            log(f"could not read {sub.name}: {error}", "warn")
            sub_grams[sub] = set()

    # Two copies of one subtitle are one answer, not two rivals — and `accept`
    # would refuse both, because neither stands clear of the other.
    groups = dedupe_candidates(sub_grams)
    candidates = [representative for representative, _ in groups]
    for representative, aliases in groups:
        if aliases:
            log(f"{representative.name} also appears as "
                + ", ".join(a.name for a in aliases)
                + " — treating them as one subtitle.", "info")
    if len(candidates) < len(subs):
        emit("log", level="info",
             message=f"{len(subs)} subtitle files, {len(candidates)} distinct subtitles.")

    scores = {}
    for n, video in enumerate(videos, 1):
        emit("working", phase="match", video=video.name, n=n, total=len(videos))
        transcript = listen(video, plan[video], transcriber, work_root,
                            label=f"({n}/{len(videos)})")

        grams = ngrams(transcript)
        per_sub = []
        for sub in candidates:
            # A failed transcription must score every candidate zero rather than
            # score them on an empty set, which would read as a confident
            # "none of these match" instead of "I could not hear it".
            result = score_subtitle(grams, sub_grams[sub]) if grams else {
                "considered": 0, "matched": 0, "percent": 0.0,
            }
            per_sub.append({"sub": sub.name, "path": str(sub), **result})
        per_sub.sort(key=lambda row: row["percent"], reverse=True)
        scores[video] = per_sub

        emit(
            "match-scores",
            video=video.name,
            transcriptChars=len(transcript),
            candidates=per_sub[:8],
        )
        emit("progress", phase="match", done=n, total=len(videos))

    # Greedy over every (video, subtitle) pair, strongest first.
    ranked = sorted(
        ((row["percent"], video, row) for video in videos for row in scores[video]),
        key=lambda item: item[0],
        reverse=True,
    )
    by_path = {str(s): s for s in candidates}
    assigned = {}
    used = set()
    for percent, video, row in ranked:
        if video in assigned or row["path"] in used:
            continue
        if not accept(percent, runner_up_for(scores[video], row["path"])):
            continue
        assigned[video] = (by_path[row["path"]], row, scores[video])
        used.add(row["path"])

    for video in videos:
        rows = scores[video]
        if video not in assigned:
            best = rows[0]["percent"] if rows else 0.0
            emit(
                "match",
                video=video.name,
                sub=None,
                percent=round(best, 1),
                runnerUp=round(rows[1]["percent"], 1) if len(rows) > 1 else None,
                note="no subtitle in the folder matched this video",
            )
            continue
        sub, row, rows = assigned[video]
        runner = runner_up_for(rows, str(sub))
        note = None
        if row["percent"] - runner < TIE_NOTE_MARGIN:
            note = f"close call — next best scored {runner:.1f}%"
        emit(
            "match",
            video=video.name,
            sub=sub.name,
            percent=round(row["percent"], 1),
            matched=row["matched"],
            considered=row["considered"],
            runnerUp=round(runner, 1) if len(rows) > 1 else None,
            confident=is_confident(row["percent"], runner),
            note=note,
        )
    return assigned


# ---------------------------------------------------------------------------
# SECOND GOAL: retiming — ported from retime.py, same ffmpeg, same engines
# ---------------------------------------------------------------------------

def venv_tool(name: str) -> Path:
    """A console script installed into the same venv as this interpreter.

    ffsubsync and autosubsync are entry points, not importable pipelines, and
    the venv's Scripts/ is where the installer put them — resolving them from
    PATH would find whatever the user happens to have, or nothing.
    """
    exe = f"{name}.exe" if os.name == "nt" else name
    return Path(sys.executable).parent / exe


def extract_audio_reference(video: Path, abs_index, work: Path) -> Path:
    """The chosen audio track as mono 16 kHz WAV: the reference every engine aligns to.

    Extracted once per video and shared, so three engines cost one decode — and
    the match phase takes the same file, so whisper does not pay for a fourth.
    An existing non-empty file is reused for exactly that reason: `listen` has
    already written this video's by the time the retime phase asks for it. The
    name is `work`'s alone, so there is no staleness to worry about; the whole
    directory is a per-run temp that the retime phase deletes per video.
    """
    ref = work / "alass_audio_ref.wav"
    if ref.is_file() and ref.stat().st_size > 0:
        return ref
    map_arg = f"0:{abs_index}" if abs_index is not None else "0:a:0"
    proc = run_quiet([
        FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-i", str(video),
        "-map", map_arg, "-vn", "-ac", "1", "-ar", "16000",
        "-c:a", "pcm_s16le", str(ref),
    ])
    if proc.returncode != 0 or not ref.exists():
        log(f"failed to extract the audio reference: {(proc.stderr or '')[-400:]}", "warn")
        return None
    return ref


def run_alass(reference: Path, incorrect: Path, out: Path, tools: dict):
    alass = tools.get("alass")
    if not alass or not Path(alass).is_file():
        log("alass is not installed; skipping that method.", "warn")
        return None
    env = dict(os.environ)
    env["ALASS_FFMPEG_PATH"] = FFMPEG
    env["ALASS_FFPROBE_PATH"] = FFPROBE
    proc = run_quiet([str(alass), str(reference), str(incorrect), str(out)], env=env)
    if proc.returncode != 0 or not out.exists():
        log(f"alass failed: {((proc.stderr or '') + (proc.stdout or ''))[-600:]}", "warn")
        return None
    return out


def run_ffsubsync(reference: Path, incorrect: Path, out: Path, tools: dict):
    exe = venv_tool("ffsubsync")
    if not exe.is_file():
        log("ffsubsync is not installed; skipping that method.", "warn")
        return None
    proc = run_quiet([str(exe), str(reference), "-i", str(incorrect), "-o", str(out)])
    if proc.returncode != 0 or not out.exists():
        log(f"ffsubsync failed: {((proc.stderr or '') + (proc.stdout or ''))[-600:]}", "warn")
        return None
    return out


def spoken_cues_only(srt: Path, out: Path) -> Path:
    """`srt` reduced to the cues someone says, for autosubsync to fit on.

    autosubsync compares "somebody is speaking" with "a subtitle is showing", so
    a caption for a sound (（ドアの音）) or for music (♪) is a cue where it is
    told to expect speech and there is none. Only the times matter to it, so the
    text is a placeholder. `srt` itself comes back when it is not UTF-8, where a
    caption cannot be told from a line, or when nothing would be left.
    """
    try:
        text = srt.read_bytes().decode("utf-8-sig")
    except UnicodeDecodeError:
        return srt
    marks = list(_SRT_TIME.finditer(text))
    kept = []
    for i, m in enumerate(marks):
        end = marks[i + 1].start() if i + 1 < len(marks) else len(text)
        # What follows a cue's text is the next cue's number.
        said = re.sub(r"\n\s*\d+\s*$", "", text[m.end():end]) if i + 1 < len(marks) else text[m.end():end]
        if not re.search("[♪♫♬♩]", said) and normalize_for_match(said):
            kept.append("{}:{}:{},{} --> {}:{}:{},{}".format(*m.groups()))
    if not kept:
        return srt
    out.write_text("\n".join(f"{n}\n{times}\n-\n" for n, times in enumerate(kept, 1)),
                   encoding="utf-8")
    return out


def transform_srt(srt: Path, out: Path, skew: float, shift: float) -> Path:
    """Every cue of `srt` at `time * skew + shift`, and nothing else changed.

    Bytes that are not UTF-8 survive as they are. A cue pushed before the start
    is held at zero.
    """
    def stamp(parts) -> str:
        ms = max(0, round((_srt_to_seconds(*parts) * skew + shift) * 1000))
        s, ms = divmod(ms, 1000)
        return f"{s // 3600:02d}:{s // 60 % 60:02d}:{s % 60:02d},{ms:03d}"

    text = srt.read_bytes().decode("utf-8", errors="surrogateescape")
    moved = _SRT_TIME.sub(lambda m: f"{stamp(m.groups()[:4])} --> {stamp(m.groups()[4:])}", text)
    out.write_bytes(moved.encode("utf-8", errors="surrogateescape"))
    return out


#: autosubsync's own report of its answer, e.g.
#: "optimal shift: -0.35 seconds, skew: 24/23.976" and
#: "quality of fit: 0.524333, threshold 0.75".
_AUTOSUBSYNC_FIT = re.compile(r"optimal shift: (\S+) seconds, skew: ([\d.]+)/([\d.]+)")
_AUTOSUBSYNC_QUALITY = re.compile(r"quality of fit: ([^\s,]+), threshold ([\d.]+)")


def run_autosubsync(reference: Path, incorrect: Path, out: Path, tools: dict):
    """Fit on the spoken cues, then move the WHOLE file by the answer.

    A LOW FIT IS KEPT, NOT FAILED. autosubsync exits 1 when its quality is under
    0.75, which is its guess that the subtitle is the wrong one. That is already
    settled here (by listening, or by the user watching with this track on), and
    over a season it refused 11 episodes of 12 with answers within half a second
    of ffsubsync's. So the answer is read from its report, not its exit code.
    """
    exe = venv_tool("autosubsync")
    if not exe.is_file():
        log("autosubsync is not installed; skipping that method.", "warn")
        return None
    spoken = spoken_cues_only(incorrect, out.with_suffix(".spoken.srt"))
    fitted = out.with_suffix(".fitted.srt")
    proc = run_quiet([str(exe), str(reference), str(spoken), str(fitted)])
    fit = _AUTOSUBSYNC_FIT.search(proc.stdout or "")
    if not fit or not fitted.exists():
        log(f"autosubsync failed: {((proc.stderr or '') + (proc.stdout or ''))[-600:]}", "warn")
        return None
    quality = _AUTOSUBSYNC_QUALITY.search(proc.stdout or "")
    if quality:
        log(f"autosubsync: shift {fit[1]}s, speed {fit[2]}/{fit[3]}, "
            f"fit {float(quality[1]):.2f} (it is sure of itself above {quality[2]})")
    return transform_srt(incorrect, out, float(fit[2]) / float(fit[3]), float(fit[1]))


ENGINE_RUNNERS = {
    "ALASS": run_alass,
    "FFSUBSYNC": run_ffsubsync,
    "AUTOSUBSYNC": run_autosubsync,
}


def timed_engine(name: str, video: Path, ref: Path, incorrect: Path, out: Path,
                 tools: dict, timings: dict):
    """Run one engine, log how long it took, and add it to `timings`.

    A failed run is logged but left out of `timings`: an engine that gives up
    after a second would otherwise come out as the fastest.
    """
    start = time.perf_counter()
    result = ENGINE_RUNNERS[name](ref, incorrect, out, tools)
    took = time.perf_counter() - start
    if result:
        timings.setdefault(name, []).append(took)
    log(f"[time] {video.name} {ENGINE_LABELS[name]}, {name.lower()}: {took:.1f}s"
        + ("" if result else " (failed)"))
    return result


def log_timings(timings: dict) -> None:
    """One line per engine over the whole run, slowest average first."""
    mean = statistics.mean
    for name, took in sorted(timings.items(), key=lambda kv: -mean(kv[1])):
        log(f"[time] {ENGINE_LABELS[name]}, {name.lower()}: {mean(took):.1f}s per video, "
            f"{sum(took):.1f}s in total over {len(took)} video(s)")


def is_our_track(stream: dict) -> bool:
    """A subtitle track an earlier run put in the file, known by its name.

    MP4 keeps no `title` for a track, so there the name is the handler's
    (`embed_video` writes both).
    """
    if stream.get("codec_type") != "subtitle":
        return False
    tags = stream.get("tags", {})
    return bool(OUR_TRACKS & {tags.get("title"), tags.get("handler_name")})


def holds_everything(made: Path, info: dict, n_subs: int) -> bool:
    """Is `made` safe to put in the original's place?

    ffmpeg can exit 0 on less than it was asked for: an MPEG-TS takes an SRT as
    an unreadable data stream. So the picture, the sound, every subtitle track
    and the length are checked before anything is replaced.
    """
    try:
        out = probe(made)
    except Exception as error:  # noqa: BLE001 — unreadable is the answer
        log(f"the finished file could not be read: {error}", "error")
        return False

    def count(of: dict, kind: str) -> int:
        return len([s for s in of.get("streams", []) if s.get("codec_type") == kind])

    return (
        all(count(out, kind) == count(info, kind) for kind in ("video", "audio"))
        and count_subtitle_streams(out) == n_subs
        and duration_of(out) >= 0.98 * duration_of(info) - 1
    )


def embed_video(video: Path, info: dict, out_video: Path, staging: Path,
                track_specs: list, sub_lang: str):
    """Mux one SRT track per spec into `out_video`. No re-encode.

    `out_video` may be `video` itself. The file is built in `staging`, on the
    same drive, checked, and only then moved into place, so a run that fails or
    is cancelled leaves the user's video exactly as it was.

    From the retimer, including the two details that are easy to lose: the
    existing subtitle tracks have their `default` disposition cleared so the
    track we mark wins, and an MP4 container gets `mov_text` because it cannot
    carry SRT. Dropping the tracks an earlier run added is this app's own.
    """
    added = [
        (Path(spec["srt"]), spec["label"], bool(spec.get("default")))
        for spec in track_specs
        if spec.get("srt") and Path(spec["srt"]).exists()
    ]
    if not added:
        log("nothing to embed.", "warn")
        return None

    stale = [s["index"] for s in info.get("streams", []) if is_our_track(s)]
    n_subs = count_subtitle_streams(info) - len(stale)
    lang3 = _LANG_TO_3.get(norm_lang(sub_lang), norm_lang(sub_lang))
    is_mp4 = video.suffix.lower() in (".mp4", ".m4v", ".mov")

    inputs = ["-i", str(video)]
    maps = ["-map", "0"]
    for index in stale:
        maps += ["-map", f"-0:{index}"]
    for i, (path, _, _) in enumerate(added, start=1):
        inputs += ["-i", str(path)]
        maps += ["-map", f"{i}:0"]

    clear = []
    for i in range(n_subs):
        clear += [f"-disposition:s:{i}", "0"]

    meta = []
    for j, (_, title, is_def) in enumerate(added):
        sidx = n_subs + j
        if is_mp4:
            meta += [f"-c:s:{sidx}", "mov_text",
                     f"-metadata:s:s:{sidx}", f"handler_name={title}"]
        meta += [
            f"-metadata:s:s:{sidx}", f"title={title}",
            f"-metadata:s:s:{sidx}", f"language={lang3}",
            f"-disposition:s:{sidx}", "default" if is_def else "0",
        ]

    staging.mkdir(parents=True, exist_ok=True)
    made = staging / video.name
    try:
        proc = run_quiet([
            FFMPEG, "-y", "-hide_banner", "-loglevel", "error",
            *inputs, *maps, "-c", "copy", *clear, *meta, str(made),
        ])
        if proc.returncode != 0:
            log(f"ffmpeg failed to embed the subtitles: {(proc.stderr or '')[-800:]}", "error")
            return None
        if not holds_everything(made, info, n_subs + len(added)):
            log(f"{video.name}: the finished file was incomplete, so it was discarded.", "error")
            return None
        out_video.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.replace(made, out_video)
        except PermissionError as error:
            raise RuntimeError(
                f"{out_video.name} could not be replaced. Is it open in another program?"
            ) from error
        return out_video
    finally:
        made.unlink(missing_ok=True)


# ---- Condensed audio (off by default; the Condenser technique) -------------

def build_condensed_periods(srt_path: Path, padding_ms: int) -> list:
    """Pad every cue, then merge the ones that now touch or overlap."""
    periods = parse_srt_periods_ms(srt_path)
    if not periods:
        return []
    for p in periods:
        p[0] = max(0, p[0] - padding_ms)
        p[1] += padding_ms
    periods[-1][1] -= padding_ms

    merged = []
    i = 0
    while i < len(periods):
        j = i
        while j + 1 < len(periods) and periods[j][1] >= periods[j + 1][0]:
            periods[i][1] = periods[j + 1][1]
            j += 1
        merged.append(periods[i])
        i = j + 1
    return merged


def make_condensed_audio(video: Path, retimed_srt: Path, abs_index, work: Path,
                         out_path: Path, padding_ms: int):
    """A speech-only mp3 cut from the chosen audio track by the retimed cues.

    Same technique as Condenser (ercanserteli, GPL-3.0): cut the audio under
    each padded cue and concatenate. Lossless flac for the parts so the only
    lossy step is the final encode.
    """
    periods = build_condensed_periods(retimed_srt, padding_ms)
    if not periods:
        log(f"condensed audio: no cues in {retimed_srt.name}; skipping.", "warn")
        return None
    parts_dir = work / "condensed_parts"
    parts_dir.mkdir(parents=True, exist_ok=True)
    map_arg = f"0:{abs_index}" if abs_index is not None else "0:a:0"

    parts = []
    for i, (start, end) in enumerate(periods):
        part = parts_dir / f"part_{i}.flac"
        proc = run_quiet([
            FFMPEG, "-y", "-hide_banner", "-loglevel", "error",
            "-ss", str(start / 1000), "-i", str(video),
            "-t", str((end - start) / 1000),
            "-map", map_arg, "-c:a", "flac", "-compression_level", "0", str(part),
        ])
        if proc.returncode != 0 or not part.exists():
            log(f"condensed audio failed on segment {i}: {(proc.stderr or '')[-300:]}", "warn")
            return None
        parts.append(part)

    concat_list = parts_dir / "concat.txt"
    with concat_list.open("w", encoding="utf-8") as f:
        for p in parts:
            f.write("file '" + str(p).replace("'", r"'\''") + "'\n")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    proc = run_quiet([
        FFMPEG, "-y", "-safe", "0", "-hide_banner", "-loglevel", "error",
        "-f", "concat", "-i", str(concat_list), str(out_path),
    ])
    shutil.rmtree(parts_dir, ignore_errors=True)
    if proc.returncode != 0 or not out_path.exists():
        log(f"condensed audio failed to concatenate: {(proc.stderr or '')[-300:]}", "warn")
        return None
    return out_path


# ---- How far every line moved --------------------------------------------

def compute_shift_stats(orig_srt: Path, retimed_srt: Path) -> dict:
    """Match retimed cues to the original by text and report how far they moved.

    'confidence' is the share of matched cues landing within ±1s of the median
    shift — a whole file moved by one offset reads near 100%, and a file the
    engine pulled apart reads low. The retimer's function, unchanged.
    """
    from rapidfuzz import fuzz

    orig = parse_srt_cues(orig_srt)
    retimed = parse_srt_cues(retimed_srt)
    result = {
        "origCues": len(orig), "retimedCues": len(retimed), "matched": 0,
        "confidence": None, "minShift": None, "maxShift": None, "medianShift": None,
    }
    if not orig or not retimed:
        return result

    orig_texts = [t for _, t in orig]
    orig_starts = [s for s, _ in orig]
    n_o, n_r = len(orig), len(retimed)
    window = 25
    shifts = []
    for ri, (r_start, r_text) in enumerate(retimed):
        expected = int(ri * n_o / n_r) if n_r else 0
        lo = max(0, expected - window)
        hi = min(n_o, expected + window + 1)
        best_i, best_score = -1, -1.0
        for i in range(lo, hi):
            score = fuzz.ratio(r_text, orig_texts[i])
            if score > best_score:
                best_score, best_i = score, i
        if best_i >= 0 and best_score >= 80:
            shifts.append(r_start - orig_starts[best_i])

    if not shifts:
        return result
    median = statistics.median(shifts)
    within = sum(1 for s in shifts if abs(s - median) <= 1.0)
    result.update(
        matched=len(shifts),
        confidence=round(100.0 * within / len(shifts), 1),
        minShift=round(min(shifts), 2),
        maxShift=round(max(shifts), 2),
        medianShift=round(median, 2),
    )
    return result


# ---------------------------------------------------------------------------
# The job
# ---------------------------------------------------------------------------

def read_job() -> dict:
    raw = sys.stdin.read()
    try:
        return json.loads(raw or "{}")
    except json.JSONDecodeError as error:
        raise SystemExit(f"the job on stdin was not JSON: {error}")


def sorted_media(folder: Path, exts: set) -> list:
    if not folder.is_dir():
        return []
    try:
        from natsort import os_sorted
        key = os_sorted
    except Exception:
        def key(items):
            return sorted(items, key=lambda p: p.name.lower())
    return list(key([p for p in folder.iterdir() if p.is_file() and p.suffix.lower() in exts]))


def apply_tools(job: dict) -> dict:
    """Take ffmpeg/ffprobe/alass from the job; the host has already found them."""
    global FFMPEG, FFPROBE
    tools = job.get("tools") or {}
    FFMPEG = tools.get("ffmpeg") or "ffmpeg"
    FFPROBE = tools.get("ffprobe") or "ffprobe"
    return tools


#: What a container writes when it does not know the language.
_NO_LANG = {"", "und", "mis", "mul", "zxx", "unk"}


def describe_audio(info: dict) -> list:
    """One video's audio tracks, as the window needs them to choose one."""
    tracks = []
    for i, s in enumerate(audio_streams_of(info), 1):
        tags = s.get("tags", {})
        tag = (tags.get("language") or "").lower()
        tracks.append({
            "ordinal": i,
            "lang": None if tag in _NO_LANG else norm_lang(tag),
            "title": tags.get("title", ""),
            "codec": s.get("codec_name", ""),
            "channels": s.get("channels"),
            "default": bool(s.get("disposition", {}).get("default")),
        })
    return tracks


def do_probe(job: dict) -> int:
    """Answer with the audio tracks of every video in the folder.

    Every video and not a sample: a season put together from two releases has its
    tracks in two orders, and one position applied to all of it listens to the
    wrong language in half. A file that cannot be read is left out of `files`.
    """
    from concurrent.futures import ThreadPoolExecutor

    apply_tools(job)
    videos = sorted_media(Path(job["videoDir"]), MEDIA_EXTS)

    def read(video: Path):
        try:
            return {"video": video.name, "tracks": describe_audio(probe(video))}
        except Exception as error:  # noqa: BLE001 — the other videos still count
            log(f"could not read {video.name}: {error}", "warn")
            return None

    with ThreadPoolExecutor(max_workers=8) as pool:
        files = [f for f in pool.map(read, videos) if f]
    emit("probe", videos=len(videos), files=files)
    return 0


def do_run(job: dict) -> int:
    tools = apply_tools(job)

    video_dir = Path(job["videoDir"])
    # Each video gets its tracks added to it, or a copy of it does.
    out_dir = video_dir / COPIES_DIR if job.get("copyVideos") else video_dir
    # Where a video is built before it replaces anything. The host clears it.
    staging = Path(job["stagingDir"])
    sub_dir = Path(job["subsDir"]) if job.get("subsDir") else video_dir
    sub_lang = job.get("subLang") or "ja"
    # {video name -> 1-based audio track}, exactly what the window showed. A
    # video that is not in it (added since) is resolved by language.
    ordinals = job.get("audioTracks") or {}
    engines_cfg = {k: int(job.get("engines", {}).get(k, 0)) for k in ENGINE_ORDER}
    save_subtitles = bool(job.get("saveSubtitles"))
    condensed = bool(job.get("condensedAudio"))
    padding_ms = int(round(float(job.get("condensedPadding", 0.5)) * 1000))

    videos = sorted_media(video_dir, MEDIA_EXTS)
    subs = sorted_media(sub_dir, SUB_EXTS)
    emit("found", videos=[v.name for v in videos], subs=[s.name for s in subs])
    if not videos:
        emit("fatal", message=f"No video files in {video_dir}.")
        return 1
    if not subs:
        emit("fatal", message=f"No subtitle files in {sub_dir}.")
        return 1

    # One engine is the default track: the one marked 2, or the first enabled.
    enabled = [k for k in ENGINE_ORDER if engines_cfg[k] != 0]
    default_engine = next((k for k in ENGINE_ORDER if engines_cfg[k] == 2), None)
    if default_engine is None and enabled:
        default_engine = enabled[0]

    work_root = Path(tempfile.mkdtemp(prefix="kazura-align-", dir=job.get("workDir") or None))
    try:
        # ---- Probe every video, and decide its audio track ----
        emit("stage", stage="probe", message="Reading the videos…")
        plan = {}
        for video in videos:
            try:
                info = probe(video)
            except Exception as error:
                log(f"could not read {video.name}: {error}", "warn")
                emit("video-done", video=video.name, status="failed",
                     reason="the video could not be read")
                continue
            streams = audio_streams_of(info)
            if not streams:
                log(f"skipping {video.name}: it has no audio track.", "warn")
                emit("video-done", video=video.name, status="failed",
                     reason="it has no audio track")
                continue
            plan[video] = {
                "info": info,
                "streams": streams,
                "audio_index": resolve_audio_index(streams, ordinals.get(video.name), sub_lang),
                # Not used for matching any more (the whole file is listened
                # to); kept because it is free here and reads well in a log.
                "duration": duration_of(info),
            }
        videos = [v for v in videos if v in plan]
        if not videos:
            emit("fatal", message="None of the videos could be read.")
            return 1

        # ---- FIRST GOAL: assign a subtitle to each video ----
        transcriber = Transcriber(
            job.get("whisperModel") or "small",
            Path(job.get("modelDir") or (work_root / "models")),
            sub_lang,
            gpu=bool(job.get("useGpu")),
        )
        assigned = match_subtitles(videos, subs, plan, transcriber, work_root)

        # ---- SECOND GOAL: retime, embed, export ----
        emit("stage", stage="retime", message="Retiming and embedding…")
        ok = 0
        timings = {}
        todo = [v for v in videos if v in assigned]
        for n, video in enumerate(todo, 1):
            sub, score, _rows = assigned[video]
            entry = plan[video]
            work = work_root / video.stem
            work.mkdir(parents=True, exist_ok=True)
            emit("working", phase="retime", video=video.name, n=n, total=len(todo))
            emit(
                "stage",
                stage="retime",
                message=f"{video.name} ({n}/{len(todo)}) — aligning {sub.name}…",
            )
            try:
                orig_srt = srt_as_srt(sub, work)
                ref = extract_audio_reference(video, entry["audio_index"], work)
                if not ref:
                    emit("video-done", video=video.name, sub=sub.name,
                         status="failed", reason="the audio track could not be extracted")
                    continue

                engine_srts = {}
                for name in enabled:
                    emit("stage", stage="retime",
                         message=f"{video.name} — {ENGINE_LABELS[name]}…")
                    out_srt = work / f"{video.stem}.{name.lower()}.srt"
                    result = timed_engine(name, video, ref, orig_srt, out_srt,
                                          tools, timings)
                    if result:
                        engine_srts[name] = result
                        if save_subtitles:
                            saved = video_dir / SUBTITLES_DIR
                            saved.mkdir(parents=True, exist_ok=True)
                            shutil.copy2(result, saved / f"{sub.stem}.{name.lower()}.srt")

                if enabled and not engine_srts:
                    emit("video-done", video=video.name, sub=sub.name,
                         status="failed", reason="every retiming method failed")
                    continue

                specs = [
                    {"srt": engine_srts[name], "label": ENGINE_LABELS[name],
                     "default": name == default_engine}
                    for name in enabled if name in engine_srts
                ]
                if specs and not any(s["default"] for s in specs):
                    specs[0]["default"] = True
                main_spec = next((s for s in specs if s["default"]), None)
                specs.append({"srt": orig_srt, "label": ORIGINAL_LABEL,
                              "default": not specs})

                # Before the muxing: that can rewrite this very file, and the
                # audio track's index with it.
                condensed_path = None
                if condensed and main_spec:
                    emit("stage", stage="retime",
                         message=f"{video.name} — condensing the audio…")
                    condensed_path = make_condensed_audio(
                        video, Path(main_spec["srt"]), entry["audio_index"], work,
                        video_dir / AUDIO_DIR / f"{video.stem}.condensed.mp3", padding_ms,
                    )

                out_video = embed_video(video, entry["info"], out_dir / video.name,
                                        staging, specs, sub_lang)
                if not out_video:
                    emit("video-done", video=video.name, sub=sub.name,
                         status="failed", reason="the subtitles could not be muxed in")
                    continue

                stats = {}
                for name, srt in engine_srts.items():
                    try:
                        stats[ENGINE_LABELS[name]] = compute_shift_stats(orig_srt, srt)
                    except Exception:
                        stats[ENGINE_LABELS[name]] = None

                emit(
                    "video-done",
                    video=video.name,
                    sub=sub.name,
                    percent=round(score["percent"], 1),
                    output=str(out_video),
                    condensed=str(condensed_path) if condensed_path else None,
                    tracks=[s["label"] for s in specs],
                    defaultTrack=ENGINE_LABELS.get(default_engine) if main_spec else ORIGINAL_LABEL,
                    stats=stats,
                    status="ok" if (not enabled or len(engine_srts) == len(enabled)) else "partial",
                )
                ok += 1
            except Exception as error:
                import traceback
                traceback.print_exc()
                emit("video-done", video=video.name, sub=sub.name,
                     status="failed", reason=str(error))
            finally:
                shutil.rmtree(work, ignore_errors=True)
                emit("progress", phase="retime", done=n, total=len(todo))

        log_timings(timings)
        emit("done", ok=ok, total=len(videos), unmatched=len(videos) - len(todo),
             outputDir=str(out_dir))
        return 0 if ok else 1
    finally:
        shutil.rmtree(work_root, ignore_errors=True)


def do_single(job: dict) -> int:
    """Retime one subtitle against one video and hand the results back as text.

    The video player's align button. The pairing is already decided (the user is
    watching the video with this track on), so there is no transcription, and
    nothing is muxed or kept: the retimed tracks go out on the event stream and
    `workDir` is the host's to delete.

    `methods` names what is coming, then each method is a `track` event the
    moment it finishes, with `srt` null when it failed. The player shows the
    first one while the rest are still being made.

    `srt` is the track's text rather than a path, because the player's track may
    have come out of the container or a transcription and have no file at all.
    """
    tools = apply_tools(job)
    video = Path(job["video"])
    work = Path(job["workDir"])

    streams = audio_streams_of(probe(video))
    if not streams:
        emit("fatal", message="This video has no audio track to align with.")
        return 1
    audio_index = resolve_audio_index(streams, job.get("audioTrack") or None,
                                      job.get("subLang") or "")

    emit("methods", methods=[{"engine": name, "label": ENGINE_LABELS[name]}
                             for name in ENGINE_ORDER])
    emit("stage", stage="audio", message="Reading the video’s audio…")
    ref = extract_audio_reference(video, audio_index, work)
    if not ref:
        emit("fatal", message="The audio track could not be extracted.")
        return 1

    source = work / "source.srt"
    source.write_text(job["srt"], encoding="utf-8")

    made = 0
    for n, name in enumerate(ENGINE_ORDER, 1):
        label = ENGINE_LABELS[name]
        emit("stage", stage="retime", message=f"{label}, {n} of {len(ENGINE_ORDER)}…")
        try:
            out = ENGINE_RUNNERS[name](ref, source, work / f"{name.lower()}.srt", tools)
        except Exception as error:  # noqa: BLE001 — the other methods still count
            log(f"{label} failed: {error}", "warn")
            out = None
        made += bool(out)
        emit("track", engine=name, label=label,
             srt=out.read_text(encoding="utf-8", errors="replace") if out else None)

    if not made:
        emit("fatal", message="Every alignment method failed.")
        return 1
    return 0


def main() -> int:
    mode = sys.argv[1] if len(sys.argv) > 1 else "run"
    job = read_job()
    if mode == "probe":
        return do_probe(job)
    if mode == "run":
        return do_run(job)
    if mode == "single":
        return do_single(job)
    emit("fatal", message=f"unknown mode {mode!r}")
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        emit("cancelled")
        sys.exit(130)
    except Exception as error:  # noqa: BLE001 — the host needs a reason, always
        import traceback
        traceback.print_exc()
        emit("fatal", message=str(error))
        sys.exit(1)
