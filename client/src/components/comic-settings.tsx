import { softSelectContent, softSelectTrigger } from "@/components/ui/select";
import { useState } from "react";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Row } from "@/components/desktop-app";
import { readOcrEngine, writeOcrEngine, type ComicOcrEngine } from "@/lib/comic-ocr";

/* ---- The Settings page's "Comics and OCR Reader" group ----
 *
 * Shown only inside the two apps, like the Comics page itself: Lens's endpoint
 * is Chromium's own and the local engines are the host's, so a plain browser
 * has neither.
 *
 * The one setting here is which engine reads a page, and it is a setting
 * because the trade runs both ways and we have no business picking for the
 * reader. Lens is markedly better on vertical Japanese and on text over art —
 * `desktop/src/main/ocr/index.js` says the same of the capture pipeline, which
 * is why Lens leads there too. The host's own engine answers in tens of
 * milliseconds rather than a network round trip, which on the OCR Reader's
 * crops is the difference between text that lands as the finger lifts and text
 * that arrives a second later. A Korean webtoon — horizontal Hangul, clean
 * balloons, generous size — is close to the best case for a local model; a
 * vertical Japanese page with furigana is close to the worst.
 *
 * It is stored per device rather than on the account, because the engines are
 * the device's: the same account on a phone and on a PC is choosing between
 * two different local engines.
 */
export function ComicOcrSettings() {
  const [engine, setEngine] = useState<ComicOcrEngine>(() => readOcrEngine());

  const change = (next: ComicOcrEngine) => {
    setEngine(next);
    writeOcrEngine(next);
    /* Nothing to invalidate: the engine is part of `readComicPage`'s own cache
       key, so a page or a crop read by one engine is not an answer for the
       other, and switching back finds the old answers rather than re-reading
       them. The OCR Reader used to keep a second cache of its own, of screens
       it had hashed, which had to be dropped here; it reads a hand-drawn
       region once instead and keeps nothing. */
  };

  return (
    <div className="space-y-5">
      <section className="space-y-1">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Comics and OCR Reader
        </h3>
        <div className="soft-panel">
          <Row label="OCR Option" hint="What reads the text on a comic page or in the OCR Reader">
            <Select value={engine} onValueChange={(value) => change(value as ComicOcrEngine)}>
              <SelectTrigger className={`h-8 w-[232px] ${softSelectTrigger}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className={softSelectContent}>
                <SelectItem value="local">Local (faster, less accurate)</SelectItem>
                <SelectItem value="lens">Google Lens (slower, more accurate)</SelectItem>
              </SelectContent>
            </Select>
          </Row>
        </div>
      </section>
    </div>
  );
}
