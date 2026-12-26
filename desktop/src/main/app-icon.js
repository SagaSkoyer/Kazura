'use strict';

/* Which ink the taskbar and tray icon wear.
 *
 * The mark ships with no background, so it has to be legible on a surface we
 * do not draw — and the Windows taskbar is near-black under a dark theme and
 * near-white under a light one. The app carries `app-dark.ico` (for a dark
 * taskbar) and `app-light.ico` (for a light taskbar) and swaps between them at
 * runtime. Both are currently the TwoTone mark, which reads on either, so the
 * swap picks between identical images; it is kept so they can diverge again.
 * Both come out of `tools/build_icons.py`; see DESKTOP_ICOS there.
 *
 * The question is the TASKBAR's theme, which Windows keeps separately from the
 * apps' theme: Windows 10's default is a dark taskbar over light apps.
 * `nativeTheme.shouldUseDarkColors` answers the apps' half
 * (`AppsUseLightTheme`), so the taskbar's own value, `SystemUsesLightTheme`,
 * is read from the registry. `nativeTheme`'s `updated` event still fires when
 * either changes, which is what re-runs the read.
 *
 * Off Windows, or if the read fails, `nativeTheme` is the answer — a guess
 * that is right far more often than a fixed ink would be.
 */

const path = require('path');
const { execFile } = require('child_process');
const { nativeImage, nativeTheme } = require('electron');

const ASSETS = path.join(__dirname, '..', 'assets');

/* Named for the surface the icon sits ON, not for its ink. */
const ICONS = {
  dark: path.join(ASSETS, 'app-dark.ico'),
  light: path.join(ASSETS, 'app-light.ico'),
};

const PERSONALIZE_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize';

/** Resolves true when the taskbar is dark, false when light, null when unknown. */
function readTaskbarIsDark() {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      'reg',
      ['query', PERSONALIZE_KEY, '/v', 'SystemUsesLightTheme'],
      { windowsHide: true, timeout: 3000 },
      (error, stdout) => {
        if (error) return resolve(null);
        const match = /SystemUsesLightTheme\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(stdout || '');
        resolve(match ? parseInt(match[1], 16) === 0 : null);
      },
    );
  });
}

async function taskbarIsDark() {
  const fromRegistry = await readTaskbarIsDark();
  return fromRegistry === null ? nativeTheme.shouldUseDarkColors : fromRegistry;
}

/** The synchronous best guess, for a window or tray created before the read lands. */
function initialIconPath() {
  return nativeTheme.shouldUseDarkColors ? ICONS.dark : ICONS.light;
}

/**
 * Keep the taskbar and tray icons in the ink that suits the taskbar.
 *
 * `apply(image)` is called once now and again whenever the theme changes; it
 * is where the caller sets the window icon and the tray image.
 */
function watchIconTheme(apply) {
  let last = null;
  const refresh = async () => {
    const file = (await taskbarIsDark()) ? ICONS.dark : ICONS.light;
    if (file === last) return;
    last = file;
    const image = nativeImage.createFromPath(file);
    if (!image.isEmpty()) apply(image);
  };
  nativeTheme.on('updated', refresh);
  refresh();
}

module.exports = { ICONS, initialIconPath, watchIconTheme };
