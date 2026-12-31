/* The OCR Reader — a site in the top pane, the reader in the bottom one.
 *
 * Some text is pixels: a webtoon strip, a scanned page, a game. This surface
 * is the way into reading it, and it is two panes rather than a layer:
 *
 *   top       the host's BROWSE PANE, a native view of whatever site the
 *             reader navigated to. It is an ordinary browser — a single click
 *             is the site's, so menus, logins and the next-episode button all
 *             work with no mode to toggle.
 *   bottom    the READER PANE, which is this page: a chrome row, and under it
 *             the Quick Reader or the Dictionary, rendered as themselves.
 *
 * A box drawn round some text in the top pane comes back as a crop, is
 * recognised here, and its text is pushed into whichever of the two the toggle
 * is on. `@/lib/ocr-reader` is the host-neutral wire and
 * `desktop/src/shared/ocr-select.js` the gesture.
 *
 * NOTHING IS TAKEN FROM THE TOP PANE UNTIL THE CAMERA IS PRESSED. A click, a
 * drag and a scroll there are all the site's — which is what lets a strip be
 * scrolled, a carousel flicked and the page's own text selected — and the
 * chrome row's camera arms exactly one box. A mouse drag used to draw the box
 * directly, past a slop threshold, and that is the thing this surface took
 * away from reading with a mouse: every scroll of a strip was a crop. The
 * arming is now the whole gesture on every input device.
 *
 * ## What this page is NOT
 *
 * It is not a third reading surface. The Quick Reader and the Dictionary are
 * imported and rendered, not reimplemented — so the word pop-up, the
 * dictionaries, the word-state store, the free local parse and the ladder of
 * what costs a Gemini call are all exactly the site's, and follow the site. The
 * only thing this page adds is the chrome row and the crop. Do not grow
 * reading UI here; that is the same rule the desktop companion and the Android
 * app keep about their own windows.
 *
 * ## Why the panes are the HOST's and not this page's
 *
 * A browser cannot put a third-party site in an iframe it then screenshots, so
 * the top pane has to be a native view, which means the host owns both
 * rectangles and this page is sized into the bottom one. Its viewport IS the
 * reader pane. That is also why the divider is at the very top of this page:
 * it is the only edge of the pane this document can reach.
 *
 * Two consequences the divider and the chevron both live with, below: the
 * drag's position is reported as a FRACTION of this viewport and resolved by
 * the host (nothing here knows how many of its pixels one of ours is), and
 * whether the pane is collapsed is MEASURED here rather than read off the
 * fraction, because the fraction the host answers with at full collapse is
 * whatever share the chrome row happened to need.
 *
 * ONE SITE VIEW, RESIZED — never a second one. A second view of kazura.io
 * would stand up a second dictionary worker and fight the first for the
 * `kazura-dictionaries` OPFS pool's exclusive handles; that is the collision
 * that put the Android app's Watch tab on its own profile, and a separate
 * profile here would mean no login and no dictionaries.
 *
 * Nothing on this page reaches the model and no crop leaves the device except
 * to the OCR engine the user chose.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Camera,
  ChevronsDown,
  ChevronsUp,
  Loader2,
  RotateCw,
  ScanLine,
  Search,
  TextIcon,
  X,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { useAuth } from "@/contexts/AuthContext";
import { syncDictionaryOrder } from "@/lib/dictionary-store";
import { needsWordGap } from "@/lib/comic-lens";
import {
  describeComicOcrError,
  readComicPage,
  readOcrEngine,
  type ComicOcrEngine,
} from "@/lib/comic-ocr";
import {
  OCR_READER_ROOT_CLASS,
  blobFromRegion,
  ocrNavigate,
  ocrReaderAvailable,
  setOcrReaderMode,
  setOcrSelect,
  setOcrSplit,
  subscribeOcrRegion,
  subscribeOcrState,
  type OcrReaderState,
} from "@/lib/ocr-reader";
import { createTextFeed } from "@/lib/text-feed";
import { getWebtoon, saveWebtoonPlace, webtoonPlace, type Webtoon } from "@/lib/webtoon-library";
import QuickReader from "@/pages/quick-reader";
import WordLookup from "@/pages/word-lookup";

/* What the toggle picks. "read" is sentence parsing — the Quick Reader, which
   cuts the passage locally and buys meanings for the sentence in focus;
   "lookup" is the Dictionary, every entry the reader's own dictionaries have
   for a word. The same two destinations the desktop companion's capture
   buttons have, and the same names. */
