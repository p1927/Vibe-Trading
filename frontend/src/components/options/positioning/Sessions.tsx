import { useMemo, useState } from "react";
import { getChartTheme } from "@/lib/chart-theme";
import { useIsDark } from "@/hooks/useIsDark";
import { PARTICIPANTS, longShare, type Participant, type ParticipantDay } from "@/lib/niftyPositioning";
import { cn } from "@/lib/utils";
import { EChart } from "./EChart";
import { ReadingsTable, TableToggle } from "./Today";
import { chartHeight, formats, stacked, type Pane } from "./chartOptions";
import { CALL, CARD, PUT, SELECT } from "./format";

export const SESSION_CHOICES = [5, 20, 60];

/** Days whose levels moved to a new contract: a jump there is the rollover, not the market. */
export function rollovers(days: ParticipantDay[]): string[] {
  return days.filter((d, i) => i > 0 && d.levels && days[i - 1].levels && d.levels.expiry !== days[i - 1].levels!.expiry).map((d) => d.date);
}

function sessionsChart(days: ParticipantDay[], who: Participant) {
  const theme = getChartTheme();
  const of = (key: "spot" | "put_wall" | "call_wall" | "max_pain" | "pcr" | "straddle") =>
    days.map((d) => d.levels?.[key] ?? null);
  const share = (p: Participant) => days.map((d) => longShare(d.oi[p].fut_idx_long, d.oi[p].fut_idx_short));
  const panes: Pane[] = [
    {
      title: "Nifty close with walls and max pain",
      height: 200,
      format: formats.level,
      series: [
        { name: "Spot", color: theme.tooltipText, data: of("spot") },
        { name: "Call wall", color: CALL, data: of("call_wall"), step: true },
        { name: "Put wall", color: PUT, data: of("put_wall"), step: true },
        { name: "Max pain", color: theme.textColor, data: of("max_pain"), step: true, dashed: true },
      ],
    },
    { title: "Put/call ratio (open interest)", height: 90, format: formats.ratio, series: [{ name: "PCR", color: theme.tooltipText, data: of("pcr") }] },
    { title: "At-the-money straddle, points", height: 90, format: formats.level, series: [{ name: "Straddle", color: theme.tooltipText, data: of("straddle") }] },
    {
      title: `Index futures long share: ${who} against the others, %`,
      height: 130,
      format: (v) => `${Math.round(v)}%`,
      series: PARTICIPANTS.map((p) => ({
        name: p,
        color: p === who ? CALL : theme.textColor,
        data: share(p),
        quiet: p !== who,
        label: true,
      })),
    },
  ];
  const option = stacked(panes, { type: "category", data: days.map((d) => d.date) }, ["Spot", "Call wall", "Put wall", "Max pain"], (v) => String(v).slice(5));
  const marks = rollovers(days).map((date) => ({ xAxis: date }));
  if (marks.length) {
    for (const s of option.series as (Record<string, unknown> & { name: string })[]) {
      if (s.name === "PCR" || s.name === "Straddle") {
        s.markLine = {
          silent: true,
          symbol: "none",
          data: marks,
          label: { show: false },
          lineStyle: { color: theme.axisColor, type: "dotted" },
        };
      }
    }
  }
  return { option, height: chartHeight(panes) };
}

/** How the closing levels and the futures books moved over the last sessions. */
export function Sessions({
  days,
  sessions,
  onSessions,
}: {
  days: ParticipantDay[];
  sessions: number;
  onSessions: (n: number) => void;
}) {
  const [who, setWho] = useState<Participant>("FII");
  const [table, setTable] = useState(false);
  const isDark = useIsDark();
  const chart = useMemo(() => sessionsChart(days, who), [days, who, isDark]);
  return (
    <section className={CARD}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Across sessions</h2>
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Sessions shown" className="flex overflow-hidden rounded-md border border-border/60 text-xs">
            {SESSION_CHOICES.map((n) => (
              <button
                key={n}
                type="button"
                aria-pressed={n === sessions}
                className={cn("px-2 py-1", n === sessions ? "bg-primary/10 font-semibold" : "hover:bg-muted")}
                onClick={() => onSessions(n)}
              >
                {n}
              </button>
            ))}
          </div>
          <select aria-label="Participant" className={SELECT} value={who} onChange={(e) => setWho(e.target.value as Participant)}>
            {PARTICIPANTS.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
          <TableToggle on={table} onChange={setTable} />
        </div>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        End of day, {days.length} sessions, on the nearest expiry still open after each close. Participant positions are
        published after the close. A dotted line marks a move to a new expiry.
      </p>
      <div className="mt-3">
        {table ? (
          <ReadingsTable rows={[...days].reverse().map((d) => ({ time: d.date, ...d.levels }))} />
        ) : (
          <EChart option={chart.option} height={chart.height} label="Closing levels and index-futures long share over the last sessions" />
        )}
      </div>
    </section>
  );
}
