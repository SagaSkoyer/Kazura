# The apps carry the site, and update themselves

The desktop companion (`desktop/`) and the Android app (`Android/`) contain the
site's UI. Every screen is read off the device; only data (`/api`) and the asset
bucket (dictionaries, analyzer models) come over the network. They still need a
connection to sign in and to load a library, a vocabulary or a gloss: this is a
local UI, not an offline mode.

**A website deploy therefore no longer reaches the apps.** A new version of the
app does. The app says so itself ("New version available") when the **major**
version went up; a minor release is only on the site's Downloads page, whose
**Check for updates** link (Windows app only) offers any newer version.

## Beta and main

**The two apps are built by hand**: Actions → **Desktop companion** or **Android
app** → *Run workflow* → pick the branch. The extension is rebuilt by every push
that touches it. From `main` or `beta`, each goes into a GitHub release of that
branch's own:

| | `main` | `beta` |
|---|---|---|
| Extension | `latest-prerelease` | `latest-prerelease-beta` |
| Desktop | `desktop-latest-prerelease` | `desktop-latest-prerelease-beta` |
| Android | `android-latest-prerelease` | `android-latest-prerelease-beta` |

Those are the tags. The releases are titled `Main:` or `Beta:` followed by
`Chrome extension`, `Windows` or `Android`; the version is in the notes.

A pull request, or a push to `main` or `beta`, that touches an app runs its tests
and builds no installer or APK, so those releases hold the last build somebody
asked for, not the newest commit. The tests do not compile the Android app or
package the desktop one: run the workflow on the branch before merging a change
that could break either. *Run workflow* on any other branch makes a beta build
and publishes nothing: it is a workflow artifact, kept for one day. (A pull
request does still build the extension zip, as a check.)

A beta build talks to beta.kazura.io and is named "Beta". CI makes it one with
`tools/set_channel.py`, just before building. **Never commit that script's
output**: `beta` is merged into `main`, so the source of both has to stay the
same. A new place that names kazura.io in code goes in the script's list.

The desktop and Android betas have their own app IDs and install beside the real
apps. The extension keeps its ID, which the server and the private bucket's CORS
rule both name, so Chrome holds one of the two at a time. Beta apps never offer
an update; install the newer build by hand.

## Releasing to users

Merging does not release anything, and neither does *Run workflow* with its box
unticked, which only refreshes the rolling
`desktop-latest-prerelease` / `android-latest-prerelease` GitHub releases, which
are for testing and which installed apps never look at. Only `main` can be
released to users.

1. **Deploy the website first.** The server has to answer whatever the new UI
   calls before the UI is on anybody's machine.
2. Actions → **Desktop companion** → *Run workflow* → on the default branch, tick
   **Release this build to users**.
3. The same for **Android app**.

Each uploads to `s3://sentencio-public-asset/app-releases/<desktop|android>/`,
the feed last, then checks the public URL answers:

| | Feed | Beside it |
|---|---|---|
| Desktop | `latest.yml` (electron-updater's, sha512) | `Kazura-Desktop-<version>-Setup.exe`, its `.blockmap`, `…-Portable.exe` |
| Android | `latest.json` (ours, sha256; shape in `Updates.kt`) | `Kazura-Android-<version>.apk` |

The version is `<major>.<minor>.<workflow run number + 1000>`. CI stamps the last
number; the first two are set by hand, for each app separately:

| | Major and minor |
|---|---|
| Desktop | `version` in `desktop/package.json` (its last number is ignored) |
| Android | `kazuraVersion` in `Android/gradle.properties` |

Settings shows this version under the account row, read from the app's user agent
(`client/src/lib/client-version.ts`). In a browser it shows the site's own,
`version` in the root `package.json`, which is set by hand and which nothing
compares.

**Raising the major is what makes installed apps show the pop-up.** Any other
release only replaces the file on the Downloads page. The app does the comparing,
so somebody still on 1.x is offered 2.3 even if 2.3 was a minor release. Never lower
either number: an app does not install a version lower than its own.

To withdraw a bad release, release a fixed one. People who already
installed the bad one are only told if the fix raises the major, or if they press
Check for updates in the Windows app.

## The Downloads page

The site's `/downloads` page (`client/src/pages/downloads.tsx`, the sidebar's
Downloads row) links to one fixed name per app in
`s3://sentencio-public-asset/app-releases/`. Replace a file by
uploading over it, never by deleting it first: S3 serves the old one until the new
upload has finished, so nobody meets a missing or half-written file. The GitHub releases cannot
serve it: the repository is private, so they answer 404 to everybody else. The
extension reads "Coming in February": it will be on the Chrome Web Store, which updates it
too, and is not handed out as a zip.

The page opens without sign-in. A signed-out visitor gets the same list in the
public shell (`components/public-shell.tsx`, shared with `/dict/…`), followed by
the feature list from `README.md`. That list is a copy (`FEATURES` in
`downloads.tsx`), so change the two together.

