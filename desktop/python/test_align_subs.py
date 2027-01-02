#!/usr/bin/env python
r"""Tests for the subtitle matching in align_subs.py.

    cd desktop\python && python -m unittest discover -p "test_*.py"

Deliberately not part of `npm test`, which is bare `node --test` and cannot run
Python. What is covered is the half of align_subs.py that is a decision rather
than a subprocess call: normalization, the bigram score, the acceptance rule and
the greedy assignment. The retiming half is ffmpeg and three external engines, and
testing it would be testing them.

That split is where the risk is. If `embed_video` breaks it breaks loudly —
ffmpeg returns non-zero and the run says so. If the matching breaks it is
silent: the batch finishes, every video has a subtitle, and the subtitles
belong to the wrong episodes. The thresholds here (`NGRAM`,
`MIN_CUE_CHARS`, `MIN_SCORE`, `MIN_MARGIN`, `MIN_SCORE_RATIO`) are tuned numbers
with no feedback loop, so the tests pin the behaviour they are tuned for:
a real transcript of episode N must beat episode N's neighbours, and must lose
to nothing at all.

Importing this module runs align_subs's top level, which only redirects stdout
and sets two environment variables. `emit` is patched out so a test run does
not print the event protocol.
"""

import io
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import align_subs as A  # noqa: E402


def srt(cues) -> str:
    """Build an .srt from [(start_seconds, text), ...]."""
    def stamp(t):
        ms = int(round(t * 1000))
        h, ms = divmod(ms, 3600000)
        m, ms = divmod(ms, 60000)
        s, ms = divmod(ms, 1000)
        return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"

    blocks = []
    for i, (start, text) in enumerate(cues, 1):
        blocks.append(f"{i}\n{stamp(start)} --> {stamp(start + 2)}\n{text}\n")
    return "\n".join(blocks)


class Normalization(unittest.TestCase):
    def test_drops_notation_but_keeps_speech(self):
        """A caption and a transcript spell the same line differently."""
        caption = A.normalize_for_match("「ねえ、 聞いてる?」")
        heard = A.normalize_for_match("ねえ聞いてる")
        self.assertEqual(caption, heard)

    def test_drops_markup_and_ass_overrides(self):
        self.assertEqual(A.normalize_for_match("<i>そうだ</i>"), "そうだ")
        self.assertEqual(A.normalize_for_match("{\\an8}そうだ"), "そうだ")

    def test_drops_speaker_labels_and_screen_text(self):
        """A bracketed label is the caption file describing the audio, not speech."""
        self.assertEqual(A.normalize_for_match("(リスタルテ)はい"), "はい")
        self.assertEqual(A.normalize_for_match("[Seiya] わかった"), "わかった")

    def test_every_width_of_punctuation_goes(self):
        """A character class kept U+301C and dropped U+FF5E; a category test cannot."""
        for noise in ("♪～", "♪〜", "―…‥", "－｜／"):
            self.assertEqual(A.normalize_for_match(noise), "", repr(noise))

    def test_digits_and_combining_marks_survive(self):
        """NFKC folds the width; the characters themselves are speech."""
        self.assertEqual(A.normalize_for_match("３人"), "3人")
        self.assertEqual(A.normalize_for_match("हिन्दी"), "हिन्दी")


class Ngrams(unittest.TestCase):
    """Character runs of `NGRAM` length, and why it is 6.

    Swept from 2 to 30 over two shows. Short runs are defeated by formulaic
    speech — on bigrams, where Team Rocket's motto recurs verbatim, wrong
    candidates reached 69% and a correct answer was once 1.8 points clear of a
    wrong one. Long runs are defeated by ASR error: twenty correct characters in
    a row is rare, so by n=20 correct pairings score under 5% and by n=25 the
    RANKING fails on 8 of 22 videos. Six is mid-band.
    """

    def test_takes_runs_of_n_characters(self):
        self.assertEqual(A.ngrams("あいうえお", 3), {"あいう", "いうえ", "うえお"})

    def test_the_default_is_the_configured_size(self):
        self.assertEqual(A.ngrams("あいうえお"), A.ngrams("あいうえお", A.NGRAM))

    def test_a_short_string_yields_itself(self):
        """Not an empty set, or a short cue would divide by zero.

        A cue between MIN_CUE_CHARS and NGRAM therefore becomes an exact
        substring test, which is the strictest form of the same question.
        """
        self.assertEqual(A.ngrams("あい", 4), {"あい"})
        self.assertEqual(A.ngrams("あいうえ"), {"あいうえ"})

    def test_an_empty_string_yields_nothing(self):
        self.assertEqual(A.ngrams("", 4), set())

    def test_longer_runs_are_rarer(self):
        """The whole reason n>2: coincidental overlap collapses with length."""
        a = "きょうはいいてんきですね"
        b = "きょうもいいてんきでした"
        shared2 = len(A.ngrams(a, 2) & A.ngrams(b, 2)) / len(A.ngrams(a, 2))
        shared4 = len(A.ngrams(a, 4) & A.ngrams(b, 4)) / len(A.ngrams(a, 4))
        self.assertGreater(shared2, shared4)


