import { useEffect, useMemo, useState } from "react";
import { Circle, CircleSlash, History, Moon, TriangleAlert, type LucideIcon } from "lucide-react";
import { useIsDark } from "@/hooks/useIsDark";
import { cn } from "@/lib/utils";
import {
  ageSeconds,
  isToday,
  sinceFirst,
  status,
  type Levels,
  type NiftyIntradayData,
  type Status,
} from "@/lib/niftyIntraday";
import { EChart } from "./EChart";
import { todayChart } from "./chartOptions";
import { CARD, DASH, change, level, ratio, signed } from "./format";

const STATUS: Record<Status, { icon: LucideIcon; tone: string }> = {
  Live: { icon: Circle, tone: "fill-success text-success" },
  Stale: { icon: TriangleAlert, tone: "text-warning" },
  Closed: { icon: Moon, tone: "text-muted-foreground" },
  Replay: { icon: History, tone: "text-info" },
  "No data": { icon: CircleSlash, tone: "text-muted-foreground" },
};

const IST = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit" });

const age = (s: number) => (s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`);

/** A clock that ticks only while there is a live age to count. */
function useNow(live: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setNow(Date.now());
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, [live]);
  return now;
}

/** Spot, how fresh the figures are, and which contract they describe. */
export function LiveHeader({ data, error }: { data: NiftyIntradayData | null; error: string | null }) {
  const now = useNow(isToday(data));
  const word = status(data, now);
  const { icon: Icon, tone } = STATUS[word];
  const move = data?.spot != null && data.previous_close != null ? data.spot - data.previous_close : null;
  return (
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
      <span className="text-3xl font-semibold tabular-nums">{level(data?.spot)}</span>
      {move !== null && (
        <span className={cn("tabular-nums", change(move))}>
          {move > 0 ? "+" : ""}
          {level(move)} ({((move / data!.previous_close!) * 100).toFixed(2)}%)
        </span>
      )}
      {(data || error) && (
        <span role="status" className="flex items-center gap-1.5 font-medium">
          <Icon aria-hidden="true" className={cn("h-3.5 w-3.5", tone)} />
          {word}
        </span>
      )}
      {data?.as_of && (
        <span className="tabular-nums text-muted-foreground">
          OI as of {IST.format(new Date(data.as_of))}
          {!data.replay && ` (${age(ageSeconds(data.as_of, now))})`}
        </span>
      )}
      {data?.expiry && <span className="text-muted-foreground">Expiry {data.expiry}</span>}
      {data && <span className="text-muted-foreground">{data.date}</span>}
      {error && (
        <span role="alert" className="text-danger">
          {data ? "Update failed, showing the last reading: " : ""}
          {error}
        </span>
      )}
    </div>
  );
}

const FIGURES: { key: keyof Levels; label: string; format: (v: number | null) => string }[] = [
  { key: "put_wall", label: "Put wall", format: level },
  { key: "call_wall", label: "Call wall", format: level },
  { key: "max_pain", label: "Max pain", format: level },
  { key: "pcr", label: "Opening-band OI PCR", format: ratio },
  { key: "straddle", label: "Straddle", format: (v) => (v === null ? DASH : `±${level(v)}`) },
];

function Figures({ points, since }: { points: Levels[]; since: string }) {
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-5">
      {FIGURES.map((f) => {
        const { value, change: moved } = sinceFirst(points, f.key);
        const text = moved === null ? null : f.key === "pcr" ? `${moved > 0 ? "+" : ""}${moved.toFixed(2)}` : signed(moved);
        return (
          <div key={f.key}>
            <dt className="text-xs text-muted-foreground">{f.label}</dt>
            <dd className="text-xl font-semibold tabular-nums">{f.format(value)}</dd>
            <dd className="text-xs tabular-nums text-muted-foreground">{text === null ? DASH : `${text} ${since}`}</dd>
          </div>
        );
      })}
    </dl>
  );
}

const COLUMNS: [keyof Levels | "ce_oi_change" | "pe_oi_change", string, (v: number | null) => string][] = [
  ["spot", "Spot", level],
  ["put_wall", "Put wall", level],
  ["call_wall", "Call wall", level],
  ["max_pain", "Max pain", level],
  ["pcr", "Band OI PCR", ratio],
  ["straddle", "Straddle", level],
  ["ce_oi_change", "Call OI change", signed],
  ["pe_oi_change", "Put OI change", signed],
];

export function ReadingsTable({ rows }: { rows: ({ time: string } & Partial<Record<(typeof COLUMNS)[number][0], number | null>>)[] }) {
  const columns = COLUMNS.filter(([key]) => rows.some((r) => key in r));
  return (
    <div className="mt-3 max-h-96 overflow-auto">
      <table className="w-full text-xs tabular-nums">
        <thead className="sticky top-0 bg-card text-muted-foreground">
          <tr>
            <th className="pb-1 pe-3 text-start font-medium">When</th>
            {columns.map(([key, label]) => (
              <th key={key} className="pb-1 pe-3 text-end font-medium whitespace-nowrap">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.time} className="border-t border-border/40">
              <th scope="row" className="py-1 pe-3 text-start font-medium whitespace-nowrap">
                {r.time}
              </th>
              {columns.map(([key, , format]) => (
                <td key={key} className="pe-3 text-end">
                  {format(r[key] ?? null)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function TableToggle({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      className="rounded-md border border-border/60 px-2 py-1 text-xs hover:bg-muted focus-visible:ring-2 focus-visible:ring-primary/40"
      onClick={() => onChange(!on)}
    >
      {on ? "Show as charts" : "Show as table"}
    </button>
  );
}

/** Where the market stands now and how it got there. `close` is the last session's end-of-day levels,
 *  shown when nothing was recorded for this day. */
export function Today({ data, close, failed }: { data: NiftyIntradayData | null; close: { date: string; levels: Levels } | null; failed?: boolean }) {
  const [table, setTable] = useState(false);
  const isDark = useIsDark();
  const points = data?.series ?? [];
  const chart = useMemo(() => todayChart(data?.series ?? []), [data, isDark]);
  const range = data?.strike_range;

  if (!points.length) {
    return (
      <section className={CARD}>
        <h2 className="text-sm font-semibold">{close ? `At the close, ${close.date}` : "Today"}</h2>
        <p className="mt-1 mb-3 text-xs text-muted-foreground">
          {!data
            ? failed ? "The recorded option chain could not be read." : "Waiting for the recorded option chain."
            : data.market_open && data.date === data.today
              ? "No reading has been recorded yet today."
              : "No intraday readings were recorded for this day."}
        </p>
        {close && <Figures points={[close.levels]} since="" />}
      </section>
    );
  }
  return (
    <section className={CARD}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{isToday(data) ? "Today" : `Session of ${data!.date}`}</h2>
        <TableToggle on={table} onChange={setTable} />
      </div>
      <Figures points={points} since={`since ${points[0].time}`} />
      {range && (
        <p className="mt-3 text-xs text-muted-foreground">
          Walls, max pain, band OI PCR and open-interest change use ±{range.each} strikes of the opening strike (
          {level(range.low)} to {level(range.high)}). A break in a line is time with no reading.
          {range.partial > 0 &&
            ` ${range.partial} of ${points.length} readings do not hold every strike in that range, so they show no levels.`}
        </p>
      )}
      <div className="mt-3">
        {table ? (
          <ReadingsTable rows={[...points].reverse()} />
        ) : (
          <EChart option={chart.option} height={chart.height} label="Nifty, walls, max pain, put/call ratio, straddle and open-interest change through the day" />
        )}
      </div>
    </section>
  );
}
