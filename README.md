# Kazura

The clients of [kazura.io](https://kazura.io), a reading and video tool for
language learners.

| | |
|---|---|
| `client/` | The website |
| `extension/` | The browser extension: streaming subtitles and a local video player — [README](extension/README.md) |
| `desktop/` | The Windows companion — [README](desktop/README.md) |
| `Android/` | The Android app — [README](Android/README.md) |

```bash
npm ci
npm run dev        # the website on :5173; /api is proxied to a server on :5001
npm run check
npm run build:app  # the copy of the site both apps carry; build it before either app
```

The server is not in this repository. How the pieces fit together is in
[docs/project-overview.md](docs/project-overview.md).
