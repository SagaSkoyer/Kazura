/* A text feed: one way to push recognised text into a reading page that is
 * being rendered inside another one.
 *
 * The Quick Reader and the Dictionary each already accept text from outside —
 * the Desktop Companion's capture buttons post it over the bridge in
 * `@/lib/desktop-companion`, and the page subscribes. The OCR Reader renders
 * those same two pages in its reader pane, in the same document, so there is
 * no bridge to post over and nothing to announce readiness to: a prop is
 * enough.
 *
 * It is a feed rather than a `text` prop because the same string delivered
 * twice must read as two deliveries. Two crops of the same bubble, or the same
 * region selected again after the reader cleared the box, are two asks; a prop
 * compared by value would silently drop the second.
 */

export type TextDelivery = {
  text: string;
  /* Whether to parse straight away or leave the text sitting in the box. The
   * sender decides, exactly as the companion's host does. */
  autoParse: boolean;
};

export type TextFeed = {
  /** @returns an unsubscribe function */
  subscribe(handler: (delivery: TextDelivery) => void): () => void;
  push(delivery: TextDelivery): void;
};

export function createTextFeed(): TextFeed {
  const handlers = new Set<(delivery: TextDelivery) => void>();
  return {
    subscribe(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    push(delivery) {
      /* A copy, so a handler that unsubscribes on delivery — the reader pane
         swapping from the Quick Reader to the Dictionary as the text lands —
         does not change the set being iterated. */
      for (const handler of Array.from(handlers)) handler(delivery);
    },
  };
}
