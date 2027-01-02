import { Download, MonitorDown, Puzzle, Smartphone, type LucideIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { PublicShell } from "@/components/public-shell";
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
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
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

/* The README's feature list, word for word: change the two together. */
const FEATURES: { title: string; points: [name: string, description: string][] }[] = [
  {
    title: "Watch",
    points: [
      ["Video Support", "watch Netflix, YouTube, Bilibili or your own local files."],
      ["Bulk Subtitle Alignment", "match a folder of subtitle files to each file and align their timing to the video."],
      ["Clickable Subtitles", "click any word in a subtitle for a pop-up definition in context."],
      ["Dual Subtitles", "see your native and target languages side by side."],
      ["Subtitle Generation", "generate subtitles from the audio when a video has none."],
      ["Anki Mining", "make a card in one click, with audio, dictionary entry and screenshot."],
    ],
  },
  {
    title: "Read",
    points: [
      ["Assisted Reader", "read sentence by sentence with breakdowns, or a full page at a time."],
      ["Native Audio", "hear words pronounced by native speakers, and listen to whole sentences."],
      ["Sentence Translations", "show a bilingual translation of each sentence, or leave it off."],
      ["Progress Sync", "keep your current page and progress across devices."],
    ],
  },
  {
    title: "And More",
    points: [
      ["Comics and Webtoons", "read with word-lookup support."],
      ["Video Games", "look up and parse text in games by capturing it from the screen."],
      ["Pre-Learn", "study the upcoming unknown words in a book or show before you start it."],
      ["Vocabulary Import", "load your known vocabulary from other tools like Anki."],
    ],
  },
];

/* /downloads for a visitor with no session: the same page in the public shell,
 * followed by what the clients do, since they have not seen Kazura yet. */
export function PublicDownloadsPage() {
  return (
    <PublicShell>
      <DownloadsPage />
      <article className="mx-auto mt-10 max-w-xl space-y-6">
        <div className="space-y-2">
          <h2 className="text-2xl font-semibold leading-none tracking-tight">Features</h2>
          <p className="text-sm text-muted-foreground">
            Kazura is a free reading and video tool for language learners.
          </p>
        </div>
        {FEATURES.map(({ title, points }) => (
          <section key={title} className="space-y-2">
            <h3 className="text-base font-semibold">{title}</h3>
            <ul className="list-disc space-y-1.5 pl-5 text-sm marker:text-muted-foreground">
              {points.map(([name, description]) => (
                <li key={name}>
                  <strong className="font-semibold">{name}</strong>: {description}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </article>
    </PublicShell>
  );
}
