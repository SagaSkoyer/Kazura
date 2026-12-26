import { useCallback, useLayoutEffect, useRef, useState } from "react";

/** One reading of the range: four statuses over a fixed denominator.
 *
 *  The same in-scope word list produces two of these — one counting distinct
 *  lemmas, one counting their occurrences — and the two bars are the whole
 *  point of the component: the word list and the running text are different
 *  questions, and the frequent words are the ones already known. */
export interface CoverageCounts {
  known: number;
  learning: number;
  /** Words already sitting in the user's Pre-Learned list before this run. */
  preLearning: number;
  /** Words this run is proposing that have no status at all yet — the ones the
   *  slider is actually choosing. Drawn last (rightmost) and hatched rather
   *  than solid, because it is the only segment that is a proposal rather than
   *  a record of what the account already holds. */
  newWords: number;
  /** Fixed denominator: everything non-ignored in scope. */
  total: number;
}

interface Props {
  unique: CoverageCounts;
  /** Token-weighted reading. Null when the analysis carries no occurrence
   *  counts — a result restored from a `sessionStorage` copy written before
   *  `inScopeWords` had them — in which case only the unique bar is drawn
   *  rather than a second bar quietly repeating the first. */
  comprehension: CoverageCounts | null;
  /** Ignored (blocked) words, excluded from both denominators. Reported in the
   *  remainder segment's tooltip rather than as a standing line. */
  ignored: number;
  ignoredTokens?: number | null;
}

type SegmentKey = "known" | "learning" | "preLearning" | "new" | "rest";

const SEGMENTS: { key: Exclude<SegmentKey, "rest">; label: string; field: keyof CoverageCounts }[] = [
  { key: "known", label: "Known", field: "known" },
  { key: "learning", label: "Learning", field: "learning" },
  { key: "preLearning", label: "Pre-Learning", field: "preLearning" },
  { key: "new", label: "New", field: "newWords" },
];

/** Perpendicular distance between the New segment's hatch lines, in px. */
const HATCH_PITCH = 4;

function pct(n: number, total: number): number {
  return total === 0 ? 0 : Math.round((n / total) * 100);
}

export function PreLearnCoverage({ unique, comprehension, ignored, ignoredTokens }: Props) {
  return (
    <div className="flex flex-col gap-3 w-full sm:w-[380px]">
      <CoverageBar
        caption="Unique words"
        counts={unique}
        unit="words"
        excluded={ignored}
      />
      {comprehension && (
        <CoverageBar
          caption="Comprehension"
          counts={comprehension}
          unit="tokens"
          excluded={ignoredTokens ?? 0}
        />
      )}
    </div>
  );
}

/** One reading, as a stacked bar. Every count lives in the hover: the bar
 *  itself states only the two percentages that answer "what does this run buy
 *  me?", and a standing legend of four numbers next to it was competing with
 *  them for the same glance. */
