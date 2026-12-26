/* Word Lookup — every match the user's installed dictionaries have for a
 * short piece of text. Titled "Dictionary" on the page and in the sidebar,
 * which is where the website reaches it; "Word Lookup" is the companion's
 * capture button that fills it. Each card's headword opens the word's own page
 * (`/word/<code>/<word>`).
 *
 * The Desktop Companion's "Word Lookup" button lands here: it OCRs a region of
 * the screen, the same pipeline as "Parse Text", and pushes the text in over
 * the bridge in `@/lib/desktop-companion` (`subscribeToDesktopLookup`) instead
 * of into the Quick Reader. It is an ordinary route, so text can also be typed
 * or pasted in on the website.
 *
 * Dictionary bundles are keyed by lemma, so the text has to be taken back to
 * dictionary forms first — the step the reader gets from its parse. Here it is
 * Pre-Learn's cheap split, with no Gemini call and no `sentences` row:
 *
 *   - `POST /api/word-lookup/analyze` cuts the text into words, and lemmatizes
 *     Japanese, Korean and Mandarin with the server's analyzers;
 *   - the whitespace languages come back with an empty lemma, and the browser
 *     fills it from the lemma table (`@/lib/lemma-index`), exactly as
 *     Pre-Learn's cheap route does.
 *
 * Each word is then looked up under its lemma, then its own surface, then the
 * surface lowercased — the first that any dictionary knows is the one shown.
 * A multi-word capture is also tried whole, first: a compound or a set phrase
 * an analyzer splits is often a dictionary headword in its own right.
 *
 * Lookups go through `memoLookupLemma`, the reader's own path, so the same
 * dictionaries answer in the same priority order and never across languages.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { BookA, Loader2, Search, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/contexts/AuthContext";
import { isDesktopCompanion, subscribeToDesktopLookup } from "@/lib/desktop-companion";
import { dictionaryPresence } from "@/lib/dictionary-store";
import { ensureLemmaTable, lemmatizeSurfaces } from "@/lib/lemma-index";
import type { TextFeed } from "@/lib/text-feed";
import {
  WordEntries,
  keysFor,
  lookupFirstHit,
  type WordMatch,
} from "@/components/word-entries";

type AnalyzedWord = { surface: string; lemma: string };

// A whole capture longer than this is a phrase, not a headword: not worth a
// lookup of its own.
const WHOLE_TEXT_MAX_CHARS = 24;

/* `feed` and `embedded` are the OCR Reader rendering this page in its reader
 * pane — see the same pair, and the same reasoning, on `@/pages/quick-reader`:
 * embedded, the camera is the input and each crop replaces the last, so the
 * box and its Look up / Clear row are not drawn. */
