# Kazura — Codex Notes To Self

This is my working-memory companion to `CLAUDE.md`. Read `CLAUDE.md` first, then
`docs/project-overview.md`, before making non-trivial changes. Treat this file as
the Codex-specific checklist of things I should not rediscover the hard way.

## Trust These Sources

- `docs/project-overview.md` explains the architecture and traps.
- The API, database and deploy are in the private `kazura-server` repository;
  `CLAUDE.md` lists the rules the two repositories share.
- Decide which of the two repositories owns a change and commit it there, only
  ever to `beta`. Only the user merges to `main`. See `CLAUDE.md`.

## Keep Docs And Artifacts In Sync

If a change makes a doc wrong, update the doc in the same change. This repo
trusts docs as working memory, so stale docs are actively harmful.

- Extension file added/removed/renamed: update `tools/build_zip.py` (`TOP`,
  `DIRS`, or `SANITY`) and `extension/README.md`.
- Cross-surface behavior change: check the website reader, YouTube card, local
  player, and shared word pop-up for drift.

## Extension Zip Rule

CI builds and publishes the extension on every push to `beta` or `main` touching `extension/`
(`.github/workflows/extension-zip.yml`, the rolling `latest-prerelease` release).
`Extension_zip/` is git-ignored build output: never commit it. To check a package
locally, run `python tools/build_zip.py`, not a hand-rolled archive; it preserves
forward-slash paths and verifies the required entries.

If a new top-level file ships from `extension/`, add it to `TOP`. If a new
directory ships, add it to `DIRS`.

## Three Reading Surfaces

There are three user-facing reading/mining surfaces:

- Website reader: `client/src/pages/document-reader.tsx`
- YouTube card: `extension/content.js`
- Local player: `extension/player.html`, `extension/player.js`, `extension/player.css`

The word pop-up spans all three surfaces:

- Website implementation lives inside the reader's `WordSegment`.
- Extension implementation lives in `extension/word-popup.js` and
  `extension/word-popup.css`.
- YouTube mounts the pop-up on `body` to avoid card clipping.
- Local player mounts it in the player stage so fullscreen still works.

Shared reader preferences live in `user_preferences` and are mirrored by
`extension/background.js` into `chrome.storage.local` as `kazura_prefs`.
The extension popup is the consolidated settings surface for extension-wide
language, YouTube/video behavior, card color scheme, and dictionaries; the
YouTube card cog should stay limited to caption-source controls.

## YouTube Captions Are Cues, Not Forced Sentences

The YouTube extension should preserve cleaned subtitle cues as the reading and
mining chunks. Do not stitch cues into sentence-shaped spans just because they
contain punctuation.

Current behavior lives in `extension/content.js`:

- `json3ToCues()` converts YouTube JSON3 events to `{ start, end, text }`.
- `stripNonSpeech()` removes subtitle metadata such as sound effects, speaker
  labels, and music markers.
- `splitCuesIntoSentences()` keeps its old name for compatibility, but should
  return cleaned cues directly.

If a cue is a full sentence, fine. If it is a phrase or fragment, keep the cue.
This matters for video because subtitle timing is often more useful than a
syntactic sentence boundary.

## Mining And Anki

Mining flows through the extension and backend pieces:

- Shared extension mining helpers: `extension/mining.js`, `extension/mine-anki.js`
- Capture contexts: YouTube `extension/content.js`, local player `extension/player.js`

When Anki is connected at runtime, cards should be sent directly through the
Anki bridge and should not also be saved as pending server-side cards. When Anki
is not connected, save enough card material for later export/import, including
the selected dictionary definition when present.

Streaming-site mining relies exclusively on tab-audio capture plus a visible-tab
screenshot cropped to the video. Because an in-page button does not grant
Chrome's tab-capture gesture, a refused mine prompts for a toolbar click and is
replayed after the extension is invoked on the tab. Do not add page-world source
downloads or remotely supplied player-deciphering logic as a fallback. Server-side
fallback media belongs in S3; Postgres stores only ownership, object keys, names,
types, and cue metadata in `user_sentences.mined_media`.

The mine button deliberately disambiguates click count: single click captures
once and opens `/mining/edit/:draftId`, while double click is a quick mine with
no editor. Editor
drafts live in extension storage for at most 24 hours and are exposed to the web
app only through `MINING_DRAFT_GET`, `MINING_DRAFT_COMMIT`, and
`MINING_DRAFT_DISCARD`. Keep delivery after editing; never save the unedited
draft to Anki or the server first.

## Dictionaries

Dictionary entries never go in Postgres. Postgres stores catalog/install state;
actual entries live in SQLite bundles on S3 and are downloaded into OPFS.

Keep these in sync when dictionary bundle format changes:

- `Dictionary_Conversion/build_dictionary.py`
- `extension/dictionary-worker.js`
- `client/src/lib/dictionary-worker.ts`

Normalize lemmas with NFKC just like `storage.normalize_text()`.

## Validation Habits

Prefer the repo's existing checks:

```bash
npm run check
node --check extension/content.js
python tools/build_zip.py
```

For backend Python changes, at least compile touched modules if no targeted test
exists. Use the local virtualenv when it is the established path.

When `git status` shows unrelated untracked files such as `.claude/` or
`Logos/.claude/`, leave them alone.
