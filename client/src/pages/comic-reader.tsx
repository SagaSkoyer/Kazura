/* The Comics reader — one volume from the library, at /comics/read/:id.
 *
 * The library (`pages/comics.tsx`, `@/lib/comic-library`) holds the volume on
 * this device; this page opens it at the page the reader last stopped on and
 * saves the page on every turn, the way the document reader resumes a book.
 *
 * A port of Fushi's manga reader (github.com/hajisensai/Fushi), its OCR-and-
 * tap half:
 *
 *   1. Each page is read by Google Lens through the app — the desktop
 *      companion or the Android app, never kazura.io (`@/lib/comic-ocr`).
 *      Lens's answer is parsed into blocks of text with a box for every
 *      character (`@/lib/comic-lens`, the port of Fushi's
 *      `google_lens_protocol.dart`).
 *   2. Those character boxes are laid over the page, transparent, the way
 *      Fushi's `manga_overlay_html.dart` lays out `.ocr-char` spans: absolute,
 *      in percentages of the page, so they scale with it.
 *   3. A tap lands on one character. Fushi scans forward from it for the
 *      longest dictionary match; here the block's text is cut by the same
 *      local tokenizer the Quick Reader paints from (`@/lib/local-tokenize`),
 *      and the tap selects the token around that character. That keeps a
 *      comic's words cut exactly where the reader and the video surfaces cut
 *      them, and gives the lemma — which is what the dictionaries are keyed
 *      by. Fushi's own scan is kept as the fallback for a block the tokenizer
 *      could not cut (an analyzer still downloading).
 *
 * The pop-up is the word, its pronunciation and the user's dictionaries —
 * `WordEntries`, the Dictionary page's card. There is no meaning-in-context:
 * that is a gloss of the sentence, bought per sentence, and an OCR'd bubble
 * has no `sentences` row to buy it against. Nothing on this page reaches the
 * model or writes to the database.
 *
 * Only offered inside the two apps (the sidebar's Comics row is gated on
 * `comicOcrAvailable()`); reached on the plain website it says why it cannot
 * read pages here.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useRoute } from "wouter";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  RotateCw,
  Settings,
  FolderSearch,
  Maximize2,
  Minimize2,
  GraduationCap,
  Check,
  EyeOff,
  Pickaxe,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useAuth } from "@/contexts/AuthContext";
import {
  comicOcrAvailable,
  describeComicOcrError,
  readComicPage,
  type ComicPage,
} from "@/lib/comic-ocr";
import { isAndroidApp } from "@/lib/android-app";
import type { PageSource } from "@/lib/comic-archive";
import { tokenAt } from "@/lib/comic-tap";
import {
  MissingFileError,
  getVolume,
  openVolume,
  relinkVolume,
  saveProgress,
  type ComicVolume,
} from "@/lib/comic-library";
import { pickComicFiles } from "@/lib/comic-files";
import {
  loadLemmasInBackground,
  localParse,
  prepareLocalTokenization,
  type LocalParse,
} from "@/lib/local-tokenize";
import {
  ingestUserWordsRow,
  localToggle,
  resolveLocalLemmas,
  useWordStates,
  wordStatesKey,
  wordStatusFor,
} from "@/lib/word-states";
import { useToast } from "@/hooks/use-toast";
import { wrapTargetInSentence } from "@/pages/document-reader";
import { dictionaryPresence } from "@/lib/dictionary-store";
import { ComicsUnavailable } from "@/pages/comics";
import { WordEntries, keysFor, lookupFirstHit, type WordMatch } from "@/components/word-entries";

type PageState =
  | { status: "reading" }
  | { status: "error"; message: string }
  | { status: "ready"; page: ComicPage; parses: (LocalParse | null)[] };

/** A selected word: its block, and the UTF-16 span of the block's text. */
/** A selected word: its block, the UTF-16 span of the block's text, and its
 *  token in the block's local parse (null when the dictionary scan found it). */
type Selection = { block: number; start: number; end: number; token: number | null };

export type MineState = "idle" | "working" | "done";

/* The longest Fushi's fallback scan tries, in characters. Longer than any
 * dictionary headword a speech bubble is likely to hold; each length is one
 * memoized lookup. */
const SCAN_MAX_CHARS = 10;

const READING_DIRECTION_KEY = "kazura_comics_rtl";
const FIT_WIDTH_KEY = "kazura_comics_fit_width";
const TAP_ZONES_KEY = "kazura_comics_tap_zones";

/* Fushi's page-turn gesture (`manga_overlay_html.dart`, `page_turn_animation.
 * dart`): the page follows the drag, and the turn commits past a quarter of
 * the width or on a fling faster than 0.6 px/ms; otherwise it springs back.
 * Dragging towards an end with no page beyond it is damped to 30%. */
const SWIPE_SLOP = 8;
const COMMIT_FRACTION = 0.25;
const FLING_PX_PER_MS = 0.6;
const FLING_MIN_PX = 24;
const EDGE_DAMPING = 0.3;
const TURN_MS = 180;
/* Fushi's left/right tap zones: the outer quarter on each side. */
const TAP_ZONE = 0.25;


function readFlag(key: string, fallback: boolean): boolean {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : value === "1";
  } catch {
    return fallback;
  }
}

function writeFlag(key: string, value: boolean) {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    /* a preference, not state */
  }
}

/* Fushi's lookup: from the tapped character forward, the longest run any
 * installed dictionary has a headword for. Used only for a block the
 * tokenizer could not cut. Stops at whitespace, which no headword spans. */
