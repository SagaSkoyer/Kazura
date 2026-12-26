/* A word's shareable page: `kazura.io/word/<code>/<word>`, e.g.
 * `/word/ja/食べる`. See `@/lib/word-url` for why the word itself is the id.
 *
 * Opens WITHOUT sign-in, because the point of the URL is to be sent to someone.
 * What anyone may see comes from `GET /api/public/words/<language>/<word>` —
 * shared, catalog-level facts about the (word, language) pair, and the place
 * cross-user information about a word will accumulate. Everything per-user is
 * layered on for a signed-in viewer only:
 *
 *   - dictionary entries, which live in that viewer's own OPFS bundles, and
 *     only for the language they are studying — a lookup never crosses
 *     languages (see the Dictionaries section of CLAUDE.md), so a Korean page
 *     viewed while studying Japanese says so rather than asking the Japanese
 *     dictionaries about a Korean word;
 *   - the word pop-up's pronunciation control, whose audio routes need a
 *     session (and TTS costs money, so it stays behind one).
 *
 * Signed in, it renders inside the app's own layout; signed out, inside a
 * minimal public shell (`PublicWordShell`) whose Sign in keeps the URL, so the
 * viewer lands back on this word.
 */

import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { Check, Link2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/contexts/AuthContext";
import { LANGUAGES } from "@/lib/languages";
import { parseWordRoute, wordUrl } from "@/lib/word-url";
import { WordEntries, keysFor, lookupFirstHit, type WordMatch } from "@/components/word-entries";
import { getFrequencyTier } from "@/pages/document-reader";
import LoginPage from "@/pages/login";
import bookLogoCream from "@assets/kazura-book-logo-cream.png";

type PublicWord = { language: string; word: string; frequencyCommunity: number | null };

export default function WordPage({ params }: { params: { lang: string; word: string } }) {
  const { user, isAuthenticated } = useAuth();
  const [, setLocation] = useLocation();
  const route = parseWordRoute(params.lang, params.word);

  // One spelling per link: `/word/jp/…` becomes `/word/ja/…`.
  useEffect(() => {
    if (route?.canonical) setLocation(route.canonical, { replace: true });
  }, [route?.canonical, setLocation]);

  const [info, setInfo] = useState<PublicWord | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    if (!route) return;
    let cancelled = false;
    setInfo(null);
    setMissing(false);
    fetch(`/api/public/words/${encodeURIComponent(route.language)}/${encodeURIComponent(route.word)}`)
      .then(async (response) => {
        if (cancelled) return;
        if (response.status === 404) setMissing(true);
        else if (response.ok) setInfo(await response.json());
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [route?.language, route?.word]);

  // The viewer's own dictionaries — signed in, and studying this language.
  const studying = isAuthenticated && !!route && user?.lastLanguage === route.language;
  const [match, setMatch] = useState<WordMatch | null>(null);
  useEffect(() => {
    if (!route || !studying) {
      setMatch(null);
      return;
    }
    let cancelled = false;
    const base = { surface: route.word, lemma: "", matchedKey: null, results: null };
    setMatch(base);
    lookupFirstHit(keysFor(base)).then(({ key, results }) => {
      if (!cancelled) setMatch({ ...base, matchedKey: key, results });
    });
    return () => {
      cancelled = true;
    };
  }, [route?.language, route?.word, studying]);

  if (!route || missing) {
    return (
      <div className="max-w-3xl mx-auto space-y-2 py-8">
        <h2 className="text-2xl font-semibold tracking-tight">Word not found</h2>
        <p className="text-sm text-muted-foreground">
          This link does not name a word in a language Kazura supports.
        </p>
      </div>
    );
  }

  const flag = LANGUAGES.find((l) => l.name === route.language)?.flag;
  const tier = getFrequencyTier(info?.frequencyCommunity);

  return (
    <div className="max-w-3xl mx-auto space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        {flag}
        <span>{route.language}</span>
        {tier && (
          <span
            title={tier.tooltip}
            className="rounded-full border border-border/60 bg-muted/60 px-2 py-0.5 text-2xs font-medium uppercase tracking-wide text-foreground/70"
          >
            {tier.label}
          </span>
        )}
        <CopyLinkButton word={route.word} language={route.language} />
      </div>

      {isAuthenticated ? (
        <>
          <WordEntries
            match={match ?? { surface: route.word, lemma: "", matchedKey: null, results: [] }}
            language={route.language}
            linkToPage={false}
          />
          {!studying && (
            <p className="text-sm text-muted-foreground">
              Your dictionaries are for {user?.lastLanguage || "another language"}. Switch your
              studied language to {route.language} to see {route.language} dictionary entries
              here.
            </p>
          )}
          {studying && match?.results === null && (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Searching your dictionaries…
            </p>
          )}
          {studying && match?.results?.length === 0 && (
            <p className="text-sm text-muted-foreground">
              None of your installed dictionaries has an entry for this word.
            </p>
          )}
        </>
      ) : (
        <section className="rounded-lg border bg-card p-4">
          <p className="font-reader text-2xl">{route.word}</p>
        </section>
      )}
    </div>
  );
}

function CopyLinkButton({ word, language }: { word: string; language: string }) {
  const [copied, setCopied] = useState(false);
  const path = wordUrl(word, language);
  if (!path) return null;
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(`${window.location.origin}${path}`).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
      className="ml-auto inline-flex items-center gap-1 rounded px-2 py-1 text-xs hover:bg-muted"
      title="Copy a link to this page"
    >
      {copied ? <Check className="h-3.5 w-3.5" /> : <Link2 className="h-3.5 w-3.5" />}
      {copied ? "Copied" : "Copy link"}
    </button>
  );
}

/* The page as a signed-out visitor sees it: the sidebar's brand block over the
 * word, and a Sign in that swaps in the login screen at the SAME URL — so once
 * the session lands, the app's own layout takes over and renders this word. */
export function PublicWordShell({ params }: { params: { lang: string; word: string } }) {
  const [signingIn, setSigningIn] = useState(false);
  if (signingIn) return <LoginPage />;

  return (
    <div className="min-h-screen">
      <header className="flex items-center gap-3 bg-sidebar px-4 py-3 text-sidebar-foreground">
        <a href="/" className="flex items-center gap-3">
          <img src={bookLogoCream} alt="Kazura" className="sidebar-brand-mark h-8 w-8 object-contain" />
          <span className="font-serif text-lg font-semibold text-[var(--sidebar-brand)]">Kazura</span>
        </a>
        <Button size="sm" variant="secondary" className="ml-auto" onClick={() => setSigningIn(true)}>
          Sign in
        </Button>
      </header>
      <main className="p-4 sm:p-6 md:p-8 space-y-4">
        <WordPage params={params} />
        <p className="max-w-3xl mx-auto text-sm text-muted-foreground">
          Sign in to see this word in your dictionaries and hear it pronounced.
        </p>
      </main>
    </div>
  );
}
