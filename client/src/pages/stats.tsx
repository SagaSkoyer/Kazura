import { useState } from "react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, softSelectContent, softSelectTrigger } from "@/components/ui/select";
import { useQuery } from "@tanstack/react-query";
import { BookOpen, Clock, Info, MessageSquareText, Video } from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import {
  ComposedChart, Bar, Cell, Line, XAxis, YAxis, CartesianGrid,
  Tooltip as RechartsTooltip, ResponsiveContainer,
} from "recharts";
import { bucketHistory, isoDate, RANGE_OPTIONS, type Bucket, type HistoryRow, type StatKey, type StatRange } from "@/lib/stats-buckets";

// The three progress graphs share one shape: a cumulative line on the left
// axis and the per-period amount as bars on the right axis, over a
// calendar-continuous X axis whose period follows the selected range (see
// `@/lib/stats-buckets`). Chart text and grid take the theme's tokens so the
// graph reads in both colour schemes.
// The line and bars share one colour pair across all three graphs — a light
// line for the cumulative total, dark grey bars for the per-period amount —
// rather than each graph picking its own accent, so the three read as one
// system instead of drifting (as chart-3's dark line/bar pair once did).
const LINE_COLOR = "var(--primary)";
const BAR_COLOR = "var(--chart-3)";

