import { useCallback, useEffect, useState } from "react";

/**
 * Fullscreen for a reading page, left again when the page unmounts.
 *
 * The whole document goes fullscreen, never the page's own element: only the
 * fullscreen element's subtree is drawn, and the word pop-up, its dictionary
 * menu and the dialogs are all portalled to <body>.
 */
export function useDocumentFullscreen() {
  const [fullscreen, setFullscreen] = useState(() => Boolean(document.fullscreenElement));

  useEffect(() => {
    /* Read off the document: Esc leaves fullscreen without asking us. */
    const onChange = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    };
  }, []);

  const toggleFullscreen = useCallback(() => {
    const change = document.fullscreenElement
      ? document.exitFullscreen()
      : document.documentElement.requestFullscreen();
    change.catch((error) => console.warn("Could not change fullscreen:", error));
  }, []);

  return { fullscreen, toggleFullscreen };
}
