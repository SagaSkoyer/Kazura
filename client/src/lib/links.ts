export const DISCORD_URL = 'https://discord.gg/85zc78aHwy';

/* The newest release of each client, under a name that never changes. CI replaces
 * these files (docs/app-releases.md, "The Downloads page"). S3 rather than the
 * GitHub releases, which nobody outside a private repository can download. */
const DOWNLOADS = 'https://sentencio-public-asset.s3.us-east-2.amazonaws.com/app-releases/downloads';
export const EXTENSION_DOWNLOAD_URL = `${DOWNLOADS}/kazura-extension.zip`;
export const WINDOWS_DOWNLOAD_URL = `${DOWNLOADS}/Kazura-Desktop-Setup.exe`;
export const ANDROID_DOWNLOAD_URL = `${DOWNLOADS}/Kazura-Android.apk`;