class Scoring(unittest.TestCase):
    def setUp(self):
        self.transcript = A.normalize_for_match(
            "こんにちは勇者様 今日もよろしくお願いします "
            "この街の人たちはみんな元気ですね "
            "でも油断は禁物だと思います"
        )
        self.grams = A.ngrams(self.transcript)

    def _score(self, cues):
        return A.score_subtitle(self.grams, A.subtitle_grams(cues))

    def test_the_right_lines_match(self):
        """`considered` counts distinct character RUNS, not cues."""
        result = self._score([
            (10.0, "こんにちは勇者様"),
            (20.0, "今日もよろしくお願いします"),
            (30.0, "この街の人たちはみんな元気ですね"),
        ])
        self.assertGreater(result["considered"], 3, "runs, not lines")
        self.assertEqual(result["matched"], result["considered"])
        self.assertEqual(result["percent"], 100.0)

    def test_unrelated_lines_do_not(self):
        result = self._score([
            (10.0, "魔王城への地図を手に入れた"),
            (20.0, "竜王の娘が待ち構えている"),
            (30.0, "死神から逃げ切るしかない"),
        ])
        self.assertGreater(result["considered"], 0)
        self.assertEqual(result["matched"], 0)
        self.assertEqual(result["percent"], 0.0)

    def test_a_repeated_phrase_is_counted_once(self):
        """The runs are a SET, so formulaic repetition is not rewarded.

        This is what makes a show that recites the same motto every episode
        scoreable at all — the motto contributes its runs once, however many
        cues carry it.
        """
        once = self._score([(10.0, "こんにちは勇者様")])
        thrice = self._score([(10.0, "こんにちは勇者様"),
                              (20.0, "こんにちは勇者様"),
                              (30.0, "こんにちは勇者様")])
        self.assertEqual(once["considered"], thrice["considered"])
        self.assertEqual(once["matched"], thrice["matched"])

    def test_short_cues_are_ignored_entirely(self):
        """"はい" is in every episode; counting it would reward every candidate."""
        result = self._score([(10.0, "はい"), (12.0, "うん"), (14.0, "ああ")])
        self.assertEqual(result["considered"], 0)
        self.assertEqual(result["percent"], 0.0)

    def test_timing_is_ignored_entirely(self):
        """The whole point: the file is mistimed, so its times mean nothing.

        The same lines at wildly different, and wildly wrong, timestamps must
        produce exactly the same score — including a cue timed past the end of
        any real episode.
        """
        lines = ["こんにちは勇者様", "今日もよろしくお願いします", "この街の人たちはみんな元気ですね"]
        timed = self._score(list(zip([10.0, 20.0, 30.0], lines)))
        mistimed = self._score(list(zip([-5.0, 3600.0, 99999.0], lines)))
        self.assertEqual(timed, mistimed)
        self.assertEqual(timed["percent"], 100.0)

    def test_every_cue_in_the_file_is_counted(self):
        """No window: the denominator is the whole file, minus only short lines.

        Two of these three lines are in the transcript, so the score lands
        between zero and 100 — scored by run, not by line, so it is not exactly
        two thirds.
        """
        heard = self._score([(0.0, "こんにちは勇者様"), (900.0, "今日もよろしくお願いします")])
        result = self._score([
            (0.0, "こんにちは勇者様"),
            (900.0, "今日もよろしくお願いします"),
            (1400.0, "魔王城への地図を手に入れた"),
        ])
        self.assertGreater(result["considered"], heard["considered"])
        self.assertEqual(result["matched"], heard["matched"])
        self.assertLess(result["percent"], 100.0)
        self.assertGreater(result["percent"], 0.0)

    def test_an_empty_transcript_scores_nothing(self):
        """A failed transcription must not look like a confident non-match."""
        result = A.score_subtitle(set(), A.subtitle_grams([(10.0, "こんにちは勇者様")]))
        self.assertEqual(result["matched"], 0)
        self.assertEqual(result["percent"], 0.0)