async function longestMatch(text: string, offset: number): Promise<{ start: number; end: number; match: WordMatch } | null> {
  const rest = text.slice(offset).split(/\s/)[0];
  const chars = Array.from(rest).slice(0, SCAN_MAX_CHARS);
  for (let length = chars.length; length >= 1; length--) {
    const candidate = chars.slice(0, length).join("");
    const { key, results } = await lookupFirstHit(keysFor({ surface: candidate, lemma: "" }));
    if (results.length) {
      return {
        start: offset,
        end: offset + candidate.length,
        match: { surface: candidate, lemma: candidate, matchedKey: key, results },
      };
    }
  }
  return null;
}

export default function ComicReader() {
  const { user } = useAuth();
  const language = user?.lastLanguage || "Japanese";
  const available = useMemo(() => comicOcrAvailable(), []);
  const [, params] = useRoute("/comics/read/:id");
  const volumeId = params?.id ?? "";
  const [volume, setVolume] = useState<ComicVolume | null>(null);

  /* Every page of the open volume, each read only when it is wanted: a loose
     image is its own file, an archive page a slice of the archive. */
  const [sources, setSources] = useState<PageSource[]>([]);
  const [urls, setUrls] = useState<Record<number, string>>({});
  /* null while opening; a sentence when the volume could not be opened. */
  const [openError, setOpenError] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const [pages, setPages] = useState<Record<number, PageState>>({});
  const [rightToLeft, setRightToLeft] = useState(() => readFlag(READING_DIRECTION_KEY, true));
  const [fitWidth, setFitWidth] = useState(() => readFlag(FIT_WIDTH_KEY, isAndroidApp()));
  const [selection, setSelection] = useState<Selection | null>(null);
  const [match, setMatch] = useState<WordMatch | null>(null);
  const [panelAnchor, setPanelAnchor] = useState<DOMRect | null>(null);
  const [hasDictionaries, setHasDictionaries] = useState<boolean | null>(null);

  const pageBox = useRef<HTMLDivElement>(null);
  /* Bumped when another volume is opened in this page (a route change), so a
     read still out for the last one does not land on this one's page. */
  const volumeRef = useRef(0);
  const lookupRef = useRef(0);

  useEffect(() => {
    void dictionaryPresence().then(setHasDictionaries);
  }, []);

  /* Object URLs for the page on screen and the next one, made as they are
     wanted — a 200-page archive is not unpacked to open it — and released
     with the volume. */
  const urlsRef = useRef<Record<number, string>>({});
  useEffect(() => {
    const volume = volumeRef.current;
    for (const pageIndex of [index, index + 1]) {
      const source = sources[pageIndex];
      if (!source || urlsRef.current[pageIndex]) continue;
      urlsRef.current[pageIndex] = "pending";
      source.blob().then(
        (blob) => {
          if (volume !== volumeRef.current) return;
          const url = URL.createObjectURL(blob);
          urlsRef.current[pageIndex] = url;
          setUrls((current) => ({ ...current, [pageIndex]: url }));
        },
        () => {
          if (volume === volumeRef.current) delete urlsRef.current[pageIndex];
        },
      );
    }
  }, [sources, index]);
  useEffect(
    () => () => {
      for (const url of Object.values(urlsRef.current)) if (url !== "pending") URL.revokeObjectURL(url);
      urlsRef.current = {};
    },
    [sources],
  );

  const closePanel = useCallback(() => {
    lookupRef.current += 1;
    setSelection(null);
    setMatch(null);
    setPanelAnchor(null);
  }, []);

  /* A file that moved since it was added: the volume is known, its bytes are
     not, and Locate file points it at the new place without losing the page. */
  const [missingVolume, setMissingVolume] = useState<ComicVolume | null>(null);
  const [locating, setLocating] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const locateFile = async () => {
    if (!missingVolume) return;
    setLocating(true);
    try {
      const files = await pickComicFiles(missingVolume.kind === "archive" ? "files" : "folder");
      if (!files.length) return;
      await relinkVolume(missingVolume.id, files);
      setReloadKey((key) => key + 1);
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : "That file could not be used.");
    } finally {
      setLocating(false);
    }
  };

  /* Open the volume from the library, at the page last read. */
  useEffect(() => {
    let cancelled = false;
    volumeRef.current += 1;
    closePanel();
    setPages({});
    setUrls({});
    setSources([]);
    setVolume(null);
    setOpenError(null);
    setMissingVolume(null);
    (async () => {
      let stored: ComicVolume | null = null;
      try {
        stored = await getVolume(volumeId);
        if (!stored) throw new Error("This volume is not in the library on this device.");
        const opened = await openVolume(stored);
        if (cancelled) return;
        setVolume(stored);
        setIndex(Math.min(stored.lastPage, Math.max(opened.length - 1, 0)));
        setSources(opened);
        /* Opening counts as reading: the library's "New!" goes, and the
           volume moves to the top. */
        void saveProgress(stored.id, stored.lastPage);
      } catch (error) {
        if (cancelled) return;
        if (error instanceof MissingFileError && stored) setMissingVolume(stored);
        setOpenError(error instanceof Error ? error.message : "This volume could not be opened.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [volumeId, closePanel, reloadKey]);

  /* Every turn is saved, so Continue in the library lands on this page. */
  useEffect(() => {
    if (!volume || !sources.length) return;
    const timer = setTimeout(() => void saveProgress(volume.id, index), 250);
    return () => clearTimeout(timer);
  }, [volume, sources.length, index]);

  /* ---- Reading pages: the one on screen, then the next ---- */

  const readPage = useCallback(
    async (pageIndex: number) => {
      const source = sources[pageIndex];
      if (!source) return;
      const volume = volumeRef.current;
      setPages((current) => ({ ...current, [pageIndex]: { status: "reading" } }));
      try {
        const page = await readComicPage(await source.blob(), language);
        /* The block texts are cut by the local tokenizer, so a tap can find
           the word around a character. `ready: false` (an analyzer still
           downloading) leaves the parses empty, and taps fall back to the
           dictionary scan rather than to ICU fragments. */
        const lines = page.blocks.map((block) => block.text);
        const state = await prepareLocalTokenization(language, lines);
        const parses = state.ready ? lines.map((line) => localParse(line, language)) : lines.map(() => null);
        if (volume !== volumeRef.current) return;
        setPages((current) => ({ ...current, [pageIndex]: { status: "ready", page, parses } }));
        /* The whitespace languages: the lemma table arrives on its own and
           folds the stand-in surface forms into lemmas in place. */
        void loadLemmasInBackground(language).then((ready) => {
          if (!ready || volume !== volumeRef.current) return;
          for (const parse of parses) resolveLocalLemmas(parse, language, undefined);
        });
      } catch (error) {
        if (volume !== volumeRef.current) return;
        setPages((current) => ({
          ...current,
          [pageIndex]: { status: "error", message: describeComicOcrError(error) },
        }));
      }
    },
    [sources, language],
  );

  useEffect(() => {
    if (!available || !sources.length) return;
    if (!pages[index]) {
      void readPage(index);
      return;
    }
    /* One page ahead, once this one is in — so turning the page is instant
       and Lens is never asked for more than two at a time. */
    if (pages[index].status === "ready" && index + 1 < sources.length && !pages[index + 1]) {
      void readPage(index + 1);
    }
  }, [available, sources.length, index, pages, readPage]);

  /* ---- Turning pages ---- */

  const go = useCallback(
    (delta: number) => {
      setIndex((current) => {
        const next = Math.min(Math.max(current + delta, 0), Math.max(sources.length - 1, 0));
        if (next !== current) closePanel();
        return next;
      });
    },
    [sources.length, closePanel],
  );

  /* Fullscreen: the page alone on the screen, the way Fushi's hidden chrome
     reads — a faint button to come back, the page number in a corner. The
     whole document goes fullscreen rather than the page's element, so the
     pop-up and the dictionary menu (portalled to <body>) still show; the
     reader is then laid over the app as a fixed layer. Where the browser
     refuses fullscreen the layer alone still gives the full window. */
  const [immersive, setImmersive] = useState(false);
  const enterImmersive = useCallback(async () => {
    setImmersive(true);
    try {
      if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
    } catch {
      /* the layer is enough */
    }
  }, []);
  const exitImmersive = useCallback(async () => {
    setImmersive(false);
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
    } catch {
      /* already out */
    }
  }, []);
  useEffect(() => {
    /* Esc and the system's own back gesture leave fullscreen without us. */
    const onChange = () => {
      if (!document.fullscreenElement) setImmersive(false);
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);
  useEffect(() => {
    if (!immersive) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, [immersive]);
  useEffect(
    () => () => {
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    },
    [],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!sources.length) return;
      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (event.key === "Escape") {
        if (match) closePanel();
        else if (immersive) void exitImmersive();
      }
      if (event.key === "f" || event.key === "F") void (immersive ? exitImmersive() : enterImmersive());
      /* A manga is read right to left, so its "next" is the left arrow. */
      if (event.key === "ArrowLeft") go(rightToLeft ? 1 : -1);
      if (event.key === "ArrowRight") go(rightToLeft ? -1 : 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sources.length, go, rightToLeft, closePanel, match, immersive, enterImmersive, exitImmersive]);

  /* ---- Turning by hand: the drag, the tap zones, fullscreen ---- */

  /* The drag in progress. `axis` locks once the pointer passes the slop, so a
     vertical scroll of a fitted-width page is never read as a turn. */
  const swipe = useRef<{
    x: number;
    y: number;
    lastX: number;
    lastT: number;
    vx: number;
    axis: "x" | "y" | null;
    moved: boolean;
  } | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [dragX, setDragX] = useState(0);
  const [dragAnimating, setDragAnimating] = useState(false);
  const [tapZones, setTapZones] = useState(() => readFlag(TAP_ZONES_KEY, true));

  /* Dragging content left reveals the page to its right: the next page left
     to right, the previous one right to left — Fushi's mirror, and the same
     one the arrow buttons draw. */
  const deltaForDrag = useCallback((dx: number) => ((dx < 0) !== rightToLeft ? 1 : -1), [rightToLeft]);
  const hasPage = useCallback((delta: number) => index + delta >= 0 && index + delta < sources.length, [index, sources.length]);

  const animateDrag = (to: number, then?: () => void) => {
    setDragAnimating(true);
    setDragX(to);
    window.setTimeout(() => {
      setDragAnimating(false);
      then?.();
    }, TURN_MS);
  };

  /* Slide the page out the way it was dragged, turn, and slide the new one
     in from the other side. */
  const turnByDrag = (dx: number) => {
    const width = stage.current?.clientWidth || window.innerWidth;
    const delta = deltaForDrag(dx);
    const sign = dx < 0 ? -1 : 1;
    animateDrag(sign * width, () => {
      go(delta);
      setDragX(-sign * width * 0.35);
      requestAnimationFrame(() => requestAnimationFrame(() => animateDrag(0)));
    });
  };

  const onStagePointerDown = (event: React.PointerEvent) => {
    if (event.button !== 0 || dragAnimating) return;
    swipe.current = { x: event.clientX, y: event.clientY, lastX: event.clientX, lastT: performance.now(), vx: 0, axis: null, moved: false };
  };

  const onStagePointerMove = (event: React.PointerEvent) => {
    const drag = swipe.current;
    if (!drag) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    const now = performance.now();
    drag.vx = (event.clientX - drag.lastX) / Math.max(1, now - drag.lastT);
    drag.lastX = event.clientX;
    drag.lastT = now;
    if (!drag.axis) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_SLOP) return;
      drag.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      drag.moved = true;
    }
    if (drag.axis !== "x") return;
    setDragX(hasPage(deltaForDrag(dx)) ? dx : dx * EDGE_DAMPING);
  };

  const onStagePointerUp = (event: React.PointerEvent) => {
    const drag = swipe.current;
    if (!drag) return;
    if (drag.axis === "x") {
      const dx = event.clientX - drag.x;
      const width = stage.current?.clientWidth || window.innerWidth;
      const towards = dx < 0 ? -drag.vx : drag.vx;
      const commit = Math.abs(dx) > COMMIT_FRACTION * width || (Math.abs(dx) >= FLING_MIN_PX && towards > FLING_PX_PER_MS);
      if (commit && hasPage(deltaForDrag(dx))) turnByDrag(dx);
      else animateDrag(0);
    }
    /* Let the click that follows this pointerup see `moved` first. */
    window.setTimeout(() => {
      swipe.current = null;
    }, 0);
  };

  /* A tap that is not on a word: the outer quarters turn the page (mirrored
     for right to left, as Fushi's left/right layout is), the middle closes
     the pop-up. An open pop-up is closed first rather than turned past. */
  const onStageClick = (event: React.MouseEvent) => {
    if (swipe.current?.moved) return;
    if (match) {
      closePanel();
      return;
    }
    if (!tapZones || !stage.current) return;
    const rect = stage.current.getBoundingClientRect();
    const fraction = (event.clientX - rect.left) / Math.max(1, rect.width);
    if (fraction < TAP_ZONE) go(rightToLeft ? 1 : -1);
    else if (fraction > 1 - TAP_ZONE) go(rightToLeft ? -1 : 1);
  };


  /* ---- Tapping a word ---- */

  const current = pages[index];
  const ready = current?.status === "ready" ? current : null;

  const selectAt = useCallback(
    async (blockIndex: number, offset: number, anchor: DOMRect) => {
      if (!ready) return;
      const block = ready.page.blocks[blockIndex];
      const parse = ready.parses[blockIndex];
      const run = ++lookupRef.current;
      const token = tokenAt(parse, offset);

      if (token !== null && parse) {
        const surface = parse.surface_forms[token];
        const lemma = parse.base_forms[token] || surface;
        const span = {
          block: blockIndex,
          start: parse.surface_form_start_char[token],
          end: parse.surface_form_end_char[token],
          token,
        };
        setSelection(span);
        setPanelAnchor(anchor);
        setMatch({ surface, lemma, matchedKey: null, results: null });
        const { key, results } = await lookupFirstHit(keysFor({ surface, lemma }));
        if (run !== lookupRef.current) return;
        setMatch({ surface, lemma, matchedKey: key, results });
        return;
      }

      /* A character the parse calls a non-word (punctuation) opens nothing. */
      if (parse && token === null) return;

      const glyph = Array.from(block.text.slice(offset))[0] || "";
      setSelection({ block: blockIndex, start: offset, end: offset + glyph.length, token: null });
      setPanelAnchor(anchor);
      setMatch({ surface: glyph, lemma: glyph, matchedKey: null, results: null });
      const found = await longestMatch(block.text, offset);
      if (run !== lookupRef.current) return;
      if (found) {
        setSelection({ block: blockIndex, start: found.start, end: found.end, token: null });
        setMatch(found.match);
      } else {
        setMatch({ surface: glyph, lemma: glyph, matchedKey: null, results: [] });
      }
    },
    [ready],
  );

  /* ---- Mining ----
   *
   * A mined card is saved against its sentence's `sentences` row, and an OCR'd
   * bubble has none — the rule is never to let a save invent one. So the
   * Pickaxe does what the Quick Reader does for a locally cut line: it buys
   * the bubble's gloss (`/api/quick-reader/gloss-sentence`, metered, cache-
   * first, with the tokens already on screen), which writes the shared row,
   * and then saves against it. Only a press spends, and a bubble someone has
   * glossed before is free. The card's image is the bubble, cut from the page.
   */
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [mineState, setMineState] = useState<MineState>("idle");
  useEffect(() => setMineState("idle"), [selection?.block, selection?.start, selection?.end]);

  const cropBlock = useCallback(
    async (blockIndex: number): Promise<string | null> => {
      const img = pageBox.current?.querySelector("img");
      const block = ready?.page.blocks[blockIndex];
      if (!img || !block || !img.naturalWidth) return null;
      const W = img.naturalWidth;
      const H = img.naturalHeight;
      /* The bubble and some of the panel around it, so the card shows who
         is speaking rather than a slip of text. The margin is a share of the
         text's LONGER side, in pixels: a vertical column is tall and narrow,
         and a margin taken from its own width would crop to the column. */
      const bw = block.w * W;
      const bh = block.h * H;
      const margin = Math.max(bw, bh) * 0.35;
      const x = Math.max(0, block.x * W - margin);
      const y = Math.max(0, block.y * H - margin);
      const w = Math.min(W - x, bw + margin * 2);
      const h = Math.min(H - y, bh + margin * 2);
      const scale = Math.min(1, 900 / Math.max(w, h));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.drawImage(img, x, y, w, h, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.88);
      return dataUrl.slice(dataUrl.indexOf(",") + 1);
    },
    [ready],
  );

  const mine = useCallback(async () => {
    if (!ready || !selection || selection.token === null || !user?.id || !match) return;
    const block = ready.page.blocks[selection.block];
    const parse = ready.parses[selection.block];
    if (!parse) return;
    setMineState("working");
    try {
      const glossResponse = await fetch("/api/quick-reader/gloss-sentence", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sentence: block.text,
          language,
          userId: user.id,
          sentenceIndex: 1,
          totalSentences: 1,
          /* A bubble stands alone: no prior context, so the same bubble in
             another volume or another reader is the same cached row. */
          priorContext: [],
          tokens: parse.surface_forms.slice(),
          baseForms: parse.base_forms.slice(),
        }),
      });
      if (!glossResponse.ok) {
        const message = (await glossResponse.json().catch(() => null))?.message;
        throw new Error(message || "This bubble could not be glossed.");
      }
      const glossed = await glossResponse.json();
      if (!glossed?.sentence_id) throw new Error("No sentence was saved for this bubble.");
      /* On a cache hit the row's own tokens come back, which can be cut
         differently from ours — so the word is found by where it sits. */
      const starts: number[] = glossed.surface_form_start_char || [];
      const ends: number[] = glossed.surface_form_end_char || [];
      let i = starts.findIndex((start, k) => selection.start >= start && selection.start < ends[k]);
      if (i < 0) i = selection.token;
      const lemma = parse.base_forms[selection.token] || match.lemma;
      const surface = parse.surface_forms[selection.token] || match.surface;
      const entry = match.results?.[0]?.entries?.[0];
      const dictionaryDefinition = entry
        ? entry.senses.map((sense) => (sense.gloss || []).join("; ")).filter(Boolean).join(" / ")
        : "";
      const image = await cropBlock(selection.block);
      const saveResponse = await fetch("/api/user-sentences/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: user.id,
          sentenceId: glossed.sentence_id,
          language,
          targetBaseWord: lemma,
          targetSurfaceForm: surface,
          savedSentenceTarget: wrapTargetInSentence(block.text, selection.start, selection.end),
          targetTranslation: glossed.word_translation?.[i] || "",
          dictionaryDefinition,
          sentenceTranslation: glossed.sentence_translation || "",
          targetReading: glossed.word_readings?.[i] || "",
          minedCard: image
            ? { id: crypto.randomUUID?.() ?? `${Date.now()}`, imageB64: image, imageName: "comic.jpg" }
            : undefined,
        }),
      });
      if (!saveResponse.ok) {
        const message = (await saveResponse.json().catch(() => null))?.message;
        throw new Error(message || "The card could not be saved.");
      }
      setMineState("done");
      queryClient.invalidateQueries({ queryKey: ["/api/user-sentences"] });
      toast({ title: "Mined", description: `${lemma} and its bubble are in your saved sentences.` });
    } catch (error) {
      setMineState("idle");
      toast({
        title: "Couldn\u2019t mine this word",
        description: error instanceof Error ? error.message : String(error),
        variant: "destructive",
      });
    }
  }, [ready, selection, user?.id, match, language, cropBlock, queryClient, toast]);

  const onCharTap = (event: React.MouseEvent<HTMLSpanElement>, blockIndex: number, offset: number) => {
    event.stopPropagation();
    if (swipe.current?.moved) return;
    if (selection && selection.block === blockIndex && offset >= selection.start && offset < selection.end) {
      closePanel();
      return;
    }
    void selectAt(blockIndex, offset, event.currentTarget.getBoundingClientRect());
  };

  /* Re-anchor the panel to the selected word's own cells once they repaint,
     so it sits by the whole word rather than by the character tapped. */
  useEffect(() => {
    if (!selection || !pageBox.current) return;
    const cells = pageBox.current.querySelectorAll<HTMLElement>(".comic-char.-selected");
    if (!cells.length) return;
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    cells.forEach((cell) => {
      const r = cell.getBoundingClientRect();
      left = Math.min(left, r.left);
      top = Math.min(top, r.top);
      right = Math.max(right, r.right);
      bottom = Math.max(bottom, r.bottom);
    });
    setPanelAnchor(new DOMRect(left, top, right - left, bottom - top));
  }, [selection]);

  /* ---- Rendering ---- */

  if (!available) return <ComicsUnavailable />;

  const total = sources.length;
  const pageLabel = total ? `${index + 1} / ${total}` : "";
  const leftLabel = rightToLeft ? "Next page" : "Previous page";
  const rightLabel = rightToLeft ? "Previous page" : "Next page";
  /* The arrow on the left always points left; what it means follows the
     reading direction. */
  const leftDelta = rightToLeft ? 1 : -1;
  const rightDelta = -leftDelta;

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-3">
      <div className="flex min-w-0 items-center gap-2">
        <Link href="/comics">
          {/* "Comics", not "Library": the sidebar's Library row is the Read
              library, and two buttons of one name on one screen go to two
              places. */}
          <Button variant="ghost" size="sm" className="-ml-2 shrink-0" title="Back to the Comics library">
            <ChevronLeft className="mr-1 h-4 w-4" />
            Comics
          </Button>
        </Link>
        <h2 className="min-w-0 flex-1 truncate text-2xl font-semibold leading-none tracking-tight">
          {volume?.title ?? missingVolume?.title ?? (openError ? "Comics" : "")}
        </h2>
        {total > 0 && (
          <Button
            variant="ghost"
            size="icon"
            className="shrink-0"
            aria-label="Fullscreen"
            title="Fullscreen (F)"
            onClick={() => void enterImmersive()}
          >
            <Maximize2 className="h-4 w-4" />
          </Button>
        )}
        {/* Reading options, behind a cog like the video surfaces' settings
            rather than always on screen. Remembered on this device. */}
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="icon" className="shrink-0" aria-label="Reading options" title="Reading options">
              <Settings className="h-4 w-4" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-72 p-0">
            <div className="divide-y divide-border text-sm">
              <label className="flex cursor-pointer items-center justify-between gap-4 px-4 py-3">
                <span>
                  <span className="block font-medium">Right to left</span>
                  <span className="block text-xs text-muted-foreground">Manga order: the left arrow, the left side and a rightward drag go forward.</span>
                </span>
                <Switch
                  checked={rightToLeft}
                  onCheckedChange={(checked) => {
                    setRightToLeft(checked);
                    writeFlag(READING_DIRECTION_KEY, checked);
                  }}
                />
              </label>
              <label className="flex cursor-pointer items-center justify-between gap-4 px-4 py-3">
                <span>
                  <span className="block font-medium">Fit width</span>
                  <span className="block text-xs text-muted-foreground">Fill the width and scroll, rather than fit the whole page on screen.</span>
                </span>
                <Switch
                  checked={fitWidth}
                  onCheckedChange={(checked) => {
                    setFitWidth(checked);
                    writeFlag(FIT_WIDTH_KEY, checked);
                  }}
                />
              </label>
              <label className="flex cursor-pointer items-center justify-between gap-4 px-4 py-3">
                <span>
                  <span className="block font-medium">Tap the sides to turn</span>
                  <span className="block text-xs text-muted-foreground">The outer quarter on each side turns the page; dragging the page always does.</span>
                </span>
                <Switch
                  checked={tapZones}
                  onCheckedChange={(checked) => {
                    setTapZones(checked);
                    writeFlag(TAP_ZONES_KEY, checked);
                  }}
                />
              </label>
            </div>
          </PopoverContent>
        </Popover>
      </div>

      {total > 0 && hasDictionaries === false && (
        <p className="text-sm text-muted-foreground">
          No dictionaries installed on this device — add one under Settings → Dictionaries.
        </p>
      )}

      {openError && (
        <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
          <span>{openError}</span>
          {missingVolume ? (
            <Button variant="outline" size="sm" disabled={locating} onClick={() => void locateFile()}>
              {locating ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <FolderSearch className="mr-2 h-4 w-4" />}
              Locate file
            </Button>
          ) : (
            <Link href="/comics" className="underline underline-offset-4">
              Back to the library
            </Link>
          )}
        </div>
      )}

      {!total && !openError && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Opening…
        </p>
      )}

      {total > 0 && (
        <>
          <div className="flex items-center justify-center gap-2">
            <Button variant="outline" size="icon" aria-label={leftLabel} title={leftLabel} onClick={() => go(leftDelta)}>
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <span className="min-w-[5rem] text-center text-sm tabular-nums text-muted-foreground">{pageLabel}</span>
            <Button variant="outline" size="icon" aria-label={rightLabel} title={rightLabel} onClick={() => go(rightDelta)}>
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>

          {/* Above the page, not under it: a fitted page fills the window, and
              a status below it — "Reading this page…", an error and its Try
              again — would be off-screen exactly when the page cannot be
              tapped and the reader needs to know why. */}
          <PageStatus state={current} onRetry={() => void readPage(index)} />

          <div
            ref={stage}
            className={
              immersive
                ? `comic-immersive fixed inset-0 z-40 flex justify-center bg-background ${fitWidth ? "items-start overflow-y-auto" : "items-center overflow-hidden"}`
                : "flex justify-center overflow-x-hidden"
            }
            style={{ touchAction: "pan-y pinch-zoom" }}
            onPointerDown={onStagePointerDown}
            onPointerMove={onStagePointerMove}
            onPointerUp={onStagePointerUp}
            onPointerCancel={() => {
              swipe.current = null;
              animateDrag(0);
            }}
            onClick={onStageClick}
          >
            <div
              ref={pageBox}
              className="comic-page relative inline-block select-none"
              style={{
                transform: dragX ? `translateX(${dragX}px)` : undefined,
                transition: dragAnimating ? `transform ${TURN_MS}ms cubic-bezier(.2,.7,.2,1)` : "none",
              }}
            >
              <img
                src={urls[index]}
                alt={`Page ${index + 1}`}
                draggable={false}
                className={
                  immersive
                    ? fitWidth
                      ? "block h-auto w-screen max-w-none"
                      : "block h-auto max-h-[100dvh] w-auto max-w-[100vw]"
                    : fitWidth
                      ? "block h-auto w-full max-w-full"
                      : "block h-auto max-h-[calc(100vh-13rem)] w-auto max-w-full"
                }
              />
              {ready &&
                ready.page.blocks.map((block, blockIndex) => (
                  /* The cells are empty spans, so the block carries its own
                     text for a screen reader. */
                  <div
                    key={blockIndex}
                    className="comic-block"
                    role="group"
                    aria-label={block.text}
                    data-vertical={block.vertical ? "1" : "0"}
                  >
                    {block.chars.map((cell) => {
                      const selected =
                        selection?.block === blockIndex && cell.start >= selection.start && cell.start < selection.end;
                      return (
                        <span
                          key={cell.start}
                          className={selected ? "comic-char -selected" : "comic-char"}
                          style={{
                            left: `${cell.x * 100}%`,
                            top: `${cell.y * 100}%`,
                            width: `${cell.w * 100}%`,
                            height: `${cell.h * 100}%`,
                          }}
                          onClick={(event) => onCharTap(event, blockIndex, cell.start)}
                        />
                      );
                    })}
                  </div>
                ))}
            </div>
          </div>

          {immersive && (
            <>
              {/* Fushi's hidden-chrome furniture: the one way back, faint
                  until reached for, and the page number in a corner. */}
              <button
                type="button"
                onClick={() => void exitImmersive()}
                aria-label="Exit fullscreen"
                title="Exit fullscreen (F)"
                className="fixed z-40 rounded-md bg-background/70 p-2 text-foreground opacity-40 transition-opacity hover:opacity-100 focus-visible:opacity-100"
                style={{
                  top: "calc(env(safe-area-inset-top, 0px) + 8px)",
                  right: "calc(env(safe-area-inset-right, 0px) + 8px)",
                }}
              >
                <Minimize2 className="h-5 w-5" />
              </button>
              <span
                className="pointer-events-none fixed z-40 rounded bg-background/70 px-2 py-0.5 text-xs tabular-nums text-muted-foreground"
                style={{
                  bottom: "calc(env(safe-area-inset-bottom, 0px) + 8px)",
                  left: "calc(env(safe-area-inset-left, 0px) + 8px)",
                }}
              >
                {pageLabel}
              </span>
              {current?.status !== "ready" && (
                <div
                  className="fixed left-1/2 z-40 -translate-x-1/2 rounded-md bg-background/85 px-3"
                  style={{ top: "calc(env(safe-area-inset-top, 0px) + 8px)" }}
                >
                  <PageStatus state={current} onRetry={() => void readPage(index)} />
                </div>
              )}
            </>
          )}
        </>
      )}

      {match && panelAnchor && (
        <WordPanel
          match={match}
          language={language}
          anchor={panelAnchor}
          onClose={closePanel}
          actions={
            <WordActions
              userId={user?.id}
              language={language}
              lemma={
                selection && selection.token !== null && ready?.parses[selection.block]
                  ? ready.parses[selection.block]!.base_forms[selection.token] || match.lemma
                  : match.matchedKey || match.lemma
              }
              canMine={selection?.token != null && !!user?.id}
              mineState={mineState}
              onMine={() => void mine()}
            />
          }
        />
      )}
    </div>
  );
}

