import { createPortal } from "react-dom"

import { cn } from "@/lib/utils"

/** Dims the page behind a small pop-up. Always mounted, so it can fade both
 *  ways. Without `onDismiss` it never takes the pointer, which a pop-up opened
 *  by hovering needs: a layer that did would end the hover that opened it. */
export function Dim({
  show,
  onDismiss,
  className,
}: {
  show: boolean
  onDismiss?: () => void
  /** The z-index, one below the pop-up it sits behind. */
  className: string
}) {
  return createPortal(
    <div
      aria-hidden
      onClick={onDismiss}
      className={cn(
        "fixed inset-0 bg-black/60 transition-opacity duration-200",
        show ? "opacity-100" : "opacity-0",
        (!show || !onDismiss) && "pointer-events-none",
        className
      )}
    />,
    document.body
  )
}
