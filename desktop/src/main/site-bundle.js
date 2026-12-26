'use strict';

/* The site's UI, carried in the installer.
 *
 * The window still navigates to https://kazura.io/… and that is the design:
 * the ORIGIN is what the session cookie, localStorage, and the OPFS pool with
 * the user's dictionaries all hang off, so keeping it means an app that used to
 * load the page over the network wakes up signed in with everything it had, and
 * every relative `/api` call in client/src goes to the server unchanged. What
 * moves is where the bytes of the UI come from: `dist/app` (the site, built by
 * `npm run build:app`), read off the disk.
 *
 * It costs one thing, which is most of this file. Electron can only intercept a
 * SCHEME, so once https is handled every https request of this session passes
 * through here, and the ones that are not the UI have to be put back on the
 * wire as the page would have sent them:
 *
 *   - `bypassCustomProtocolHandlers`, or the request comes straight back here.
 *   - `Origin`, which the page's request had and the one replayed here does
 *     not. It is load-bearing twice: `_check_origin` in
 *     python-server/session_auth.py refuses a cookie-authenticated write that
 *     carries neither Origin nor Referer, so without it every save, toggle and
 *     progress update would be a 403; and the asset bucket only answers with
 *     CORS headers when it is asked by an origin it knows.
 *
 * Only this one session is touched. The browse view (somebody else's website)
 * and the extension's own session have partitions of their own.
 */

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const { mimeFor, resolveSiteRequest, SITE_ORIGIN } = require('../shared/site-paths');

const repoRoot = path.join(__dirname, '..', '..', '..');

function defaultRoots() {
  return app.isPackaged
    ? {
        site: path.join(process.resourcesPath, 'site'),
        fonts: path.join(process.resourcesPath, 'extension', 'fonts'),
      }
    : {
        site: path.join(repoRoot, 'dist', 'app'),
        fonts: path.join(repoRoot, 'extension', 'fonts'),
      };
}

async function readInside(root, relative) {
  const file = path.resolve(root, relative);
  if (!file.startsWith(root + path.sep)) return null;
  try {
    return await fs.promises.readFile(file);
  } catch {
    return null;
  }
}

function answer(body, name) {
  return new Response(body, {
    status: 200,
    /* no-cache: an update replaces these files under the same URLs. */
    headers: { 'Content-Type': mimeFor(name), 'Cache-Control': 'no-cache' },
  });
}

async function serve(roots, target) {
  const body = await readInside(roots[target.root], target.path);
  if (body) return answer(body, target.path);
  if (target.fallback) {
    const index = await readInside(roots.site, 'index.html');
    if (index) return answer(index, 'index.html');
  }
  return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
}

function originOf(request) {
  /* A worker made from a Blob reports no referrer. Nothing but the site is ever
     loaded in this session, so the site is what an unattributed request is. */
  try {
    return request.referrer ? new URL(request.referrer).origin : SITE_ORIGIN;
  } catch {
    return SITE_ORIGIN;
  }
}

function forward(ses, request) {
  const headers = new Headers(request.headers);
  if (!headers.has('origin')) headers.set('Origin', originOf(request));
  return ses.fetch(request, { headers, bypassCustomProtocolHandlers: true });
}

/**
 * Answer the site's UI from disk in `ses`. Returns false, changing nothing, when
 * there is no bundle — a checkout where `npm run build:app` has not been run —
 * and the window then loads the live site, as it always did.
 */
function install(ses, roots = defaultRoots()) {
  if (!fs.existsSync(path.join(roots.site, 'index.html'))) {
    console.warn('[site] no bundled UI at %s; loading the live site', roots.site);
    return false;
  }
  if (ses.protocol.isProtocolHandled('https')) return true;
  ses.protocol.handle('https', (request) => {
    const target = resolveSiteRequest(request.method, request.url);
    return target ? serve(roots, target) : forward(ses, request);
  });
  return true;
}

module.exports = { install };