class Acceptance(unittest.TestCase):
    """`accept` — whether the best candidate is the answer or the folder has none.

    MEASURED over two shows at once: 18 Pokemon episodes against 117 candidate
    subtitles and 3 Cautious Hero episodes against 12, with every video also
    scored against a folder its own subtitle had been removed from. 22
    positives, 23 negatives, at the shipped NGRAM and scoring metric.

                           score          gap over runner-up    ratio
      correct present   23.7 - 56.8%        22.1 - 55.6 pts   10.3 - 48x
      correct ABSENT     0.3 -  3.4%         0.0 -  0.6 pts   1.00 - 1.54x

    EVERY AXIS SEPARATES ON ITS OWN — 7.0x on score, 37x on gap, 6.7x on ratio
    — so all three thresholds sit between the regimes and all three must pass.
    The redundancy is deliberate: an earlier metric separated by only 2.9x on
    its weakest axis, and a rule resting on one feature is one unusual show
    away from failing. These tests pin each axis separately for that reason.

    Both regimes are pinned because the failure is silent: a wrong subtitle
    muxed in as the default track looks exactly like a right one until someone
    watches it.
    """

    #: The weakest real pairing measured: score 23.7, gap 22.1, ratio 10.3.
    WORST_CORRECT = (23.7, 1.6)
    #: The strongest wrong answer measured: score 3.4, gap 0.6, ratio 1.54.
    BEST_WRONG = (3.4, 2.8)

    def test_the_worst_measured_correct_pairing_is_accepted(self):
        self.assertTrue(A.accept(*self.WORST_CORRECT))

    def test_the_strongest_measured_wrong_answer_is_refused(self):
        self.assertFalse(A.accept(*self.BEST_WRONG))

    def test_a_comfortable_pairing_is_accepted(self):
        self.assertTrue(A.accept(56.8, 1.2))

    # -- each threshold sits between the two measured regimes ---------------
    def test_the_floor_sits_between_the_regimes(self):
        self.assertLess(3.4, A.MIN_SCORE)
        self.assertLess(A.MIN_SCORE, 23.7)

    def test_the_margin_sits_between_the_regimes(self):
        self.assertLess(0.6, A.MIN_MARGIN)
        self.assertLess(A.MIN_MARGIN, 22.1)

    def test_the_ratio_sits_between_the_regimes(self):
        self.assertLess(1.54, A.MIN_SCORE_RATIO)
        self.assertLess(A.MIN_SCORE_RATIO, 10.3)

    # -- no single axis is sufficient on its own ----------------------------
    def test_score_alone_is_not_enough(self):
        """A high score with a close runner-up is two episodes of one show."""
        self.assertGreater(40.0, A.MIN_SCORE)
        self.assertFalse(A.accept(40.0, 38.0))

    def test_gap_alone_is_not_enough(self):
        """Two high, close-ish scores clear the gap but not the ratio."""
        self.assertGreaterEqual(40.0 - 30.0, A.MIN_MARGIN)
        self.assertLess(40.0 / 30.0, A.MIN_SCORE_RATIO)
        self.assertFalse(A.accept(40.0, 30.0))

    def test_ratio_alone_is_not_enough(self):
        """Near the floor a ratio is cheap: 9 vs 2 is 4.5x on 7 points."""
        self.assertGreaterEqual(9.0 / 2.0, A.MIN_SCORE_RATIO)
        self.assertLess(9.0 - 2.0, A.MIN_MARGIN)
        self.assertFalse(A.accept(9.0, 2.0))

    def test_a_lone_candidate_that_was_heard_is_accepted(self):
        """One subtitle for one video, and it matched: nothing to compare to."""
        self.assertTrue(A.accept(30.0, 0.0))

    def test_a_tiny_score_is_refused_however_clear(self):
        """A failed or near-empty transcription makes every gap meaningless."""
        self.assertFalse(A.accept(5.0, 0.0))

    def test_nothing_matched_is_refused(self):
        self.assertFalse(A.accept(0.0, 0.0))

    def test_the_note_threshold_is_above_the_accept_threshold(self):
        """There has to be a band that is taken AND flagged, or the note is dead."""
        self.assertGreater(A.TIE_NOTE_MARGIN, A.MIN_MARGIN)

    def test_every_measured_correct_pairing_is_confident(self):
        self.assertTrue(A.is_confident(*self.WORST_CORRECT))

    def test_an_accepted_pairing_can_still_ask_for_a_look(self):
        for best, runner in ((17.2, 2.6), (30.0, 9.0 + 1.5)):
            self.assertFalse(A.is_confident(best, runner))
        self.assertTrue(A.accept(17.2, 2.6))


