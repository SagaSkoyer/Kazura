/* A word's shareable page: `kazura.io/word/<code>/<word>`, e.g.
 * `/word/ja/食べる`. See `@/lib/word-url` for why the word itself is the id.
 *
 * Opens WITHOUT sign-in, because the point of the URL is to be sent to someone,
 * and shows a signed-out visitor the same card. What anyone may see comes from
 * `GET /api/public/words/<language>/<word>`: shared, catalog-level facts about
 * the (word, language) pair, including its entries in the language's
 * recommended dictionaries.
 *
 * A signed-in viewer studying this language gets their own installed
 * dictionaries instead, in their own order; the public entries fill in when
 * those have nothing. The viewer's dictionaries are never asked about another
 * language's word (see the Dictionaries section of CLAUDE.md).
 *
 * Signed in, it renders inside the app's own layout; signed out, inside a
 * minimal public shell (`PublicWordShell`) whose Sign in keeps the URL, so the
 * viewer lands back on this word.
 */

import { useEffect, useState, type FormEvent } from "react";
import { useLocation } from "wouter";
import { Check, Link2, Loader2, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/contexts/AuthContext";
import { LANGUAGES } from "@/lib/languages";
import { parseWordRoute, wordUrl } from "@/lib/word-url";
import { WordEntries, keysFor, lookupFirstHit, type WordMatch } from "@/components/word-entries";
import type { DictionaryResult } from "@/lib/dictionary-store";
import { getFrequencyTier } from "@/pages/document-reader";
import LoginPage from "@/pages/login";
import bookLogoCream from "@assets/kazura-book-logo-cream.png";

type PublicWord = {
  language: string;
  word: string;
  frequencyCommunity: number | null;
  matchedKey?: string;
  dictionaries?: DictionaryResult[];
  /** The server is still fetching a dictionary; asking again may find more. */
  dictionariesPending?: boolean;
};

const PENDING_RETRY_MS = 2000;
const PENDING_RETRIES = 30;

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
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!route) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setInfo(null);
    setMissing(false);
    setSettled(false);
    const url = `/api/public/words/${encodeURIComponent(route.language)}/${encodeURIComponent(route.word)}`;
    const load = async (retries: number) => {
      let pending = false;
      try {
        const response = await fetch(url);
        const data: PublicWord | null = response.ok ? await response.json() : null;
        if (cancelled) return;
        if (response.status === 404) setMissing(true);
        if (data) setInfo(data);
        pending = !!data?.dictionariesPending;
      } catch {
        /* offline: settled with whatever is already here */
      }
      if (cancelled) return;
      if (pending && retries > 0) timer = setTimeout(() => load(retries - 1), PENDING_RETRY_MS);
      else setSettled(true);
    };
    void load(PENDING_RETRIES);
    return () => {
      cancelled = true;
      clearTimeout(timer);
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

  // The viewer's own entries when they have any, the public ones otherwise —
  // but not before the viewer's lookup is in, or the card would swap under them.
  const ownPending = studying && !match?.results;
  const searching = ownPending || !settled;
  const shown: WordMatch =
    ownPending || match?.results?.length
      ? match ?? { surface: route.word, lemma: "", matchedKey: null, results: null }
      : {
          surface: route.word,
          lemma: "",
          matchedKey: info?.dictionaries?.length ? info.matchedKey ?? null : null,
          results: info?.dictionaries ?? null,
        };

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

      <WordEntries match={shown} language={route.language} linkToPage={false} />
      {!shown.results?.length &&
        (searching ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Searching dictionaries…
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">No dictionary has an entry for this word.</p>
        ))}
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

/* Opens another word's page in the language of the one on screen. The text is
 * taken as the word itself: the server looks it up, nothing is parsed here. */
function PublicWordSearch({ language }: { language: string }) {
  const [, setLocation] = useLocation();
  const [text, setText] = useState("");

  const search = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const path = wordUrl(text, language);
    if (!path) return;
    setLocation(path);
    setText("");
    // Puts a phone's keyboard away, so the entry is not behind it.
    (document.activeElement as HTMLElement | null)?.blur();
    window.scrollTo(0, 0);
  };

  return (
    <form role="search" onSubmit={search} className="relative w-full">
      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ui-muted" />
      <Input
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={`Look up a word in ${language}…`}
        aria-label={`Look up a word in ${language}`}
        enterKeyHint="search"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={100}
        className="pl-9 text-foreground"
      />
    </form>
  );
}

/* The page as a signed-out visitor sees it: the sidebar's brand block over the
 * word, a search for other words in the same language, and a Sign in that swaps in the login screen at the SAME URL — so once
 * the session lands, the app's own layout takes over and renders this word. */
export function PublicWordShell({ params }: { params: { lang: string; word: string } }) {
  const [signingIn, setSigningIn] = useState(false);
  if (signingIn) return <LoginPage />;
  const language = parseWordRoute(params.lang, params.word)?.language;

  return (
    <div className="min-h-screen">
      {/* Equal side columns keep the search centred on the window; on a phone
          it takes a row of its own under the brand and Sign in. */}
      <header className="grid grid-cols-2 items-center gap-3 bg-sidebar px-4 py-3 text-sidebar-foreground md:grid-cols-[1fr_minmax(0,28rem)_1fr]">
        <a href="/" className="flex items-center gap-3 justify-self-start">
          <img src={bookLogoCream} alt="Kazura" className="sidebar-brand-mark h-8 w-8 object-contain" />
          <span className="font-serif text-lg font-semibold text-[var(--sidebar-brand)]">Kazura</span>
        </a>
        <Button size="sm" variant="secondary" className="justify-self-end md:col-start-3" onClick={() => setSigningIn(true)}>
          Sign in
        </Button>
        {language && (
          <div className="col-span-2 md:col-span-1 md:col-start-2 md:row-start-1">
            <PublicWordSearch language={language} />
          </div>
        )}
      </header>
      <main className="p-4 sm:p-6 md:p-8 space-y-4">
        <WordPage params={params} />
      </main>
    </div>
  );
}
