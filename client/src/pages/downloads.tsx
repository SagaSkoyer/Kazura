import { Download, MonitorDown, Puzzle, Smartphone, type LucideIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { subscribeAppUpdates } from "@/lib/app-updates";
import { checkDesktopUpdate, isDesktopCompanion } from "@/lib/desktop-companion";
import { ANDROID_DOWNLOAD_URL, WINDOWS_DOWNLOAD_URL } from "@/lib/links";

type Client = {
  name: string;
  Icon: LucideIcon;
  /** Absent while there is nothing to download yet: the button reads "Coming soon". */
  url?: string;
  description: string;
  install: string;
};

const CLIENTS: Client[] = [
  {
    name: "Chrome extension",
    Icon: Puzzle,
    description: "Read and mine subtitles on YouTube, Netflix and Bilibili, or in your own video files.",
    install: "It will be on the Chrome Web Store.",
  },
  {
    name: "Windows app",
    Icon: MonitorDown,
    url: WINDOWS_DOWNLOAD_URL,
    description: "Read text from games and anything else on screen, plus comics, webtoons and local videos.",
    install: "Run the installer. If Windows warns about an unknown app, press More info, then Run anyway.",
  },
  {
    name: "Android app",
    Icon: Smartphone,
    url: ANDROID_DOWNLOAD_URL,
    description: "Your library on your phone, plus comics, webtoons and local videos. Needs Android 10 or newer.",
    install: "Open the file on your phone and allow the install when Android asks.",
  },
];

/* Inside the Windows app only. The app does the checking, and a newer version
 * is offered by the update pop-up (`components/app-update-prompt.tsx`), so this
 * line reports only the two answers the pop-up has nothing to say about. */
function CheckForUpdates() {
  const [status, setStatus] = useState<"idle" | "checking" | "current" | "failed">("idle");

  useEffect(
    () =>
      subscribeAppUpdates((update) => {
        if (!update.asked) return;
        setStatus(update.failed ? "failed" : update.status === "none" ? "current" : "idle");
      }),
    [],
  );

  return (
    <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <button
        type="button"
        disabled={status === "checking"}
        onClick={() => {
          setStatus("checking");
          checkDesktopUpdate();
        }}
        className="underline underline-offset-2 hover:text-foreground disabled:no-underline"
      >
        {status === "checking" ? "Checking for updates…" : "Check for updates"}
      </button>
      <span role="status">
        {status === "current" && "You have the latest version."}
        {status === "failed" && "Couldn't check. Try again later."}
      </span>
    </div>
  );
}

/* Plain links to another origin, not `target="_blank"`: a browser downloads in
 * place, and both apps hand the address to the system browser. */
export default function DownloadsPage() {
  return (
    <div className="mx-auto max-w-xl space-y-6">
      <div className="flex shrink-0 items-center gap-2">
        <Download className="h-5 w-5 text-primary" />
        <h2 className="text-2xl font-semibold leading-none tracking-tight">Downloads</h2>
      </div>
      <ul className="soft-panel">
        {CLIENTS.map(({ name, Icon, url, description, install }) => (
          <li
            key={name}
            className="flex flex-col gap-3 border-t border-ui-border-soft p-4 first:border-t-0 sm:flex-row sm:items-center sm:gap-4"
          >
            <div className="flex min-w-0 flex-1 gap-3">
              <Icon className="mt-px h-[18px] w-[18px] shrink-0" />
              <div className="min-w-0 space-y-1">
                <h3 className="text-sm font-semibold">{name}</h3>
                <p className="text-sm">{description}</p>
                <p className="text-xs text-muted-foreground">{install}</p>
              </div>
            </div>
            {url ? (
              <Button asChild variant="soft" className="shrink-0">
                <a href={url} aria-label={`Download the ${name}`}>
                  <Download />
                  Download
                </a>
              </Button>
            ) : (
              <Button variant="soft" className="shrink-0" disabled>
                Coming soon
              </Button>
            )}
          </li>
        ))}
      </ul>
      {isDesktopCompanion() && <CheckForUpdates />}
    </div>
  );
}
