import { useEffect, useState } from "react";
import { useLocation } from "wouter";

import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { installAppUpdate, subscribeAppUpdates, type AppUpdate } from "@/lib/app-updates";

/* "New version available", inside the desktop and Android apps only.
 *
 * A card rather than a modal: it arrives on its own, usually while something is
 * being read, and must not take the page away. Not a toast either — a toast
 * times out, and this has a download to report. "Later" lasts until the app is
 * next opened, or until a newer version than the one put off appears. */

const BUTTON: Record<AppUpdate["action"], string> = {
  install: "Update",
  restart: "Restart now",
  download: "Download",
};

function message(update: AppUpdate): string {
  if (update.error === "signature") {
    return "This copy can't be updated in place. Uninstall it, then install the new version.";
  }
  if (update.status === "error") return "The download didn't finish. Check your connection and try again.";
  if (update.status === "downloading") return "Downloading. You can keep reading.";
  if (update.status === "ready") {
    return update.action === "restart"
      ? "Downloaded. It installs when you restart the app."
      : "Downloaded and ready to install.";
  }
  return `Version ${update.version} is ready to download.`;
}

export function AppUpdatePrompt() {
  const [update, setUpdate] = useState<AppUpdate | null>(null);
  const [putOff, setPutOff] = useState<string | null>(null);
  const [location] = useLocation();

  useEffect(
    () =>
      subscribeAppUpdates((next) => {
        setUpdate(next);
        /* Asked for by hand, so it shows even if it was put off before. */
        if (next.asked) setPutOff(null);
      }),
    [],
  );

  if (!update || update.status === "none") return null;
  /* Keyed by the status too, so a finished download is offered once more after
     "Later" was pressed on the offer itself. */
  const key = `${update.version}:${update.status === "ready"}`;
  if (putOff === key) return null;
  /* The OCR Reader's page is a third of a window; a card would cover it. */
  if (location.startsWith("/ocr-reader")) return null;
  /* The app's own view lies over this page's pane, and the card with it. */
  if (location.startsWith("/align-subtitles")) return null;

  const downloading = update.status === "downloading";
  const button = update.status === "ready" && update.action === "install" ? "Install" : BUTTON[update.action];

  return (
    <div
      role="status"
      data-app-update
      className="fixed bottom-4 right-4 z-[90] w-[min(320px,calc(100vw-2rem))] space-y-3 rounded-xl bg-background p-4 text-foreground shadow-ui-elevated"
    >
      <div className="space-y-1">
        <p className="text-sm font-semibold">New version available</p>
        <p className="text-support text-muted-foreground">{message(update)}</p>
      </div>
      {downloading ? (
        <Progress value={update.progress * 100} className="h-1.5" aria-label="Download progress" />
      ) : (
        <div className="flex justify-end gap-2">
          <Button variant="soft" size="sm" onClick={() => setPutOff(key)}>
            Later
          </Button>
          {update.error !== "signature" && (
            <Button size="sm" className="rounded-xl" onClick={installAppUpdate}>
              {update.status === "error" ? "Try again" : button}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
