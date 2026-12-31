/* A newer build of the desktop or Android app.
 *
 * Both apps carry their own copy of this site, so a deploy no longer reaches
 * them: a new version of the app does. The app does the checking, the
 * downloading and the installing (`desktop/src/main/updates.js`, `Updates.kt`)
 * and this page only draws what it reports — `components/app-update-prompt.tsx`.
 * The messages sent back carry nothing but their type, so no page script can
 * choose what gets installed.
 *
 * On the website neither host exists and nothing here ever fires.
 */

import { installDesktopUpdate, isDesktopCompanion, subscribeDesktopUpdates } from "@/lib/desktop-companion";
import { androidBridgeAvailable, androidPost, subscribeAndroidMessage } from "@/lib/android-app";

const STATUSES = ["none", "available", "downloading", "ready", "error"] as const;

export type AppUpdate = {
  status: (typeof STATUSES)[number];
  version: string;
  /** 0..1, while downloading. */
  progress: number;
  /** What pressing the button does: fetch it, restart into it, or open the
   *  download page (the portable desktop build cannot replace itself). */
  action: "install" | "restart" | "download";
  error: string | null;
  /** This answers a press of "Check for updates" (desktop only)... */
  asked: boolean;
  /** ...and the check did not go through. */
  failed: boolean;
};

function pick(data: Record<string, unknown>): AppUpdate | null {
  const status = STATUSES.find((candidate) => candidate === data.status);
  if (!status) return null;
  return {
    status,
    version: typeof data.version === "string" ? data.version : "",
    progress: typeof data.progress === "number" ? Math.min(1, Math.max(0, data.progress)) : 0,
    action: data.action === "restart" || data.action === "download" ? data.action : "install",
    error: typeof data.error === "string" ? data.error : null,
    asked: data.asked === true,
    failed: data.failed === true,
  };
}

/** @returns an unsubscribe function */
export function subscribeAppUpdates(handler: (update: AppUpdate) => void): () => void {
  if (isDesktopCompanion()) {
    return subscribeDesktopUpdates((data) => {
      const update = pick(data);
      if (update) handler(update);
    });
  }
  if (androidBridgeAvailable()) {
    const stop = subscribeAndroidMessage("update-state", pick, handler);
    /* The app answers on the reply proxy of this message, now and on every
     * change after it (AppBridge.kt). */
    androidPost("update-check");
    return stop;
  }
  return () => {};
}

export function installAppUpdate(): void {
  if (isDesktopCompanion()) installDesktopUpdate();
  else androidPost("update-install");
}