/* One fixed-height row, present in every state, so the page under it does not
   jump when a read finishes. */
function PageStatus({ state, onRetry }: { state: PageState | undefined; onRetry: () => void }) {
  let content: React.ReactNode = null;
  if (!state || state.status === "reading") {
    content = (
      <>
        <Loader2 className="h-4 w-4 animate-spin" />
        Reading this page…
      </>
    );
  } else if (state.status === "error") {
    content = (
      <>
        <span>{state.message}</span>
        <Button variant="outline" size="sm" className="h-7" onClick={onRetry}>
          <RotateCw className="mr-2 h-3.5 w-3.5" />
          Try again
        </Button>
      </>
    );
  } else if (!state.page.blocks.length) {
    content = "No text found on this page.";
  }
  return (
    <div className="flex min-h-8 items-center justify-center gap-2 text-center text-sm text-muted-foreground" role="status">
      {content}
    </div>
  );
}

/* Learning, known and blocked — the reader's three, in the reader's order and
 * glyphs, written through the word-state store exactly as `WordSegment` does —
 * then the Pickaxe. */
export function WordActions({
  userId,
  language,
  lemma,
  canMine,
  mineState,
  onMine,
}: {
  userId?: number;
  language: string;
  lemma: string;
  canMine: boolean;
  mineState: MineState;
  onMine: () => void;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { data: wordStates } = useWordStates(userId, language);
  const status = wordStatusFor(wordStates, lemma) ?? { known: false, learning: false, blocked: false, preLearned: false };

  type ListType = "known" | "blocked" | "learning";
  const toggle = useMutation<any, Error, { listType: ListType }, { rollback: (() => void) | null }>({
    mutationFn: async ({ listType }) => {
      const response = await fetch("/api/user-words/toggle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, language, baseForm: lemma, listType }),
      });
      if (!response.ok) throw new Error("Failed to toggle word");
      return response.json();
    },
    onMutate: async ({ listType }) => {
      await queryClient.cancelQueries({ queryKey: wordStatesKey(userId, language) });
      return { rollback: localToggle(queryClient, userId, language, lemma, listType) };
    },
    onSuccess: (data) => ingestUserWordsRow(queryClient, userId, language, data?.user_words),
    onError: (_error, _vars, context) => {
      context?.rollback?.();
      toast({
        title: "Couldn\u2019t update word",
        description: "Your change wasn\u2019t saved. Please try again.",
        variant: "destructive",
      });
    },
  });
  const press = (listType: ListType) => {
    if (!userId || !lemma) return;
    toggle.mutate({ listType });
  };

  const iconButton = "rounded p-1 transition-colors hover:bg-muted disabled:cursor-not-allowed";
  return (
    <>
      <button type="button" className={iconButton} onClick={() => press("learning")}
        title={status.learning ? "Remove from learning" : "Mark as learning"} aria-pressed={status.learning}>
        <GraduationCap className="h-4 w-4" style={{ opacity: status.learning ? 1 : 0.3 }} />
      </button>
      <button type="button" className={iconButton} onClick={() => press("known")}
        title={status.known ? "Mark as unknown" : "Mark as known"} aria-pressed={status.known}>
        <Check className="h-4 w-4" style={{ opacity: status.known ? 1 : 0.3 }} />
      </button>
      <button type="button" className={iconButton} onClick={() => press("blocked")}
        title={status.blocked ? "Unblock word" : "Block word"} aria-pressed={status.blocked}>
        <EyeOff className="h-4 w-4" style={{ opacity: status.blocked ? 1 : 0.3 }} />
      </button>
      <button
        type="button"
        className={`${iconButton} ml-auto`}
        onClick={onMine}
        disabled={!canMine || mineState !== "idle"}
        title={
          !canMine
            ? "Mining needs this bubble's words to be cut first"
            : mineState === "done"
              ? "Mined"
              : mineState === "working"
                ? "Mining…"
                : "Mine word + bubble"
        }
      >
        {mineState === "working" ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <Pickaxe className="h-4 w-4" style={{ opacity: mineState === "done" ? 1 : canMine ? 0.3 : 0.15 }} />
        )}
      </button>
    </>
  );
}

