'use strict';

/* Which requests the app answers from its own copy of the site, and which go
 * to the server. Pure, so `test/site-paths.test.js` can pin it.
 *
 * THIS FILE HAS A TWIN: `SiteAssets.kt` in the Android app keeps the same
 * rules. Change the two together.
 *
 * The rules are Flask's own (`serve_static_or_index` in python-server/app.py):
 * a file in the build is that file, and any other path is the single-page app's
 * index.html. The one difference is /assets/, whose names carry a content hash:
 * a miss there is a stale reference, and answering it with HTML would surface
 * as a MIME error instead of a 404.
 */

/* The only host answered locally. A developer's `siteUrl` pointing at a Vite
 * server is therefore the network, untouched. */
const SITE_ORIGIN = 'https://kazura.io';

/* The site's reading and UI faces, served from the extension folder both apps
 * already carry. index.html is pointed here by `appShell` in vite.config.ts. */
const FONTS_PREFIX = '/__kazura_app__/fonts/';

const MIME_TYPES = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json',
  wasm: 'application/wasm',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  woff2: 'font/woff2',
  woff: 'font/woff',
  txt: 'text/plain; charset=utf-8',
};

function mimeFor(name) {
  const dot = name.lastIndexOf('.');
  return MIME_TYPES[name.slice(dot + 1).toLowerCase()] || 'application/octet-stream';
}

/**
 * @returns null when the request belongs to the network, else
 *   `{ root: 'site' | 'fonts', path, fallback }` — `fallback` meaning a missing
 *   file is a route of the app and is answered with index.html.
 */
function resolveSiteRequest(method, rawUrl) {
  if (method !== 'GET' && method !== 'HEAD') return null;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.origin !== SITE_ORIGIN) return null;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return null;

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    /* A malformed escape names no file; it is still a page of the app. */
    return { root: 'site', path: 'index.html', fallback: true };
  }
  if (pathname.startsWith(FONTS_PREFIX)) {
    return { root: 'fonts', path: pathname.slice(FONTS_PREFIX.length), fallback: false };
  }
  return {
    root: 'site',
    path: pathname.replace(/^\/+/, '') || 'index.html',
    fallback: !pathname.startsWith('/assets/'),
  };
}

module.exports = { SITE_ORIGIN, FONTS_PREFIX, mimeFor, resolveSiteRequest };
