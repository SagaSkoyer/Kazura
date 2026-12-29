import { Settings, BookOpen, BookA, BarChart3, Bookmark, Zap, GraduationCap, Play, Languages, Pickaxe, Menu, MonitorPlay, Captions, BookImage, ScanLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Link, useLocation } from "wouter";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

import { useAuth } from "@/contexts/AuthContext";
import { useState, useEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import { ToastAction } from "@/components/ui/toast";
import { useToast } from "@/hooks/use-toast";
import { analyzerLanguage, warmAnalyzer } from "@/lib/local-tokenize";
import {
  dictionaryNudgeSuppressed,
  dictionaryPresence,
  dismissDictionaryNudge,
  getDictionarySource,
  installRecommendedDictionaries,
  markDictionaryNudgeShown,
  syncDictionaryOrder,
} from "@/lib/dictionary-store";
import { SELECTABLE_LANGUAGE_NAMES } from "@/lib/languages";
import {
  isDesktopCompanion,
  openDesktopPlayer,
  warmDesktopAligner,
} from "@/lib/desktop-companion";
import { androidBridgeAvailable, openAndroidPlayer } from "@/lib/android-app";
import { comicOcrAvailable } from "@/lib/comic-ocr";
import { ocrReaderAvailable } from "@/lib/ocr-reader";
import { DesktopCaptureButtons } from "@/components/desktop-app";

/* How long the dictionary check waits (see the effect in Header). Long
 * enough for the first render's own work — preferences, last document, the
 * dictionary order sync — to be off the wire. */
const DICTIONARY_NUDGE_DELAY_MS = 2500;

// Shared sidebar row styling
const navRow =
  "flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors";
const navItem = (active?: boolean) =>
  cn(
    navRow,
    active
      ? "bg-[var(--sidebar-accent)] text-[var(--sidebar-accent-foreground)]"
      : "text-sidebar-foreground hover:bg-[var(--sidebar-hover)] hover:text-[var(--sidebar-hover-foreground)]"
  );

// Flag for the currently selected language (used in the sidebar footer trigger)
function LanguageFlag({ language, className = "w-5 h-3 flag-svg" }: { language: string; className?: string }) {
  switch (language) {
    case "Japanese":
      return (
        <svg className={className} viewBox="0 0 3 2"><rect width="3" height="2" fill="white"/><circle cx="1.5" cy="1" r="0.6" fill="#bc002d"/></svg>
      );
    case "Spanish":
      return (
        <svg className={className} viewBox="0 0 3 2"><rect width="3" height="0.67" fill="#aa151b"/><rect y="0.67" width="3" height="0.67" fill="#f1bf00"/><rect y="1.33" width="3" height="0.67" fill="#aa151b"/></svg>
      );
    case "French":
      return (
        <svg className={className} viewBox="0 0 3 2"><rect width="1" height="2" fill="#0055a4"/><rect x="1" width="1" height="2" fill="white"/><rect x="2" width="1" height="2" fill="#ef4135"/></svg>
      );
    case "German":
      return (
        <svg className={className} viewBox="0 0 3 2"><rect width="3" height="0.67" fill="#000000"/><rect y="0.67" width="3" height="0.67" fill="#dd0000"/><rect y="1.33" width="3" height="0.67" fill="#ffce00"/></svg>
      );
    case "Mandarin":
      return (
        <svg className={className} viewBox="0 0 30 20"><rect width="30" height="20" fill="#de2910"/><polygon points="5,1.6 6.2,5.2 2.3,3.2 7.7,3.2 3.8,5.2" fill="#ffde00"/><polygon points="10,0.6 10.6,2.2 9,1.2 11,1.2 9.4,2.2" fill="#ffde00"/><polygon points="12,2.6 12.6,4.2 11,3.2 13,3.2 11.4,4.2" fill="#ffde00"/><polygon points="12,5.6 12.6,7.2 11,6.2 13,6.2 11.4,7.2" fill="#ffde00"/><polygon points="10,7.6 10.6,9.2 9,8.2 11,8.2 9.4,9.2" fill="#ffde00"/></svg>
      );
    case "Russian":
      return (
        <svg className={className} viewBox="0 0 3 2"><rect width="3" height="0.67" fill="#FFFFFF"/><rect y="0.67" width="3" height="0.67" fill="#0039A6"/><rect y="1.33" width="3" height="0.67" fill="#D52B1E"/></svg>
      );
    case "Korean":
      return (
        <svg className={className} viewBox="0 0 3 2"><rect width="3" height="2" fill="#fff"/><circle cx="1.5" cy="1" r="0.5" fill="#0047a0"/><path d="M1.084,1.2774A0.5,0.5 0 0,1 1.916,0.7226A0.25,0.25 0 0,1 1.5,1A0.25,0.25 0 0,0 1.084,1.2774Z" fill="#cd2e3a"/><g fill="#000"><g transform="translate(0.768,0.512) rotate(-56.31)"><rect x="-0.4" y="-0.24" width="0.8" height="0.12"/><rect x="-0.4" y="-0.06" width="0.8" height="0.12"/><rect x="-0.4" y="0.12" width="0.8" height="0.12"/></g><g transform="translate(2.232,0.512) rotate(56.31)"><rect x="-0.4" y="-0.24" width="0.33" height="0.12"/><rect x="0.07" y="-0.24" width="0.33" height="0.12"/><rect x="-0.4" y="-0.06" width="0.8" height="0.12"/><rect x="-0.4" y="0.12" width="0.33" height="0.12"/><rect x="0.07" y="0.12" width="0.33" height="0.12"/></g><g transform="translate(0.768,1.488) rotate(56.31)"><rect x="-0.4" y="-0.24" width="0.8" height="0.12"/><rect x="-0.4" y="-0.06" width="0.33" height="0.12"/><rect x="0.07" y="-0.06" width="0.33" height="0.12"/><rect x="-0.4" y="0.12" width="0.8" height="0.12"/></g><g transform="translate(2.232,1.488) rotate(-56.31)"><rect x="-0.4" y="-0.24" width="0.33" height="0.12"/><rect x="0.07" y="-0.24" width="0.33" height="0.12"/><rect x="-0.4" y="-0.06" width="0.33" height="0.12"/><rect x="0.07" y="-0.06" width="0.33" height="0.12"/><rect x="-0.4" y="0.12" width="0.33" height="0.12"/><rect x="0.07" y="0.12" width="0.33" height="0.12"/></g></g></svg>
      );
    case "Italian":
      return (
        <svg className={className} viewBox="0 0 3 2"><rect width="1" height="2" fill="#009246"/><rect x="1" width="1" height="2" fill="white"/><rect x="2" width="1" height="2" fill="#ce2b37"/></svg>
      );
    case "Portuguese":
      return (
        <svg className={className} viewBox="0 0 3 2"><rect width="3" height="2" fill="#f00"/><rect width="1.2" height="2" fill="#060"/><circle cx="1.2" cy="1" r="0.4" fill="none" stroke="#ffe900" stroke-width="0.1"/><ellipse cx="1.2" cy="1" rx="0.4" ry="0.14" fill="none" stroke="#ffe900" stroke-width="0.07"/><path d="M1.05,0.82h0.3v0.22a0.15,0.15 0 0,1 -0.3,0z" fill="#fff" stroke="#d00" stroke-width="0.07"/><circle cx="1.2" cy="0.99" r="0.05" fill="#039"/></svg>
      );
    case "Hindi":
      return (
        <svg className={className} viewBox="0 0 3 2"><rect width="3" height="0.67" fill="#FF9933"/><rect y="0.67" width="3" height="0.67" fill="white"/><rect y="1.33" width="3" height="0.67" fill="#138808"/><circle cx="1.5" cy="1" r="0.2" fill="#000080" fillOpacity="0.8"/></svg>
      );
    default:
      return null;
  }
}

export default function Header() {
  const { user, updateUser } = useAuth();
  const { toast } = useToast();
  // Inside the Desktop Companion the sidebar grows its entries: Watch Video,
  // Bulk Align Subtitles (under Tools) and the capture buttons. Fixed for
  // the life of the page: it is the user agent.
  const desktop = isDesktopCompanion();
  /* The Android app hosts the same player — extension/player.html, served from
     the APK — and draws no tab bar of its own, so this row is the only way to
     it there. Fixed for the life of the page, like `desktop`. */
  const android = androidBridgeAvailable();
  /* Comics reads pages with Google Lens, which only the two apps can reach
     (`@/lib/comic-ocr`). Fixed for the life of the page, like `desktop`. */
  const comics = comicOcrAvailable();
  /* The OCR Reader needs a browse pane of the host's as well as an OCR engine,
     so it is the two apps again — the same answer today, asked separately
     because they are two capabilities. */
  const ocrReader = ocrReaderAvailable();
  // Mobile-only: Pre-Learn / Saved / Vocabulary are folded behind the rail's
  // hamburger instead of sitting in the icon list. See the render below.
  const [showMobileMore, setShowMobileMore] = useState(false);
  const [selectedLanguage, setSelectedLanguage] = useState(user?.lastLanguage || "Japanese");

  /* Pull down which dictionary the word pop-up should lead with.
   *
   * Here rather than in the reader because the header is the one component on
   * every page that knows both the user and the language they are studying, and
   * because the answer has to already be in hand by the time a word is clicked —
   * a lookup that had to fetch its own ordering would put a round-trip back on
   * the click path that OPFS exists to remove. Once per (user, language) per
   * session; the mirror it writes is what covers the first click of the next
   * one. */
  useEffect(() => {
    void syncDictionaryOrder(user?.id, selectedLanguage);
  }, [user?.id, selectedLanguage]);

  /* Download the Japanese or Korean word analyzer, before anything needs it.
   *
   * The Quick Reader's cheap route cuts a passage in the browser, and for these
   * two languages there is nothing else that can: ICU gives 食/べ/ま/した and
   * leaves 한국어를 glued, and no lemma table reaches an agglutinative language
   * (`docs/lemma-index-format.md`). So the first paste of a session would
   * otherwise sit behind 17 MB or 41.6 MB of dictionary.
   *
   * Here, and on every page, deliberately. It mirrors `warmLanguageAssets` in
   * the extension's background.js, including the split: this stores the bytes
   * and does not build an engine, because a wasm heap built for a Quick Reader
   * nobody opened would cost memory for nothing.
   *
   * Without the analyzer this language cannot be cut into words at all, so the
   * Quick Reader has nothing to show. It is once per language for the lifetime
   * of the browser profile (the Cache API, keyed by URL), not once per visit.
   * Recorded as a decision in CLAUDE.md.
   *
   * Nine of the eleven study languages return immediately, and every failure is
   * swallowed: it costs the first paste a download and must never surface as an
   * error on a page the reader asked nothing of.
   */
  useEffect(() => {
    if (!user?.id || !analyzerLanguage(selectedLanguage)) return;
    void warmAnalyzer(selectedLanguage);
  }, [user?.id, selectedLanguage]);

  // Give Bulk Align Subtitles' one-time install a head start on its first press.
  useEffect(() => {
    if (user?.id && desktop) warmDesktopAligner();
  }, [user?.id, desktop]);

  /* Install whatever recommended dictionaries this browser is missing.
   *
   * Without one, word pop-ups have no Dictionary block and nothing on the page
   * says why. Here because the header is the one component every page has.
   *
   * When the extension holds the dictionaries it does this itself, and no copy
   * is needed here. `dictionaryPresence()` answering null is "could not tell",
   * and is left alone rather than read as empty.
   *
   * Keyed on the account's own language, never `selectedLanguage`, whose
   * "Japanese" default would download Japanese for a new user who is still
   * choosing a language.
   *
   * The pop-up is only for a browser with no dictionary at all where that did
   * not work: the download failed, or the language has none to offer.
   */
  const accountLanguage = user?.lastLanguage;
  useEffect(() => {
    const userId = user?.id;
    if (!userId || !accountLanguage) return;
    let cancelled = false;

    const installPressed = async () => {
      toast({ title: "Installing dictionaries in the background" });
      const outcome = await installRecommendedDictionaries(userId, accountLanguage, {
        pressed: true,
      });
      if (outcome === "failed") {
        toast({
          title: "Could not install the dictionaries",
          description: "Check your connection, or add one from Settings.",
        });
      }
    };

    const timer = setTimeout(async () => {
      const presence = await dictionaryPresence();
      if (presence === null || (await getDictionarySource()) === "extension" || cancelled) return;
      const outcome = await installRecommendedDictionaries(userId, accountLanguage);
      if (presence || cancelled || outcome === "installed" || outcome === "busy") return;
      if (dictionaryNudgeSuppressed(userId)) return;
      markDictionaryNudgeShown(userId);
      toast({
        title: "No dictionaries installed: word pop-ups won't show definitions",
        dim: true,
        // Longer than the 5s default: this one asks for a decision. Radix pauses
        // the timer on hover and focus.
        duration: 15000,
        action: (
          <>
            {outcome !== "none" && (
              <ToastAction
                altText="Install recommended dictionaries"
                onClick={() => void installPressed()}
              >
                Install recommended
              </ToastAction>
            )}
            <ToastAction
              altText="Upload your own dictionary in Settings"
              onClick={() => {
                dismissDictionaryNudge(userId);
                navigate("/settings");
              }}
            >
              Upload your own
            </ToastAction>
          </>
        ),
      });
    }, DICTIONARY_NUDGE_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [user?.id, accountLanguage, toast]);
  const [savedLanguages, setSavedLanguages] = useState<string[]>([]);
  // undefined until the lookup answers, null once it says there is none.
  const [lastDocument, setLastDocument] = useState<{ user_document_id: number; title: string; current_sentence: number } | null | undefined>(undefined);
  const [location, navigate] = useLocation();

  // The sidebar's Resume row: the last document read in this language.
  useEffect(() => {
    const loadLastDocument = async () => {
      if (user?.id) {
        try {
          const response = await fetch(`/api/user/${user.id}/last-document?language=${encodeURIComponent(selectedLanguage)}`);
          const data = response.ok ? await response.json() : null;
          setLastDocument((prev) => (data ? data.lastDocument ?? null : prev ?? null));
        } catch (error) {
          console.error('Failed to load last document:', error);
          setLastDocument((prev) => prev ?? null);
        }
      }
    };

    loadLastDocument();
  }, [user, selectedLanguage]);

  // Initialize selected language from user data
  useEffect(() => {
    if (user?.lastLanguage) {
      setSelectedLanguage(user.lastLanguage);
    }
  }, [user]);

  // Collapse the mobile hamburger group once one of its links has navigated —
  // otherwise it stays expanded over the destination it just opened.
  useEffect(() => {
    setShowMobileMore(false);
  }, [location]);

  // Languages the user has saved settings for (started before) — shown at the
  // top of the language dropdown, above a divider.
  useEffect(() => {
    const loadSavedLanguages = async () => {
      if (!user?.id) return;
      try {
        const response = await fetch(`/api/user/${user.id}/preference-languages`);
        if (response.ok) {
          const data = await response.json();
          setSavedLanguages(data.languages || []);
        }
      } catch (error) {
        console.error('Failed to load saved languages:', error);
      }
    };
    loadSavedLanguages();
  }, [user?.id]);

  const handleLanguageChange = async (language: string) => {
    setSelectedLanguage(language);

    // Update AuthContext so all components see the new language immediately
    updateUser({ lastLanguage: language } as any);

    // Dispatch event so other components can react to the language change
    window.dispatchEvent(new CustomEvent('languageChanged', { detail: language }));

    // Persist to database if user is logged in
    if (user?.id) {
      try {
        await fetch(`/api/user/${user.id}/language`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ language }),
        });
      } catch (error) {
        console.error('Failed to update language preference:', error);
      }
    }
  };

  // Split the list: languages the user has saved settings for go on top,
  // separated from the rest by a divider (both keep SELECTABLE_LANGUAGE_NAMES
  // order). The list is imported rather than spelled out here because this
  // menu and the onboarding modal used to carry two copies of it, and one of
  // them was always a language behind. `WITHHELD_STUDY_LANGUAGES` in
  // `lib/languages` is what keeps the unfinished ones out of both.
  const startedLanguages = SELECTABLE_LANGUAGE_NAMES.filter((lang) => savedLanguages.includes(lang));
  const otherLanguages = SELECTABLE_LANGUAGE_NAMES.filter((lang) => !savedLanguages.includes(lang));

  // The hamburger stands in for the routes hidden behind it, so it carries the
  // active highlight whenever one of them is the current page.
  const mobileMoreActive =
    location.startsWith("/saved-sentences") || location.startsWith("/my-vocabulary") ||
    location.startsWith("/pre-learn");

  const renderLanguageItem = (lang: string) => (
    <DropdownMenuItem
      key={lang}
      className="flex items-center space-x-2 cursor-pointer"
      onClick={() => handleLanguageChange(lang)}
    >
      <LanguageFlag language={lang} />
      <span>{lang}</span>
    </DropdownMenuItem>
  );

  return (
    <>
    {/* `pt-9` in the companion: its window is dragged by an invisible 34px strip
        across the top, which takes every press on it, so the first row starts
        below (docs/desktop-companion.md). */}
    <aside
      className={cn(
        "site-sidebar sticky top-0 z-30 flex h-screen w-16 md:w-60 shrink-0 flex-col gap-0.5 overflow-y-auto sidebar-scroll bg-sidebar px-2 md:px-3 py-4 text-sidebar-foreground",
        desktop && "pt-9",
      )}
    >
      {/* Resume, the rail's first row. Its slot is held (one nav row tall) while
          the last-document lookup is in flight, so the nav below does not shift
          when a document arrives, and closes once the answer is "none": there
          is nothing above it, so an empty slot would be a gap at the top. */}
      {lastDocument !== null && (
        <div className="h-10 shrink-0">
          {lastDocument && (
            <button
              onClick={() => navigate(`/r/read/${lastDocument.user_document_id}`)}
              className={cn(navRow, "h-10 bg-[var(--sidebar-resume)] text-[var(--sidebar-brand)] shadow-[inset_0_0_0_1px_var(--sidebar-resume-ring)] hover:bg-[var(--sidebar-resume-hover)]")}
              title={`Resume - ${lastDocument.title}`}
            >
              <Play className="h-[18px] w-[18px] shrink-0" />
              {/* block, not inline: an inline box will not ellipsis its overflow */}
              <span className="hidden min-w-0 flex-1 truncate text-left md:block">Resume - {lastDocument.title}</span>
            </button>
          )}
        </div>
      )}

      {/* Watch — the two apps only, and the whole section with it: Watch Video
          opens a surface of the app's own rather than a route, and on the
          website the player belongs to the browser extension. */}
      {(desktop || android) && (
        <>
          <div className="hidden md:block px-3 pb-1 pt-4 text-2xs font-semibold uppercase tracking-wider text-sidebar-foreground/40">Watch</div>
          <button
            className={navItem()}
            title="Watch Video"
            onClick={() => (desktop ? openDesktopPlayer() : openAndroidPlayer())}
          >
            <MonitorPlay className="h-[18px] w-[18px] shrink-0" />
            <span className="hidden md:inline">Watch Video</span>
          </button>
        </>
      )}

      <div className="hidden md:block px-3 pb-1 pt-4 text-2xs font-semibold uppercase tracking-wider text-sidebar-foreground/40">Read</div>

      <Link href="/r">
        <button className={navItem(location === "/r")} title="Library">
          <BookOpen className="h-[18px] w-[18px] shrink-0" />
          <span className="hidden md:inline">Library</span>
        </button>
      </Link>
      <Link href="/quick-reader">
        <button className={navItem(location.startsWith("/quick-reader"))} title="Quick Reader">
          <Zap className="h-[18px] w-[18px] shrink-0" />
          <span className="hidden md:inline">Quick Reader</span>
        </button>
      </Link>
      {/* Comics — the desktop companion and the Android app only, beside the
          other ways in to reading. */}
      {comics && (
        <Link href="/comics">
          <button className={navItem(location.startsWith("/comics"))} title="Comics">
            <BookImage className="h-[18px] w-[18px] shrink-0" />
            <span className="hidden md:inline">Comics</span>
          </button>
        </Link>
      )}
      {/* The OCR Reader — a site in a pane of the app's own, with a box drawn
          round whatever text is pixels. Below Comics because it is the other
          way in to reading something that is not a file, and the two apps only
          for the same reason. */}
      {ocrReader && (
        <Link href="/ocr-reader">
          <button className={navItem(location.startsWith("/ocr-reader"))} title="OCR Reader">
            <ScanLine className="h-[18px] w-[18px] shrink-0" />
            <span className="hidden md:inline">OCR Reader</span>
          </button>
        </Link>
      )}
      <Link href="/create">
        <button className={navItem(location.startsWith("/create"))} title="Create Material">
          <Languages className="h-[18px] w-[18px] shrink-0" />
          <span className="hidden md:inline">Create Material</span>
        </button>
      </Link>

      <div className="hidden md:block px-3 pb-1 pt-4 text-2xs font-semibold uppercase tracking-wider text-sidebar-foreground/40">Tools</div>

      {/* Pre-Learn, Saved and Vocabulary are desktop-only here — on the mobile
          rail they live in the hamburger group above the footer divider. */}
      <Link href="/pre-learn">
        <button className={cn(navItem(location.startsWith("/pre-learn")), "hidden md:flex")} title="Pre-Learn">
          <Pickaxe className="h-[18px] w-[18px] shrink-0" />
          <span className="hidden md:inline">Pre-Learn</span>
        </button>
      </Link>
      {/* The dictionary search (/word-lookup), and the home of every word's
          own page (/dict/<code>/<word>) — a headword there opens one, so the
          row stays lit on both. On the mobile rail too: it is the one way to a
          word page that is not a word pop-up. */}
      <Link href="/word-lookup">
        <button
          className={navItem(location.startsWith("/word-lookup") || location.startsWith("/dict/"))}
          title="Dictionary"
        >
          <BookA className="h-[18px] w-[18px] shrink-0" />
          <span className="hidden md:inline">Dictionary</span>
        </button>
      </Link>

      {/* Bulk Align Subtitles — the desktop companion alone, since it is folder paths
          and a long local process. A tool rather than a Watch row: it prepares
          files, and nothing is watched there. A route like the others, whose
          pane the app fills (`@/pages/align-subtitles`). */}
      {desktop && (
        <Link href="/align-subtitles">
          <button className={navItem(location.startsWith("/align-subtitles"))} title="Bulk Align Subtitles">
            <Captions className="h-[18px] w-[18px] shrink-0" />
            <span className="hidden md:inline">Bulk Align Subtitles</span>
          </button>
        </Link>
      )}

      <div className="hidden md:block px-3 pb-1 pt-4 text-2xs font-semibold uppercase tracking-wider text-sidebar-foreground/40">Progress</div>

      <Link href="/stats">
        <button className={navItem(location.startsWith("/stats"))} title="Statistics">
          <BarChart3 className="h-[18px] w-[18px] shrink-0" />
          <span className="hidden md:inline">Stats</span>
        </button>
      </Link>
      {/* Saved sentences nav entry disabled for now — not in use.
      <div className="hidden md:block">
        <Link href="/saved-sentences">
          <button className={navItem(location.startsWith("/saved-sentences"))} title="Saved sentences">
            <Bookmark className="h-[18px] w-[18px] shrink-0" />
            <span className="hidden md:inline">Saved</span>
          </button>
        </Link>
      </div>
      */}
      <div className="hidden md:block">
        <Link href="/my-vocabulary">
          <button className={navItem(location.startsWith("/my-vocabulary"))} title="Vocabulary">
            <GraduationCap className="h-[18px] w-[18px] shrink-0" />
            <span className="hidden md:inline">Vocabulary</span>
          </button>
        </Link>
      </div>

      {/* Bottom block. The hamburger group and the footer share one `mt-auto`
          container: two separate auto margins would split the free space
          between them instead of pinning both to the bottom of the rail. */}
      <div className="mt-auto flex flex-col gap-0.5">
        {/* Mobile-only overflow menu, directly above the footer divider. The
            three destinations it holds are cramped on a phone, so the rail
            stays short and they open on demand. Expanding grows the block
            upwards into the free space, so the divider below does not move. */}
        <div className="md:hidden">
          <button
            type="button"
            onClick={() => setShowMobileMore((open) => !open)}
            className={navItem(showMobileMore || mobileMoreActive)}
            title="More"
            aria-label="More"
            aria-expanded={showMobileMore}
            aria-controls="sidebar-more"
          >
            <Menu className="h-[18px] w-[18px] shrink-0" />
          </button>
          {showMobileMore && (
            <div
              id="sidebar-more"
              className="mt-0.5 flex flex-col gap-0.5 duration-150 animate-in fade-in slide-in-from-bottom-2"
            >
              <Link href="/pre-learn">
                <button
                  onClick={() => setShowMobileMore(false)}
                  className={navItem(location.startsWith("/pre-learn"))}
                  title="Pre-Learn"
                  aria-label="Pre-Learn"
                >
                  <Pickaxe className="h-[18px] w-[18px] shrink-0" />
                </button>
              </Link>
              {/* Saved sentences nav entry disabled for now — not in use.
              <Link href="/saved-sentences">
                <button
                  className={navItem(location.startsWith("/saved-sentences"))}
                  title="Saved sentences"
                  aria-label="Saved sentences"
                >
                  <Bookmark className="h-[18px] w-[18px] shrink-0" />
                </button>
              </Link>
              */}
              <Link href="/my-vocabulary">
                <button
                  className={navItem(location.startsWith("/my-vocabulary"))}
                  title="Vocabulary"
                  aria-label="Vocabulary"
                >
                  <GraduationCap className="h-[18px] w-[18px] shrink-0" />
                </button>
              </Link>
            </div>
          )}
        </div>

        {/* Footer: the companion's capture buttons, then language selector +
            Settings at the bottom (Info + account merged in)

            `flex flex-col gap-0.5`, matching the rail above it, rather than the
            plain block this used to be. The block gave the last two rows the only
            flush pair of hover pills in the sidebar, and left the Settings
            `<Link>` as an inline box wrapping a flex button instead of the
            blockified flex item every other row's link is. */}
        <div className="flex flex-col gap-0.5 border-t border-sidebar-border pt-3">
          {/* Inside the Desktop Companion: Parse Text and Word Lookup, first in
              this group. Drawn here, run by the app — each press is a message
              to it. */}
          {desktop && <DesktopCaptureButtons itemClassName={navItem()} />}

          {/* Language selector */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button className={navItem()} title={`Language: ${selectedLanguage}`}>
                {/* `my-0.5` makes this 14px flag occupy the same 18px of row
                    height as every other row's icon. On the collapsed 64px rail
                    there is no label to set the line box, so without it this
                    row measured 34px against its neighbours' 38px — a shorter
                    hover pill and a smaller target on the one surface that
                    always shows the rail, the desktop companion. At `md` the
                    label's line box is taller than both and nothing moves. */}
                <LanguageFlag language={selectedLanguage} className="my-0.5 h-3.5 w-[21px] shrink-0 rounded-[2px] flag-svg" />
                <span className="hidden md:inline">{selectedLanguage}</span>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" side="right" className="w-52">
              {startedLanguages.length > 0 && (
                <>
                  {startedLanguages.map(renderLanguageItem)}
                  {otherLanguages.length > 0 && <DropdownMenuSeparator />}
                </>
              )}
              {otherLanguages.map(renderLanguageItem)}
            </DropdownMenuContent>
          </DropdownMenu>

          <Link href="/settings">
            <button className={navItem(location.startsWith("/settings"))} title="Settings">
              <Settings className="h-[18px] w-[18px] shrink-0" />
              <span className="hidden md:inline">Settings</span>
            </button>
          </Link>
        </div>
      </div>
    </aside>
    </>
  );
}