type Mode = "read" | "lookup";

const MODE_KEY = "kazura_ocr_reader_mode";
/* How long the pane has to rest on a page before it is saved as the webtoon's
   place: some sites rewrite the address continuously while a strip scrolls. */
const PLACE_SAVE_MS = 1000;
/* Where the divider was left. Per device, like the reader's other layout
   preferences, and remembered because a reader who wants a tall strip wants it
   on every chapter. */
const SPLIT_KEY = "kazura_ocr_reader_split";
const DEFAULT_SPLIT = 1 / 3;
/* With less room than this under the chrome row the reader pane is COLLAPSED:
   nothing of a sentence fits, so the chevron's job is to pull it back out.
   Measured in this page's own pixels rather than read off the host's fraction,
   because the fraction a full collapse settles on is whatever share the chrome
   row needed of whatever window the reader has — `MIN_READER_PX` over the
   window height, which on a tall window is well inside any band a constant
   here could name, and on a short one is not. Reading it off that number was
   the bug that left the chevron pointing down at a pane that was already
   shut. */
const COLLAPSED_PX = 24;
/* Inside this band the reader pane counts as filling the window, which is
   reached by dragging the divider and has no button. Unlike the collapsed end
   the fraction says this exactly: the host hides the browse pane and answers
   with 1. */
const MAXIMIZED = 0.04;
/* The smallest share a REMEMBERED split may be and still be opened to. The
   divider itself can be dragged below this — it is the reader's window — but a
   sliver is not what anybody meant to come back to, and a share this small is
   also what a collapsed pane's own fraction looks like on a tall window, which
   is what used to get stored. A stored sliver is read as the default. */
const MIN_SPLIT = 0.12;

/* The word pop-up, open. Its own class on the Radix content, which carries
   `data-state` — the one signal this page has that the panel is up, without
   threading a callback through a component every reading surface shares. */
const OPEN_POPOVER = '.reader-word-popover[data-state="open"]';
/* The reader pane's height in this document's own pixels, measured just before
   the view is stretched over the browse pane, and unset whenever it is not
   stretched. The spacer at the top of the page is `100dvh` minus this: zero
   until the host has actually grown the view, and exactly the browse pane once
   it has — in the same layout pass as the resize, with no script in between,
   so the passage does not jump for a frame first. */
const PANE_VAR = "--ocr-reader-pane";
/* How long to wait for the host to shrink the view back before dropping the
   spacer anyway. Only reached by a host that ignored the overlay (in which
   case the view never grew and the spacer is already zero) or a window that
   was resized while a pop-up was open. */
const SETTLE_MS = 1000;

function readMode(): Mode {
  try {
    return localStorage.getItem(MODE_KEY) === "lookup" ? "lookup" : "read";
  } catch {
    return "read";
  }
}

function readSplit(): number {
  try {
    const stored = Number(localStorage.getItem(SPLIT_KEY));
    return stored >= MIN_SPLIT && stored <= 1 ? stored : DEFAULT_SPLIT;
  } catch {
    return DEFAULT_SPLIT;
  }
}

function store(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* a preference, not state */
  }
}

