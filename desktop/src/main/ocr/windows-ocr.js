'use strict';

/* Windows' own OCR as the fallback engine.
 *
 * `Windows.Media.Ocr` has shipped in Windows 10 and 11 since forever, runs
 * entirely offline and costs nothing, which makes it exactly the right thing
 * to stand behind Google Lens: when Lens changes its response shape — and it
 * is an undocumented endpoint, so one day it will — the companion degrades to
 * worse OCR rather than to no OCR, and it keeps working on a machine with no
 * connection.
 *
 * It is reached through PowerShell because the WinRT projection is the only
 * public surface and Electron cannot call it directly. The script is passed as
 * `-EncodedCommand` rather than written to a .ps1 next to the app: a file
 * inside app.asar is not a real path and PowerShell cannot execute it, so a
 * script file would need an asarUnpack rule that is easy to forget and fails
 * only in the packaged build. Paths travel in the environment rather than on
 * the command line, which sidesteps PowerShell quoting entirely.
 *
 * The engine needs the OCR language pack for the language being read. Japanese
 * and Chinese are present on most systems; when they are not,
 * `TryCreateFromLanguage` returns null and this reports that rather than
 * guessing.
 */

const { spawn } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const { joinLines } = require('./text');
const { OcrError } = require('./lens');

/* Windows PowerShell 5.1 specifically, not `pwsh`: the WinRT type projection
 * below ([Windows.Media.Ocr.OcrEngine, …, ContentType=WindowsRuntime]) is a
 * desktop-CLR feature that PowerShell 7 does not carry. */
const POWERSHELL = 'powershell.exe';

const SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime

# WinRT's IAsyncOperation<T> has no synchronous form, so each call is turned
# into a Task via the AsTask extension method and waited on.
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
function Await($operation, $resultType) {
  $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($operation))
  $task.Wait(-1) | Out-Null
  $task.Result
}

[Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime] | Out-Null

$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:KAZURA_OCR_IN)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

$engine = $null
if ($env:KAZURA_OCR_LANG) {
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language $env:KAZURA_OCR_LANG))
}
if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if (-not $engine) {
  throw "Windows has no OCR language pack installed for that language. Add it under Settings > Time & language > Language."
}

$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$lines = @($result.Lines | ForEach-Object { $_.Text })
# The same recognition read a second way, for the Comics and OCR Reader surfaces:
# every word with its box, so a tap can land on a word rather than on "somewhere
# in the bubble". Windows OCR has no symbol level - its smallest unit is the
# word - so a cell can cover several characters. The page assembles the text
# FROM the cells, so that is true rather than a mis-offset.
$blocks = @($result.Lines | ForEach-Object {
  @{ cells = @($_.Words | ForEach-Object {
    @{
      t = $_.Text
      x = $_.BoundingRect.X
      y = $_.BoundingRect.Y
      w = $_.BoundingRect.Width
      h = $_.BoundingRect.Height
    }
  }) }
})
# -Compress keeps the payload on one line; the reader tolerates a single line
# arriving as a bare string, which is how ConvertTo-Json renders a one-element
# array. Depth 6 is what the blocks need: blocks -> cells -> a box's fields.
ConvertTo-Json -InputObject @{
  lines = $lines
  blocks = $blocks
  width = $bitmap.PixelWidth
  height = $bitmap.PixelHeight
} -Depth 6 -Compress |
  Set-Content -LiteralPath $env:KAZURA_OCR_OUT -Encoding UTF8