class TestDescribeAudio(unittest.TestCase):
    def test_tracks_are_numbered_among_the_audio_and_languages_normalized(self):
        info = {"streams": [
            {"codec_type": "video"},
            {"codec_type": "audio", "codec_name": "aac", "channels": 2,
             "tags": {"language": "eng"}, "disposition": {"default": 1}},
            {"codec_type": "subtitle"},
            {"codec_type": "audio", "codec_name": "flac", "channels": 2,
             "tags": {"language": "jpn", "title": "Main"}},
            {"codec_type": "audio", "tags": {"language": "und"}},
            {"codec_type": "audio"},
        ]}
        tracks = A.describe_audio(info)
        self.assertEqual([t["ordinal"] for t in tracks], [1, 2, 3, 4])
        self.assertEqual([t["lang"] for t in tracks], ["en", "ja", None, None])
        self.assertEqual([t["default"] for t in tracks], [True, False, False, False])
        self.assertEqual(tracks[1]["title"], "Main")

    def test_the_position_shown_is_the_stream_used(self):
        streams = [{"index": 1, "tags": {"language": "jpn"}},
                   {"index": 2, "tags": {"language": "eng"}}]
        self.assertEqual(A.resolve_audio_index(streams, 2, "ja"), 2)
        self.assertEqual(A.resolve_audio_index(streams, None, "ja"), 1)


class Duplicates(unittest.TestCase):
    """`dedupe_candidates` — two copies of one subtitle are one answer.

    `accept` demands the winner stand clear of the runner-up, and a duplicate
    stands clear of nothing: the gap is 0.0 and the CORRECT subtitle is
    refused. Measured before this existed: an exact duplicate, a copy with 10%
    of its cues dropped, and a 15% subset all landed within 0.5 points of the
    original and all three were rejected. A folder holding two releases of one
    episode is an ordinary thing to have.

    The threshold is safe by measurement, not by guess: over 2000 pairs of a
    117-file corpus, two DIFFERENT episodes overlapped by at most 0.125
    (median 0.036), while every same-episode variant scored 1.000.
    """

    def setUp(self):
        self.a = A.subtitle_grams([(0.0, "魔物の群れが近づいているぞ気をつけろ"),
                                   (5.0, "慎重に行こうと思いますのでお待ちを")])
        self.b = A.subtitle_grams([(0.0, "新米女神には荷が重すぎるでしょうね"),
                                   (5.0, "もう一度やってみましょうかそうしよう")])

    def test_overlap_is_one_when_either_contains_the_other(self):
        half = A.subtitle_grams([(0.0, "魔物の群れが近づいているぞ気をつけろ")])
        self.assertEqual(A.overlap_coefficient(self.a, self.a), 1.0)
        self.assertEqual(A.overlap_coefficient(self.a, half), 1.0)

    def test_different_episodes_barely_overlap(self):
        self.assertLess(A.overlap_coefficient(self.a, self.b), A.DUPLICATE_OVERLAP)

    def test_an_empty_file_overlaps_nothing(self):
        """No division by zero, and an unreadable file is not everyone's twin."""
        self.assertEqual(A.overlap_coefficient(self.a, set()), 0.0)

    def test_identical_files_collapse_to_one_candidate(self):
        one, two = Path("one.srt"), Path("two.srt")
        groups = A.dedupe_candidates({one: self.a, two: set(self.a)})
        self.assertEqual(len(groups), 1)
        self.assertEqual(len(groups[0][1]), 1, "the copy should be an alias")

    def test_a_subset_file_collapses_into_the_fuller_one(self):
        full, part = Path("full.srt"), Path("part.srt")
        half = A.subtitle_grams([(0.0, "魔物の群れが近づいているぞ気をつけろ")])
        groups = A.dedupe_candidates({full: self.a, part: half})
        self.assertEqual(len(groups), 1)
        self.assertEqual(groups[0][0], full, "the FULLER file must be the one kept")

    def test_different_episodes_stay_separate(self):
        groups = A.dedupe_candidates({Path("a.srt"): self.a, Path("b.srt"): self.b})
        self.assertEqual(len(groups), 2)
        self.assertEqual([len(aliases) for _, aliases in groups], [0, 0])

    def test_three_copies_collapse_to_one(self):
        g = {Path(f"{i}.srt"): set(self.a) for i in range(3)}
        groups = A.dedupe_candidates(g)
        self.assertEqual(len(groups), 1)
        self.assertEqual(len(groups[0][1]), 2)


