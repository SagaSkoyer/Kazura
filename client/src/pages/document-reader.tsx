import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { useRoute } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Languages, ArrowLeft, HelpCircle, Keyboard, Headphones, Pause, Play, Check, EyeOff as EyeSlash, ChevronUp, ChevronDown, ChevronsUp, ChevronsDown, ChevronLeft, ChevronRight, GraduationCap, Pickaxe, Volume2, Bot, FastForward, Star, X, ExternalLink, Maximize2, Minimize2 } from "lucide-react";
import { useForvoPronunciations } from "@/hooks/use-forvo";
import { PronunciationButtons, PronunciationList } from "@/components/word-pronunciation";
import {
  WORD_TTS_VOICE,
  playWordAudio,
  prefetchWordAudio,
  prefetchSentenceAudio,
  pruneWordAudio,
  type WordLookup,
} from "@/lib/word-audio";
import { DictionarySenses } from "@/components/dictionary-senses";
import { prefetchDictionaryLookup } from "@/hooks/use-dictionary-lookup";
import { useToast } from "@/hooks/use-toast";
import { transformSentenceData, ParsingPendingError } from "@/lib/queryClient";
import {
  useWordStates,
  wordStatusFor,
  wordStatesKey,
  localToggle,
  ingestUserWordsRow,
  resolveWordStatus,
} from "@/lib/word-states";
import { isoDate } from "@/lib/stats-buckets";
import { languageHasReading } from "@/lib/languages";
import { wordUrl } from "@/lib/word-url";
import { applyReaderTextScale } from "@/lib/reader-text-scale";
import { fetchSentenceAudioBlob } from "@/lib/audio-cache";
import { useAuth } from "@/contexts/AuthContext";
import { Link } from "wouter";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useWordPopoverPlacement } from "@/lib/word-popover-placement";
import { useDocumentFullscreen } from "@/hooks/use-document-fullscreen";

// Module-level ref to track the play function of the currently hovered word
export const hoveredWordPlayRef = { current: null as (() => void) | null };

// Build the sentence with the target word wrapped in <t></t> at the supplied
// character positions. Used at save-time to persist a copy of the sentence
// where the target word is already highlighted, so the Anki export needs no
// extra processing.
export function wrapTargetInSentence(
  sentence: string,
  startChar: number,
  endChar: number,
): string {
  if (
    sentence == null ||
    startChar < 0 ||
    endChar > sentence.length ||
    endChar <= startChar
  ) {
    return sentence;
  }
  return (
    sentence.slice(0, startChar) +
    "<t>" + sentence.slice(startChar, endChar) + "</t>" +
    sentence.slice(endChar)
  );
}

// Module-level counter for unique WordSegment instance IDs
let wordSegmentNextId = 0;

// How long after a press on a word a second press still counts as a double
// press (which speaks the word instead of opening the pop-up). The pop-up's
// open waits out this window, so it is also how long the panel is deferred —
// short enough not to read as lag, and the wait is spent prewarming what the
// panel needs. See handleWordPointerDown.
const DOUBLE_PRESS_MS = 200;

// Resuming sentence TTS backs up this far first. Picking a sentence up in the
// middle of the word it was paused on is hard to follow, so the last second is
// replayed. Shared with the Quick Reader, which plays the same audio.
export const TTS_RESUME_REWIND_S = 1;

// Copied as frequencyTier in extension/word-popup.js — change both together.
// `stars` is the band as the word pop-ups draw it, out of five.
export function getFrequencyTier(
  frequency: number | null | undefined,
): { label: string; stars: number; tooltip: string } | null {
  if (frequency == null || !Number.isFinite(frequency) || frequency <= 0) {
    return null;
  }
  const rank = `#${frequency.toLocaleString()}`;
  const band = (label: string, stars: number, note: string) => ({
    label,
    stars,
    tooltip: `${label}: ${rank} — ${note}`,
  });
  if (frequency < 5000) return band("Very Common", 5, "needed for 90% coverage");
  if (frequency < 10000) return band("Common", 4, "needed for 95% coverage");
  if (frequency < 20000) return band("Standard", 3, "needed for 97% coverage");
  if (frequency < 30000) return band("Uncommon", 2, "needed for 98.5% coverage");
  return band("Rare", 1, "beyond 98.5% coverage");
}

export interface SentenceData {
  sentence_index: number;
  total_sentences: number;
  sentence_id?: number;
  content_hash?: string;
  sentence_display: string;
  sentence_translation: string;
  sentence_language?: string;
  document_title: string;
  progress_percentage: number;
  surface_form_start_char?: number[];
  surface_form_end_char?: number[];
  word_translation?: string[];
  base_forms?: string[];
  surface_forms?: string[];
  should_underline?: boolean[];
  is_known?: boolean[];
  is_blocked?: boolean[];
  is_learning?: boolean[];
  is_pre_learned?: boolean[];
  // Punctuation, symbols and whitespace: tokens the parser emits because the
  // surface forms have to tile the sentence, but which are not words. Painted
  // as inert text on every surface.
  is_non_word?: boolean[];
  gender?: (string | null)[];
  word_readings?: string[];
  frequency_community_dictionary?: (number | null)[];
}

export interface WordSegmentProps {
  word: string;
  translation?: string;
  /** The lemma. `user_words` holds base forms, so this is also the word's
   *  identity for the word-state store and for toggling. */
  baseForm?: string;
  surfaceForm?: string;
  hideUnderline?: boolean;
  shouldUnderline?: boolean;
  isKnown?: boolean;
  isBlocked?: boolean;
  isLearning?: boolean;
  isPreLearned?: boolean;
  // Not a word at all — see `is_non_word` above.
  isNonWord?: boolean;
  userId?: number;
  language?: string;
  sentenceId?: number;
  reading?: string;
  hideReading?: boolean;
  sentenceDisplay?: string;
  sentenceTranslation?: string;
  savedSentenceTarget?: string;
  frequencyCommunity?: number | null;
  /* This sentence's glosses are on their way — the Quick Reader's cheap route
   * cuts and paints a passage locally for nothing and then buys the meanings
   * one sentence at a time (`/api/quick-reader/gloss-sentence`), so a word
   * clicked in the second or two before they land has a real answer coming.
   *
   * It changes the gloss and reading rows into a wipe instead of the flat
   * "No translation available", which here would be a lie: the word may well
   * have a gloss, it just is not here yet. The document reader never passes
   * this — a sentence arrives there already parsed, so an empty gloss means
   * the word has none. Same distinction the video surfaces draw with
   * `onRequestGloss`, where a host that can buy a gloss shows the fuzzed robot
   * and one that cannot shows the plain line. */
  glossPending?: boolean;
  // Word-by-word navigator: when true, this word is the active selection and
  // gets a persistent highlight + scroll-into-view.
  isSelectedForWordNav?: boolean;
  pauseAudioOnPopup?: boolean;
  onPopupOpened?: () => void;
  /** Fired whenever this word's pop-up opens or closes. The reader's word
   *  navigator keys off this rather than off its own arrow presses, so a panel
   *  opened by a click is the one the arrows step on from and the one the
   *  dock's speaker plays. */
  onOpenChange?: (open: boolean) => void;
}

