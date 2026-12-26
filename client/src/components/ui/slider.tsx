import * as React from "react";

import { cn } from "@/lib/utils";

/* A range control.
 *
 * Deliberately a native `<input type="range">` rather than a Radix primitive:
 * the only place the app needs a slider is the Pre-Learn results panel's
 * "Words to learn", and the browser's own control already gives the drag,
 * the keyboard arrows and the accessibility semantics. `accent-color` is what
 * paints it in the site's theme, which is why the element keeps its native
 * appearance instead of being rebuilt out of divs — restyling it from scratch
 * would mean re-implementing the thumb, the track and the focus ring in both
 * colour schemes for one control.
 *
 * Adding `@radix-ui/react-slider` for it would be a new npm dependency, and
 * this is the cheaper answer to the same problem.
 */
export const Slider = React.forwardRef<
  HTMLInputElement,
  Omit<React.InputHTMLAttributes<HTMLInputElement>, "type">
>(({ className, ...props }, ref) => (
  <input
    ref={ref}
    type="range"
    className={cn(
      "h-2 w-full cursor-pointer accent-primary disabled:cursor-not-allowed disabled:opacity-50",
      className,
    )}
    {...props}
  />
));
Slider.displayName = "Slider";
