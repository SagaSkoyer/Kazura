import { softSelectContent, softSelectTrigger } from "@/components/ui/select";
import { useEffect, useState } from "react";
import { ChevronRight, LogOut, Settings as SettingsIcon, User } from "lucide-react";
import { SiDiscord } from "react-icons/si";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAuth } from "@/contexts/AuthContext";
import { useColorScheme, type ColorScheme } from "@/components/color-scheme-provider";
import { DictionarySettings } from "@/components/dictionary-settings";
import { clientVersion } from "@/lib/client-version";
import { DISCORD_URL } from "@/lib/links";
import { cn } from "@/lib/utils";
import { languageHasReading } from "@/lib/languages";
import { isDesktopCompanion } from "@/lib/desktop-companion";
import {
  DesktopAppSettings,
  DesktopOpacityRow,
  DesktopTextRecognition,
  useDesktopState,
} from "@/components/desktop-app";
import { ComicOcrSettings } from "@/components/comic-settings";
import { comicOcrAvailable } from "@/lib/comic-ocr";
import {
  applyReaderTextScale,
  clampReaderTextSize,
  loadReaderTextSize,
  saveReaderTextSize,
  MAX_READER_TEXT_SIZE,
  MIN_READER_TEXT_SIZE,
} from "@/lib/reader-text-scale";

// Only the two greyscale schemes are offered. The cream Default, warm Dark and
// black-and-white eReader schemes still exist in index.css but are retired
// from this picker; a stored legacy value lands on the nearer of the two,
// normalized by ColorSchemeProvider, which is the only reader of it.
//
// The scheme is stored PER DEVICE, in localStorage, and not in
// `user_preferences` — it is about the screen and the room it is in, not about
// the account, and a laptop read at night should not drag a desktop into the
// same scheme. The provider's localStorage copy was always there; the
// preferences row was a second writer racing it on every page load, which is
// what made the scheme flash. Reasoning in the traps section of
// docs/project-overview.md.
const COLOR_SCHEME_OPTIONS: { value: ColorScheme; label: string }[] = [
  { value: "mono", label: "Monochrome" },
  { value: "contrast", label: "eReader - Contrast" },
];

/* Settings is a page rather than a dialog. It used to be a dialog opened from
 * the sidebar's cog, capped to the viewport because every installed dictionary
 * adds a row; a page has room for that without the cap. Inside the Desktop
 * Companion it is also where the app's own settings live, beside these: the
 * site's follow the account, the app's follow the machine. */
