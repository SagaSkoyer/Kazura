import { version as siteVersion } from "../../../package.json";

/** The version shown in Settings. An app names its own in the user agent
 * (`KazuraDesktop/<version>`, `KazuraAndroid/<version>`), which is the exact
 * build number CI stamped; a browser shows the site's, from package.json. */
export function clientVersion(): string {
  const app = navigator.userAgent.match(/Kazura(Desktop|Android)\/([\w.-]+)/);
  if (!app) return `Kazura Web v${siteVersion}`;
  return `Kazura ${app[1] === "Desktop" ? "for Windows" : "for Android"} v${app[2]}`;
}