function CoverageBar({
  caption,
  counts,
  unit,
  excluded,
}: {
  caption: string;
  counts: CoverageCounts;
  /** Noun for the tooltip's figures — "words" for lemmas, "tokens" for the
   *  weighted reading, so the two bars can never be read as the same count. */
  unit: string;
  /** Ignored words/tokens, named in the remainder's tooltip. */
  excluded: number;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<{ text: string; mid: number } | null>(null);
  const [tipLeft, setTipLeft] = useState(0);

  const { total } = counts;
  const chosen = counts.known + counts.learning + counts.preLearning + counts.newWords;
  const rest = Math.max(0, total - chosen);

  const show = useCallback((text: string, el: HTMLElement) => {
    setTip({ text, mid: el.offsetLeft + el.offsetWidth / 2 });
  }, []);

  const hide = useCallback(() => setTip(null), []);

  // Centre the tooltip over the hovered segment, clamped inside the track so an
  // edge segment does not push it out of the header column. It runs after the
  // text has rendered, not inside `show`: the tooltip's width is what is being
  // clamped against, and before the paint it is still the previous label's.
  useLayoutEffect(() => {
    const track = trackRef.current;
    const node = tipRef.current;
    if (!tip || !track || !node) return;
    const half = node.offsetWidth / 2;
    setTipLeft(Math.max(half, Math.min(tip.mid, track.offsetWidth - half)));
  }, [tip]);

  let running = 0;
  const bands = SEGMENTS.map(({ key, label, field }) => {
    const value = counts[field];
    running += value;
    return {
      key,
      label,
      value,
      frac: total === 0 ? 0 : value / total,
      // Cumulative is what a segment is worth stacked on everything to its
      // left, which is the reading a stacked bar invites.
      tip:
        `${label} — ${value.toLocaleString()} ${unit} · ${pct(value, total)}%` +
        (key === "known" ? "" : ` (${pct(running, total)}% cumulative)`),
    };
  });

  const restTip =
    `Not chosen — ${rest.toLocaleString()} ${unit} · ${pct(rest, total)}%` +
    (excluded > 0 ? ` · ${excluded.toLocaleString()} ignored, excluded` : "");

  return (
    <div>
      <div className="flex items-baseline justify-between gap-3 text-xs">
        <span className="font-semibold tracking-wide uppercase text-muted-foreground">
          {caption}
        </span>
        <span className="font-semibold tabular-nums">
          <span className="opacity-40">{pct(counts.known, total)}%</span>
          <span className="text-muted-foreground font-normal"> → </span>
          {pct(chosen, total)}%
        </span>
      </div>

      {/* The track clips its segments, so the tooltip is a sibling of it
          rather than a child — inside, `overflow-hidden` would cut it off. */}
      <div className="relative mt-1.5">
        <div
          ref={trackRef}
          className="flex h-4 rounded-sm overflow-hidden bg-muted"
          role="img"
          aria-label={`${caption}: ${pct(counts.known, total)}% now, ${pct(chosen, total)}% after this run`}
        >
          {bands.map((band) =>
            band.frac > 0 ? (
              <div
                key={band.key}
                tabIndex={0}
                aria-label={band.tip}
                className="h-full min-w-0 outline-none focus-visible:brightness-125"
                style={{
                  width: `${band.frac * 100}%`,
                  ...(band.key === "new"
                    ? {
                        // Same hatching as the legend swatch it replaces: CSS
                        // angles the gradient axis and the stripes run across
                        // it, so 60deg puts the lines 60° off the horizontal —
                        // the slope the arc's SVG pattern stated as rotate(30).
                        backgroundColor: "color-mix(in srgb, var(--coverage-fill) 10%, transparent)",
                        backgroundImage:
                          `repeating-linear-gradient(60deg, var(--coverage-fill) 0 1.2px, transparent 1.2px ${HATCH_PITCH}px)`,
                      }
                    : {
                        backgroundColor: "var(--coverage-fill)",
                        opacity:
                          band.key === "known" ? 1 : band.key === "learning" ? 0.55 : 0.25,
                      }),
                }}
                onMouseEnter={(e) => show(band.tip, e.currentTarget)}
                onMouseLeave={hide}
                onFocus={(e) => show(band.tip, e.currentTarget)}
                onBlur={hide}
              />
            ) : null,
          )}
          {rest > 0 && (
            <div
              tabIndex={0}
              aria-label={restTip}
              className="h-full min-w-0 flex-1 outline-none"
              onMouseEnter={(e) => show(restTip, e.currentTarget)}
              onMouseLeave={hide}
              onFocus={(e) => show(restTip, e.currentTarget)}
              onBlur={hide}
            />
          )}
        </div>

        {/* Rendered even when hidden: `show` measures its width to centre it,
            and a node that only exists while visible has no width to measure
            on the first hover. */}
        <div
          ref={tipRef}
          className={`absolute bottom-5 -translate-x-1/2 bg-popover text-popover-foreground border text-xs rounded shadow px-2 py-1 whitespace-nowrap pointer-events-none tabular-nums z-10 transition-opacity ${
            tip ? "opacity-100" : "opacity-0"
          }`}
          style={{ left: tipLeft }}
        >
          {tip?.text ?? ""}
        </div>
      </div>
    </div>
  );
}