Inside the Windows app the page ends with a **Check for updates** link
(`checkNow` in `desktop/src/main/updates.js`). It offers any newer version, not
only a higher major, because somebody who presses it is asking. The offer is the
usual pop-up; "latest version" and "couldn't check" are said beside the link.

| File | Replaced by |
|---|---|
| `Kazura-Desktop-Setup.exe` | a desktop release to users |
| `Kazura-Android.apk` | an Android release to users |

Until the AWS secrets exist, upload the two by hand, under exactly those names,
from the `main` GitHub releases (`desktop-latest-prerelease`,
`android-latest-prerelease`). An APK from before the Android signing key exists
has to be uninstalled before a signed one will install. beta.kazura.io links to
the same two files.

## To do before the first release

Put off for now: the apps are being built and installed locally. Until these are
done, *Release to users* refuses to run and no pop-up can appear.

- [ ] **AWS keys.** Add `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` as GitHub
      repository secrets, able to upload to `app-releases/` in
      `sentencio-public-asset`, and make that folder publicly readable.
- [ ] **The Downloads page's two files**, uploaded by hand until the first
      release (see above). Its buttons answer "Access Denied" until then.
- [ ] **Android signing key.** Create it, add the four `ANDROID_*` secrets
      (`Android/README.md`, "Signing"), and back the key up: lose it and installed
      apps can never be updated. Everyone on Android then reinstalls once.

Details of each are below. Delete this section when all are ticked.

## Setup, once

* **`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`** repository secrets, for a key
  that may `s3:PutObject` on `sentencio-public-asset/app-releases/*` and nothing
  else.
* **The bucket must let anyone read `app-releases/`**, as it does `dictionaries/`
  and `lemma-tables/`. If its policy names prefixes, add this one. The workflow's
  last check fails if it is missing.
* **The four `ANDROID_*` signing secrets** (`Android/README.md`, "Signing"). The
  Android release refuses to run without them, because Android refuses an update
  signed with a different key. Anyone on a build signed with a throwaway key has
  to uninstall it and install a signed one, once.
* Anyone on a build from before this existed has no updater, so they install the
  first one by hand.

## Old versions stay out there

"Later" is a choice, so the server will be called by UIs older than itself for as
long as somebody puts an update off. **Treat `/api` as public:** add fields and
routes, and do not remove or repurpose one the last few app releases call. The
apps mark their requests with `KazuraDesktop/<version>` and
`KazuraAndroid/<version>` in the user agent, which is how to see from the logs
who is left. Minor releases are offered only to somebody who
presses Check for updates, so expect **every** version since
the last major to be in use: a change that breaks one of them needs a new major.

## How the UI is served

`npm run build:app` builds the same `client/` into `dist/app`. It differs from the
website's build in `index.html` alone (`appShell` in `vite.config.ts`): the Google
Fonts link becomes the extension's self-hosted copies of the same faces.
Nothing in `client/src` may branch on it.

The window still navigates to `https://kazura.io/…`, and the app answers that
address from its own files. **Do not move it to a private scheme or `file://`.**
The origin is what the session cookie, `localStorage` and the OPFS dictionaries
belong to, so keeping it is why people updating from a version that loaded the
live site stay signed in with their dictionaries, and why every relative `/api`
call and the server's CORS list needed no change.

| | Desktop | Android |
|---|---|---|
| Which requests are the app's | `src/shared/site-paths.js` (pure, tested) | `SiteAssets.kt`, its twin |
| How they are answered | `src/main/site-bundle.js`, `protocol.handle('https')` on the site's session | `shouldInterceptRequest` on the Read tab |
| Everything else | replayed by `forward()` | never touched; the WebView's own stack |
| Files | `resources/site`, `resources/extension/fonts` | `assets/site`, `assets/extension/fonts` |

**The desktop's replay has to put `Origin` back.** Electron can intercept a scheme
but not a host, so `/api` calls pass through our handler too, and a request
replayed from there has no `Origin`. Without it `_check_origin`
(`python-server/session_auth.py`) refuses every cookie-authenticated write and the
asset bucket sends no CORS headers: the page paints, reads work, and nothing
saves. `test-electron/site-bundle.js` is the test for exactly that.

## The pop-up

The site draws it (`client/src/components/app-update-prompt.tsx`) and the app does
the work, like everything else the two apps add. Three messages, on both bridges:
`update-check` and `update-install` out, `update-state` back. The desktop has a
fourth, `update-check-now`, for the Downloads page's link, answered by an
`update-state` with `asked` (and `failed`) on it. The ones going out carry
nothing but their type, so no script on the page can choose what gets installed.

* **Desktop**: `src/main/updates.js` over electron-updater. Update downloads,
  Restart installs silently and reopens; putting the restart off installs it on
  the next quit. The portable .exe cannot replace itself, so its button opens the
  download.
* **Android**: `Updates.kt`. Downloads, checks the sha256 and the signing key, and
  opens the system installer, which always asks the user.

The apps look at launch and every six hours (Android: when it comes back to the
front). The desktop build is not code-signed, so what an update rests on is https
and the feed's hash.
