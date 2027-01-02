// Client-side bucketing for the stats page's three progress graphs.
//
// The server (`GET /api/stats/daily/<id>`) sends one row per ACTIVE day with
// running cumulative totals. Everything the graphs need beyond that is derived
// here: a calendar-continuous axis (every day / week / month in the range gets
// a slot whether or not the user did anything), the per-period amount as the
// difference between consecutive cumulative values, and the range's period —
// daily for the last 30 days, Monday-to-Sunday weeks for the last 90, calendar
// months for all time. No API change was needed and none should be added for
// this: the raw daily rows are enough to reconstruct any of the three.

export interface HistoryRow {
  date: string; // YYYY-MM-DD
  sentences: number;
  hours: number;
  videoHours: number;
}

export type StatKey = "sentences" | "hours" | "videoHours";
export type StatRange = "30" | "90" | "all";

export interface Bucket {
  /** Stable per-bucket identity; the X axis dataKey. */
  id: string;
  /** Tooltip heading: "Tue, Sep 8, 2026", "Week of Jul 6 – Jul 12", "Aug 2026". */
  label: string;
  /** Row label for the per-period amount in the tooltip. */
  periodLabel: string;
  /** Axis tick text, or null when this slot carries no tick. */
  tick: string | null;
  /** Cumulative totals as of the end of the bucket. */
  cum: Record<StatKey, number>;
  /** Amount accrued within the bucket. */
  amount: Record<StatKey, number>;
}

export const RANGE_OPTIONS: { value: StatRange; label: string; period: string }[] = [
  { value: "30", label: "Last 30 days", period: "Per day" },
  { value: "90", label: "Last 90 days", period: "Per week" },
  { value: "all", label: "All time", period: "Per month" },
];

const DAY_MS = 86_400_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const KEYS: StatKey[] = ["sentences", "hours", "videoHours"];
const ZERO: Record<StatKey, number> = { sentences: 0, hours: 0, videoHours: 0 };

/** The user's LOCAL calendar day, YYYY-MM-DD. Everything in `daily_stats` is
 *  filed under it, so use this and never `toISOString()`, which is the UTC day. */
export function isoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseIso(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function addDays(d: Date, n: number): Date {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
}

/** Monday of the week containing `d`. */
function startOfWeek(d: Date): Date {
  return addDays(d, -((d.getDay() + 6) % 7));
}

function startOfMonth(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}

function monthDay(d: Date): string {
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

/** Last history row on or before `date` — the cumulative totals as of that day. */
function cumulativeAt(history: HistoryRow[], date: Date): Record<StatKey, number> {
  const key = isoDate(date);
  let lo = 0;
  let hi = history.length - 1;
  let best: HistoryRow | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (history[mid].date <= key) {
      best = history[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best ? { sentences: best.sentences, hours: best.hours, videoHours: best.videoHours } : ZERO;
}

interface Span {
  start: Date;
  end: Date;
  partial: boolean;
}

function spansFor(range: StatRange, from: Date, today: Date): Span[] {
  const spans: Span[] = [];
  if (range === "30") {
    for (let d = from; d <= today; d = addDays(d, 1)) spans.push({ start: d, end: d, partial: false });
  } else if (range === "90") {
    for (let s = startOfWeek(from); s <= today; s = addDays(s, 7)) {
      const e = addDays(s, 6);
      spans.push({ start: s < from ? from : s, end: e > today ? today : e, partial: s < from || e > today });
    }
  } else {
    for (let s = startOfMonth(from); s <= today; s = new Date(s.getFullYear(), s.getMonth() + 1, 1)) {
      const e = new Date(s.getFullYear(), s.getMonth() + 1, 0);
      spans.push({ start: s < from ? from : s, end: e > today ? today : e, partial: e > today });
    }
  }
  return spans;
}

/**
 * Build the calendar-continuous buckets for one range. `history` must be sorted
 * ascending by date (the server sends it that way).
 */
export function bucketHistory(history: HistoryRow[], range: StatRange, today: Date = new Date()): Bucket[] {
  if (history.length === 0) return [];
  const day0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const from = range === "all" ? parseIso(history[0].date) : addDays(day0, -(Number(range) - 1));

  return spansFor(range, from, day0).map((span, i) => {
    const cum = cumulativeAt(history, span.end);
    const before = cumulativeAt(history, addDays(span.start, -1));
    const amount = { ...ZERO };
    for (const k of KEYS) amount[k] = Math.max(0, cum[k] - before[k]);

    let label: string;
    let periodLabel: string;
    let tick: string | null;
    if (range === "30") {
      label = span.start.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
      periodLabel = "That day";
      tick = span.start.getDay() === 1 ? `${span.start.getMonth() + 1}/${span.start.getDate()}` : null;
    } else if (range === "90") {
      label = `Week of ${monthDay(span.start)} – ${monthDay(span.end)}${span.partial ? " (partial)" : ""}`;
      periodLabel = "That week";
      tick = i % 2 === 0 ? monthDay(startOfWeek(span.start)) : null;
    } else {
      label = `${MONTHS[span.start.getMonth()]} ${span.start.getFullYear()}${span.partial ? " (so far)" : ""}`;
      periodLabel = "That month";
      const showYear = span.start.getMonth() === 0 || i === 0;
      tick = MONTHS[span.start.getMonth()] + (showYear ? ` ’${String(span.start.getFullYear()).slice(2)}` : "");
    }

    return { id: isoDate(span.start), label, periodLabel, tick, cum, amount };
  });
}
