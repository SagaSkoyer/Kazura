/* The dropdown the dictionary surfaces browse with.
 *
 * Two levels of browsing exist wherever dictionary entries are shown — which
 * dictionary, and which entry of it — and this is the control for both. It was
 * the dictionary switcher inside the word pop-up (`dictionary-senses.tsx`)
 * first; the Dictionary page's entries card (`word-entries.tsx`) now uses the
 * same control for its dictionary *and* its entry, so one word looks and
 * behaves the same way whether it was clicked in a sentence or looked up on its
 * own page. Extend this file rather than growing a second dropdown next to it.
 *
 * Three things here are not obvious:
 *
 *   - **The menu is portalled to `<body>`, not rendered in place.** The word
 *     pop-up is `overflow-hidden` and only as tall as its content, so an
 *     absolutely positioned menu was clipped by it — and on the extension's
 *     copy of that panel, which scrolls, it forced the whole modal to scroll to
 *     reveal itself. Out here it overlays its host instead of resizing it.
 *   - **`data-dictionary-picker` is load-bearing.** It is what keeps the
 *     reader's popover from reading a press on the menu as an outside
 *     interaction and dismissing itself (`document-reader.tsx`).
 *   - **Dismissal is on `mousedown`, not `click`**, so a press that lands on
 *     another control closes this first — the same ordering the extension's
 *     pop-up relies on (`placePicker()` in `extension/word-popup.js`, which is
 *     also where these placement rules come from).
 *
 * With fewer than two options the trigger keeps its text and loses its chevron
 * and its press: a surface that has one dictionary should read the same as one
 * that has several, minus the affordance.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";

export type BrowseOption = {
  /** React key; unique within one picker. */
  id: string | number;
  label: string;
  /** Right-aligned tally — entries in a dictionary, senses in an entry. */
  count?: number;
};

export function BrowsePicker({
  options,
  value,
  onChange,
  label,
  className = "",
  triggerClassName = "",
  menuClassName = "max-h-40 min-w-[11rem] max-w-[16rem]",
  align = "end",
  title,
  ariaLabel,
  resetKey,
}: {
  options: BrowseOption[];
  /** Index into `options`; callers clamp it themselves. */
  value: number;
  onChange: (index: number) => void;
  /** Trigger content. Defaults to the selected option's label. */
  label?: ReactNode;
  /** The wrapper, which is what the outside-press test calls "inside". */
  className?: string;
  /** The menu's own size. Replaces the default rather than adding to it, so
   *  two competing width classes never reach the DOM together. */
  menuClassName?: string;
  triggerClassName?: string;
  /** Which edge the menu lines up with — `end` for a right-aligned trigger. */
  align?: "start" | "end";
  title?: string;
  ariaLabel?: string;
  /** Closes the menu when it changes: the host moved to another word. */
  resetKey?: string;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const many = options.length > 1;

  // The host is showing a different word, or has run out of alternatives.
  useEffect(() => setOpen(false), [resetKey]);
  useEffect(() => {
    if (!many) setOpen(false);
  }, [many]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (wrapRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  /* Under the trigger it belongs to, in viewport coordinates, flipped above
     when it would run off the bottom and clamped to the viewport's edges. */
  const place = useCallback(() => {
    const anchor = btnRef.current;
    const menu = menuRef.current;
    if (!anchor || !menu) return;
    const EDGE = 8;
    const a = anchor.getBoundingClientRect();
    const w = menu.offsetWidth;
    const h = menu.offsetHeight;
    const wanted = align === "start" ? a.left : a.right - w;
    const left = Math.max(EDGE, Math.min(wanted, Math.max(EDGE, window.innerWidth - w - EDGE)));
    let top = a.bottom + 4;
    if (top + h > window.innerHeight - EDGE && a.top - 4 - h > EDGE) top = a.top - 4 - h;
    top = Math.max(EDGE, Math.min(top, Math.max(EDGE, window.innerHeight - h - EDGE)));
    setPos({ left: Math.round(left), top: Math.round(top) });
  }, [align]);

  // Placed before paint, then followed while it is open: the host moves with
  // the page, and a menu that is no longer carried by it would stay behind.
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open, place]);

  const selected = options[value];

  return (
    <div ref={wrapRef} className={`relative min-w-0 max-w-full ${className}`}>
      <button
        ref={btnRef}
        type="button"
        onClick={() => {
          if (many) setOpen((o) => !o);
        }}
        className={
          `flex min-w-0 items-center gap-1 rounded ${triggerClassName}` +
          (many ? "" : " cursor-default")
        }
        aria-haspopup={many ? "listbox" : undefined}
        aria-expanded={many ? open : undefined}
        aria-disabled={!many}
        aria-label={ariaLabel}
        title={title ?? selected?.label}
      >
        <span className="truncate">{label ?? selected?.label ?? ""}</span>
        {many && <ChevronDown className="h-3 w-3 shrink-0" />}
      </button>
      {open &&
        many &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            data-dictionary-picker
            style={{
              left: pos?.left ?? 0,
              top: pos?.top ?? 0,
              // Measured before it is seen: the first paint would otherwise
              // land in the top-left corner on the way to being placed.
              visibility: pos ? "visible" : "hidden",
            }}
            className={
              "fixed z-[60] overflow-y-auto rounded-md border bg-popover p-1 " +
              `text-popover-foreground shadow-md ${menuClassName}`
            }
          >
            {options.map((option, i) => (
              <button
                key={option.id}
                type="button"
                role="option"
                aria-selected={i === value}
                onClick={() => {
                  onChange(i);
                  setOpen(false);
                }}
                className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs hover:bg-muted"
              >
                <Check className={"h-3 w-3 shrink-0" + (i === value ? "" : " opacity-0")} />
                <span className="truncate">{option.label}</span>
                {option.count !== undefined && (
                  <span className="ml-auto shrink-0 text-2xs tabular-nums text-foreground/35">
                    {option.count}
                  </span>
                )}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}