export default function WordLookup({ feed, embedded = false }: { feed?: TextFeed; embedded?: boolean } = {}) {
  const { user } = useAuth();
  const language = user?.lastLanguage || "Japanese";

  const [inputText, setInputText] = useState("");
  const [matches, setMatches] = useState<WordMatch[]>([]);
  const [isLooking, setIsLooking] = useState(false);
  const [status, setStatus] = useState("");
  const [hasDictionaries, setHasDictionaries] = useState<boolean | null>(null);
  // A newer lookup supersedes an older one still resolving; its answers are
  // dropped rather than painted over the new text's.
  const runRef = useRef(0);

  useEffect(() => {
    void dictionaryPresence().then(setHasDictionaries);
  }, []);

  const runLookup = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      const run = ++runRef.current;
      const current = () => run === runRef.current;
      if (!trimmed) {
        setMatches([]);
        setStatus("");
        return;
      }

      setIsLooking(true);
      setStatus("");
      setMatches([]);

      try {
        const response = await fetch("/api/word-lookup/analyze", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: trimmed, language }),
        });
        if (!response.ok) {
          let message = "Could not analyze the text";
          try {
            message = (await response.json()).message || message;
          } catch {}
          throw new Error(message);
        }
        const analysis: { route: "server" | "browser"; words: AnalyzedWord[] } =
          await response.json();
        if (!current()) return;

        let words = analysis.words;
        const whole = trimmed.normalize("NFKC");
        if (words.length > 1 && whole.length <= WHOLE_TEXT_MAX_CHARS) {
          words = [{ surface: whole, lemma: "" }, ...words];
        }
        if (!words.length) {
          setStatus("No words found in that text.");
          return;
        }

        // Look up the words at `indices` (all of them by default), each under
        // whatever lemma `list` now gives it.
        const lookupAll = async (list: AnalyzedWord[], indices = list.map((_, i) => i)) => {
          setMatches((prev) =>
            list.map((w, i) =>
              indices.includes(i) || !prev[i]
                ? { surface: w.surface, lemma: w.lemma, matchedKey: null, results: null }
                : prev[i],
            ),
          );
          await Promise.all(
            indices.map(async (i) => {
              const { key, results } = await lookupFirstHit(keysFor(list[i]));
              if (!current()) return;
              setMatches((prev) => {
                const next = [...prev];
                if (next[i]) next[i] = { ...next[i], matchedKey: key, results };
                return next;
              });
            }),
          );
        };

        // First pass: what the server could tell us. For a CJK language that
        // is the whole answer; for a whitespace language it is the surfaces,
        // which already hit for any word that is its own dictionary form.
        await lookupAll(words);
        if (!current() || analysis.route !== "browser") return;

        // Second pass: the browser's lemma table, which can take a while to
        // build on a cold page — the first pass is on screen meanwhile.
        setStatus(`Loading the ${language} lemma table…`);
        const table = await ensureLemmaTable(language);
        if (!current()) return;
        setStatus(table.ready || !table.needed ? "" : table.detail);
        if (!table.ready) return;

        const lemmas = lemmatizeSurfaces(
          words.map((w) => w.surface),
          language,
        );
        // Only the words the table moved are looked up again; the rest keep
        // the answer already on screen.
        const changed = words.flatMap((w, i) => (lemmas[w.surface] ? [i] : []));
        if (!changed.length) return;
        await lookupAll(
          words.map((w) => ({ surface: w.surface, lemma: lemmas[w.surface] || w.lemma })),
          changed,
        );
      } catch (error: any) {
        if (current()) setStatus(`Error: ${error?.message || "lookup failed"}`);
      } finally {
        if (current()) setIsLooking(false);
      }
    },
    [language],
  );

  /* The Desktop Companion's captures arrive here. Same shape as the Quick
     Reader's subscription: made once, reaching the current `runLookup`
     through a ref, because re-subscribing would re-announce readiness. */
  const runLookupRef = useRef(runLookup);
  runLookupRef.current = runLookup;

  useEffect(() => {
    const onText = ({ text }: { text: string }) => {
      setInputText(text);
      void runLookupRef.current(text);
    };
    /* A feed replaces the bridge rather than joining it — see the note on the
       Quick Reader's copy of this. */
    if (feed) return feed.subscribe(onText);
    if (!isDesktopCompanion()) return;
    return subscribeToDesktopLookup(onText);
  }, [feed]);

  const handleClear = () => {
    runRef.current += 1;
    setInputText("");
    setMatches([]);
    setStatus("");
    setIsLooking(false);
  };

  const anyPending = matches.some((m) => m.results === null);
  const found = matches.filter((m) => m.results && m.results.length > 0);
  const missed = matches.filter((m) => m.results && m.results.length === 0);

  return (
    <div className={embedded ? "space-y-3" : "space-y-4 max-w-4xl mx-auto"}>
      <section className={embedded ? "space-y-2" : "space-y-3"}>
        {!embedded && (
          <div className="flex items-center gap-2">
            <BookA className="h-5 w-5 text-primary" />
            <h2 className="text-2xl font-semibold leading-none tracking-tight">Dictionary</h2>
          </div>
        )}
        {!embedded && (
        <>
        <Textarea
          placeholder="Type or paste a word…"
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void runLookup(inputText);
            }
          }}
          rows={2}
          className="resize-y"
        />
        <div className="flex gap-2">
          <Button
            variant="outline"
            onClick={() => runLookup(inputText)}
            disabled={isLooking || !inputText.trim()}
          >
            {isLooking ? (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
            ) : (
              <Search className="h-4 w-4 mr-2" />
            )}
            Look up
          </Button>
          <Button variant="outline" onClick={handleClear} disabled={!inputText && !matches.length}>
            <Trash2 className="h-4 w-4 mr-2" />
            Clear
          </Button>
        </div>
        </>
        )}
        {status && (
          <p
            className={`text-sm ${status.startsWith("Error") ? "text-destructive" : "text-muted-foreground"}`}
          >
            {status}
          </p>
        )}
        {hasDictionaries === false && (
          <p className="text-sm text-muted-foreground">
            No dictionaries are installed on this device yet. Add one under Settings →
            Dictionaries, and its entries will be listed here.
          </p>
        )}
      </section>

      {found.map((match, i) => (
        <WordEntries key={`${match.surface}-${i}`} match={match} language={language} />
      ))}

      {anyPending && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Searching your dictionaries…
        </p>
      )}

      {!anyPending && matches.length > 0 && missed.length > 0 && (
        <section className="space-y-1">
          <h3 className="text-sm font-medium text-muted-foreground">No dictionary entry</h3>
          <p className="font-reader text-sm text-foreground/70">
            {missed.map((m) => (m.lemma ? `${m.surface} (${m.lemma})` : m.surface)).join(", ")}
          </p>
        </section>
      )}
    </div>
  );
}