class RunnerUp(unittest.TestCase):
    def setUp(self):
        self.rows = [
            {"path": "a.srt", "percent": 70.0},
            {"path": "b.srt", "percent": 20.0},
            {"path": "c.srt", "percent": 5.0},
        ]

    def test_the_top_row_is_compared_against_the_second(self):
        self.assertEqual(A.runner_up_for(self.rows, "a.srt"), 20.0)

    def test_any_other_row_is_compared_against_the_top(self):
        """Greedy may reach a lower row once the top subtitle is taken."""
        self.assertEqual(A.runner_up_for(self.rows, "b.srt"), 70.0)

    def test_a_lone_candidate_has_no_runner_up(self):
        self.assertEqual(A.runner_up_for([{"path": "a.srt", "percent": 70.0}], "a.srt"), 0.0)


class Assignment(unittest.TestCase):
    """`match_subtitles`, with the transcription stubbed out.

    The thing under test is the greedy pass: per-video argmax would hand one
    subtitle to two videos as soon as one episode's transcript scored highest
    against a neighbour's file, which silently retimes one video against the
    wrong script and leaves another with nothing.
    """

    def setUp(self):
        self._emit = A.emit
        A.emit = lambda *args, **kwargs: None
        self.tmp = Path(__file__).resolve().parent / ".test-tmp"
        self.tmp.mkdir(exist_ok=True)

    def tearDown(self):
        A.emit = self._emit
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    #: Any value. Nothing in the matcher reads a cue's timestamp.
    CUE_START = 200.0

    def _fixture(self, lines_by_episode):
        subs = []
        for name, lines in lines_by_episode.items():
            path = self.tmp / f"{name}.srt"
            cues = [(self.CUE_START + 5 * i, t) for i, t in enumerate(lines)]
            path.write_text(srt(cues), encoding="utf-8")
            subs.append(path)
        return subs

    def _run(self, videos, subs, transcripts):
        class Stub:
            """Never called — `listen` is stubbed above it."""

            def transcribe(_self, wav):  # pragma: no cover
                raise AssertionError("the transcriber should not be reached")

        plan = {v: {"duration": 600.0, "audio_index": 1} for v in videos}
        # No ffmpeg and no model in a unit test. `listen` is the seam: it is the
        # only thing between the matcher and both of them, so stubbing it keeps
        # the assignment logic under test and nothing else.
        original = A.listen
        A.listen = lambda video, entry, transcriber, work_root, label="": (
            A.normalize_for_match(transcripts[video.stem])
        )
        try:
            return A.match_subtitles(videos, subs, plan, Stub(), self.tmp)
        finally:
            A.listen = original

    def test_each_video_gets_its_own_episode(self):
        subs = self._fixture({
            "ep01": ["魔物の群れが近づいている", "慎重に行こうと思います"],
            "ep02": ["新米女神には荷が重すぎる", "もう一度やってみましょう"],
        })
        videos = [self.tmp / "showA.mkv", self.tmp / "showB.mkv"]
        assigned = self._run(videos, subs, {
            "showA": "新米女神には荷が重すぎる もう一度やってみましょう",
            "showB": "魔物の群れが近づいている 慎重に行こうと思います",
        })
        self.assertEqual(assigned[videos[0]][0].stem, "ep02")
        self.assertEqual(assigned[videos[1]][0].stem, "ep01")

    def test_one_subtitle_is_never_given_to_two_videos(self):
        subs = self._fixture({
            "ep01": ["魔物の群れが近づいている", "慎重に行こうと思います"],
            "ep02": ["新米女神には荷が重すぎる", "もう一度やってみましょう"],
        })
        videos = [self.tmp / "v1.mkv", self.tmp / "v2.mkv"]
        # Both transcripts are episode 1's. The stronger pairing takes ep01 and
        # the other must fall to ep02 or to nothing — never to ep01 as well.
        assigned = self._run(videos, subs, {
            "v1": "魔物の群れが近づいている 慎重に行こうと思います",
            "v2": "魔物の群れが近づいている",
        })
        chosen = [entry[0].stem for entry in assigned.values()]
        self.assertEqual(len(chosen), len(set(chosen)))

    def test_a_video_with_no_match_is_left_out(self):
        """Better no subtitle than a wrong one muxed in as the default track."""
        subs = self._fixture({"ep01": ["魔物の群れが近づいている", "慎重に行こうと思います"]})
        videos = [self.tmp / "unrelated.mkv"]
        assigned = self._run(videos, subs, {
            "unrelated": "今日の天気は晴れで気温は二十度ほどになるでしょう",
        })
        self.assertNotIn(videos[0], assigned)