`;

const ENCODED_SCRIPT = Buffer.from(SCRIPT, 'utf16le').toString('base64');

function runPowerShell(env, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      POWERSHELL,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', ENCODED_SCRIPT],
      { env: { ...process.env, ...env }, windowsHide: true, signal },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => reject(error));
    child.on('close', (code) => resolve({ code, stderr: stderr.trim() }));
  });
}

/* One run of the script, for both readers of its output. The extension matters:
   BitmapDecoder picks its decoder from the file, and the comics route hands us
   a JPEG where the capture route hands us a PNG. */
async function runScript(image, extension, options) {
  const { signal, tempDir = os.tmpdir(), ocrLanguage = '' } = options;

  const stamp = `kazura-ocr-${process.pid}-${Date.now()}`;
  const inPath = path.join(tempDir, `${stamp}.${extension}`);
  const outPath = path.join(tempDir, `${stamp}.json`);

  try {
    await fs.writeFile(inPath, image);
    const { code, stderr } = await runPowerShell(
      {
        KAZURA_OCR_IN: inPath,
        KAZURA_OCR_OUT: outPath,
        KAZURA_OCR_LANG: ocrLanguage,
      },
      signal,
    );

    if (code !== 0) {
      /* The one failure a user can act on is a missing OCR language pack, so
         it gets its own code and the page can say what to install. */
      throw new OcrError(
        stderr ? stderr.split('\n')[0] : `Windows OCR exited with code ${code}.`,
        /language pack/i.test(stderr) ? 'no-language' : 'engine',
        stderr,
      );
    }

    /* Windows PowerShell 5.1's `Set-Content -Encoding UTF8` writes a BOM, and
       JSON.parse rejects one. */
    const raw = (await fs.readFile(outPath, 'utf8')).replace(/^﻿/, '');
    return JSON.parse(raw);
  } finally {
    await Promise.all([
      fs.rm(inPath, { force: true }).catch(() => {}),
      fs.rm(outPath, { force: true }).catch(() => {}),
    ]);
  }
}

/* ConvertTo-Json renders a one-element array as a bare value. */
function asArray(value) {
  if (Array.isArray(value)) return value;
  return value === undefined || value === null ? [] : [value];
}

async function recognize(png, options = {}) {
  const { ocrLanguage = '' } = options;
  const parsed = await runScript(png, 'png', options);
  const lines = asArray(parsed.lines).filter((line) => typeof line === 'string');

  if (!lines.length) {
    throw new OcrError('Windows OCR found no text in that selection.', 'no-text');
  }
  return { text: joinLines(lines), lines, language: ocrLanguage || null, engine: 'windows-ocr' };
}

/* Kazura's language names to the BCP-47 tags Windows asks for. Each needs
   its OCR language pack installed; `TryCreateFromLanguage` returning null is
   what becomes `no-language` above. */
const WINDOWS_LANGUAGE = {
  Japanese: 'ja',
  Mandarin: 'zh-Hans',
  Korean: 'ko',
  English: 'en',
  Spanish: 'es',
  French: 'fr',
  German: 'de',
  Italian: 'it',
  Portuguese: 'pt',
  Russian: 'ru',
  Hindi: 'hi',
};

/**
 * The same recognition, read as cells with boxes - the Comics and OCR Reader
 * surfaces' "Local" OCR Option.
 *
 * Answers the NEUTRAL SHAPE `client/src/lib/comic-ocr.ts` assembles a page
 * from: lines of cells, each cell a recognized string and its box normalized to
 * the image, exactly as Lens's coordinates are. The twin on the Android side is
 * `OcrEngine.kt`. Do not grow a parse, a normalization or a reading-order rule
 * here - the page does all three, in the one place that knows the text is NFKC.
 *
 * @param {string} base64 a JPEG, as the page sent it
 */
async function recognizeCells(base64, options = {}) {
  if (typeof base64 !== 'string' || !base64) throw new OcrError('No image.', 'bad-image');
  const language = WINDOWS_LANGUAGE[options.language];
  if (!language) throw new OcrError('No local OCR for that language.', 'no-language');

  const image = Buffer.from(base64, 'base64');
  if (!image.length) throw new OcrError('Could not read that image.', 'bad-image');

  const parsed = await runScript(image, 'jpg', { ...options, ocrLanguage: language });
  const width = Number(parsed.width);
  const height = Number(parsed.height);
  if (!(width > 0) || !(height > 0)) throw new OcrError('Could not read that image.', 'bad-image');

  const blocks = [];
  for (const block of asArray(parsed.blocks)) {
    const cells = [];
    for (const cell of asArray(block && block.cells)) {
      const text = cell && typeof cell.t === 'string' ? cell.t : '';
      const box = [cell && cell.x, cell && cell.y, cell && cell.w, cell && cell.h].map(Number);
      const [x, y, w, h] = box;
      if (!text || !box.every(Number.isFinite) || w <= 0 || h <= 0) continue;
      cells.push({ t: text, x: x / width, y: y / height, w: w / width, h: h / height });
    }
    /* Windows OCR reports one line per block, so a line IS the block here. */
    if (cells.length) blocks.push({ lines: [{ cells }] });
  }
  return blocks;
}

module.exports = {
  recognizeCells,
  id: 'windows-ocr',
  label: 'Windows OCR',
  description: 'Uses the OCR built into Windows. Works offline; needs the language pack installed.',
  needsNetwork: false,
  available: () => process.platform === 'win32',
  recognize,
  /* exported for the tests */
  SCRIPT,
};