export default function OcrReader() {
  const { user } = useAuth();
  const language = user?.lastLanguage || "Japanese";
  const available = useMemo(() => ocrReaderAvailable(), []);
  const engine: ComicOcrEngine = useMemo(() => readOcrEngine(), []);

  const [mode, setMode] = useState<Mode>(readMode);
  const [host, setHost] = useState<OcrReaderState>({
    url: "",
    canGoBack: false,
    canGoForward: false,
    loading: false,
    fraction: DEFAULT_SPLIT,
    selecting: false,
  });
  /* What is in the address bar while it is being typed in, or null when it is
     simply showing where the browse pane went. */
  const [typed, setTyped] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");

  /* The last divider position that left the reader real room, so the chevron
     has somewhere to pull the pane back out to. Written when the reader lets
     go of the divider and when they press the chevron to collapse — both
     moments where the pane can be measured as it stands, which is why it is
     not derived from `host.fraction` as it arrives. */
  const restoreTo = useRef(readSplit());
  /* The reader's own room, under the chrome row. The pane IS this page's
     viewport, so this is the one honest answer to "is the reader collapsed?".
     Kept as the verdict rather than the measurement, so the observer below
     re-renders the page when the pane shuts or opens and not once per pixel of
     a drag. */
  const pane = useRef<HTMLDivElement | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  /* Only the newest crop may deliver: a reader who selects again while a slow
     Lens round trip is out gets the second answer, not the first. */
  const run = useRef(0);

  /* Where recognised text goes. One feed for both destinations — the toggle
     decides which of the two is mounted to receive it. */
  const feed = useMemo(() => createTextFeed(), []);

  /* The Library entry this was opened from (`?webtoon=<id>`), if any. */
  const webtoonId = useMemo(() => new URLSearchParams(window.location.search).get("webtoon"), []);
  /* undefined while it is being fetched, which is what the pane waits for, so
     it does not open on the last site first. null when there is none. */
  const [webtoon, setWebtoon] = useState<Webtoon | null | undefined>(webtoonId ? undefined : null);
  useEffect(() => {
    if (!available || !webtoonId) return;
    let cancelled = false;
    getWebtoon(webtoonId).then(
      (found) => {
        if (!cancelled) setWebtoon(found);
      },
      () => {
        if (cancelled) return;
        setWebtoon(null);
        setError("This webtoon could not be loaded from your Library, so your place is not being saved.");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [available, webtoonId]);
  /* The first address the host reports can be the page the pane was LEFT on,
     from before the entry's own address loads, and it may well be on the same
     site. So nothing is saved until the pane has moved off it. */
  const firstUrl = useRef("");
  const moved = useRef(false);
  const unsaved = useRef<string | null>(null);
  const savePlace = useCallback(() => {
    const url = unsaved.current;
    unsaved.current = null;
    /* A failed save loses one page; the next page turn saves again. */
    if (webtoon && url) saveWebtoonPlace(webtoon.id, url).catch(() => {});
  }, [webtoon]);
  useEffect(() => {
    if (!webtoon || !host.url) return;
    if (!firstUrl.current) firstUrl.current = host.url;
    if (host.url !== firstUrl.current) moved.current = true;
    if (!moved.current && host.url !== webtoon.url) return;
    const place = webtoonPlace(webtoon, host.url);
    if (!place) return;
    unsaved.current = place;
    const timer = window.setTimeout(savePlace, PLACE_SAVE_MS);
    return () => window.clearTimeout(timer);
  }, [host.url, savePlace, webtoon]);
  /* Leaving within that second still saves: on unmount, and when the app is
     closed or put away. */
  useEffect(() => {
    window.addEventListener("pagehide", savePlace);
    return () => {
      window.removeEventListener("pagehide", savePlace);
      savePlace();
    };
  }, [savePlace]);

  /* Listening first, then opening: the host answers an open with the state the
     chrome row draws itself from, and an answer that arrived before this
     listener existed would leave the row blank until the next navigation. */
  useEffect(() => (available ? subscribeOcrState(setHost) : undefined), [available]);

  /* Open the browse pane for as long as this route is mounted, and give the
     window back on the way out. It shows the site the host last had open unless
     the Library named one; no URL crosses the bridge except one the reader
     typed, here or there. */
  useEffect(() => {
    if (!available || webtoon === undefined) return;
    setOcrReaderMode(true);
    setOcrSplit({ fraction: restoreTo.current });
    if (webtoon) ocrNavigate("go", webtoon.url);
    return () => setOcrReaderMode(false);
  }, [available, webtoon]);

  /* Watch the reader's own room. A `ResizeObserver` rather than the state
     message, because the host's answer and the pane's actual resize are two
     events and only the second one is the truth the chevron reports. */
  useEffect(() => {
    const node = pane.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const measure = () => setCollapsed(node.clientHeight < COLLAPSED_PX);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [available]);

  /* A collapsed pane still has a viewport, so a `position: fixed` layer inside
     it is not clipped — it re-anchors to the chrome row and sits on top of the
     address bar and the chevron that just collapsed it. The Quick Reader's
     bottom dock is one such layer (`.reader-dock-layer`), and this says so to
     the stylesheet rather than to the component: it is a fact about the
     viewport, true for anything else mounted in here, and the dock belongs to
     the reader pages, which this surface renders as themselves. */
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("ocr-reader-collapsed", collapsed);
    return () => root.classList.remove("ocr-reader-collapsed");
  }, [collapsed]);

  /* Marks the document as this surface, for as long as it is mounted: the
     stylesheet leaves `html` and `body` transparent under it, so that when the
     view is stretched over the browse pane the site shows through the part
     this page does not paint, and the word pop-up reads it to keep clear of
     the dock. */
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add(OCR_READER_ROOT_CLASS);
    return () => root.classList.remove(OCR_READER_ROOT_CLASS);
  }, []);

  /* ---- The word pop-up's room ----

     The pane is a third of a window and the pop-up is 380px tall, so inside
     the pane alone it was cut off or squeezed under the word. While one is
     open the host stretches this view over the browse pane as well — the
     `overlay` half of the split message — and the page pads the stretched
     area with a transparent spacer, so the divider, the chrome row and the
     passage stay exactly where they were and the pop-up opens upwards over
     the strip. It is kept off the dock's pills (`useWordPopoverPlacement`).

     Asked for only while a pop-up is open, and dropped the moment none is:
     while it holds, a press on the strip lands on this page instead — which
     is what dismisses the pop-up — so the strip cannot be scrolled with a
     word open. That is the trade, and it is why the overlay is not left on. */
  const overlaid = useRef(false);
  useEffect(() => {
    if (!available) return;
    const root = document.documentElement;
    let paneHeight = 0;
    let settle: number | undefined;

    const stopSettling = () => {
      window.removeEventListener("resize", onResize);
      if (settle !== undefined) window.clearTimeout(settle);
      settle = undefined;
    };
    const unpad = () => {
      stopSettling();
      root.style.removeProperty(PANE_VAR);
    };
    /* The view is back to the pane: the spacer has already measured to zero,
       and the variable can go. */
    function onResize() {
      if (window.innerHeight <= paneHeight + 1) unpad();
    }

    const sync = () => {
      const open = document.querySelector(OPEN_POPOVER) !== null;
      if (open === overlaid.current) return;
      overlaid.current = open;
      if (open) {
        /* Still shrinking back from the last pop-up: the measurement taken
           then is the pane's, and the viewport right now is not. */
        if (settle !== undefined) stopSettling();
        else {
          paneHeight = window.innerHeight;
          root.style.setProperty(PANE_VAR, `${paneHeight}px`);
        }
        setOcrSplit({ overlay: true });
        return;
      }
      setOcrSplit({ overlay: false });
      if (window.innerHeight <= paneHeight + 1) {
        unpad();
        return;
      }
      window.addEventListener("resize", onResize);
      settle = window.setTimeout(unpad, SETTLE_MS);
    };

    /* The panel is portalled to <body>, and opening, closing and moving
       between words all show up as its `data-state` or its node coming and
       going. Moving from one word to the next closes one and opens the other
       in the same commit, so the check below still reads "open" and the view
       does not flicker. */
    const observer = new MutationObserver(sync);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-state"],
    });
    return () => {
      observer.disconnect();
      if (overlaid.current) setOcrSplit({ overlay: false });
      overlaid.current = false;
      unpad();
    };
  }, [available]);

  /* Measured now, not at the last render: both callers run inside a gesture. */
  const openNow = useCallback(() => (pane.current?.clientHeight ?? 0) >= COLLAPSED_PX, []);

  /* Keep this position to come back to, if there is anything to come back to. */
  const remember = useCallback(() => {
    if (!openNow()) return;
    restoreTo.current = host.fraction;
    store(SPLIT_KEY, String(host.fraction));
  }, [host.fraction, openNow]);

  /* The word pop-up's dictionary order is normally pulled down by the header,
     and this route draws no header — it is a pane, not a page of the app. The
     pop-up is most of what this surface is for, so it is pulled down here
     instead. */
  useEffect(() => {
    void syncDictionaryOrder(user?.id, language);
  }, [user?.id, language]);

  /* ---- The crop ---- */

  const onRegion = useCallback(
    async (region: { image: string; mime: string }) => {
      const mine = ++run.current;
      /* Where the toggle stood when the box was drawn, which is the pane the
         text is about to land in. */
      const target = mode;
      setReading(true);
      setError("");
      try {
        const page = await readComicPage(blobFromRegion(region), language, engine);
        if (mine !== run.current) return;
        /* Every block the box covered, in the order the engine read them —
           one per bubble, balloon or paragraph, wherever the engine happened
           to break them.

           For the Quick Reader they are joined as ONE RUN of text, never with
           line breaks. The Quick Reader's splitter treats a line break as a
           hard sentence boundary (right for a paste, where the writer put it
           there), but a break between OCR blocks is the engine's layout, not
           the writer's: a sentence wrapped across two balloons, or a bubble
           Lens read as two paragraphs, came out as two half-sentences. Joined
           here, only the sentence splitter decides where a sentence ends. The
           seam takes a space only where a space-delimited word would
           otherwise be glued to the next — `needsWordGap`, the same rule the
           engines join a block's own lines by — so Japanese and Chinese run on
           seamlessly and Korean keeps its word boundary.

           The Dictionary keeps one block per line: it looks words up rather
           than reading sentences, and a line is a fair unit for that. */
        const pieces = page.blocks
          .flatMap((block) => block.text.split(/\r\n|\r|\n/))
          .map((piece) => piece.trim())
          .filter(Boolean);
        const text =
          target === "read"
            ? pieces.reduce(
                (run, piece) => (run && needsWordGap(run, piece) ? `${run} ${piece}` : run + piece),
                "",
              )
            : pieces.join("\n");
        if (!text) {
          setError("No text in that selection.");
          return;
        }
        /* Parsed straight away: the reader drew a box round this text, which
           is the press the companion's capture buttons are. */
        feed.push({ text, autoParse: true });
      } catch (failure) {
        if (mine === run.current) setError(describeComicOcrError(failure));
      } finally {
        if (mine === run.current) setReading(false);
      }
    },
    [engine, feed, language, mode],
  );

  useEffect(
    () => (available ? subscribeOcrRegion((region) => void onRegion(region)) : undefined),
    [available, onRegion],
  );

  /* ---- The divider ---- */

  /* Reported as a FRACTION of this page's viewport and resolved by the host,
     which is the only side that knows how many of its pixels one of ours is: a
     WebView applies its own initial scale to a site that declares no viewport
     meta, so the ratio has to be measured on both ends rather than derived —
     the same rule the crop's own fractions keep.

     And ABSOLUTE: every event says where the divider belongs now, offset by
     wherever in the handle the reader grabbed it, so the handle stays under
     the pointer and nothing accumulates. An incremental `dy` stood here
     before, which snapped the divider's top edge to the pointer and so parked
     it exactly on the pane's own border — where the next pixel of an upward
     drag is outside the pane, and a pane is as far as a document's pointer
     events reach. The host arms the pane above for the rest (`dragging`), so a
     flick that outruns the divider keeps moving either way. */
  const dragging = useRef(false);
  /* Where in the handle it was grabbed, so the divider does not jump to put
     its top edge under the pointer. */
  const grab = useRef(0);

  const fractionAt = (clientY: number) =>
    (clientY - grab.current) / Math.max(1, window.innerHeight);

  const onDividerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    /* With the view stretched over the browse pane, this document's viewport
       is not the pane the fractions are measured against. The press closes
       the pop-up (it is outside it), the view shrinks back, and the next press
       drags. */
    if (overlaid.current) return;
    grab.current = event.clientY - event.currentTarget.getBoundingClientRect().top;
    dragging.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
    setOcrSplit({ dragging: true });
  };

  const onDividerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    /* Released somewhere this document never heard about — over the pane above,
       or over the window's own title bar. `buttons` is the only witness a
       mouse leaves, and without this check the divider would follow a plain
       hover afterwards. */
    if (event.pointerType === "mouse" && event.buttons === 0) {
      endDrag(event);
      return;
    }
    setOcrSplit({ fy: fractionAt(event.clientY) });
  };

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    dragging.current = false;
    setOcrSplit({ dragging: false });
    remember();
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* The capture went with the pointer. */
    }
  };

  /* The reader pane filling the window — reached by dragging the divider, not
     by a button; a region can no longer be selected while it holds. */
  const readerMaximized = host.fraction >= 1 - MAXIMIZED;
  const toggleReader = () => {
    if (collapsed) {
      setOcrSplit({ fraction: restoreTo.current });
      return;
    }
    /* Measured before it goes, so there is somewhere to come back to. */
    remember();
    setOcrSplit({ fraction: 0 });
  };

  /* ---- The chrome row ---- */

  const submitAddress = () => {
    if (typed === null) return;
    ocrNavigate("go", typed);
    setTyped(null);
  };

  const leave = () => {
    /* Back where they came from — the Library's rows are links, so there is
       history. A fresh window opened straight onto this route has none, and
       the Library is the app's own front door. */
    if (window.history.length > 1) window.history.back();
    else window.location.assign("/r");
  };

  const pick = (next: Mode) => {
    setMode(next);
    store(MODE_KEY, next);
  };

  /* Held by reference so the host's state stream — one message per event of a
     divider drag — re-renders the chrome row and not the passage under it. */
  const reader = useMemo(
    () => (mode === "read" ? <QuickReader feed={feed} embedded /> : <WordLookup feed={feed} embedded />),
    [feed, mode],
  );

  if (!available) {
    return (
      <div className="mx-auto max-w-lg space-y-2 p-6">
        <h2 className="flex items-center gap-2 text-xl font-semibold">
          <ScanLine className="h-5 w-5 text-primary" />
          OCR Reader
        </h2>
        <p className="text-sm text-muted-foreground">
          The OCR Reader opens a site in a pane of the app's own and reads the text in a box you
          draw, which only the Kazura desktop app and the Android app can do. Add a webtoon to
          your Library in either app to open it.
        </p>
      </div>
    );
  }

  const icon = "h-7 w-7 shrink-0 rounded-md";

  return (
    <div className="flex h-[100dvh] flex-col overflow-hidden">
      {/* Zero tall, except while the view is stretched over the browse pane
          for a word pop-up: then it is exactly that pane, transparent, so the
          strip shows through it and everything below stays where it was. See
          `PANE_VAR`. */}
      <div
        aria-hidden
        className="shrink-0"
        style={{ height: `max(0px, calc(100dvh - var(${PANE_VAR}, 100dvh)))` }}
      />
      {/* Everything this page paints, on the page's own ground — the document
          itself is transparent here (`ocr-reader` on <html>). */}
      <div className="flex min-h-0 flex-1 flex-col bg-background">
      {/* The divider. The top edge of this pane is the only edge of it this
          document can reach, which is why it is here rather than drawn between
          two panes we own.

          The bar is DRAWN 16px everywhere. A finger needs twice that, so under
          a coarse pointer the element that catches the press is 32px and the
          lower half is bare: it reads as the chrome row's top padding, not as
          a thicker bar. The catch zone hangs BELOW the bar because nothing can
          hang above it — that is the browse pane, out of this document's reach.
          The 32px is part of the chrome row the host's floor keeps on screen
          (`MIN_READER_DP` on Android, `MIN_READER_PX` on the desktop) — grow
          it and grow those. */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize the browser and reader panes"
        className="group h-4 shrink-0 cursor-row-resize touch-none [@media(pointer:coarse)]:h-8"
        onPointerDown={onDividerDown}
        onPointerMove={onDividerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
        title="Drag to resize the two panes"
      >
        <div className="flex h-4 items-center justify-center border-b border-transparent bg-ui-bg-secondary [.color-scheme-contrast_&]:border-ui-border group-hover:bg-muted/70 group-active:bg-muted/70">
          <div className="h-[3px] w-12 rounded-full bg-border group-hover:bg-muted-foreground/70 group-active:bg-muted-foreground/70" />
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1 px-1.5 py-1.5">
        <Button variant="ghost" size="icon" className={icon} onClick={leave} title="Close the OCR Reader" aria-label="Close the OCR Reader">
          <X className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className={icon}
          onClick={() => ocrNavigate("back")}
          disabled={!host.canGoBack}
          title="Back"
          aria-label="Back"
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className={icon}
          onClick={() => ocrNavigate("reload")}
          title="Reload"
          aria-label="Reload"
        >
          {host.loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCw className="h-4 w-4" />}
        </Button>
        <Input
          value={typed ?? host.url}
          onChange={(event) => setTyped(event.target.value)}
          onFocus={(event) => event.currentTarget.select()}
          onBlur={() => setTyped(null)}
          onKeyDown={(event) => {
            if (event.key === "Enter") submitAddress();
            if (event.key === "Escape") setTyped(null);
          }}
          placeholder="Address or search"
          aria-label="Address"
          className="h-7 min-w-0 flex-1 rounded-xl border-ui-border-soft text-xs"
          spellCheck={false}
          autoComplete="off"
        />

        {/* Arm one region. THIS IS THE ONLY WAY A CROP IS TAKEN: unarmed, every
            gesture in the pane above is the site's, so a strip scrolls, a
            carousel flicks and the page's own text selects. A mouse drag used
            to draw the box directly and that is exactly what it cost —
            scrolling a webtoon with the pointer spent itself on a crop — so
            both devices now go through here, and the camera says what the
            press buys.

            A camera rather than a scan line because the button no longer
            describes a mode the pane is in; it takes one picture of a box the
            reader draws next, and the destination is whatever the toggle
            beside it is on.

            Pressed state comes from the HOST, not from here: the arming is
            one-shot and disarms itself the moment a box is drawn. */}
        <Button
          variant={host.selecting ? "default" : "ghost"}
          size="icon"
          className={icon}
          onClick={() => setOcrSelect(!host.selecting)}
          disabled={readerMaximized}
          title={
            host.selecting
              ? "Draw a box around the text to read — press again to cancel"
              : `Capture a region to ${mode === "read" ? "parse" : "look up"}`
          }
          aria-label="Capture a region to read"
          aria-pressed={host.selecting}
        >
          {reading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Camera className="h-4 w-4" />}
        </Button>

        {/* Where the text lands. Two destinations, the same pair the desktop
            companion's capture buttons have. Lines of text for the Quick
            Reader (a passage, parsed), the spyglass for Word Lookup (one
            word) — the spyglass is the companion's Word Lookup icon too. */}
        <div className="flex shrink-0 overflow-hidden rounded-xl bg-ui-button-soft">
          <button
            onClick={() => pick("read")}
            className={cn(
              "flex h-7 w-7 items-center justify-center text-muted-foreground transition-colors hover:text-foreground",
              mode === "read" && "bg-ui-button-soft-hover text-foreground",
            )}
            title="Parse sentences (Quick Translate)"
            aria-label="Parse sentences"
            aria-pressed={mode === "read"}
          >
            <TextIcon className="h-4 w-4" />
          </button>
          <button
            onClick={() => pick("lookup")}
            className={cn(
              "flex h-7 w-7 items-center justify-center text-muted-foreground transition-colors hover:text-foreground",
              mode === "lookup" && "bg-ui-button-soft-hover text-foreground",
            )}
            title="Look up words (Dictionary)"
            aria-label="Look up words"
            aria-pressed={mode === "lookup"}
          >
            <Search className="h-4 w-4" />
          </button>
        </div>

        {/* Collapse the reader pane, or spring it back open. ONE control, and
            the chevron is the whole label: ^^ while the pane is collapsed
            (press to pull the parse section back out), vv while it is showing
            (press to collapse it). The same toggle, and the same double
            chevron, as the streaming card's and the local player's toolbar
            (`s-collapse-btn` in content.css, which rotates one glyph for the
            two states) — the direction always names where the pane is about to
            go.

            Which way it points is MEASURED, not read off the fraction: at full
            collapse the host answers with whatever share its chrome row needed
            of the window, which is a real number well above zero and was
            quietly reported as "still open" — so the glyph stayed down and a
            second press re-sent a collapse the pane was already in.

            Collapsed means the chrome row and nothing else, so this row — and
            with it the divider, the address bar and the way back — is never
            what gets hidden. Springing it back open restores the divider to
            wherever it last was rather than to a fixed share, which is what
            makes the pair a toggle: a reader who dragged the split to half the
            window gets half the window back.

            Filling the window with the READER is still a drag of the divider,
            and has no button: it is the rarer half, and it is the one that
            takes the strip being read off the screen. */}
        <Button
          variant="ghost"
          size="icon"
          className={icon}
          onClick={toggleReader}
          title={collapsed ? "Show the reader" : "Collapse the reader"}
          aria-label={collapsed ? "Show the reader" : "Collapse the reader"}
          aria-expanded={!collapsed}
        >
          {collapsed ? <ChevronsUp className="h-4 w-4" /> : <ChevronsDown className="h-4 w-4" />}
        </Button>
      </div>

      {error && (
        <p className="shrink-0 border-b border-border/60 px-3 py-1 text-xs text-muted-foreground" role="status">
          {error}
        </p>
      )}

      {/* The reader itself, as itself. Scrolls on its own so the chrome row and
          the divider stay put — this pane is a third of a window, and a row of
          controls that scrolled away would take the divider with it. */}
      <div ref={pane} className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        {reader}
      </div>
      </div>
    </div>
  );
}