class Timings(unittest.TestCase):
    """The log is how the methods' speeds are compared."""

    def test_a_failure_is_logged_but_not_averaged(self):
        timings, lines = {}, []
        ref = Path("ref.wav")
        with mock.patch.object(A, "log", lambda m, level="info": lines.append(m)), \
                mock.patch.object(A.time, "perf_counter", side_effect=[0, 4, 10, 11, 20, 30]), \
                mock.patch.dict(A.ENGINE_RUNNERS, {
                    "ALASS": mock.Mock(side_effect=[ref, None]),
                    "FFSUBSYNC": mock.Mock(return_value=ref)}):
            for name in ("ALASS", "ALASS", "FFSUBSYNC"):
                A.timed_engine(name, Path("e1.mkv"), ref, ref, ref, {}, timings)
            self.assertEqual(timings, {"ALASS": [4], "FFSUBSYNC": [10]})
            self.assertIn("4.0s", lines[0])
            self.assertIn("1.0s (failed)", lines[1])
            A.log_timings(timings)
        self.assertIn("ffsubsync: 10.0s per video", lines[3])
        self.assertIn("alass: 4.0s per video", lines[4])


class Autosubsync(unittest.TestCase):
    """Fitted on speech, applied to everything, and a doubtful fit is kept."""

    REPORT = ("optimal shift: -1.5 seconds, skew: 1/1\n"
              "quality of fit: 0.524333, threshold 0.75\n")

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.source = self.dir / "in.srt"

    def _spoken(self, cues):
        self.source.write_text(srt(cues), encoding="utf-8")
        return A.spoken_cues_only(self.source, self.dir / "spoken.srt")

    def test_sound_and_music_captions_are_left_out(self):
        spoken = self._spoken([(1, "（ドアの音）"), (2, "（聖哉）\nそうだ"), (3, "♪ 歌詞"),
                               (4, "♪～"), (5, "[laughs]"), (6, "10")])
        text = spoken.read_text(encoding="utf-8")
        self.assertEqual(A._SRT_TIME.findall(text),
                         A._SRT_TIME.findall(srt([(2, "x"), (6, "x")])))

    def test_a_file_with_no_speech_or_no_utf8_goes_in_whole(self):
        self.assertEqual(self._spoken([(1, "♪～")]), self.source)
        self.source.write_bytes(srt([(1, "そうだ")]).encode("shift_jis"))
        self.assertEqual(A.spoken_cues_only(self.source, self.dir / "s.srt"), self.source)

    def test_moving_a_file_changes_only_its_times(self):
        body = srt([(1, "そうだ"), (100, "（音）")]).replace("\n", "\r\n").encode("shift_jis")
        self.source.write_bytes(body)
        out = A.transform_srt(self.source, self.dir / "out.srt", 1.0, -1.5)
        self.assertEqual(out.read_bytes(), body
                         .replace(b"00:00:01,000 --> 00:00:03,000", b"00:00:00,000 --> 00:00:01,500")
                         .replace(b"00:01:40,000 --> 00:01:42,000", b"00:01:38,500 --> 00:01:40,500"))

    def _run(self, stdout, writes=True):
        self.source.write_text(srt([(10, "そうだ"), (20, "（音）")]), encoding="utf-8")
        lines = []

        def quiet(cmd):
            if writes:
                Path(cmd[3]).write_text("x", encoding="utf-8")
            return mock.Mock(returncode=1, stdout=stdout, stderr="WARNING: low quality of fit")

        with mock.patch.multiple(A, venv_tool=lambda name: self.source, run_quiet=quiet,
                                 log=lambda m, level="info": lines.append(level)):
            return A.run_autosubsync(Path("ref.wav"), self.source, self.dir / "o.srt", {}), lines

    def test_a_low_fit_is_kept_and_moves_every_cue(self):
        out, levels = self._run(self.REPORT)
        self.assertEqual([start for start, _ in A.parse_srt_cues(out)], [8.5, 18.5])
        self.assertNotIn("warn", levels)

    def test_a_crash_is_still_a_failure(self):
        self.assertEqual(self._run("", writes=False), (None, ["warn"]))
        self.assertEqual(self._run(self.REPORT, writes=False), (None, ["warn"]))


