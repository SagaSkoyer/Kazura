import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { Info } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

/** An (i) at the end of a phrase that opens a short aside. A popover rather
 *  than a tooltip because it may hold a link and has to open on a tap: a mouse
 *  opens it by hovering, touch and keyboard by pressing. */
export function InfoHover({
  label,
  className,
  children,
}: {
  label: string;
  /** The icon's colour, for the ground it sits on. */
  className: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<number>();
  // Opened by hovering, it must not take or return keyboard focus.
  const hovered = useRef(false);

  useEffect(() => () => window.clearTimeout(closeTimer.current), []);

  const enter = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    window.clearTimeout(closeTimer.current);
    if (!open) hovered.current = true;
    setOpen(true);
  };
  // The delay is what lets the pointer cross the gap to reach the link.
  const leave = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => setOpen(false), 200);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          onPointerEnter={enter}
          onPointerLeave={leave}
          onClick={(e) => {
            // Always open: the default toggle would shut what hovering opened.
            e.preventDefault();
            if (!open) hovered.current = false;
            setOpen(true);
          }}
          className={cn('-my-2 inline-flex rounded-full p-2 align-middle transition', className)}
        >
          <Info className="h-4 w-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        aria-label={label}
        collisionPadding={16}
        onPointerEnter={enter}
        onPointerLeave={leave}
        onOpenAutoFocus={(e) => hovered.current && e.preventDefault()}
        onCloseAutoFocus={(e) => hovered.current && e.preventDefault()}
        className="w-[26rem] max-w-[calc(100vw-2rem)] text-support leading-relaxed"
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}