export default function SettingsPage() {
  /* Comics and the OCR Reader are offered in the two apps only, and the Android app
     is not the desktop companion — so this group hangs off its own gate rather
     than off the branch below. */
  const comics = comicOcrAvailable();

  if (!isDesktopCompanion()) {
    return (
      <div className="mx-auto max-w-xl space-y-6">
        <PageTitle />
        <SiteSettings />
        {comics && (
          <section className="space-y-3">
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              Comics and OCR Reader
              <span className="rounded-full bg-ui-button-soft px-2 py-px text-2xs font-medium text-muted-foreground">
                this device only
              </span>
            </h3>
            <ComicOcrSettings />
          </section>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageTitle />
      <div className="grid gap-8 lg:grid-cols-2">
        <SiteSettings />
        <section className="space-y-3">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            Desktop app
            <span className="rounded-full bg-ui-button-soft px-2 py-px text-2xs font-medium text-muted-foreground">
              this computer only
            </span>
          </h3>
          <DesktopAppSettings />
          {comics && <ComicOcrSettings />}
        </section>
      </div>
    </div>
  );
}

function PageTitle() {
  return (
    <div className="flex shrink-0 items-center gap-2">
      <SettingsIcon className="h-5 w-5 text-primary" />
      <h2 className="text-2xl font-semibold leading-none tracking-tight">Settings</h2>
    </div>
  );
}

function SiteSettings() {
  const { user, logout } = useAuth();
  const { colorScheme, setColorScheme } = useColorScheme();
  const language = user?.lastLanguage || "Japanese";
  const [hideUnderline, setHideUnderline] = useState(false);
  const [hideReading, setHideReading] = useState(false);
  const [wordByWord, setWordByWord] = useState(false);
  // Seeded from the device store rather than from state's default, so the
  // slider agrees with the scale main.tsx already applied to :root. Neither
  // this nor the scheme waits on (or writes to) `user_preferences`.
  const [readerTextSize, setReaderTextSize] = useState(loadReaderTextSize);
  // Null in a browser: only the desktop app ever answers.
  const desktop = useDesktopState();
  const [advancedOpen, setAdvancedOpen] = useState(false);

  // The three per-language toggles, re-read whenever the language changes.
  useEffect(() => {
    if (!user?.id) return;
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch(`/api/user-preferences/${user.id}/${language}`);
        const prefs = response.ok ? await response.json() : {};
        if (cancelled) return;
        // A 404 is no preferences for this (user, language) yet: all off.
        setHideUnderline(prefs.hide_underline === "YES");
        setHideReading(prefs.hide_reading === "YES");
        setWordByWord(prefs.word_by_word === "YES");
      } catch (error) {
        console.error("Failed to load user preferences:", error);
        if (cancelled) return;
        setHideUnderline(false);
        setHideReading(false);
        setWordByWord(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user?.id, language]);

  // One writer for the three toggles. Each change is also announced as a
  // window event, which is how an open reader picks it up without a refetch.
  const savePreference = async (
    field: "hideUnderline" | "hideReading" | "wordByWord",
    checked: boolean,
    eventName: string,
  ) => {
    if (user?.id) {
      try {
        await fetch("/api/user-preferences", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userId: user.id, language, [field]: checked ? "YES" : "NO" }),
        });
      } catch (error) {
        console.error("Failed to update user preferences:", error);
      }
    }
    window.dispatchEvent(new CustomEvent(eventName, { detail: checked }));
  };

  const handleHideUnderlineChange = (checked: boolean) => {
    setHideUnderline(checked);
    void savePreference("hideUnderline", checked, "hideUnderlineChanged");
  };

  const handleHideReadingChange = (checked: boolean) => {
    setHideReading(checked);
    void savePreference("hideReading", checked, "hideReadingChanged");
  };

  const handleWordByWordChange = (checked: boolean) => {
    setWordByWord(checked);
    void savePreference("wordByWord", checked, "wordByWordChanged");
  };

  // Fires on every drag tick. The write is device-local and synchronous, so
  // there is nothing to debounce.
  const handleReaderTextSizeChange = (size: number) => {
    const clamped = clampReaderTextSize(size);
    setReaderTextSize(clamped);
    applyReaderTextScale(clamped);
    saveReaderTextSize(clamped);
    window.dispatchEvent(new CustomEvent("readerTextSizeChanged", { detail: clamped }));
  };

  return (
    <div className="space-y-5">
      {/* --- Basic --- */}
      <section className="space-y-1">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Basic
        </h3>
        <div className="soft-panel">
          <div className="flex items-center justify-between px-3 py-2.5">
            <span className="text-sm">Hide Text Underline</span>
            <Switch checked={hideUnderline} onCheckedChange={handleHideUnderlineChange} />
          </div>
          {/* Only Japanese and Mandarin have a reading to hide, so the row is
              absent rather than inert everywhere else — a toggle that changes
              nothing reads as a broken toggle. The stored preference is
              untouched by hiding the control, so it comes straight back if the
              user switches to a language that has one. */}
          {languageHasReading(language) && (
            <div className="border-t border-ui-border-soft flex items-center justify-between px-3 py-2.5">
              <span className="text-sm">Hide Word Reading</span>
              <Switch checked={hideReading} onCheckedChange={handleHideReadingChange} />
            </div>
          )}
          <div className="border-t border-ui-border-soft flex items-center justify-between px-3 py-2.5">
            <span className="text-sm">Color Scheme</span>
            {/* The provider owns both halves: it sets the <html> class and
                writes the localStorage copy. Device-local, so no request. */}
            <Select value={colorScheme} onValueChange={(scheme) => setColorScheme(scheme as ColorScheme)}>
              <SelectTrigger className={cn("w-[172px] h-8", softSelectTrigger)}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className={softSelectContent}>
                {COLOR_SCHEME_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="border-t border-ui-border-soft px-3 py-2.5">
            <div className="flex items-center justify-between">
              <span className="text-sm">Reader Text Size</span>
              <span className="text-xs tabular-nums text-muted-foreground">{readerTextSize}%</span>
            </div>
            <input
              type="range"
              min={MIN_READER_TEXT_SIZE}
              max={MAX_READER_TEXT_SIZE}
              step={5}
              value={readerTextSize}
              onChange={(e) => handleReaderTextSizeChange(Number(e.target.value))}
              className="mt-2 w-full accent-primary"
              aria-label="Reader text size"
            />
          </div>
        </div>
      </section>

      {/* --- Dictionaries ---
          Sits with the account-level settings rather than the reader's
          appearance toggles: a downloaded dictionary is per-browser storage
          shared by every page here, not a per-view preference. */}
      <DictionarySettings userId={user?.id} language={language} />

      {/* --- Advanced (collapsible) --- */}
      <section className="space-y-1">
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          className="flex w-full items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground transition-colors"
          aria-expanded={advancedOpen}
        >
          <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", advancedOpen && "rotate-90")} />
          Advanced
        </button>
        {advancedOpen && (
          <div className="space-y-5">
            <div className="soft-panel">
              <div className="flex items-center justify-between px-3 py-2.5">
                <div className="flex flex-col">
                  <span className="text-sm">Word-by-Word Navigator</span>
                  <span className="text-xs text-muted-foreground">
                    Step through each word in a sentence with ← / → and play just that word.
                  </span>
                </div>
                <Switch checked={wordByWord} onCheckedChange={handleWordByWordChange} />
              </div>
              <DesktopOpacityRow state={desktop} />
            </div>
            <DesktopTextRecognition state={desktop} />
          </div>
        )}
      </section>

      {/* --- Footer: Discord, Sign Out, version --- */}
      <div className="space-y-2 pt-3">
        <Button asChild variant="soft" className="w-full">
          <a href={DISCORD_URL} target="_blank" rel="noopener noreferrer">
            <SiDiscord />
            Join Discord
          </a>
        </Button>
        <div className="flex items-center justify-between px-2">
          <span className="flex items-center gap-2 text-xs text-muted-foreground truncate">
            <User className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{user?.email || user?.username}</span>
          </span>
          <button
            type="button"
            onClick={() => logout()}
            className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-red-600 hover:bg-red-500/10 transition-colors"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign Out
          </button>
        </div>
        <p className="px-2 text-xs text-muted-foreground">{clientVersion()}</p>
      </div>
    </div>
  );
}
