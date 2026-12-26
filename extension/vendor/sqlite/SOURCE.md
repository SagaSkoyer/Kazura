# Vendored SQLite WASM

Source: [`@sqlite.org/sqlite-wasm`](https://www.npmjs.com/package/@sqlite.org/sqlite-wasm)
Version: `3.53.0-build1`
License: Apache-2.0 (the SQLite library itself is public domain)

Copied verbatim from the package's `dist/` — do not hand-edit. To update:

```bash
npm pack @sqlite.org/sqlite-wasm
tar -xzf sqlite.org-sqlite-wasm-*.tgz
cp package/dist/{index.mjs,sqlite3.wasm,sqlite3-opfs-async-proxy.js} extension/vendor/sqlite/
```

## Why these three files

`index.mjs` is the ESM entry point and locates `sqlite3.wasm` relative to its own
`import.meta.url`, which is why both must sit in this directory together.

`sqlite3-opfs-async-proxy.js` supports the SharedArrayBuffer-backed `opfs` VFS,
which we do **not** use — extension pages are not cross-origin isolated, so
SharedArrayBuffer is unavailable and that VFS never installs. It is kept only so
the loader cannot 404 if a future Chrome changes that default.

## Why the SAH pool VFS

The dictionary store calls `installOpfsSAHPoolVfs()`, not the plain `opfs` VFS.
The SAH pool variant uses `FileSystemSyncAccessHandle` directly and needs no
COOP/COEP headers, which extension pages cannot set. It is the same approach
The extension takes (`AccessHandlePoolVFS` over wa-sqlite).

The trade-off: the pool takes **exclusive** access handles, so exactly one
extension context may hold the database open at a time. That is why the
connection lives in a single offscreen document rather than being opened
per-page — see `extension/offscreen.js`.