function ProgressChart({
  buckets, statKey, format, range,
}: {
  buckets: Bucket[];
  statKey: StatKey;
  format: (v: number) => string;
  range: StatRange;
}) {
  const data = buckets.map((b) => ({ id: b.id, cum: b.cum[statKey], amount: b.amount[statKey] }));
  const tickFor = new Map(buckets.filter((b) => b.tick).map((b) => [b.id, b.tick as string]));
  const byId = new Map(buckets.map((b) => [b.id, b]));
  const period = RANGE_OPTIONS.find((o) => o.value === range)?.period ?? "";
  const lastId = buckets[buckets.length - 1]?.id;

  return (
    <div>
      <div className="flex justify-center gap-4 text-xs text-muted-foreground mb-2">
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block w-3.5 h-[3px] rounded-sm" style={{ background: LINE_COLOR }} />
          Cumulative
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block w-2.5 h-2.5 rounded-[2px] opacity-50" style={{ background: BAR_COLOR }} />
          {period}
        </span>
      </div>
      <ResponsiveContainer width="100%" height={220}>
        <ComposedChart data={data} margin={{ top: 8, right: 0, bottom: 0, left: 0 }} barCategoryGap="20%">
          <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
          <XAxis
            dataKey="id"
            ticks={Array.from(tickFor.keys())}
            interval={0}
            tickFormatter={(id: string) => tickFor.get(id) ?? ""}
            tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
            tickLine={false}
            axisLine={{ stroke: "var(--border)" }}
          />
          <YAxis
            yAxisId="cum"
            domain={["auto", "auto"]}
            width={44}
            tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
            tickLine={false}
            axisLine={false}
            tickFormatter={(v: number) => (v >= 1000 ? `${(v / 1000).toFixed(v % 1000 ? 1 : 0)}k` : String(v))}
          />
          <YAxis
            yAxisId="amount"
            orientation="right"
            domain={[0, "auto"]}
            width={40}
            tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
            tickLine={false}
            axisLine={false}
            tickFormatter={(v: number) => (v >= 1000 ? `${(v / 1000).toFixed(v % 1000 ? 1 : 0)}k` : String(v))}
          />
          <RechartsTooltip
            cursor={{ stroke: "var(--muted-foreground)", strokeOpacity: 0.5 }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const row = payload[0].payload as { id: string; cum: number; amount: number };
              const bucket = byId.get(row.id);
              if (!bucket) return null;
              return (
                <div className="rounded-xl border border-border bg-popover text-popover-foreground px-3 py-2 text-xs shadow-md min-w-[150px]">
                  <div className="text-muted-foreground mb-1">{bucket.label}</div>
                  <div className="flex justify-between gap-4 tabular-nums">
                    <span className="text-muted-foreground">Cumulative</span>
                    <span>{format(row.cum)}</span>
                  </div>
                  <div className="flex justify-between gap-4 tabular-nums">
                    <span className="text-muted-foreground">{bucket.periodLabel}</span>
                    <span>{row.amount ? format(row.amount) : "—"}</span>
                  </div>
                </div>
              );
            }}
          />
          <Bar yAxisId="amount" dataKey="amount" fill={BAR_COLOR} fillOpacity={0.5} radius={[3, 3, 0, 0]} maxBarSize={28} isAnimationActive={false}>
            {data.map((d) => (
              <Cell key={d.id} fillOpacity={d.id === lastId ? 0.9 : 0.5} />
            ))}
          </Bar>
          <Line
            yAxisId="cum"
            type="linear"
            dataKey="cum"
            stroke={LINE_COLOR}
            strokeWidth={2}
            dot={false}
            activeDot={{ r: 4, fill: LINE_COLOR, stroke: "var(--card)", strokeWidth: 2 }}
            isAnimationActive={false}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

export default function Stats() {
  const { user } = useAuth();
  const language = (user as any)?.lastLanguage || "Japanese";
  const [range, setRange] = useState<StatRange>("30");

  // The server cannot know what day it is here, so "today" is told to it.
  const today = isoDate(new Date());

  const { data: statsData, isLoading } = useQuery({
    queryKey: [`/api/stats/daily/${user?.id}`, language, today],
    queryFn: async () => {
      const res = await fetch(`/api/stats/daily/${user?.id}?language=${encodeURIComponent(language)}&today=${today}`);
      if (!res.ok) throw new Error("Failed to fetch stats");
      return res.json();
    },
    enabled: !!user?.id,
  });

  if (!user) {
    return <div>Please log in to access stats.</div>;
  }

  if (isLoading) {
    return (
      <div className="space-y-6">
        <div className="animate-pulse space-y-4">
          <div className="h-6 w-1/4 rounded-xl bg-ui-button-soft"></div>
          <div className="h-32 rounded-xl bg-ui-button-soft"></div>
        </div>
      </div>
    );
  }

  const totalSentences = statsData?.total?.readSentences || 0;
  const todaySentences = statsData?.today?.readSentences || 0;
  const totalHours = (statsData?.total?.readingSeconds || 0) / 3600;
  const todayHours = (statsData?.today?.readingSeconds || 0) / 3600;
  // One "video" figure, not four. The four locations are stored in their own
  // daily_stats columns and the server adds them up into videoSeconds (the
  // split is still on the payload as videoBySource). See the POST
  // /api/user/<id>/video-stats route.
  const totalVideoHours = (statsData?.total?.videoSeconds || 0) / 3600;
  const todayVideoHours = (statsData?.today?.videoSeconds || 0) / 3600;
  const history: HistoryRow[] = statsData?.history || [];
  const buckets = bucketHistory(history, range);

  const formatCount = (v: number) => Math.round(v).toLocaleString();
  const formatHours = (v: number) => `${v.toFixed(1)} hr`;

  const rangeSelect = (
    <div className="flex items-center justify-end gap-2">
      <span className="text-sm text-muted-foreground">Show</span>
      <Select value={range} onValueChange={(v) => setRange(v as StatRange)}>
        <SelectTrigger className={`w-[160px] ${softSelectTrigger}`} aria-label="Graph range">
          <SelectValue />
        </SelectTrigger>
        <SelectContent className={softSelectContent}>
          {RANGE_OPTIONS.map((o) => (
            <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );

  return (
    <div className="space-y-6">
      {history.length > 1 && rangeSelect}

      {/* Top section: Sentences, Hours and Video — each with counter stacked above its graph */}
      <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-6">
        {/* Sentences column */}
        <div className="flex flex-col gap-4 py-2">
            <div className="flex flex-col items-center justify-center py-2">
              <MessageSquareText className="h-10 w-10 mb-3 text-muted-foreground" />
              <p className="text-sm font-medium uppercase tracking-wider text-muted-foreground">Total Sentences Read</p>
              <p className="text-6xl font-semibold mt-2 tabular-nums">{totalSentences.toLocaleString()}</p>
              <p className="text-sm mt-3 text-muted-foreground">
                +{todaySentences.toLocaleString()} today
              </p>
            </div>
            {history.length > 1 ? (
              <ProgressChart buckets={buckets} statKey="sentences" format={formatCount} range={range} />
            ) : (
              <div className="flex items-center justify-center h-[220px] text-muted-foreground text-sm">
                Read on more days to see your progress graph
              </div>
            )}
        </div>

        {/* Hours column */}
        <div className="flex flex-col gap-4 py-2">
            <div className="flex flex-col items-center justify-center py-2">
              <Clock className="h-10 w-10 mb-3 text-muted-foreground" />
              <p className="text-sm font-medium uppercase tracking-wider text-muted-foreground">Total Hours Read</p>
              <p className="text-6xl font-semibold mt-2 tabular-nums">{totalHours.toFixed(1)}</p>
              <p className="text-sm mt-3 text-muted-foreground">
                +{todayHours.toFixed(1)} today
              </p>
            </div>
            {history.length > 1 ? (
              <ProgressChart buckets={buckets} statKey="hours" format={formatHours} range={range} />
            ) : (
              <div className="flex items-center justify-center h-[220px] text-muted-foreground text-sm">
                Read on more days to see your progress graph
              </div>
            )}
        </div>

        {/* Video column — all four video surfaces combined */}
        <div className="flex flex-col gap-4 py-2">
            <div className="flex flex-col items-center justify-center py-2">
              <Video className="h-10 w-10 mb-3 text-muted-foreground" />
              <p className="text-sm font-medium uppercase tracking-wider text-muted-foreground">Total Hours Watched</p>
              <p className="text-6xl font-semibold mt-2 tabular-nums">{totalVideoHours.toFixed(1)}</p>
              <p className="text-sm mt-3 text-muted-foreground">
                +{todayVideoHours.toFixed(1)} today
              </p>
            </div>
            {history.length > 1 ? (
              <ProgressChart buckets={buckets} statKey="videoHours" format={formatHours} range={range} />
            ) : (
              <div className="flex items-center justify-center h-[220px] text-muted-foreground text-sm">
                Watch on more days to see your progress graph
              </div>
            )}
        </div>
      </div>

      <hr className="border-border" />

      {/* Detailed stats table */}
      <section className="space-y-4">
        <h2 className="text-xl font-semibold leading-none tracking-tight flex items-center gap-2">
          <BookOpen className="h-6 w-6" />
          Reading &amp; Watching Statistics
        </h2>
        <div>
          <TooltipProvider>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="text-left">Metric</TableHead>
                  <TableHead className="text-center">Today</TableHead>
                  <TableHead className="text-center">Total</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableRow>
                  <TableCell className="font-medium">Read Sentences</TableCell>
                  <TableCell className="text-center font-mono">
                    {todaySentences.toLocaleString()}
                  </TableCell>
                  <TableCell className="text-center font-mono">
                    {totalSentences.toLocaleString()}
                  </TableCell>
                </TableRow>
                <TableRow>
                  <TableCell className="font-medium">
                    <div className="flex items-center gap-2">
                      Reading Time
                      <Tooltip>
                        <TooltipTrigger>
                          <Info className="h-4 w-4 text-muted-foreground" />
                        </TooltipTrigger>
                        <TooltipContent>
                          <p>Timer pauses after 30 seconds of inactivity in sentence view</p>
                          <p>Timer pauses after 5 minutes of inactivity in page view</p>
                        </TooltipContent>
                      </Tooltip>
                    </div>
                  </TableCell>
                  <TableCell className="text-center font-mono">
                    {((statsData?.today?.readingSeconds || 0) / 3600).toFixed(1)} hr
                  </TableCell>
                  <TableCell className="text-center font-mono">
                    {((statsData?.total?.readingSeconds || 0) / 3600).toFixed(1)} hr
                  </TableCell>
                </TableRow>
                <TableRow>
                  <TableCell className="font-medium">
                    <div className="flex items-center gap-2">
                      Video Watch Time
                      <Tooltip>
                        <TooltipTrigger>
                          <Info className="h-4 w-4 text-muted-foreground" />
                        </TooltipTrigger>
                        <TooltipContent>
                          <p>Counts only while a video is playing, paused time excluded</p>
                          <p>YouTube, Netflix, Bilibili and the local player combined</p>
                        </TooltipContent>
                      </Tooltip>
                    </div>
                  </TableCell>
                  <TableCell className="text-center font-mono">
                    {todayVideoHours.toFixed(1)} hr
                  </TableCell>
                  <TableCell className="text-center font-mono">
                    {totalVideoHours.toFixed(1)} hr
                  </TableCell>
                </TableRow>
                <TableRow>
                  <TableCell className="font-medium">Read Characters</TableCell>
                  <TableCell className="text-center font-mono">
                    {statsData?.today?.readCharacters?.toLocaleString() || '0'}
                  </TableCell>
                  <TableCell className="text-center font-mono">
                    {statsData?.total?.readCharacters?.toLocaleString() || '0'}
                  </TableCell>
                </TableRow>
                <TableRow>
                  <TableCell className="font-medium">
                    <div className="flex items-center gap-2">
                      Read Pages
                      <Tooltip>
                        <TooltipTrigger>
                          <Info className="h-4 w-4 text-muted-foreground" />
                        </TooltipTrigger>
                        <TooltipContent>
                          <p>Pages calculated as characters ÷ 1,500</p>
                        </TooltipContent>
                      </Tooltip>
                    </div>
                  </TableCell>
                  <TableCell className="text-center font-mono">
                    {statsData?.today?.readPages?.toLocaleString() || '0'}
                  </TableCell>
                  <TableCell className="text-center font-mono">
                    {statsData?.total?.readPages?.toLocaleString() || '0'}
                  </TableCell>
                </TableRow>
                <TableRow>
                  <TableCell className="font-medium">
                    <div className="flex items-center gap-2">
                      Read Books
                      <Tooltip>
                        <TooltipTrigger>
                          <Info className="h-4 w-4 text-muted-foreground" />
                        </TooltipTrigger>
                        <TooltipContent>
                          <p>Books calculated as 150 pages</p>
                        </TooltipContent>
                      </Tooltip>
                    </div>
                  </TableCell>
                  <TableCell className="text-center font-mono">
                    {statsData?.today?.readBooks || '0.00'}
                  </TableCell>
                  <TableCell className="text-center font-mono">
                    {statsData?.total?.readBooks || '0.00'}
                  </TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </TooltipProvider>
        </div>
      </section>
    </div>
  );
}