export function WordSegment({
  word,
  translation,
  baseForm,
  surfaceForm,
  reading,
  hideReading = false,
  hideUnderline = false,
  shouldUnderline = true,
  isKnown = false,
  isBlocked = false,
  isLearning = false,
  isPreLearned = false,
  isNonWord = false,
  userId,
  language,
  sentenceId,
  sentenceDisplay,
  sentenceTranslation,
  savedSentenceTarget,
  frequencyCommunity,
  glossPending = false,
  isSelectedForWordNav = false,
  pauseAudioOnPopup = false,
  onPopupOpened,
  onOpenChange,
}: WordSegmentProps) {
  const [open, setOpen] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const [isSaved, setIsSaved] = useState(false);
  const [dictionaryDefinition, setDictionaryDefinition] = useState("");
  // Where DictionarySenses portals its header (opposite Base Form) and its
  // ‹ 1/5 › stepper (the foot row) — both mounted only while the popover is.
  const [dictHeadEl, setDictHeadEl] = useState<HTMLDivElement | null>(null);
  const [dictNavEl, setDictNavEl] = useState<HTMLDivElement | null>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const wordRef = useRef<HTMLSpanElement | null>(null);

  // Where this word actually stands, as opposed to where it stood when this
  // sentence was parsed. Both readers hold several parsed sentences at once, so
  // a word marked known in one of them is stale in all the others until the
  // next fetch — and refetching to find that out is what used to cost a metered
  // request per sentence on screen. See client/src/lib/word-states.ts.
  const { data: wordStates } = useWordStates(userId, language);
  const liveStatus = wordStatusFor(wordStates, baseForm);

  // Scroll the active word-nav selection into view as the user steps through.
  useEffect(() => {
    if (isSelectedForWordNav && wordRef.current) {
      wordRef.current.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [isSelectedForWordNav]);

  // Tell the host which word is open. Read through a ref so a caller passing a
  // fresh closure each render doesn't re-fire it, and stay silent until this
  // word has actually been open once — every word segment mounts closed, and a
  // mount-time "closed" would clear a selection that belongs to another word.
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const hasBeenOpenRef = useRef(false);
  useEffect(() => {
    if (!open && !hasBeenOpenRef.current) return;
    hasBeenOpenRef.current = true;
    onOpenChangeRef.current?.(open);
  }, [open]);

  const saveSentenceMutation = useMutation({
    mutationFn: async () => {
      const response = await fetch('/api/user-sentences/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId,
          sentenceId,
          language,
          targetBaseWord: baseForm,
          targetSurfaceForm: surfaceForm || word,
          savedSentenceTarget,
          targetTranslation: translation,
          dictionaryDefinition,
          // Snapshotted onto the saved row rather than joined back to the parse
          // when the card is rendered: a re-parse of this sentence — anyone's,
          // the row is shared — deletes its translations in every language and
          // blanks its readings. See storage._ensure_user_sentence_snapshot_columns.
          sentenceTranslation,
          targetReading: reading,
        })
      });
      if (!response.ok) {
        throw new Error('Failed to save sentence');
      }
      return response.json();
    },
    onSuccess: () => {
      setIsSaved(true);
      queryClient.invalidateQueries({ queryKey: [`/api/user-sentences`] });
    }
  });

  const handleSaveSentence = () => {
    if (!userId || !sentenceId || !language || !baseForm) return;
    saveSentenceMutation.mutate();
  };

  type ToggleListType = 'known' | 'blocked' | 'learning';

  // The flip goes into the word-state store, not into the cached sentences.
  //
  // This used to walk every cached `fetch-sentence` query and patch each index
  // whose base form matched, reimplementing the server's mutual-exclusivity
  // rules inline — and then, in onSettled, refetch every visible sentence to
  // reconcile. Marking one word known therefore cost a request per sentence on
  // screen to rediscover a status the client had just decided. Sentences are
  // now painted through resolveWordStatus, so writing the one store repaints
  // every sentence holding the word, in this reader and in Quick Reader alike.
  const toggleWordMutation = useMutation<
    any,
    Error,
    { listType: ToggleListType },
    { rollback: (() => void) | null }
  >({
    mutationFn: async ({ listType }) => {
      const response = await fetch('/api/user-words/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId,
          language,
          baseForm,
          listType
        })
      });
      if (!response.ok) {
        throw new Error('Failed to toggle word');
      }
      return response.json();
    },
    onMutate: async ({ listType }) => {
      await queryClient.cancelQueries({ queryKey: wordStatesKey(userId, language) });
      return { rollback: localToggle(queryClient, userId, language, baseForm, listType) };
    },
    onSuccess: (data) => {
      // The server's own row, which is the last word on where things stand.
      ingestUserWordsRow(queryClient, userId, language, data?.user_words);
    },
    onError: (_err, _vars, ctx) => {
      ctx?.rollback?.();
      toast({
        title: "Couldn\u2019t update word",
        description: "Your change wasn\u2019t saved. Please try again.",
        variant: 'destructive',
      });
    },
  });

  const handleToggleKnown = () => {
    if (!userId || !language || !baseForm) return;
    toggleWordMutation.mutate({ listType: 'known' });
  };

  const handleToggleBlocked = () => {
    if (!userId || !language || !baseForm) return;
    toggleWordMutation.mutate({ listType: 'blocked' });
  };

  const lookupWord = baseForm || word;
  const forvo = useForvoPronunciations(lookupWord, language, open);
  const [showPronunciations, setShowPronunciations] = useState(false);

  // Keep the hovered word play ref updated so the 'P' hotkey always calls the latest playFirst
  useEffect(() => {
    if (isHovered) {
      hoveredWordPlayRef.current = forvo.playFirst;
    }
  }, [isHovered, forvo.playFirst]);

  const handleToggleLearning = () => {
    if (!userId || !language || !baseForm) return;
    toggleWordMutation.mutate({ listType: 'learning' });
  };

  // Unique ID for this WordSegment instance, used to coordinate popover closing
  const [instanceId] = useState(() => ++wordSegmentNextId);

  // Another word has taken the gesture: close this panel, and drop an open this
  // word had queued but not yet fired — otherwise pressing A and then B inside
  // the double-press window pops A up on top of B 200ms later.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail === instanceId) return;
      cancelPendingOpen();
      if (open) closePopover();
    };
    window.addEventListener('word-segment-tap', handler);
    return () => window.removeEventListener('word-segment-tap', handler);
  }, [instanceId, open, forvo]);

  // Word-by-word navigator: stepping onto this word opens the same popover a
  // click would, and dispatching the shared tap event closes any other open
  // popover (programmatic open doesn't trigger Radix's outside-interact).
  useEffect(() => {
    cancelPendingOpen();
    if (isSelectedForWordNav) {
      window.dispatchEvent(new CustomEvent('word-segment-tap', { detail: instanceId }));
      // Straight open, no double-press window: the arrows are their own gesture
      // and there is no second press coming to reinterpret this one.
      openPopover();
    } else {
      closePopover();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSelectedForWordNav]);

  /* One press opens the pop-up; a second press inside DOUBLE_PRESS_MS plays the
   * word instead and the pop-up never appears. The two gestures answer
   * different questions — "what is this word" and "how does it sound" — so the
   * audio one does not also put a panel over the sentence.
   *
   * Four things about it are deliberate:
   *
   *   - It is `pointerdown`, not click, on touch and mouse alike: the gesture
   *     starts as the word goes down, not when it comes back up.
   *   - The open is genuinely deferred by DOUBLE_PRESS_MS, because a pop-up
   *     that appeared first would have to be taken back on the second press.
   *     The wait is spent prewarming everything the panel and the audio need
   *     (below), so the 200ms buys the gesture rather than costing the user.
   *   - The pending open is cancelled on unmount as well as on the second
   *     press — a sentence can change under it.
   *   - Radix's own trigger toggle is suppressed by preventDefault on the click
   *     below (PopoverTrigger composes onOpenToggle with composeEventHandlers,
   *     which skips it once the event is defaultPrevented, and Slot runs the
   *     child's handler first). Otherwise the click arriving after the press
   *     would toggle the panel back shut.
   */
  const lastPressRef = useRef(0);
  const openTimerRef = useRef<number | null>(null);

  const cancelPendingOpen = () => {
    if (openTimerRef.current === null) return;
    window.clearTimeout(openTimerRef.current);
    openTimerRef.current = null;
  };

  useEffect(() => cancelPendingOpen, []);

  const handleWordPointerDown = (e: React.PointerEvent) => {
    if (e.button > 0) return;
    // Keeps the press from starting a selection or scrolling the reader, and
    // stops iOS synthesising a second interaction out of the same touch.
    e.preventDefault();
    const now = Date.now();
    const isDoublePress = now - lastPressRef.current <= DOUBLE_PRESS_MS;
    // Reset after a double so a third press starts a fresh pair rather than
    // reading as another double.
    lastPressRef.current = isDoublePress ? 0 : now;

    if (isDoublePress) {
      // Audio only. The pop-up the first press queued never happens.
      cancelPendingOpen();
      forvo.playFirst();
      return;
    }

    // The press has already chosen this word, so anything else open goes now
    // rather than 200ms from now.
    window.dispatchEvent(new CustomEvent('word-segment-tap', { detail: instanceId }));

    // Spend the wait on both outcomes: the dictionary block the panel would
    // otherwise look up after mounting, and the locally cached first-choice
    // pronunciation bytes a second press would otherwise wait on.
    prefetchDictionaryLookup(baseForm);
    if (language) prefetchWordAudio(queryClient, lookupWord, language);

    cancelPendingOpen();
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      openPopover();
    }, DOUBLE_PRESS_MS);
  };

  const openPopover = () => {
    if (pauseAudioOnPopup) onPopupOpened?.();
    setOpen(true);
  };

  const closePopover = () => {
    setOpen(false);
    setShowPronunciations(false);
    forvo.stop();
  };

  // A non-word — punctuation, a symbol, whitespace — is inert text: no
  // underline, no popover, no hover/tap handlers. The reader, Quick Reader and
  // both video surfaces all render these the same way.
  if (isNonWord) {
    return <span>{word}</span>;
  }

  // Where the word stands now: from the store when the lists are loaded, from
  // this sentence's own parse when they are not (signed out, still loading, or
  // a word the server could not resolve to a lemma).
  const status = resolveWordStatus({
    live: liveStatus,
    isKnown,
    isBlocked,
    isLearning,
    isPreLearned,
    shouldUnderline,
  });

  // Underline style by word status:
  //   unknown     -> solid underline
  //   pre-learned -> dashed underline
  //   learned     -> dashed underline at 50% opacity (`underline-50`)
  //   ignored / global blocklist / known -> no underline
  // Precedence: learned > pre-learned > unknown.
  const showLearnedUnderline = !hideUnderline && status.learning;
  const showPreLearnedUnderline = !hideUnderline && !status.learning && status.preLearned;
  const showSolidUnderline = !hideUnderline && !status.learning && !status.preLearned && status.shouldUnderline;

  const popoverPlacement = useWordPopoverPlacement(open, wordRef);

  // Underline decoration (varies by word state)
  const underlineClass = showLearnedUnderline
    ? "underline decoration-dashed decoration-2 underline-offset-8 underline-50"
    : showPreLearnedUnderline
    ? "underline decoration-dashed decoration-2 underline-offset-8"
    : showSolidUnderline
    ? "underline decoration-solid decoration-2 underline-offset-8"
    : "";

  // Faint accent fill on hover and while the popover is open (same opacity in
  // both states — clicking does not darken it). color-mix keeps it theme-aware.
  // NOTE: full literals so Tailwind's JIT can detect them (no string concat).
  const hoverHighlight = "hover:bg-[color-mix(in_srgb,var(--accent)_12%,transparent)]";
  const openHighlight = "bg-[color-mix(in_srgb,var(--accent)_12%,transparent)]";

  return (
    <Popover open={open} onOpenChange={(isOpen) => {
        setOpen(isOpen);
        if (!isOpen) {
          setShowPronunciations(false);
          forvo.stop();
        }
      }}>
      <PopoverTrigger asChild>
        <span
          ref={wordRef}
          className={[
            underlineClass,
            "cursor-pointer rounded px-[2px] transition-colors",
            hoverHighlight,
            open ? openHighlight : "",
          ].filter(Boolean).join(" ")}
          style={{ touchAction: 'manipulation', WebkitUserSelect: 'none', userSelect: 'none' }}
          onMouseEnter={() => setIsHovered(true)}
          onMouseLeave={() => {
            setIsHovered(false);
            hoveredWordPlayRef.current = null;
          }}
          onPointerDown={handleWordPointerDown}
          // The press owns the panel — see handleWordPointerDown. This is what
          // stops PopoverTrigger's own toggle firing on the click behind it.
          onClick={(e) => e.preventDefault()}
        >
          {word}
        </span>
      </PopoverTrigger>
      <PopoverContent
        className="reader-word-popover relative flex h-[min(380px,var(--radix-popover-content-available-height,380px))] w-[min(346px,calc(100vw-2rem))] flex-col overflow-hidden rounded-2xl border-border/70 bg-popover/95 p-0 shadow-xl backdrop-blur-xl"
        side={popoverPlacement.side}
        align="center"
        /* Between the window's top edge and the dock, squashed to the room
           there is — see useWordPopoverPlacement. */
        collisionPadding={popoverPlacement.collisionPadding}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onInteractOutside={(event) => {
          const target = event.target as HTMLElement;
          // Prevent dismiss for audio, translation, and word-nav pill controls.
          // The word-nav prev/next still transition the popover to the new word
          // via the isSelectedForWordNav effect, so it's safe to suppress
          // Radix's auto-dismiss for the whole pill.
          // The dictionary switcher's menu is portalled to <body> so it is not
          // clipped by this popover (dictionary-senses.tsx), which makes a
          // press on one of its rows "outside" as far as Radix is concerned.
          if (
            target.closest('[data-audio-control]') ||
            target.closest('[data-translation-control]') ||
            target.closest('[data-word-nav-control]') ||
            target.closest('[data-dictionary-picker]')
          ) {
            event.preventDefault();
          }
        }}
      >
        {/* Headword header with soft accent glow. The panel is one height
            whatever the entry holds (the same pair as .swp in
            extension/word-popup.css): the header keeps its size and the body
            below it scrolls. */}
        <div className="relative shrink-0 px-4 pb-2.5 pt-3.5">
          <div className="reader-word-popover-glow pointer-events-none absolute inset-x-0 top-0 h-16 bg-[radial-gradient(70%_100%_at_30%_0,hsla(110,20%,55%,0.20),transparent_70%)]" />
          {/* Dismiss. Pressing the word again re-opens rather than closes it
              now, so the panel needs a close of its own — mirrored in
              .swp__close in the extension's word-popup. */}
          {/* The word's page, left of the close button. Always a new tab, so
              the reading in this one is not lost. Mirrors .swp__page. */}
          {(() => {
            const href = language ? wordUrl(baseForm || word, language) : null;
            if (!href) return null;
            return (
              <a
                href={href}
                target="_blank"
                rel="noopener"
                title="Open this word's page in a new tab"
                aria-label="Open this word's page in a new tab"
                className="absolute right-[30px] top-1.5 z-10 rounded p-1 text-foreground/40 transition-colors hover:bg-muted hover:text-foreground"
              >
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            );
          })()}
          <button
            type="button"
            onClick={closePopover}
            aria-label="Close"
            title="Close"
            className="absolute right-1.5 top-1.5 z-10 rounded p-1 text-foreground/40 transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
          <div className="relative pr-12">
            <p className="font-reader text-[calc(1.5rem*var(--reader-text-scale,1))] leading-tight">{word}</p>
            {/* Two independent reasons to have no reading line: the language
                has none at all (`languageHasReading` — only Japanese and
                Mandarin do), or the user turned readings off. The language
                test is checked here rather than trusted from the parse
                because `sentences` rows are shared and content-hashed, so a
                line parsed before readings were dropped still carries one. */}
            {reading && !hideReading && languageHasReading(language) && <p className="mt-0.5 text-[calc(0.75rem*var(--reader-text-scale,1))] font-medium text-primary">{reading}</p>}
            {/* The reading is bought by the same press as the gloss — one call
                annotates every token in the sentence — so the two rows wait
                together rather than one of them appearing first. Only where a
                reading is possible at all: Japanese and Mandarin. */}
            {!reading && glossPending && !hideReading && languageHasReading(language) && (
              <div className="mt-1 animate-pulse"><div className="h-3 w-16 rounded bg-muted" /></div>
            )}
            {/* The AI's reading of this word *in this sentence* — the answer to
                "what does it mean here", so it sits with the headword rather
                than below the controls. Unlabelled and lede-first, matching
                .swp__context in extension/word-popup.js; the two pop-ups are
                one design and move together. */}
            {translation || !glossPending ? (
              <p className="mt-[5px] text-[calc(0.875rem*var(--reader-text-scale,1))]">{translation || 'No translation available'}</p>
            ) : (
              <div className="mt-[7px] animate-pulse"><div className="h-4 w-40 rounded bg-muted" /></div>
            )}
          </div>
        </div>

        {/* The frequency stars have their own row below, so this only needs the
            gap between the two. */}
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 pb-1">
          {/* Action row: Audio | Word State | Bookmark.
              Above the reference text rather than below it — these five are what
              a reader reaches for repeatedly, and their position should not
              shift as the block underneath grows a Dictionary section or extra
              senses. The divider now closes the row instead of opening it. */}
          <div className="border-b pb-2">
            <div className="flex justify-between items-center">
              {/* Left: Audio button */}
              <PronunciationButtons
                forvo={forvo}
                expanded={showPronunciations}
                onToggle={() => setShowPronunciations(!showPronunciations)}
              />

              {/* Center: Word state icons */}
              <div className="flex gap-1">
                <button
                  onClick={handleToggleLearning}
                  className="p-1 hover:bg-muted rounded transition-colors"
                  title={status.learning ? "Remove from learning" : "Mark as learning"}
                >
                  <GraduationCap
                    className="w-4 h-4"
                    style={{ opacity: status.learning ? 1 : 0.3 }}
                  />
                </button>
                <button
                  onClick={handleToggleKnown}
                  className="p-1 hover:bg-muted rounded transition-colors"
                  title={status.known ? "Mark as unknown" : "Mark as known"}
                >
                  <Check
                    className="w-4 h-4"
                    style={{ opacity: status.known ? 1 : 0.3 }}
                  />
                </button>
                <button
                  onClick={handleToggleBlocked}
                  className="p-1 hover:bg-muted rounded transition-colors"
                  title={status.blocked ? "Unblock word" : "Block word"}
                >
                  <EyeSlash
                    className="w-4 h-4"
                    style={{ opacity: status.blocked ? 1 : 0.3 }}
                  />
                </button>
              </div>

              {/* Right: Mine */}
              {sentenceId ? (
                <button
                  onClick={handleSaveSentence}
                  disabled={saveSentenceMutation.isPending}
                  className="p-1 hover:bg-muted rounded transition-colors"
                  title={isSaved ? "Sentence mined" : "Mine word + sentence"}
                >
                  <Pickaxe
                    className="w-4 h-4"
                    style={{ opacity: isSaved ? 1 : 0.3 }}
                  />
                </button>
              ) : (
                <div className="w-6" />
              )}
            </div>

            {showPronunciations && <PronunciationList forvo={forvo} />}
          </div>

          {/* The reference header: Base Form on the left, the dictionary's name
              and the entry's headword right-aligned opposite it (portalled in
              by DictionarySenses), first baselines aligned. Hidden when neither
              side has anything. Mirrors .swp__ref-head in
              extension/word-popup.css. */}
          <div className="flex items-baseline justify-between gap-3 [&:not(:has(>:not(:empty)))]:hidden">
            {baseForm && (
              <div className="min-w-0 flex-1">
                <p className="mb-0.5 text-2xs font-semibold uppercase tracking-wide text-foreground/35">Base Form</p>
                <p className="font-reader text-[calc(0.875rem*var(--reader-text-scale,1))]">{baseForm}</p>
              </div>
            )}
            <div
              ref={setDictHeadEl}
              className="ml-auto flex min-w-0 max-w-[65%] flex-col items-end text-right empty:hidden"
            />
          </div>

          {/* Keyed on the base form: bundle lemmas and stored base_forms are both
              NFKC-normalized, so this is a direct index hit. Renders nothing when
              no dictionary is installed. */}
          <DictionarySenses
            lemma={baseForm}
            onSelectionChange={setDictionaryDefinition}
            headTarget={dictHeadEl}
            navTarget={dictNavEl}
          />

          {surfaceForm && surfaceForm !== word && (
            <div>
              <p className="mb-0.5 text-2xs font-semibold uppercase tracking-wide text-foreground/35">Surface Form</p>
              <p className="font-reader text-[calc(0.875rem*var(--reader-text-scale,1))]">{surfaceForm}</p>
            </div>
          )}

        </div>

        {/* The reserved foot row under the scrolling body: the dictionary's
            ‹ 1/5 › stepper centred (portalled in by DictionarySenses), the
            frequency band right-aligned — five filled stars, earned at /30 (an
            idle action icon) and unearned at /10 so the row reads "X of 5".
            The row is rendered whether or not either fills in, so text never
            runs under them and a late answer adds no height. Mirrors
            .swp__foot / .swp__freq in extension/word-popup.css. */}
        <div className="grid h-[22px] shrink-0 grid-cols-[1fr_auto_1fr] items-center px-3 pb-1.5">
          <div ref={setDictNavEl} className="col-start-2" />
          {(() => {
            const tier = getFrequencyTier(frequencyCommunity);
            if (!tier) return null;
            return (
              <div
                role="img"
                title={tier.tooltip}
                aria-label={`${tier.label}, ${tier.stars} of 5 stars`}
                className="col-start-3 flex gap-px justify-self-end p-0.5 text-foreground"
              >
                {[1, 2, 3, 4, 5].map((n) => (
                  <Star
                    key={n}
                    className={`h-3 w-3 ${n <= tier.stars ? "opacity-30" : "opacity-10"}`}
                    fill="currentColor"
                  />
                ))}
              </div>
            );
          })()}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export interface MultiSentenceViewProps {
  sentences: SentenceData[];
  selectedPosition: number;
  translationVisibility: boolean[];
  hideUnderline: boolean;
  hideReading?: boolean;
  userId?: number;
  user?: { lastLanguage?: string | null };
  onToggleTranslation: (position: number) => void;
  // When true, only the selected sentence is rendered. The surrounding batch is
  // still fetched/prefetched by the parent so flipping between sentences is instant.
  singleMode?: boolean;
  // The word whose pop-up is open: token `selectedWordIndex` inside the
  // sentence at `selectedWordPosition` (the selected sentence when that is
  // null). Set by the arrows and by a click alike.
  selectedWordIndex?: number | null;
  selectedWordPosition?: number | null;
  pauseAudioOnPopup?: boolean;
  onWordPopupOpened?: () => void;
  // A word's pop-up opened or closed. This is what keeps the navigator on the
  // word the reader is actually looking at.
  onWordPopupToggle?: (position: number, index: number, open: boolean) => void;
}

export function MultiSentenceView({
  sentences,
  selectedPosition,
  translationVisibility,
  hideUnderline,
  hideReading = false,
  userId,
  user,
  onToggleTranslation,
  singleMode = false,
  selectedWordIndex = null,
  selectedWordPosition = null,
  pauseAudioOnPopup = false,
  onWordPopupOpened,
  onWordPopupToggle,
}: MultiSentenceViewProps) {
  const renderWordSegments = (sentence: SentenceData, sentencePosition: number) => {
    const segments: React.ReactNode[] = [];
    const text = sentence.sentence_display;
    const startChars = sentence.surface_form_start_char || [];
    const endChars = sentence.surface_form_end_char || [];
    let lastEnd = 0;

    for (let i = 0; i < startChars.length; i++) {
      // Render any gap characters (e.g. punctuation not covered by surface forms)
      if (startChars[i] > lastEnd) {
        segments.push(
          <span key={`gap-${i}`}>{text.substring(lastEnd, startChars[i])}</span>
        );
      }
      const word = text.substring(startChars[i], endChars[i]);
      segments.push(
        <WordSegment
          key={i}
          word={word}
          translation={sentence.word_translation?.[i]}
          baseForm={sentence.base_forms?.[i]}
          surfaceForm={sentence.surface_forms?.[i]}
          reading={sentence.word_readings?.[i]}
          hideReading={hideReading}
          hideUnderline={hideUnderline}
          shouldUnderline={sentence.should_underline?.[i]}
          isKnown={sentence.is_known?.[i]}
          isBlocked={sentence.is_blocked?.[i]}
          isLearning={sentence.is_learning?.[i]}
          isPreLearned={sentence.is_pre_learned?.[i]}
          isNonWord={sentence.is_non_word?.[i]}
          userId={userId}
          language={getLanguageForSentence(sentence, user)}
          sentenceId={sentence.sentence_id}
          sentenceDisplay={sentence.sentence_display}
          sentenceTranslation={sentence.sentence_translation}
          savedSentenceTarget={wrapTargetInSentence(text, startChars[i], endChars[i])}
          frequencyCommunity={sentence.frequency_community_dictionary?.[i]}
          isSelectedForWordNav={
            sentencePosition === (selectedWordPosition ?? selectedPosition) &&
            selectedWordIndex === i
          }
          pauseAudioOnPopup={pauseAudioOnPopup}
          onPopupOpened={onWordPopupOpened}
          onOpenChange={(isOpen) => onWordPopupToggle?.(sentencePosition, i, isOpen)}
        />
      );
      lastEnd = endChars[i];
    }
    // Render any trailing characters (e.g. final punctuation)
    if (lastEnd < text.length) {
      segments.push(
        <span key="trailing">{text.substring(lastEnd)}</span>
      );
    }
    return segments;
  };

  return (
    <div
      className={
        singleMode
          ? "flex min-h-[calc(100vh-16rem)] flex-col items-center justify-start pt-[22vh] mb-28 pb-4"
          : "space-y-4 mb-28 pb-4"
      }
    >
      {sentences.map((sentence, index) => {
        const position = index + 1;
        const isSelected = position === selectedPosition;
        // In single mode, render only the selected sentence. Indices are kept
        // aligned with translationVisibility/selectedPosition so navigation and
        // translation toggling keep working unchanged.
        if (singleMode && !isSelected) return null;
        const showTranslation = translationVisibility[index];
        const opacity = singleMode || isSelected ? 'opacity-100' : 'opacity-50';

        return (
          <div
            key={sentence.sentence_index}
            className={`${opacity} transition-opacity duration-200 ${singleMode ? 'w-full' : ''}`}
          >
            <div className={`py-3 space-y-4 ${singleMode ? 'text-center' : ''}`}>
              {/* Original text */}
              <div
                className={
                  singleMode
                    ? "font-reader text-[calc(1.5rem*var(--reader-text-scale,1))] md:text-[calc(1.875rem*var(--reader-text-scale,1))] lg:text-[calc(2.25rem*var(--reader-text-scale,1))] leading-[2.22] tracking-[0.004em]"
                    : "font-reader text-[calc(1.25rem*var(--reader-text-scale,1))] md:text-[calc(1.5rem*var(--reader-text-scale,1))] lg:text-[calc(1.875rem*var(--reader-text-scale,1))] leading-[2.22] tracking-[0.004em]"
                }
              >
                {renderWordSegments(sentence, position)}
              </div>

              {/* Translation (shown if toggled, with opacity matching sentence) */}
              {showTranslation && (
                <div
                  className={
                    singleMode
                      ? "font-reader mt-3 rounded-xl bg-primary/5 px-4 py-3 text-[calc(1.25rem*var(--reader-text-scale,1))] md:text-[calc(1.5rem*var(--reader-text-scale,1))] leading-relaxed text-primary/90"
                      : "font-reader mt-3 rounded-xl bg-primary/5 px-4 py-3 text-[calc(1.125rem*var(--reader-text-scale,1))] md:text-[calc(1.25rem*var(--reader-text-scale,1))] leading-relaxed text-primary/90"
                  }
                >
                  {sentence.sentence_translation}
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Placeholder painted where the sentence will be while it is being fetched.
 * Mirrors MultiSentenceView's single-mode geometry — same vertical offset,
 * same bottom margin, line heights scaled by the reader's own text scale — so
 * the swap from shimmer to sentence lands in the same place instead of
 * jumping.
 *
 * This replaces the old "Loading sentence…"/"Loading sentences…" text lines.
 * Text said nothing about *where* the content was going to appear, and the
 * reader shows a blank page around it; a box that wipes in the sentence's own
 * slot does.
 */
export function SentenceSkeleton() {
  return (
    <div
      className="flex min-h-[calc(100vh-16rem)] flex-col items-center justify-start pt-[22vh] mb-28 pb-4"
      data-testid="sentence-skeleton"
    >
      <div className="w-full py-3" role="status" aria-live="polite">
        <span className="sr-only">Loading sentence…</span>
        <div
          className="mx-auto flex w-full max-w-3xl flex-col items-center gap-6"
          aria-hidden="true"
        >
          <div className="reader-skeleton h-[calc(1.75rem*var(--reader-text-scale,1))] w-[88%]" />
          <div className="reader-skeleton h-[calc(1.75rem*var(--reader-text-scale,1))] w-full" />
          <div className="reader-skeleton h-[calc(1.75rem*var(--reader-text-scale,1))] w-[58%]" />
        </div>
      </div>
    </div>
  );
}

export interface BottomNavBarProps {
  isPlayingAudio: boolean;
  isLoadingAudio: boolean;
  currentAudio: HTMLAudioElement | null;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onPlayPause: () => void;
  onToggleTranslation: () => void;
  // Word-by-word navigator (only rendered when wordByWord is enabled).
  wordByWord?: boolean;
  hasWordSelection?: boolean;
  onPrevWord?: () => void;
  onNextWord?: () => void;
  onPlaySelectedWord?: () => void;
  /**
   * Dims the dock and takes it out of reach while the sentence it acts on is
   * still loading. The dock stays on screen rather than being withheld — the
   * reader's chrome shouldn't rebuild itself around the sentence arriving —
   * but half opacity plus disabled buttons says it isn't live yet.
   */
  disabled?: boolean;
}

// The dock's buttons carry no hover fill and no held state colour (see
// `.reader-dock` in index.css), so this short-lived, time-based "just pressed"
// flash is the whole of their click feedback. Time-based rather than
// `:hover`/`:focus` driven because both of those stick after a tap on a
// touchscreen — there is no pointer to leave — and a stuck highlight reads as
// the button having latched rather than having been pressed.
function useDockPressFlash() {
  const [flashedId, setFlashedId] = useState<string | null>(null);
  const timeoutRef = useRef<number>();

  const flash = useCallback((id: string) => {
    if (timeoutRef.current) window.clearTimeout(timeoutRef.current);
    setFlashedId(id);
    timeoutRef.current = window.setTimeout(() => {
      setFlashedId(null);
    }, 420);
  }, []);

  useEffect(() => {
    return () => {
      if (timeoutRef.current) window.clearTimeout(timeoutRef.current);
    };
  }, []);

  return { flashedId, flash };
}

export function BottomNavigationBar(props: BottomNavBarProps) {
  const {
    isPlayingAudio,
    isLoadingAudio,
    currentAudio,
    onMoveUp,
    onMoveDown,
    onPlayPause,
    onToggleTranslation,
    wordByWord = false,
    hasWordSelection = false,
    onPrevWord,
    onNextWord,
    onPlaySelectedWord,
    disabled = false,
  } = props;

  const { flashedId, flash } = useDockPressFlash();
  const flashClass = (id: string) =>
    flashedId === id ? "reader-dock-btn-flash" : "";

  return (
    <div
      className={`reader-dock-layer flex justify-center gap-2 px-4 transition-opacity duration-200 ${
        disabled ? "pointer-events-none opacity-50" : "opacity-100"
      }`}
      aria-hidden={disabled}
    >
      <div className="reader-dock flex items-center gap-1.5 rounded-[20px] border bg-card/85 p-2 shadow-xl backdrop-blur-xl">
        {/* Previous / next sentence */}
        <Button
          variant="ghost"
          onClick={() => {
            flash("up");
            onMoveUp();
          }}
          disabled={disabled}
          className={`h-11 w-11 rounded-2xl p-0 focus-visible:ring-0 focus-visible:ring-offset-0 ${flashClass("up")}`}
          title="Previous sentence"
        >
          <ChevronUp className="w-4 h-4" />
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            flash("down");
            onMoveDown();
          }}
          disabled={disabled}
          className={`h-11 w-11 rounded-2xl p-0 focus-visible:ring-0 focus-visible:ring-offset-0 ${flashClass("down")}`}
          title="Next sentence"
        >
          <ChevronDown className="w-4 h-4" />
        </Button>

        <div className="mx-1 h-7 w-px bg-border" />

        {/* Play/Pause */}
        <Button
          variant="ghost"
          onClick={() => {
            flash("play");
            onPlayPause();
          }}
          disabled={disabled || isLoadingAudio}
          className={`h-11 w-11 rounded-2xl p-0 focus-visible:ring-0 focus-visible:ring-offset-0 ${flashClass("play")}`}
          data-audio-control="true"
          title="Listen"
        >
          {isPlayingAudio ? (
            <Pause className="w-4 h-4" />
          ) : currentAudio ? (
            <Play className="w-4 h-4" />
          ) : (
            <Headphones className="w-4 h-4" />
          )}
        </Button>

        {/* Translate Toggle */}
        <Button
          variant="ghost"
          onClick={() => {
            flash("translate");
            onToggleTranslation();
          }}
          disabled={disabled}
          className={`h-11 w-11 rounded-2xl p-0 focus-visible:ring-0 focus-visible:ring-offset-0 ${flashClass("translate")}`}
          data-translation-control="true"
          title="Toggle translation"
        >
          <Languages className="w-4 h-4" />
        </Button>
      </div>

      {/* Word-by-word navigator pill (mirrors the extension's overlay) */}
      {wordByWord && (
        <div className="reader-dock flex items-center gap-1.5 rounded-[20px] border bg-card/85 p-2 shadow-xl backdrop-blur-xl">
          <Button
            variant="ghost"
            onClick={() => {
              flash("prev-word");
              onPrevWord?.();
            }}
            disabled={disabled}
            className={`h-11 w-11 rounded-2xl p-0 focus-visible:ring-0 focus-visible:ring-offset-0 ${flashClass("prev-word")}`}
            title="Previous word (←)"
            data-word-nav-control="true"
          >
            <ChevronLeft className="w-4 h-4" />
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              flash("play-word");
              onPlaySelectedWord?.();
            }}
            disabled={disabled || !hasWordSelection}
            className={`h-11 w-11 rounded-2xl p-0 focus-visible:ring-0 focus-visible:ring-offset-0 ${flashClass("play-word")}`}
            title="Play selected word"
            data-word-nav-control="true"
          >
            <Volume2 className="w-4 h-4" />
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              flash("next-word");
              onNextWord?.();
            }}
            disabled={disabled}
            className={`h-11 w-11 rounded-2xl p-0 focus-visible:ring-0 focus-visible:ring-offset-0 ${flashClass("next-word")}`}
            title="Next word (→)"
            data-word-nav-control="true"
          >
            <ChevronRight className="w-4 h-4" />
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * Determines the language for a sentence with proper fallbacks.
 * Priority: sentence's language > user's last language
 */
export function getLanguageForSentence(
  sentence: { sentence_language?: string } | null | undefined,
  user: { lastLanguage?: string | null } | null | undefined
): string | undefined {
  return sentence?.sentence_language || user?.lastLanguage || undefined;
}

// WordLookup is defined in lib/word-audio and re-exported here so callers
// that already import from this module (Quick Reader) don't need a second
// import path.
export type { WordLookup };

/**
 * The (word, language) pair a word index in a sentence resolves to — the same
 * pair the pop-up looks up, so the navigator's audio and the pop-up's speaker
 * share one cache entry. Shared with the Quick Reader, whose word navigator is
 * the same navigator.
 */
export function wordLookupFor(
  sentence: SentenceData | undefined,
  index: number | null,
  user: { lastLanguage?: string | null } | null | undefined,
): WordLookup | null {
  if (index === null || !sentence) return null;
  const language = getLanguageForSentence(sentence, user) || "Japanese";
  const startChar = sentence.surface_form_start_char?.[index];
  const endChar = sentence.surface_form_end_char?.[index];
  const surface = sentence.sentence_display.substring(startChar ?? 0, endChar ?? 0);
  const word = (sentence.base_forms?.[index] || surface).trim();
  return word ? { word, language } : null;
}

function DocumentReader() {
  const [match, params] = useRoute("/r/read/:id");
  const documentId = params?.id ? parseInt(params.id) : null;
  const { user } = useAuth();
  const { toast } = useToast();
  const [currentSentenceIndex, setCurrentSentenceIndex] = useState<number | null>(null);
  const [focusMode, setFocusMode] = useState(false);
  const { fullscreen, toggleFullscreen } = useDocumentFullscreen();
  const [showHelp, setShowHelp] = useState(false);
  const [showJump, setShowJump] = useState(false);
  const [jumpText, setJumpText] = useState('');
  const [jumpError, setJumpError] = useState<string | null>(null);
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);
  const [isPlayingAudio, setIsPlayingAudio] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [currentAudio, setCurrentAudio] = useState<HTMLAudioElement | null>(null);
  const [currentAudioUrl, setCurrentAudioUrl] = useState<string | null>(null);
  const [hideUnderline, setHideUnderline] = useState(false);
  const [hideReading, setHideReading] = useState(false);
  const [wordByWord, setWordByWord] = useState(false);
  const [readerPauseAudioOnPopup, setReaderPauseAudioOnPopup] = useState(false);

  // The word whose pop-up is open, as (sentence position within the batch,
  // token index). There is only one such word and it is the same one whether
  // the reader got there by clicking or by pressing an arrow — which is what
  // makes the arrows step on from a panel opened by hand instead of restarting
  // at the first word, and the dock's speaker play the word on screen.
  // Cleared when the panel closes, when the active sentence changes, or when
  // the word-by-word toggle is turned off.
  const [wordSelection, setWordSelection] = useState<
    { position: number; index: number } | null
  >(null);
  const selectedWordIndex = wordSelection?.index ?? null;
  // Read by the callbacks below, which must see the selection as it stands
  // now rather than as it stood when they were created.
  const wordSelectionRef = useRef(wordSelection);
  wordSelectionRef.current = wordSelection;
  const wordAudioRef = useRef<HTMLAudioElement | null>(null);

  // Multi-sentence batch state
  const [batchStartIndex, setBatchStartIndex] = useState(1);
  const [selectedPositionInBatch, setSelectedPositionInBatch] = useState(1);
  // False until the batch window has been moved onto the sentence the document
  // is actually resuming at. Until then `batchStartIndex` is only its default
  // of 1, so the batch below is not allowed to fetch or paint — otherwise
  // sentence 1 lands on screen for a moment, gets pulled away when the resume
  // index arrives, and comes back as a different sentence. That flash was the
  // whole bug; the batch also avoids five fetch-sentence calls for a window
  // nobody asked for.
  const [batchInitialized, setBatchInitialized] = useState(false);
  const [translationVisibility, setTranslationVisibility] = useState<boolean[]>([false, false, false, false, false, false]);

  const queryClient = useQueryClient();

  // Reading analytics tracking state
  const [accumulatedSeconds, setAccumulatedSeconds] = useState<number>(0);
  const [currentSentenceSeconds, setCurrentSentenceSeconds] = useState<number>(0);
  const [charactersRead, setCharactersRead] = useState<number>(0);
  const [sentencesCompleted, setSentencesCompleted] = useState<number>(0);

  // Track which batch pages have been counted (by batchStartIndex) to prevent double-counting
  const [countedBatches, setCountedBatches] = useState<Set<number>>(new Set());

  // Refs mirror state for synchronous reads in submitStats (avoids stale closure bug)
  const accumulatedSecondsRef = useRef(0);
  const charactersReadRef = useRef(0);
  const sentencesCompletedRef = useRef(0);
  const currentSentenceSecondsRef = useRef(0);
  const lastActivityRef = useRef(Date.now());

  // Fetch sentence data with URL params built in
  // Only include sentenceIndex parameter if we have a specific index to fetch
  const sentenceUrl = currentSentenceIndex !== null
    ? `/api/assisted-reader/fetch-sentence?userId=${user?.id}&documentId=${documentId}&sentenceIndex=${currentSentenceIndex}`
    : `/api/assisted-reader/fetch-sentence?userId=${user?.id}&documentId=${documentId}`;
  const { data: sentenceData, isLoading, error } = useQuery({
    queryKey: [sentenceUrl],
    enabled: !!documentId && !!user?.id,
    retry: (failureCount, err) => err instanceof ParsingPendingError && failureCount < 60,
    retryDelay: 1500,
  });

  // Safety net: ensure sentence data is transformed before rendering
  const safeSentenceData = sentenceData ? transformSentenceData(sentenceData) : null;
  const typedSentenceData = safeSentenceData as SentenceData;

  // Computed values for multi-sentence mode (5 sentences per batch)
  const batchEndIndex = typedSentenceData
    ? Math.min(batchStartIndex + 4, typedSentenceData.total_sentences)
    : batchStartIndex + 4;

  const sentenceIndicesToFetch = Array.from(
    { length: batchEndIndex - batchStartIndex + 1 },
    (_, i) => batchStartIndex + i
  );

  const batchUrl = `/api/assisted-reader/fetch-window?documentId=${documentId}&startIndex=${batchStartIndex}&count=5`;
  const { data: batchData, isLoading: isBatchLoading } = useQuery<any>({
    queryKey: [batchUrl],
    enabled: !!documentId && !!user?.id && batchInitialized,
    staleTime: Infinity,
    refetchInterval: (query) => query.state.data?.pending ? 1500 : false,
    retry: (failureCount, err) => err instanceof ParsingPendingError && failureCount < 60,
    retryDelay: 1500,
  });

  // One authenticated request now returns the whole page in display order.
  const alignedBatchSentences = (batchData?.sentences || []).map((sentence: any) =>
    sentence ? transformSentenceData(sentence) as SentenceData : undefined
  );
  const batchSentences = alignedBatchSentences.filter(Boolean) as SentenceData[];
  const selectedSentenceReady = !!alignedBatchSentences[selectedPositionInBatch - 1];
  const isSingleSelectedLoading = !selectedSentenceReady && (isBatchLoading || !!batchData?.pending);

  // The reader waits only for the sentence on screen, so page load isn't held
  // up by its neighbors — the rest of the batch streams in behind it.
  const sentencesToRender = alignedBatchSentences as SentenceData[];
  // One loading state covers the whole approach to the first sentence: the
  // document lookup, placing the batch window on the resume index, and the
  // fetch of the sentence itself. The reader chrome renders throughout and the
  // shimmer holds the sentence's slot, so opening a document is a single
  // continuous state rather than three that swap places.
  const showLoadingState =
    isLoading || !typedSentenceData || !batchInitialized || isSingleSelectedLoading;
  const showEmptyState = !showLoadingState && !selectedSentenceReady;

  // Read by the keyboard handler, which is registered once per render cycle and
  // would otherwise act on a sentence that is not on screen yet.
  const controlsLockedRef = useRef(false);
  controlsLockedRef.current = showLoadingState;

  // Synchronous mirror of sentencesToRender for the word-by-word handlers, which
  // are wrapped in useCallback and would otherwise close over a stale array.
  const sentencesToRenderRef = useRef<SentenceData[]>([]);
  sentencesToRenderRef.current = sentencesToRender as SentenceData[];

  // Handle TTS audio playback
  const playAudioRef = useRef<() => void>(() => {});
  const playAudio = async () => {
    const targetSentenceIndex = batchStartIndex + selectedPositionInBatch - 1;

    if (!user?.id || !documentId) {
      return;
    }

    // If audio is currently playing, pause it
    if (currentAudio && isPlayingAudio) {
      currentAudio.pause();
      setIsPlayingAudio(false);
      return;
    }

    // If audio is paused, resume it — a second before where it stopped, so the
    // word the pause landed in the middle of is heard whole. See
    // TTS_RESUME_REWIND_S.
    if (currentAudio && !isPlayingAudio) {
      try {
        currentAudio.currentTime = Math.max(0, currentAudio.currentTime - TTS_RESUME_REWIND_S);
      } catch (_) { /* not seekable yet — resume where it is */ }
      currentAudio.play();
      setIsPlayingAudio(true);
      return;
    }

    // Otherwise, load and play new audio
    setIsLoadingAudio(true);
    setAudioError(null);

    try {
      const selectedSentence = sentencesToRenderRef.current[selectedPositionInBatch - 1];
      const audioBlob = await fetchSentenceAudioBlob(
        user.id,
        documentId,
        targetSentenceIndex,
        selectedSentence?.content_hash,
        selectedSentence?.sentence_language,
      );
      const audioBlobUrl = URL.createObjectURL(audioBlob);
      const audio = new Audio(audioBlobUrl);

      audio.onplay = () => setIsPlayingAudio(true);
      audio.onended = () => {
        setIsPlayingAudio(false);
        setCurrentAudio(null);
        URL.revokeObjectURL(audioBlobUrl);
        setCurrentAudioUrl(null);
      };
      audio.onerror = () => {
        setIsPlayingAudio(false);
        setAudioError('Audio playback failed');
        setCurrentAudio(null);
        URL.revokeObjectURL(audioBlobUrl);
        setCurrentAudioUrl(null);
      };

      setCurrentAudio(audio);
      setCurrentAudioUrl(audioBlobUrl);
      await audio.play();
    } catch (error) {
      console.error('Audio error:', error);
      setAudioError('Failed to load audio');
    } finally {
      setIsLoadingAudio(false);
    }
  };

  // Keep playAudioRef current so the Space hotkey always calls the latest version
  playAudioRef.current = playAudio;

  // Stop and clear the current sentence's audio when navigating to a
  // different sentence, so the "play" button starts the new sentence
  // instead of resuming/continuing the old one.
  const clearAudioForNavigation = useCallback(() => {
    const audio = currentAudio;
    const url = currentAudioUrl;
    if (!audio) return;

    audio.onplay = null;
    audio.onended = null;
    audio.onerror = null;
    try { audio.pause(); } catch (_) {}
    if (url) URL.revokeObjectURL(url);

    setCurrentAudio(null);
    setCurrentAudioUrl(null);
    setIsPlayingAudio(false);
  }, [currentAudio, currentAudioUrl]);

  // ---------- Word-by-word navigator ----------

  // The word stepped onto while the previous one is still speaking. Stepping
  // quickly through a line should read the line, so the new word waits its turn
  // instead of cutting the current one off. `wordAudioSeqRef` invalidates an
  // in-flight resolve once something newer has taken over.
  const queuedWordRef = useRef<WordLookup | null>(null);
  const wordAudioSeqRef = useRef(0);
  const startWordAudioRef = useRef<(lookup: WordLookup) => void>(() => {});

  const stopWordAudio = useCallback(() => {
    wordAudioSeqRef.current++;
    queuedWordRef.current = null;
    if (wordAudioRef.current) {
      try { wordAudioRef.current.pause(); } catch (_) {}
      wordAudioRef.current = null;
    }
  }, []);

  // Resolved through lib/word-audio, which reads the React Query entry the
  // pop-up already filled for this word. This used to refetch
  // /api/forvo/pronunciations from scratch on every play and only then start
  // downloading the audio, which is why the navigator lagged so far behind
  // the pop-up's own speaker button.
  const startWordAudio = useCallback(async (lookup: WordLookup) => {
    const seq = ++wordAudioSeqRef.current;
    const playQueued = () => {
      const next = queuedWordRef.current;
      queuedWordRef.current = null;
      if (next) startWordAudioRef.current(next);
    };
    const audio = await playWordAudio(queryClient, lookup.word, lookup.language, () => {
      if (wordAudioSeqRef.current !== seq) return;
      wordAudioRef.current = null;
      playQueued();
    });
    if (wordAudioSeqRef.current !== seq) {
      // Something newer started while this one was resolving.
      if (audio) { try { audio.pause(); } catch (_) {} }
      return;
    }
    wordAudioRef.current = audio;
    // A word with no audio at all must not strand the one queued behind it.
    if (!audio) playQueued();
  }, [queryClient]);
  startWordAudioRef.current = startWordAudio;

  const clearWordSelection = useCallback(() => {
    stopWordAudio();
    setWordSelection(null);
  }, [stopWordAudio]);

  // A word's pop-up opened or closed. Opening claims the selection; closing
  // gives it up only if it is still the open word's, because stepping from one
  // word to the next closes the old panel after the new one has already
  // claimed it.
  const handleWordPopupToggle = useCallback(
    (position: number, index: number, open: boolean) => {
      if (open) {
        setWordSelection({ position, index });
        return;
      }
      const current = wordSelectionRef.current;
      if (current && current.position === position && current.index === index) {
        clearWordSelection();
      }
    },
    [clearWordSelection],
  );

  const wordLookupAt = useCallback(
    (sentence: SentenceData | undefined, index: number | null) => wordLookupFor(sentence, index, user),
    [user],
  );

  // Navigable word indices for a given sentence — skips user-blocked words and
  // non-words, matching the extension's behavior.
  const getNavigableWordIndices = useCallback((sentence: SentenceData | undefined): number[] => {
    if (!sentence?.surface_form_start_char?.length) return [];
    const out: number[] = [];
    for (let i = 0; i < sentence.surface_form_start_char.length; i++) {
      if (sentence.is_non_word?.[i]) continue;
      if (sentence.is_blocked?.[i]) continue;
      out.push(i);
    }
    return out;
  }, []);

  // Which word one arrow press lands on. With no pop-up open either arrow
  // opens the sentence's first word — the pair reads as "start here, then step
  // on" rather than as two ends of the line — and from there they step forward
  // and back one word at a time, within whichever sentence the open pop-up
  // belongs to.
  const moveWord = useCallback((delta: number) => {
    const current = wordSelectionRef.current;
    const position = current?.position ?? selectedPositionInBatch;
    const sentence = sentencesToRenderRef.current[position - 1];
    const navs = getNavigableWordIndices(sentence);
    if (!navs.length) return;
    let target: number;
    if (!current) {
      target = navs[0];
    } else {
      const pos = navs.indexOf(current.index);
      const startPos = pos === -1 ? (delta > 0 ? -1 : navs.length) : pos;
      const nextPos = Math.max(0, Math.min(navs.length - 1, startPos + delta));
      if (nextPos === startPos) return;
      target = navs[nextPos];
    }
    setWordSelection({ position, index: target });
    // Landing on a word opens its pop-up (the isSelectedForWordNav effect in
    // WordSegment) but does not speak it — audio only plays on an explicit
    // request (the speaker button or the Space hotkey).
  }, [selectedPositionInBatch, getNavigableWordIndices]);

  // The word the navigator is currently on, as (word, language) — the same
  // pair the pop-up looks up, so both hit one cache entry.
  const selectedWordLookup = useCallback(() => {
    if (!wordSelection) return null;
    return wordLookupAt(
      sentencesToRenderRef.current[wordSelection.position - 1],
      wordSelection.index,
    );
  }, [wordLookupAt, wordSelection]);

  // The speaker button and the Space hotkey are an explicit "say it again", so
  // they cut whatever is playing rather than queueing behind it.
  const playSelectedWord = useCallback(async () => {
    const lookup = selectedWordLookup();
    if (!lookup) return;
    stopWordAudio();
    startWordAudio(lookup);
  }, [selectedWordLookup, stopWordAudio, startWordAudio]);

  // Warm the audio the moment the navigator lands on a word, so pressing play
  // costs nothing. Stops at Forvo on purpose — see prefetchWordAudio.
  useEffect(() => {
    const lookup = selectedWordLookup();
    if (!lookup) return;
    prefetchWordAudio(queryClient, lookup.word, lookup.language);
  }, [selectedWordLookup, queryClient]);

  // Strict local-audio pipeline: current sentence TTS, current word clips,
  // then (and only then) following sentence TTS and following word clips.
  const audioPrefetchGenerationRef = useRef(0);
  useEffect(() => {
    const current = sentencesToRenderRef.current[selectedPositionInBatch - 1];
    if (!current || !user?.id || !documentId) return;

    const generation = ++audioPrefetchGenerationRef.current;
    const currentIndex = batchStartIndex + selectedPositionInBatch - 1;
    const following = sentencesToRenderRef.current
      .slice(selectedPositionInBatch)
      .filter((sentence): sentence is SentenceData => !!sentence);
    const audioLookupsFor = (sentence: SentenceData) =>
      (sentence.surface_form_start_char ?? [])
        .map((_, index) => sentence.is_non_word?.[index] ? null : wordLookupAt(sentence, index));
    const currentLookups = audioLookupsFor(current);
    const followingLookups = following.flatMap((sentence) =>
      audioLookupsFor(sentence),
    );

    const lazy = (fn: () => void) => {
      const ric = (window as unknown as {
        requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => void;
      }).requestIdleCallback;
      if (typeof ric === "function") ric(fn, { timeout: 2000 });
      else window.setTimeout(fn, 0);
    };

    void (async () => {
      try {
        // Foreground barrier: sentence bytes first, then every first-choice
        // word clip. No following-sentence work begins before both finish.
        await fetchSentenceAudioBlob(
          user.id,
          documentId,
          currentIndex,
          current.content_hash,
          current.sentence_language,
        );
        if (generation !== audioPrefetchGenerationRef.current) return;
        await prefetchSentenceAudio(queryClient, currentLookups);
        if (generation !== audioPrefetchGenerationRef.current) return;

        lazy(() => void (async () => {
          if (generation !== audioPrefetchGenerationRef.current) return;
          // Lazy phase preserves the same ordering: all sentence TTS, then words.
          await Promise.all(following.map((sentence) =>
            fetchSentenceAudioBlob(
              user.id,
              documentId,
              sentence.sentence_index,
              sentence.content_hash,
              sentence.sentence_language,
            ),
          ));
          if (generation !== audioPrefetchGenerationRef.current) return;
          await prefetchSentenceAudio(queryClient, followingLookups);
          if (generation === audioPrefetchGenerationRef.current) {
            pruneWordAudio([...currentLookups, ...followingLookups]);
          }
        })().catch(() => {}));
      } catch (error) {
        console.error("Failed to prefetch current sentence audio", error);
      }
    })();

    return () => {
      if (audioPrefetchGenerationRef.current === generation) {
        audioPrefetchGenerationRef.current++;
      }
    };
  }, [
    selectedPositionInBatch,
    batchData,
    batchStartIndex,
    wordLookupAt,
    queryClient,
    user?.id,
    documentId,
  ]);

  // Helper to update reading progress asynchronously
  const updateReadingProgressAsync = (sentenceIndex: number, shouldUpdateProgress: boolean = false) => {
    if (!user?.id || !documentId || !shouldUpdateProgress) return;

    fetch('/api/assisted-reader/progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ documentId, sentenceIndex }),
    })
      .catch(err => console.error('Failed to update reading progress:', err));
  };

  // Multi-sentence mode navigation
  const goToNextSentenceInBatch = () => {
    if (selectedPositionInBatch < sentenceIndicesToFetch.length) {
      // Move to next sentence within batch
      clearAudioForNavigation();
      const newPosition = selectedPositionInBatch + 1;
      setSelectedPositionInBatch(newPosition);

      // Update reading progress in background (moving forward)
      const newSentenceIndex = batchStartIndex + newPosition - 1;
      updateReadingProgressAsync(newSentenceIndex, true);
    } else {
      // At end of batch, go to next page
      goToNextPage();
    }
  };

  const goToPreviousSentenceInBatch = () => {
    if (selectedPositionInBatch > 1) {
      // Move to previous sentence within batch (don't update reading progress when going backward)
      clearAudioForNavigation();
      setSelectedPositionInBatch(selectedPositionInBatch - 1);
    } else {
      // At start of batch, go to previous page
      goToPreviousPage();
    }
  };

  const goToNextPage = async () => {
    const totalSentences = typedSentenceData?.total_sentences || 0;
    const nextBatchStart = batchEndIndex + 1;
    if (nextBatchStart <= totalSentences) {
      // Submit stats for the current batch (forward-only, first time only)
      if (!countedBatches.has(batchStartIndex) && batchSentences.length > 0) {
        const batchCharCount = batchSentences.reduce((sum, s) => {
          const text = s?.sentence_display || '';
          return sum + (typeof text === 'string' ? text.length : 0);
        }, 0);
        const batchSentenceCount = batchSentences.length;

        // Accumulate batch stats into refs
        accumulatedSecondsRef.current += currentSentenceSecondsRef.current;
        charactersReadRef.current += batchCharCount;
        sentencesCompletedRef.current += batchSentenceCount;

        setAccumulatedSeconds(prev => prev + currentSentenceSeconds);
        setCharactersRead(prev => prev + batchCharCount);
        setSentencesCompleted(prev => prev + batchSentenceCount);

        // Mark this batch as counted
        setCountedBatches(prev => new Set(prev).add(batchStartIndex));

        console.log(`📊 Batch ${batchStartIndex}: +${batchSentenceCount} sentences, +${batchCharCount} chars, +${currentSentenceSecondsRef.current}s`);

        await submitStats();
      }

      clearAudioForNavigation();

      // Reset sentence timer for the new page
      setCurrentSentenceSeconds(0);
      currentSentenceSecondsRef.current = 0;

      setBatchStartIndex(nextBatchStart);
      setSelectedPositionInBatch(1);
      setTranslationVisibility([false, false, false, false, false, false]);

      // Update reading progress to first sentence of new page (moving forward)
      updateReadingProgressAsync(nextBatchStart, true);
    }
  };

  const goToPreviousPage = () => {
    const newBatchStart = Math.max(1, batchStartIndex - 5);
    if (newBatchStart < batchStartIndex) {
      clearAudioForNavigation();
      setBatchStartIndex(newBatchStart);
      const newBatchEnd = Math.min(newBatchStart + 4, typedSentenceData?.total_sentences || newBatchStart);
      const newBatchSize = newBatchEnd - newBatchStart + 1;
      setSelectedPositionInBatch(newBatchSize);
      setTranslationVisibility([false, false, false, false, false, false]);

      // Don't update reading progress when going backward
    }
  };

  const toggleTranslationForSelected = () => {
    const index = selectedPositionInBatch - 1;
    setTranslationVisibility(prev => {
      const newVisibility = [...prev];
      newVisibility[index] = !newVisibility[index];
      return newVisibility;
    });
  };

  // Handle keyboard navigation
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      // Every shortcut below acts on the sentence on screen, so they are inert
      // while it is still loading — same state the dimmed dock is showing.
      if (controlsLockedRef.current) return;
      // Typing into a field (the fast-forward dialog) is not a shortcut.
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;

      // 'P' or 'A' plays audio for the currently hovered word
      if (event.key === 'p' || event.key === 'P' || event.key === 'a' || event.key === 'A') {
        if (hoveredWordPlayRef.current) {
          event.preventDefault();
          hoveredWordPlayRef.current();
          return;
        }
      }

      // Space or 'R' plays/pauses the sentence TTS — but while a word's pop-up
      // is open, Space plays that word instead.
      if (event.key === ' ' || event.key === 'r' || event.key === 'R') {
        event.preventDefault();
        if (selectedWordIndex !== null) {
          playSelectedWord();
        } else {
          playAudioRef.current();
        }
        return;
      }

      // Up/Down for sentence navigation (automatically handles page transitions)
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        goToPreviousSentenceInBatch();
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        goToNextSentenceInBatch();
      } else if (event.key === 'ArrowLeft' && (wordByWord || selectedWordIndex !== null)) {
        // With a pop-up open the arrows step off it; with the navigator on and
        // nothing open they start at the sentence's first word. Either way
        // they never reach for a word without one of those two being true.
        event.preventDefault();
        moveWord(-1);
      } else if (event.key === 'ArrowRight' && (wordByWord || selectedWordIndex !== null)) {
        event.preventDefault();
        moveWord(1);
      } else if (event.key === 't' || event.key === 'T') {
        event.preventDefault();
        toggleTranslationForSelected();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedPositionInBatch, batchStartIndex, currentSentenceIndex, typedSentenceData, translationVisibility, wordByWord, selectedWordIndex, moveWord, playSelectedWord]);

  // Clear the word selection whenever the active sentence changes or the
  // toggle is turned off — mirrors the extension's _clearWordSelection on
  // sentence change.
  useEffect(() => {
    clearWordSelection();
  }, [selectedPositionInBatch, batchStartIndex, clearWordSelection]);

  useEffect(() => {
    if (!wordByWord) clearWordSelection();
  }, [wordByWord, clearWordSelection]);

  // Set initial sentence index from API response
  useEffect(() => {
    if (typedSentenceData && (currentSentenceIndex === null || typedSentenceData.sentence_index !== currentSentenceIndex)) {
      setCurrentSentenceIndex(typedSentenceData.sentence_index);
    }
  }, [typedSentenceData]);

  // The current absolute position is also used by stats and re-parsing.
  const currentAbsoluteIndex = batchStartIndex + selectedPositionInBatch - 1;

  // Re-parse the sentence on screen: throw away its stored tokenization,
  // glosses and readings and have Gemini produce them again. The parse row is
  // shared by everyone reading this text, so there is no per-user copy to
  // repair — this is the only way to fix a bad one, which is why it is a
  // deliberate, one-sentence-at-a-time button rather than anything automatic.
  const reparseMutation = useMutation({
    mutationFn: async () => {
      const response = await fetch('/api/assisted-reader/reparse-sentence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: user?.id,
          documentId,
          sentenceIndex: currentAbsoluteIndex,
        }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body?.message || 'Failed to re-parse sentence');
      }
      return response.json();
    },
    onSuccess: () => {
      // The old parse is gone server-side; drop the cached copy of it so the
      // sentence repaints from the new one.
      queryClient.invalidateQueries({
        queryKey: [batchUrl],
      });
      toast({ title: 'Sentence re-parsed', description: 'Words and translation were regenerated.' });
    },
    onError: (error: Error) => {
      toast({
        title: 'Re-parse failed',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  // Fast-forward: jump to the first sentence containing a pasted string, so a
  // table of contents or front matter can be skipped in one move. The search
  // is a plain string match server-side — no parse, no quota.
  const jumpMutation = useMutation({
    mutationFn: async (text: string) => {
      const response = await fetch('/api/assisted-reader/find-sentence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ documentId, text }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(body?.message || 'Failed to search the document');
      }
      return body as { sentenceIndex: number; matchCount: number };
    },
    onSuccess: ({ sentenceIndex, matchCount }) => {
      clearAudioForNavigation();
      clearWordSelection();
      const batchStart = Math.floor((sentenceIndex - 1) / 5) * 5 + 1;
      setBatchStartIndex(batchStart);
      setSelectedPositionInBatch(sentenceIndex - batchStart + 1);
      setTranslationVisibility([false, false, false, false, false, false]);
      setCurrentSentenceSeconds(0);
      currentSentenceSecondsRef.current = 0;
      updateReadingProgressAsync(sentenceIndex, true);
      setShowJump(false);
      setJumpText('');
      setJumpError(null);
      toast({
        title: `Jumped to sentence ${sentenceIndex}`,
        description: matchCount > 1
          ? `First of ${matchCount} sentences containing that text.`
          : undefined,
      });
    },
    onError: (error: Error) => {
      setJumpError(error.message);
    },
  });

  const submitJump = () => {
    if (!jumpText.trim() || jumpMutation.isPending) return;
    setJumpError(null);
    jumpMutation.mutate(jumpText);
  };

  useEffect(() => {
    if (!user?.id || !documentId || !typedSentenceData) return;

    const totalSentences = typedSentenceData.total_sentences;
    const pageStarts = [batchStartIndex - 5, batchStartIndex + 5]
      .filter(start => start >= 1 && start <= totalSentences);

    const timer = setTimeout(() => {
      for (const start of pageStarts) {
        queryClient.prefetchQuery({
          queryKey: [`/api/assisted-reader/fetch-window?documentId=${documentId}&startIndex=${start}&count=5`],
          staleTime: Infinity,
        });
      }
    }, 300);

    return () => clearTimeout(timer);
  }, [batchStartIndex, user?.id, documentId, typedSentenceData, queryClient]);

  // Load user preferences for hide_underline on mount
  useEffect(() => {
    const loadPreferences = async () => {
      if (user?.id) {
        const selectedLanguage = user.lastLanguage || "Japanese";

        try {
          const response = await fetch(`/api/user-preferences/${user.id}/${selectedLanguage}`);
          if (response.ok) {
            const prefs = await response.json();
            setHideUnderline(prefs.hide_underline === "YES");
            setHideReading(prefs.hide_reading === "YES");
            setWordByWord(prefs.word_by_word === "YES");
            setReaderPauseAudioOnPopup(prefs.reader_pause_audio_on_popup === "YES");
          } else if (response.status === 404) {
            setHideUnderline(false);
            setHideReading(false);
            setWordByWord(false);
            setReaderPauseAudioOnPopup(false);
          }
        } catch (error) {
          console.error('Failed to load user preferences:', error);
          setHideUnderline(false);
          setHideReading(false);
          setWordByWord(false);
          setReaderPauseAudioOnPopup(false);
        }
      }
    };

    loadPreferences();

    const handleHideUnderlineChanged = (event: CustomEvent) => {
      setHideUnderline(event.detail);
    };

    const handleHideReadingChanged = (event: CustomEvent) => {
      setHideReading(event.detail);
    };

    const handleWordByWordChanged = (event: CustomEvent) => {
      setWordByWord(event.detail);
    };

    const handleReaderPauseAudioOnPopupChanged = (event: CustomEvent) => {
      setReaderPauseAudioOnPopup(!!event.detail);
    };

    const handleReaderTextSizeChanged = (event: CustomEvent) => {
      applyReaderTextScale(event.detail);
    };

    window.addEventListener('hideUnderlineChanged', handleHideUnderlineChanged as EventListener);
    window.addEventListener('hideReadingChanged', handleHideReadingChanged as EventListener);
    window.addEventListener('wordByWordChanged', handleWordByWordChanged as EventListener);
    window.addEventListener('readerPauseAudioOnPopupChanged', handleReaderPauseAudioOnPopupChanged as EventListener);
    window.addEventListener('readerTextSizeChanged', handleReaderTextSizeChanged as EventListener);

    return () => {
      window.removeEventListener('hideUnderlineChanged', handleHideUnderlineChanged as EventListener);
      window.removeEventListener('hideReadingChanged', handleHideReadingChanged as EventListener);
      window.removeEventListener('wordByWordChanged', handleWordByWordChanged as EventListener);
      window.removeEventListener('readerPauseAudioOnPopupChanged', handleReaderPauseAudioOnPopupChanged as EventListener);
      window.removeEventListener('readerTextSizeChanged', handleReaderTextSizeChanged as EventListener);
    };
  }, [user]);

  // Initialize batch position from saved sentence when document first loads.
  // `batchInitialized` is both the "only once" guard (it must not re-run after
  // manual navigation) and the gate the batch queries wait on — the window and
  // the flag are set in the same commit, so the batch never fetches or paints
  // against the default window.
  useEffect(() => {
    if (batchInitialized || currentSentenceIndex === null) return;

    const batchSize = 5;
    const batchStart = Math.floor((currentSentenceIndex - 1) / batchSize) * batchSize + 1;
    const positionInBatch = currentSentenceIndex - batchStart + 1;

    setBatchStartIndex(batchStart);
    setSelectedPositionInBatch(positionInBatch);
    setBatchInitialized(true);
  }, [currentSentenceIndex, batchInitialized]);

  // Reset timer when sentence changes
  useEffect(() => {
    if (currentSentenceIndex !== null) {
      setCurrentSentenceSeconds(0);
      currentSentenceSecondsRef.current = 0;
    }
  }, [currentSentenceIndex]);

  // Track user activity for inactivity detection
  useEffect(() => {
    const recordActivity = () => {
      lastActivityRef.current = Date.now();
    };

    document.addEventListener('click', recordActivity);
    document.addEventListener('keydown', recordActivity);
    document.addEventListener('touchstart', recordActivity);

    return () => {
      document.removeEventListener('click', recordActivity);
      document.removeEventListener('keydown', recordActivity);
      document.removeEventListener('touchstart', recordActivity);
    };
  }, []);

  // Activity-aware timer: only counts when user was active within last 30 seconds
  useEffect(() => {
    const INACTIVITY_TIMEOUT = 30_000; // 30 seconds in ms

    const interval = setInterval(() => {
      const timeSinceActivity = Date.now() - lastActivityRef.current;
      if (timeSinceActivity < INACTIVITY_TIMEOUT) {
        setCurrentSentenceSeconds(prev => prev + 1);
        currentSentenceSecondsRef.current += 1;
      }
    }, 1000);

    return () => clearInterval(interval);
  }, [currentSentenceIndex]);

  // Submit stats to API. Reads from refs (not state) to avoid stale closure issues.
  const submitStats = async () => {
    if (!user?.id || sentencesCompletedRef.current === 0) {
      return; // Nothing to submit
    }

    const totalSeconds = accumulatedSecondsRef.current + currentSentenceSecondsRef.current;
    const chars = charactersReadRef.current;
    const sentences = sentencesCompletedRef.current;

    if (totalSeconds === 0 && chars === 0 && sentences === 0) {
      return; // Don't submit if no meaningful data
    }

    try {
      const today = isoDate(new Date()); // the local day, as the Stats page draws it

      console.log(`📤 Submitting stats: ${sentences} sentences, ${chars} chars, ${totalSeconds}s`);

      const language = typedSentenceData?.sentence_language || (user as any)?.lastLanguage || 'Japanese';

      const response = await fetch(`/api/user/${user.id}/daily-stats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: today,
          readSentences: sentences,
          readCharacters: chars,
          readingSeconds: totalSeconds,
          language
        })
      });

      if (response.ok) {
        console.log(`✅ Stats submitted successfully`);
        // Reset both refs and state after successful submission
        accumulatedSecondsRef.current = 0;
        charactersReadRef.current = 0;
        sentencesCompletedRef.current = 0;
        setAccumulatedSeconds(0);
        setCharactersRead(0);
        setSentencesCompleted(0);
      } else {
        console.error('Failed to submit stats:', await response.text());
      }
    } catch (error) {
      console.error('Error submitting stats:', error);
    }
  };

  // Cleanup audio when sentence changes or component unmounts
  useEffect(() => {
    return () => {
      if (currentAudio) {
        currentAudio.pause();
        setIsPlayingAudio(false);
      }
      if (currentAudioUrl) {
        URL.revokeObjectURL(currentAudioUrl);
      }
    };
  }, [currentSentenceIndex]);

  // Cleanup audio on component unmount
  useEffect(() => {
    return () => {
      if (currentAudio) {
        currentAudio.pause();
      }
      if (currentAudioUrl) {
        URL.revokeObjectURL(currentAudioUrl);
      }
    };
  }, []);

  if (!user) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-center">
          <p className="text-muted-foreground">Please log in to access the reader.</p>
        </div>
      </div>
    );
  }

  if (!documentId) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-center">
          <p className="text-muted-foreground">Invalid document ID.</p>
          <Link href="/r">
            <Button className="mt-4">
              <ArrowLeft className="w-4 h-4 mr-2" />
              Back to Library
            </Button>
          </Link>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-center">
          <p className="text-red-500 mb-4">Error loading document</p>
          <Link href="/r">
            <Button>
              <ArrowLeft className="w-4 h-4 mr-2" />
              Back to Library
            </Button>
          </Link>
        </div>
      </div>
    );
  }

  // No full-page loading return here on purpose. The reader shell renders
  // straight away and everything that depends on the document read is either
  // optional-chained or skeletoned below, so the page never swaps layouts
  // while the first sentence is on its way.
  return (
    <TooltipProvider>
      <div className="min-h-screen bg-background text-foreground">
        {/* Header - Hidden in focus mode */}
        {!focusMode && (
          <div className="sticky top-0 z-30 bg-card/80 backdrop-blur-sm">
            <div className="container mx-auto px-4 py-3 flex items-center justify-between">
              <Link href="/r">
                <Button variant="ghost" size="sm" data-testid="button-back-library">
                  <ArrowLeft className="w-4 h-4 mr-2" />
                  Library
                </Button>
              </Link>

              <div className="text-center flex-1">
                {typedSentenceData ? (
                  <>
                    <h1 className="font-serif text-sm font-semibold text-foreground" data-testid="text-document-title">
                      {typeof typedSentenceData?.document_title === 'string'
                        ? typedSentenceData.document_title
                        : 'Document'}
                    </h1>
                    <p className="text-xs text-muted-foreground" data-testid="text-progress">
                      Sentence {batchStartIndex + selectedPositionInBatch - 1} of {typedSentenceData?.total_sentences || 0}
                    </p>
                  </>
                ) : (
                  /* Title and position both come from the document read, so
                     they wipe in alongside the sentence rather than showing a
                     placeholder title and "Sentence 1 of 0". */
                  <div className="flex flex-col items-center gap-1.5 py-1" aria-hidden="true">
                    <div className="reader-skeleton h-[15px] w-40 max-w-[50vw]" />
                    <div className="reader-skeleton h-[11px] w-24 max-w-[35vw]" />
                  </div>
                )}
              </div>

              <div className="flex items-center gap-2">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => reparseMutation.mutate()}
                      disabled={reparseMutation.isPending}
                      className="w-10 h-10 p-0 focus-visible:ring-0 focus-visible:ring-offset-0"
                      aria-label="Re-parse this sentence"
                      data-testid="button-reparse-sentence"
                    >
                      <Bot className={`w-4 h-4 ${reparseMutation.isPending ? 'animate-pulse' : ''}`} />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-[240px]">
                    Re-parse and re-translate this sentence. Discards the stored
                    words, readings and translations and generates them again.
                  </TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => { setJumpError(null); setShowJump(true); }}
                      className="w-10 h-10 p-0 focus-visible:ring-0 focus-visible:ring-offset-0"
                      aria-label="Jump to text"
                      data-testid="button-jump-to-text"
                    >
                      <FastForward className="w-4 h-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-[240px]">
                    Skip ahead to the first sentence containing a passage you
                    paste, past a table of contents or front matter.
                  </TooltipContent>
                </Tooltip>

                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowHelp(true)}
                  className="w-10 h-10 p-0 focus-visible:ring-0 focus-visible:ring-offset-0"
                  aria-label="Help"
                >
                  <HelpCircle className="w-4 h-4" />
                </Button>

                {/* PC only: a phone's reader already has the whole screen, and
                    its toolbar has no room for a sixth control. */}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={toggleFullscreen}
                  className="hidden w-10 h-10 p-0 focus-visible:ring-0 focus-visible:ring-offset-0 [@media(pointer:fine)]:inline-flex"
                  aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
                  title={fullscreen ? 'Exit fullscreen (Esc)' : 'Fullscreen'}
                  data-testid="button-toggle-fullscreen"
                >
                  {fullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
                </Button>

                {/* Space held for the header toggle below, which paints in its
                    own fixed layer rather than in this row. */}
                <div className="w-10 h-10" aria-hidden="true" />
              </div>
            </div>
            {/* The header's only divider, so it lives in the sticky header and
                stays put when a long page scrolls. The outer box repeats the
                main column's measure, so the bar lines up with the text. */}
            <div className="container mx-auto max-w-4xl px-4">
              <div className="h-1 w-full rounded-full bg-muted">
                <div
                  className="h-1 rounded-full bg-primary transition-all duration-300"
                  style={{ width: `${typedSentenceData?.progress_percentage || 0}%` }}
                  data-testid="progress-bar"
                />
              </div>
            </div>
          </div>
        )}

        {/* Header toggle. It lives in a fixed layer that reproduces the header
            row's own container and padding, so it sits in exactly the same
            place whether the header is showing or hidden — as its own element
            inside the header it jumped to the viewport corner the moment the
            header went away. The double chevron is the same glyph the video
            surfaces collapse behind (`DOUBLE_CHEVRON_SVG` in
            `extension/content.js` is lucide's ChevronsDown, path for path);
            it points up while the header is showing and down once it is
            hidden, so the icon always shows what clicking it will do. */}
        <div className="fixed inset-x-0 top-0 z-40 pointer-events-none">
          <div className="container mx-auto px-4 py-3 flex justify-end">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setFocusMode(!focusMode)}
              className={`pointer-events-auto w-10 h-10 p-0 hover:bg-transparent focus-visible:ring-0 focus-visible:ring-offset-0 ${
                focusMode ? 'opacity-30 hover:opacity-100 transition-opacity' : ''
              }`}
              aria-label={focusMode ? 'Show header' : 'Hide header'}
              title={focusMode ? 'Show header' : 'Hide header'}
              data-testid="button-toggle-header"
            >
              {focusMode ? <ChevronsDown className="w-4 h-4" /> : <ChevronsUp className="w-4 h-4" />}
            </Button>
          </div>
        </div>

        {/* Main Content */}
        <div className={`container mx-auto px-4 pb-8 max-w-4xl ${focusMode ? "pt-8" : "pt-16"}`}>
          {showLoadingState ? (
            <SentenceSkeleton />
          ) : showEmptyState ? (
            <div className="text-center py-16">
              <p className="text-muted-foreground">No sentences available</p>
            </div>
          ) : (
            <MultiSentenceView
              sentences={sentencesToRender}
              selectedPosition={selectedPositionInBatch}
              translationVisibility={translationVisibility}
              hideUnderline={hideUnderline}
              hideReading={hideReading}
              singleMode
              userId={user?.id}
              user={user}
              onToggleTranslation={toggleTranslationForSelected}
              selectedWordIndex={selectedWordIndex}
              selectedWordPosition={wordSelection?.position ?? null}
              onWordPopupToggle={handleWordPopupToggle}
              pauseAudioOnPopup={readerPauseAudioOnPopup}
              onWordPopupOpened={() => {
                if (currentAudio) {
                  currentAudio.pause();
                  setIsPlayingAudio(false);
                }
              }}
            />
          )}

          {audioError && (
            <p className="text-sm text-red-500 text-center mt-4">{audioError}</p>
          )}
        </div>

        <BottomNavigationBar
          disabled={showLoadingState}
          isPlayingAudio={isPlayingAudio}
          isLoadingAudio={isLoadingAudio}
          currentAudio={currentAudio}
          onMoveUp={goToPreviousSentenceInBatch}
          onMoveDown={goToNextSentenceInBatch}
          onPlayPause={playAudio}
          onToggleTranslation={toggleTranslationForSelected}
          wordByWord={wordByWord}
          hasWordSelection={selectedWordIndex !== null}
          onPrevWord={() => moveWord(-1)}
          onNextWord={() => moveWord(1)}
          onPlaySelectedWord={playSelectedWord}
        />
      </div>

      {/* Fast-forward Modal */}
      <Dialog open={showJump} onOpenChange={(open) => { setShowJump(open); if (!open) setJumpError(null); }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Jump to text</DialogTitle>
            <DialogDescription>
              Paste a passage from where you want to start reading. The reader
              jumps to the first sentence that contains it exactly.
            </DialogDescription>
          </DialogHeader>
          <ul className="list-disc pl-5 space-y-1 text-sm text-muted-foreground">
            <li>Copy a phrase from the first real paragraph, not a chapter title — titles also appear in the table of contents.</li>
            <li>Longer phrases are more precise. Spacing differences are ignored.</li>
          </ul>
          <form
            onSubmit={(e) => { e.preventDefault(); submitJump(); }}
            className="space-y-3"
          >
            <Textarea
              value={jumpText}
              onChange={(e) => { setJumpText(e.target.value); if (jumpError) setJumpError(null); }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  submitJump();
                }
              }}
              placeholder="Paste text from the document…"
              rows={4}
              className="border-ui-border-soft"
              autoFocus
              data-testid="input-jump-text"
            />
            {jumpError && (
              <p className="text-sm text-muted-foreground" role="alert" data-testid="text-jump-error">
                {jumpError}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="soft" onClick={() => setShowJump(false)}>
                Cancel
              </Button>
              <Button
                type="submit"
                className="rounded-xl"
                disabled={!jumpText.trim() || jumpMutation.isPending}
                data-testid="button-jump-submit"
              >
                {jumpMutation.isPending ? 'Searching…' : 'Jump'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Help Modal */}
      {showHelp && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-50" onClick={() => setShowHelp(false)}>
          <Card className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border-transparent bg-background shadow-ui-elevated" onClick={(e) => e.stopPropagation()}>
            <CardHeader className="flex flex-row items-center justify-end space-y-0 pb-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setShowHelp(false)}
                className="h-8 w-8 p-0"
              >
                <X className="h-4 w-4" />
              </Button>
            </CardHeader>
            <CardContent className="space-y-4">
              <div>
                <p className="text-sm font-medium mb-3 flex items-center gap-2">
                  <Keyboard className="h-4 w-4 text-primary" />
                  Keyboard Shortcuts
                </p>
                <div className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm text-muted-foreground">
                  <div className="flex items-center gap-2">
                    <kbd className="px-1.5 py-0.5 text-xs bg-ui-button-soft rounded-md font-mono">Space</kbd>
                    <span>/ </span>
                    <kbd className="px-1.5 py-0.5 text-xs bg-ui-button-soft rounded-md font-mono">R</kbd>
                    <span>Play / pause sentence</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <kbd className="px-1.5 py-0.5 text-xs bg-ui-button-soft rounded-md font-mono">T</kbd>
                    <span>Toggle translation</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <kbd className="px-1.5 py-0.5 text-xs bg-ui-button-soft rounded-md font-mono">P</kbd>
                    <span>/ </span>
                    <kbd className="px-1.5 py-0.5 text-xs bg-ui-button-soft rounded-md font-mono">A</kbd>
                    <span>Play hovered word audio</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <kbd className="px-1.5 py-0.5 text-xs bg-ui-button-soft rounded-md font-mono">↑ ↓</kbd>
                    <span>Previous / next sentence</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <kbd className="px-1.5 py-0.5 text-xs bg-ui-button-soft rounded-md font-mono">← →</kbd>
                    <span>Previous / next word (opens its pop-up)</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <kbd className="px-1.5 py-0.5 text-xs bg-ui-button-soft rounded-md font-mono">Space</kbd>
                    <span>Play the open word, or the sentence</span>
                  </div>
                </div>
              </div>
              <div className="pt-2 space-y-4">
                <p className="text-sm font-medium">How to Use</p>
                <p className="text-muted-foreground leading-relaxed">
                  Suggested study method for a beginner is below. Do not force yourself to memorize specific words while reading content: your brain is very good at picking up patterns overtime through volume of exposure and seeing the same word across varied contexts! Trust that you'll learn this language the same as your native language, through immersing yourself in information that you find genuinely interesting.
                </p>
                <ol className="list-decimal list-inside space-y-2 text-muted-foreground leading-relaxed">
                  <li>Click the audio button to listen to the sentence as a whole</li>
                  <li>Click each word to explore its general meaning in the sentence</li>
                  <li>Think to yourself — do you understand the gist of this sentence? Optionally, click the translation button to see the sentence's meaning</li>
                  <li>Listen to the sentence one more time overall before moving to the next sentence</li>
                </ol>
              </div>
            </CardContent>
          </Card>
        </div>
      )}
    </TooltipProvider>
  );
}

export default DocumentReader;
