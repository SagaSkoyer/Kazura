import { useAuth } from "@/contexts/AuthContext";
import { Link, useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { useState, useEffect } from "react";
import { BookOpen, Languages, Zap, Pickaxe, Play, ArrowRight, MonitorPlay, Captions } from "lucide-react";
import { androidBridgeAvailable } from "@/lib/android-app";
import { isDesktopCompanion, openDesktopPlayer } from "@/lib/desktop-companion";

/* What only the PC client can do: live cards there, greyed out on the web. */
const PC_CLIENT_TOOLS = [
  {
    name: "Watch videos",
    Icon: MonitorPlay,
    description: "Play your own video files with clickable subtitles and instant word lookups.",
    action: "Open video player",
    // A surface of the app's own rather than a route.
    open: openDesktopPlayer,
  },
  {
    name: "Bulk align subtitles",
    Icon: Captions,
    description: "Match a folder of subtitles to a folder of videos and fix their timing.",
    action: "Align subtitles",
    href: "/align-subtitles",
  },
];

export default function Dashboard() {
  const { user } = useAuth();
  const [lastDocument, setLastDocument] = useState<{ user_document_id: number; title: string; current_sentence: number } | null>(null);
  const [, navigate] = useLocation();

  const language = (user as any)?.lastLanguage || "Japanese";
  const desktop = isDesktopCompanion();
  const onWeb = !desktop && !androidBridgeAvailable();
  const firstName = user?.name?.split(" ")[0] || "Reader";

  // Load the user's most recent document for the selected language (same
  // source as the sidebar Resume button)
  useEffect(() => {
    const loadLastDocument = async () => {
      if (user?.id) {
        try {
          const response = await fetch(`/api/user/${user.id}/last-document?language=${encodeURIComponent(language)}`);
          if (response.ok) {
            const data = await response.json();
            setLastDocument(data.lastDocument);
          }
        } catch (error) {
          console.error('Failed to load last document:', error);
        }
      }
    };
    loadLastDocument();
  }, [user?.id, language]);

  // No outline: the card tone separates it from the page. eReader - Contrast is
  // white on white, so there the border is the only edge the box has.
  // Same card as the signed-out page's FeatureCard (login.tsx).
  const cardClass =
    "group h-full flex flex-col cursor-pointer rounded-2xl border border-transparent bg-ui-bg-secondary p-6 transition-colors hover:bg-ui-surface-hover [.color-scheme-contrast_&]:border-border";
  const headClass = "mb-2 flex items-center gap-2.5";
  const iconClass = "h-5 w-5 shrink-0 text-primary";
  const moreBase = "mt-3.5 inline-flex items-center gap-1.5 text-sm font-semibold";
  const moreClass = `${moreBase} text-primary`;

  return (
    <div className="space-y-8">
      {/* Welcome */}
      <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight">{user ? `Welcome back, ${firstName}.` : "Welcome to Kazura."}</h1>

      {/* Continue reading: the book and its Resume, straight on the page */}
      {lastDocument && (
        <section aria-label="Continue reading" className="flex gap-4 sm:gap-5">
          <div aria-hidden="true" className="h-[60px] w-11 shrink-0 sm:h-14 sm:w-10 rounded-l-[5px] rounded-r-lg bg-gradient-to-br from-primary to-[var(--book-edge)] shadow-[inset_5px_0_0_rgba(0,0,0,0.14),0_4px_10px_-4px_rgba(0,0,0,0.3)]" />
          {/* Title's capitals on the book's top edge, button on its bottom edge:
              the negative margin takes up the line box's space above them. From sm up
              the title's line and the button are both 28px tall. */}
          <div className="flex min-w-0 flex-col items-start justify-between">
            <h2 className="-mt-1 max-w-full truncate font-serif text-lg font-semibold leading-tight sm:-mt-1.5 sm:text-feature">{lastDocument.title}</h2>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => navigate(`/r/read/${lastDocument.user_document_id}`)}
              className="bg-ui-button-secondary sm:h-7 sm:px-2.5 sm:text-support sm:[&_svg]:size-3.5 hover:bg-ui-button-secondary-hover"
            >
              <Play className="fill-current" /> Resume
            </Button>
          </div>
        </section>
      )}

      {/* Ways in */}
      <section aria-label="Tools">
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {/* Assisted Reader */}
          <Link href="/r">
            <div className={cardClass}>
              <div className={headClass}>
                <BookOpen className={iconClass} />
                <h2 className="font-serif text-base font-semibold">Assisted Reader</h2>
              </div>
              <p className="flex-1 text-sm text-muted-foreground leading-relaxed">Read your library with built-in translation, word-by-word definitions, and audio.</p>
              <span className={moreClass}>Open library <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" /></span>
            </div>
          </Link>

          {/* Quick Reader */}
          <Link href="/quick-reader">
            <div className={cardClass}>
              <div className={headClass}>
                <Zap className={iconClass} />
                <h2 className="font-serif text-base font-semibold">Quick Translate</h2>
              </div>
              <p className="flex-1 text-sm text-muted-foreground leading-relaxed">Drop in a snippet of text to parse &amp; translate instantly. Good for quick copy/paste you don't intend to keep.</p>
              <span className={moreClass}>Open quick translate <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" /></span>
            </div>
          </Link>

          {/* Create from an article */}
          <Link href="/create">
            <div className={cardClass}>
              <div className={headClass}>
                <Languages className={iconClass} />
                <h2 className="font-serif text-base font-semibold">Create from an article</h2>
              </div>
              <p className="flex-1 text-sm text-muted-foreground leading-relaxed">Paste any article and we'll translate and grade it into reader-ready study material.</p>
              <span className={moreClass}>Translate content <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" /></span>
            </div>
          </Link>

          {/* Pre-Learn */}
          <Link href="/pre-learn">
            <div className={cardClass}>
              <div className={headClass}>
                <Pickaxe className={iconClass} />
                <h2 className="font-serif text-base font-semibold">Pre-Learn</h2>
              </div>
              <p className="flex-1 text-sm text-muted-foreground leading-relaxed">Front-load the vocabulary of a document before you read it for smoother sessions.</p>
              <span className={moreClass}>Start pre-learning <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" /></span>
            </div>
          </Link>

          {/* PC client only. On the web: greyed out, but still a link to the download */}
          {(desktop || onWeb) && PC_CLIENT_TOOLS.map(({ name, Icon, description, action, href, open }) => {
            const card = (
              <div className={cardClass}>
                <div className={desktop ? headClass : `${headClass} text-ui-muted`}>
                  <Icon className={desktop ? iconClass : "h-5 w-5 shrink-0"} />
                  <h2 className="font-serif text-base font-semibold">{name}</h2>
                </div>
                <p className={`flex-1 text-sm leading-relaxed ${desktop ? "text-muted-foreground" : "text-ui-muted"}`}>{description}</p>
                <span className={desktop ? moreClass : `${moreBase} text-ui-muted`}>{desktop ? action : "Download the PC client"} <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" /></span>
              </div>
            );
            return desktop && open ? (
              <button key={name} type="button" className="text-left" onClick={() => open()}>{card}</button>
            ) : (
              <Link key={name} href={desktop && href ? href : "/downloads"}>{card}</Link>
            );
          })}
        </div>
      </section>
    </div>
  );
}
