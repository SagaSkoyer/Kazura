import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { Info, X } from 'lucide-react';
import { Dim } from '@/components/ui/dim';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

/** An (i) at the end of a phrase that opens a short aside. A popover rather
 *  than a tooltip because it may hold a link and has to open on a tap: a mouse
 *  opens it by hovering, touch and keyboard by pressing. */
export function InfoHover({
  label,
  className,
  dim = false,
  children,
}: {
  label: string;
  /** The icon's colour, for the ground it sits on. */
  className: string;
  /** Dim the rest of the page while it is open, and draw a close button. */
  dim?: boolean;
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
      {dim && <Dim show={open} className="z-40" />}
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
        className={cn(
          'w-[26rem] max-w-[calc(100vw-2rem)] text-support leading-relaxed',
          dim && 'border-0 pr-10',
        )}
      >
        {children}
        {dim && (
          <button
            type="button"
            aria-label="Close"
            onClick={() => {
              window.clearTimeout(closeTimer.current);
              setOpen(false);
            }}
            className="absolute right-2 top-2 rounded-md p-1 text-muted-foreground transition-colors hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </PopoverContent>
    </Popover>
  );
}