class GraphicsCard(unittest.TestCase):
    def test_off_never_tries_cuda(self):
        for gpu, first in ((False, "cpu"), (True, "cuda")):
            with mock.patch.object(A, "add_gpu_libraries") as add:
                made = A.Transcriber("small", Path("m"), "ja", gpu=gpu)
            self.assertEqual(made.DEVICES[made._at][0], first)
            self.assertEqual(add.called, gpu)

    def test_the_installed_libraries_go_on_the_path(self):
        with tempfile.TemporaryDirectory() as site:
            folder = Path(site) / "nvidia" / "cublas" / "bin"
            folder.mkdir(parents=True)
            with mock.patch.object(A.sysconfig, "get_path", return_value=site), \
                    mock.patch.dict(A.os.environ, {"PATH": "before"}):
                A.add_gpu_libraries()
                self.assertEqual(A.os.environ["PATH"], f"{folder}{A.os.pathsep}before")


class Single(unittest.TestCase):
    """The video player's one-track run: what goes out on the event stream."""

    def _run(self, runners):
        with tempfile.TemporaryDirectory() as tmp:
            events = []
            with mock.patch.multiple(
                A,
                emit=lambda event, **fields: events.append((event, fields)),
                probe=lambda video: {"streams": [{"codec_type": "audio", "index": 1}]},
                extract_audio_reference=lambda video, index, work: work / "ref.wav",
                ENGINE_RUNNERS=runners,
            ):
                code = A.do_single({"video": "v.mkv", "workDir": tmp,
                                    "srt": srt([(1, "そうだ")]), "audioTrack": 1})
        return code, events

    @staticmethod
    def _tracks(events):
        return [fields for event, fields in events if event == "track"]

    @staticmethod
    def _copies(ref, source, out, tools):
        out.write_text(source.read_text(encoding="utf-8"), encoding="utf-8")
        return out

    def test_every_method_is_announced_then_answered_in_order(self):
        code, events = self._run(dict.fromkeys(A.ENGINE_ORDER, self._copies))
        self.assertEqual(code, 0)
        named = [("FFSUBSYNC", "Aligned (method 1)"), ("ALASS", "Aligned (method 2)"),
                 ("AUTOSUBSYNC", "Aligned (method 3)")]
        self.assertEqual(events[0][0], "methods")
        self.assertEqual([(m["engine"], m["label"]) for m in events[0][1]["methods"]], named)
        self.assertEqual([(t["engine"], t["label"]) for t in self._tracks(events)], named)
        self.assertIn("そうだ", self._tracks(events)[0]["srt"])

    def test_each_track_goes_out_before_the_next_method_starts(self):
        """The player shows method 1 while the others are still running."""
        _, events = self._run(dict.fromkeys(A.ENGINE_ORDER, self._copies))
        order = [event for event, fields in events
                 if event == "track" or fields.get("stage") == "retime"]
        self.assertEqual(order, ["stage", "track"] * 3)

    def test_a_failed_method_is_named_and_the_rest_survive(self):
        runners = dict.fromkeys(A.ENGINE_ORDER, self._copies)
        runners["FFSUBSYNC"] = lambda *args: None
        code, events = self._run(runners)
        self.assertEqual(code, 0)
        self.assertEqual([bool(t["srt"]) for t in self._tracks(events)], [False, True, True])

    def test_no_method_at_all_is_an_error(self):
        code, events = self._run(dict.fromkeys(A.ENGINE_ORDER, lambda *args: None))
        self.assertEqual(code, 1)
        self.assertEqual(events[-1][0], "fatal")


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "needs ffmpeg")
class Output(unittest.TestCase):
    """What a run leaves on disk. By default it rewrites the user's own videos."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.events = []
        patch = mock.patch.object(
            A, "emit", lambda event, **fields: self.events.append((event, fields)))
        patch.start()
        self.addCleanup(patch.stop)

    def _video(self, name, title="Signs"):
        """Three seconds of picture and sound, with a track that is not ours."""
        sub = self.dir / "own.srt"
        sub.write_text(srt([(0, "own")]), encoding="utf-8")
        mp4 = name.endswith(".mp4")
        subprocess.run([
            "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=d=3:s=64x64",
            "-i", str(sub), "-f", "lavfi", "-i", "sine=d=3",
            "-map", "0", "-map", "1", "-map", "2", "-c:v", "mpeg4",
            "-c:s", "mov_text" if mp4 else "srt",
            "-metadata:s:s:0", f"{'handler_name' if mp4 else 'title'}={title}",
            str(self.dir / name),
        ], check=True)
        sub.unlink()
        (self.dir / "ep.srt").write_text(srt([(0, "そうだ"), (1, "ね")]), encoding="utf-8")
        return self.dir / name

    def _run(self, engines=(2, 1, 1), **job):
        copies = dict.fromkeys(A.ENGINE_ORDER, Single._copies)
        with mock.patch.multiple(
            A, ENGINE_RUNNERS=copies,
            match_subtitles=lambda videos, subs, *_: {
                v: (subs[0], {"percent": 50.0}, []) for v in videos},
            compute_shift_stats=lambda *_: None,
        ):
            return A.do_run({
                "videoDir": str(self.dir), "stagingDir": str(self.dir / ".staging"),
                "engines": dict(zip(A.ENGINE_ORDER, engines)), "subLang": "ja", **job})

    @staticmethod
    def _names(video):
        return [s["tags"].get("title") or s["tags"].get("handler_name")
                for s in A.probe(video)["streams"] if s["codec_type"] == "subtitle"]

    ALL = ["Aligned (method 1)", "Aligned (method 2)", "Aligned (method 3)", "Untimed-Original"]

    def test_a_second_run_replaces_our_tracks_and_keeps_the_rest(self):
        for name in ("ep.mkv", "ep.mp4"):
            with self.subTest(name):
                video = self._video(name)
                self.assertEqual(self._run(), 0)
                self.assertEqual(self._names(video), ["Signs", *self.ALL])
                self.assertEqual(self._run(engines=(0, 2, 0)), 0)
                self.assertEqual(self._names(video),
                                 ["Signs", "Aligned (method 2)", "Untimed-Original"])
                default = [s["disposition"]["default"] for s in A.probe(video)["streams"]
                           if s["codec_type"] == "subtitle"]
                self.assertEqual(default, [0, 1, 0])
                video.unlink()
        self.assertEqual(sorted(p.name for p in self.dir.iterdir()), [".staging", "ep.srt"])

    def test_a_copy_leaves_the_video_alone(self):
        video = self._video("ep.mkv")
        before = video.read_bytes()
        self.assertEqual(self._run(copyVideos=True), 0)
        self.assertEqual(video.read_bytes(), before)
        self.assertEqual(self._names(self.dir / "Aligned Videos" / "ep.mkv"), ["Signs", *self.ALL])

    def test_the_extra_files_get_folders_of_their_own(self):
        self._video("ep.mkv", title="Aligned (method 1)")
        self.assertEqual(self._run(saveSubtitles=True, condensedAudio=True), 0)
        self.assertEqual([p.name for p in (self.dir / "Audio").iterdir()], ["ep.condensed.mp3"])
        self.assertEqual(sorted(p.name for p in (self.dir / "Aligned Subtitles").iterdir()),
                         ["ep.alass.srt", "ep.autosubsync.srt", "ep.ffsubsync.srt"])

    def test_a_failure_leaves_the_video_as_it_was(self):
        video = self._video("ep.mkv")
        before = video.read_bytes()
        with mock.patch.object(A, "holds_everything", return_value=False):
            self.assertEqual(self._run(), 1)
        with mock.patch.object(A.os, "replace", side_effect=PermissionError):
            self.assertEqual(self._run(), 1)
        self.assertIn("open in another program", str(self.events))
        self.assertEqual(video.read_bytes(), before)
        self.assertEqual(list((self.dir / ".staging").iterdir()), [])


if __name__ == "__main__":
    unittest.main()
