'use strict';

/* The Comics library's files: picked in the OS dialog, remembered under an
 * opaque token, read where they lie.
 *
 * The Library's comics on kazura.io (`client/src/components/library-comics.tsx`) keeps a
 * library of volumes the user already has on disk. It cannot hold onto a file
 * itself — a File from an <input> dies with the page — so the companion holds
 * the reference: the page asks for the OS picker, gets back tokens, and later
 * asks for byte ranges by token. Nothing is copied.
 *
 * The page is remote content, so it never sees or supplies a path. The only
 * way a path enters this module is the OS dialog the user drives, which is the
 * aligner's rule ("pickFolder is the only thing that mints a path") applied
 * here. A token is 128 random bits; an unknown one reads nothing. Reads are
 * capped per call.
 *
 * The tokens live in `<userData>/comic-files.json`, so a library made today
 * still opens next week. Electron-free — the dialog is injected — so
 * `test/comic-files.test.js` runs under plain `node --test`. The Android twin
 * is `ComicFiles.kt`, and the page's half `client/src/lib/comic-files.ts`.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_READ = 8 * 1024 * 1024;
const MAX_FOLDER_ENTRIES = 5000;
const MAX_DEPTH = 3;
const IMAGE = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;
const ARCHIVE = /\.(cbz|zip)$/i;

class ComicFileError extends Error {
  constructor(code) {
    super(code);
    this.name = 'ComicFileError';
    this.code = code;
  }
}

let storeFile = null;
let tokens = {};

function init(directory) {
  fs.mkdirSync(directory, { recursive: true });
  storeFile = path.join(directory, 'comic-files.json');
  try {
    tokens = JSON.parse(fs.readFileSync(storeFile, 'utf8')) || {};
  } catch {
    tokens = {};
  }
}

function save() {
  if (!storeFile) return;
  fs.writeFileSync(`${storeFile}.tmp`, JSON.stringify(tokens), 'utf8');
  fs.renameSync(`${storeFile}.tmp`, storeFile);
}

/* One token per path: adding the same file twice does not grow the store. */
function tokenFor(filePath) {
  for (const [token, entry] of Object.entries(tokens)) if (entry.path === filePath) return token;
  const token = crypto.randomBytes(16).toString('hex');
  tokens[token] = { path: filePath };
  return token;
}

async function describe(filePath, name) {
  const stats = await fs.promises.stat(filePath);
  return { token: tokenFor(filePath), name, size: stats.size };
}

/* Page images and archives under a folder, a few levels down — a volume's
   pages, or a folder of volumes. Names are "Folder/sub/page.png", which is what
   the page sorts and titles by. */
async function listFolder(root) {
  const found = [];
  const walk = async (dir, rel, depth) => {
    if (depth > MAX_DEPTH || found.length >= MAX_FOLDER_ENTRIES) return;
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === '__MACOSX') continue;
      const full = path.join(dir, entry.name);
      const name = `${rel}/${entry.name}`;
      if (entry.isDirectory()) await walk(full, name, depth + 1);
      else if (entry.isFile() && (IMAGE.test(entry.name) || ARCHIVE.test(entry.name))) found.push([full, name]);
      if (found.length >= MAX_FOLDER_ENTRIES) return;
    }
  };
  await walk(root, path.basename(root), 1);
  return found;
}

/**
 * Show the OS picker and remember what was picked.
 * @param {{ mode: 'files' | 'folder', showOpenDialog: (options: object) => Promise<{ canceled: boolean, filePaths: string[] }> }} options
 * @returns {Promise<Array<{ token: string, name: string, size: number }>>} empty when cancelled
 */
async function pick({ mode, showOpenDialog }) {
  if (mode === 'folder') {
    const result = await showOpenDialog({ title: 'Choose a comic folder', properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths.length) return [];
    const files = await Promise.all((await listFolder(result.filePaths[0])).map(([full, name]) => describe(full, name)));
    save();
    return files;
  }
  const result = await showOpenDialog({
    title: 'Choose a comic',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Comics', extensions: ['cbz', 'zip', 'jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif'] }],
  });
  if (result.canceled || !result.filePaths.length) return [];
  const files = await Promise.all(result.filePaths.map((full) => describe(full, path.basename(full))));
  save();
  return files;
}

function pathOf(token) {
  if (typeof token !== 'string' || !/^[0-9a-f]{32}$/.test(token)) throw new ComicFileError('bad-request');
  const entry = tokens[token];
  if (!entry) throw new ComicFileError('unknown-file');
  return entry.path;
}

/** Bytes [start, end) of a picked file, base64. */
async function read(token, start, end) {
  const filePath = pathOf(token);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    throw new ComicFileError('bad-request');
  }
  if (end - start > MAX_READ) throw new ComicFileError('too-large');
  let handle;
  try {
    handle = await fs.promises.open(filePath, 'r');
  } catch {
    throw new ComicFileError('missing');
  }
  try {
    const buffer = Buffer.alloc(end - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return buffer.subarray(0, bytesRead).toString('base64');
  } finally {
    await handle.close();
  }
}

/** Whether a picked file is still there, and its size now. */
async function stat(token) {
  const filePath = pathOf(token);
  try {
    const stats = await fs.promises.stat(filePath);
    return { exists: stats.isFile(), size: stats.size };
  } catch {
    return { exists: false, size: 0 };
  }
}

function forget(token) {
  if (typeof token === 'string' && tokens[token]) {
    delete tokens[token];
    save();
  }
}

module.exports = { init, pick, read, stat, forget, ComicFileError, MAX_READ };
