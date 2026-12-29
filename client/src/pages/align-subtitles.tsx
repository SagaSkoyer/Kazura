import { useEffect, useRef } from "react";

import { useAuth } from "@/contexts/AuthContext";
import {
  closeDesktopAligner,
  isDesktopCompanion,
  openDesktopAligner,
  setDesktopAlignerOverlay,
} from "@/lib/desktop-companion";

/* Bulk Align Subtitles, in the desktop companion.
 *
 * This page is an empty pane. The aligner is folder paths and a long local
 * process, and this is remote content, so the app draws it: a local view laid
 * over everything right of the sidebar (desktop/src/main/aligner.js). All this
 * does is say where that pane starts and which language is being studied, and
 * get out from under the view when something of the site's own has to be seen
 * over it. */

/* What the site opens across the pane: the language menu, a dialog, a toast. */
const OVER_PANE =
  '[data-radix-popper-content-wrapper], [role="dialog"], [role="alertdialog"], [data-radix-collection-item][data-state="open"]';

export default function AlignSubtitles() {
  const desktop = isDesktopCompanion();
  const language = useAuth().user?.lastLanguage ?? undefined;
  const slot = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const pane = slot.current?.closest("main");
    if (!desktop || !pane) return;

    const root = document.documentElement;
    root.classList.add("aligner-pane");

    /* The sidebar is a rail or a column depending on the width, so the pane
       is measured, and measured again whenever it changes size. */
    const place = () =>
      openDesktopAligner(pane.getBoundingClientRect().left / window.innerWidth, language);
    const resized = new ResizeObserver(place);
    resized.observe(pane);
    place();

    let over = false;
    const sync = () => {
      const next = document.querySelector(OVER_PANE) !== null;
      if (next === over) return;
      over = next;
      setDesktopAlignerOverlay(over);
    };
    const opened = new MutationObserver(sync);
    opened.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-state"],
    });
    sync();

    return () => {
      resized.disconnect();
      opened.disconnect();
      root.classList.remove("aligner-pane");
      closeDesktopAligner();
    };
  }, [desktop, language]);

  return (
    <div ref={slot}>
      {!desktop && (
        <p className="text-sm text-muted-foreground">Bulk Align Subtitles is part of the Kazura desktop app.</p>
      )}
    </div>
  );
}
