'use strict';

/* Runs before electron-builder. A missing `extraResources` source is only a
 * warning there, and the result is an installer that quietly falls back to
 * loading the site over the network — so it is an error here instead. */

const fs = require('fs');
const path = require('path');

const index = path.join(__dirname, '..', '..', 'dist', 'app', 'index.html');
if (!fs.existsSync(index)) {
  console.error('No site bundle at dist/app. Run this at the repository root first:\n\n  npm ci && npm run build:app\n');
  process.exit(1);
}
