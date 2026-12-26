import { useAuth } from "@/contexts/AuthContext";
import { Link, useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { useState, useEffect } from "react";
import { BookOpen, Languages, Zap, Pickaxe, Play, ArrowRight } from "lucide-react";

export default function Dashboard() {
  const { user } = useAuth();
  const [lastDocument, setLastDocument] = useState<{ user_document_id: number; title: string; current_sentence: number } | null>(null);
  const [, navigate] = useLocation();

  const language = (user as any)?.lastLanguage || "Japanese";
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
  const boxBorder = "border border-transparent [.color-scheme-contrast_&]:border-border";

  const cardClass =
    `group h-full flex flex-col cursor-pointer rounded-xl ${boxBorder} bg-card p-5 shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-md`;
  const headClass = "mb-2 flex items-center gap-2.5";
  const iconClass = "h-5 w-5 shrink-0 text-primary";
  const moreClass = "mt-3.5 inline-flex items-center gap-1.5 text-sm font-semibold text-primary";

  return (
    <div className="space-y-8">
      {/* Welcome */}
      <div>
        <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight">Welcome back, {firstName}.</h1>
        <p className="text-muted-foreground mt-1">Learn any language, one sentence at a time.</p>
      </div>

      {/* Continue reading */}
      {lastDocument && (
        <section>
          <h2 className="text-lg font-semibold mb-4">Pick up where you left off</h2>
          <div className={`flex items-center gap-4 sm:gap-5 rounded-xl ${boxBorder} bg-card p-4 sm:p-5 shadow-sm`}>
            <div className="h-[60px] w-11 shrink-0 rounded-l-[5px] rounded-r-lg bg-gradient-to-br from-primary to-[var(--book-edge)] shadow-[inset_5px_0_0_rgba(0,0,0,0.14),0_4px_10px_-4px_rgba(0,0,0,0.3)]" />
            <div className="flex-1 min-w-0">
              <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Continue reading</div>
              <h3 className="font-serif text-lg font-semibold truncate mt-0.5">{lastDocument.title}</h3>
            </div>
            <Button onClick={() => navigate(`/r/read/${lastDocument.user_document_id}`)} className="shrink-0">
              <Play className="h-4 w-4 mr-1.5" /> Resume
            </Button>
          </div>
        </section>
      )}

      {/* Start something */}
      <section>
        <h2 className="text-lg font-semibold mb-4">Start something</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {/* Assisted Reader */}
          <Link href="/r">
            <div className={cardClass}>
              <div className={headClass}>
                <BookOpen className={iconClass} />
                <h3 className="font-serif text-base font-semibold">Assisted Reader</h3>
              </div>
              <p className="flex-1 text-sm text-muted-foreground leading-relaxed">Read your library with built-in translation, word-by-word definitions, and audio.</p>
              <span className={moreClass}>Open library <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" /></span>
            </div>
          </Link>

          {/* Create from an article */}
          <Link href="/create">
            <div className={cardClass}>
              <div className={headClass}>
                <Languages className={iconClass} />
                <h3 className="font-serif text-base font-semibold">Create from an article</h3>
              </div>
              <p className="flex-1 text-sm text-muted-foreground leading-relaxed">Paste any article and we'll translate and grade it into reader-ready study material.</p>
              <span className={moreClass}>Translate content <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" /></span>
            </div>
          </Link>

          {/* Quick Reader */}
          <Link href="/quick-reader">
            <div className={cardClass}>
              <div className={headClass}>
                <Zap className={iconClass} />
                <h3 className="font-serif text-base font-semibold">Quick Reader</h3>
              </div>
              <p className="flex-1 text-sm text-muted-foreground leading-relaxed">Drop in a snippet of text and start reading instantly — no upload required.</p>
              <span className={moreClass}>Open quick reader <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" /></span>
            </div>
          </Link>

          {/* Pre-Learn */}
          <Link href="/pre-learn">
            <div className={cardClass}>
              <div className={headClass}>
                <Pickaxe className={iconClass} />
                <h3 className="font-serif text-base font-semibold">Pre-Learn</h3>
              </div>
              <p className="flex-1 text-sm text-muted-foreground leading-relaxed">Front-load the vocabulary of a document before you read it for smoother sessions.</p>
              <span className={moreClass}>Start pre-learning <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" /></span>
            </div>
          </Link>
        </div>
      </section>
    </div>
  );
}