/* The pop-up: the Dictionary page's card (word, pronunciation, entries),
 * floating at the word on every screen size — beside it where there is room,
 * otherwise below it or above it, whichever side has more space — and never
 * over the word it was opened from. */
export function WordPanel({
  match,
  language,
  anchor,
  onClose,
  actions,
}: {
  match: WordMatch;
  language: string;
  anchor: DOMRect;
  onClose: () => void;
  actions?: React.ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<React.CSSProperties>({ visibility: "hidden" });

  useEffect(() => {
    const element = panel.current;
    if (!element) return;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const margin = viewportWidth < 640 ? 8 : 12;
    const gap = 8;
    const width = Math.min(380, viewportWidth - margin * 2);
    /* scrollHeight, not offsetHeight: the last placement's maxHeight would
       otherwise cap the measurement of a longer entry. */
    const height = element.scrollHeight;
    const clampTop = (top: number) => Math.min(Math.max(top, margin), Math.max(margin, viewportHeight - height - margin));

    /* Beside the word: right of it, else left of it. */
    if (anchor.right + gap + width <= viewportWidth - margin) {
      setStyle({ left: anchor.right + gap, top: clampTop(anchor.top), width, maxHeight: viewportHeight - margin * 2 });
      return;
    }
    if (anchor.left - gap - width >= margin) {
      setStyle({ left: anchor.left - gap - width, top: clampTop(anchor.top), width, maxHeight: viewportHeight - margin * 2 });
      return;
    }
    /* Else below it or above it, centred on it, on the side with more room
       (below when it fits). A long entry scrolls inside the panel rather than
       covering the word. */
    const left = Math.min(Math.max(anchor.left + anchor.width / 2 - width / 2, margin), viewportWidth - width - margin);
    const below = viewportHeight - margin - (anchor.bottom + gap);
    const above = anchor.top - gap - margin;
    if (below >= height || below >= above) {
      setStyle({ left, top: anchor.bottom + gap, width, maxHeight: Math.max(below, 120) });
    } else {
      const maxHeight = Math.max(above, 120);
      setStyle({ left, top: anchor.top - gap - Math.min(height, maxHeight), width, maxHeight });
    }
  }, [anchor, match]);

  /* A pointer press outside the panel and outside the page's words closes it;
     a press on another word is that word's own tap. */
  useEffect(() => {
    const onDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target || panel.current?.contains(target)) return;
      if (target.closest(".comic-char") || target.closest("[data-dictionary-picker]")) return;
      onClose();
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [onClose]);

  return (
    <div
      ref={panel}
      className="fixed z-50 overflow-y-auto rounded-lg shadow-lg"
      style={style}
      onClick={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        onClick={onClose}
        className="absolute right-2 top-2 z-10 rounded p-1 text-foreground/40 transition-colors hover:bg-muted hover:text-foreground/80"
        aria-label="Close"
      >
        <X className="h-4 w-4" />
      </button>
      {match.results === null ? (
        <section className="flex items-center gap-2 rounded-lg border bg-card p-4 text-sm text-muted-foreground">
          <span className="font-reader text-2xl text-foreground">{match.surface}</span>
          <Loader2 className="h-4 w-4 animate-spin" />
        </section>
      ) : (
        <>
          <WordEntries match={match} language={language} linkToPage={false} actions={actions} floating />
          {match.results.length === 0 && (
            <p className="-mt-1 rounded-b-lg border border-t-0 bg-card px-4 pb-3 text-sm text-muted-foreground">
              No entry in your installed dictionaries.
            </p>
          )}
        </>
      )}
    </div>
  );
}
