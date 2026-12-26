import { useLayoutEffect, useState, type RefObject } from "react";

/** The panel's full height. Keep in step with the `min(380px, …)` on
 *  `.reader-word-popover` in `@/pages/document-reader`. */
const FULL_HEIGHT = 380;
/** Clear space kept from the window's edge and from the dock. */
const EDGE = 8;
/** `PopoverContent`'s default `sideOffset`. */
const WORD_GAP = 4;

interface WordPopoverPlacement {
  side: "top" | "bottom";
  collisionPadding: { top: number; bottom: number };
}

/** How much of the window's bottom the reader's dock takes, or 0 where there is
 *  none — or one the collapsed OCR Reader pane has hidden, which measures as an
 *  empty box. Measured from the bottom because the dock is pinned there. */
function dockInset(): number {
  const rect = document.querySelector(".reader-dock-layer")?.getBoundingClientRect();
  return rect && rect.height > 0 ? Math.ceil(window.innerHeight - rect.top) : 0;
}

/**
 * Where the reader's word pop-up goes: above its word when all of it fits
 * there, otherwise on whichever side has more room, and never past the window's
 * top or over the dock. The panel's height is capped at Radix's
 * `--radix-popover-content-available-height`, which honours this padding, so a
 * side too short for it squashes it and its body scrolls.
 *
 * The side is chosen here rather than left to Radix's flip because the two
 * fight: flip asks whether the panel fits, and once it has been squashed it
 * always does — so it would stay squashed against one edge after the window (or
 * the OCR Reader's stretched view) had opened up plenty of room on the other.
 *
 * Measured only while open: every word on the page calls this.
 */
export function useWordPopoverPlacement(
  open: boolean,
  wordRef: RefObject<HTMLElement | null>,
): WordPopoverPlacement {
  const [placement, setPlacement] = useState<WordPopoverPlacement>({
    side: "top",
    collisionPadding: { top: EDGE, bottom: EDGE },
  });

  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const word = wordRef.current?.getBoundingClientRect();
      if (!word) return;
      const bottom = dockInset() + EDGE;
      const above = word.top - WORD_GAP - EDGE;
      const below = window.innerHeight - bottom - word.bottom - WORD_GAP;
      const side = above >= FULL_HEIGHT || above >= below ? "top" : "bottom";
      setPlacement((prev) =>
        prev.side === side && prev.collisionPadding.bottom === bottom
          ? prev
          : { side, collisionPadding: { top: EDGE, bottom } },
      );
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open, wordRef]);

  return placement;
}
