import { useMemo, useState } from "react";
import { POLL_MS } from "@/lib/niftyIntraday";
import { intervalVolume, strikesAround, type IntradayFlow } from "@/lib/niftyPositioning";
import { CALL, CARD, PUT, SELECT, count } from "./format";

const WINDOWS = [15, 30, 60, 0] as const;
type WindowMinutes = (typeof WINDOWS)[number];

function recordedVolume(values: (number | null)[]) {
  const known = values.filter((value): value is number => value != null && Number.isFinite(value) && value >= 0);
  return { sum: known.length ? known.reduce((sum, value) => sum + value, 0) : null, slots: known.length };
}

export function strikeVolumeProfile(flow: IntradayFlow, spot: number | null, minutes: number) {
  const available = flow.times.length;
  const slots = minutes ? Math.ceil(minutes / flow.bucket_minutes) : available;
  const start = Math.max(0, available - slots);
  const candles = flow.volume_kind === "candles";
  const volume = (row: (number | null)[] | undefined) => {
    const raw = row ?? [];
    return recordedVolume((candles ? raw : intervalVolume(raw)).slice(start, available));
  };
  const wanted = new Set(
    strikesAround(flow.strikes.map((strike) => ({ strike, ce: null, pe: null })), spot, 10).map(({ strike }) => strike),
  );
  const rows = flow.strikes.flatMap((strike, i) => wanted.has(strike)
    ? [{ strike, call: volume(flow.ce_volume[i]), put: volume(flow.pe_volume[i]) }]
    : []).sort((left, right) => right.strike - left.strike);
  return { rows, times: flow.times.slice(start) };
}

function VolumeCell({ reading, slots, max, color, side }: {
  reading: ReturnType<typeof recordedVolume>; slots: number; max: number; color: string; side: string;
}) {
  return (
    <td className="relative min-w-28 px-2 py-1 text-end tabular-nums" title={`${side}: ${reading.slots} of ${slots} slots recorded`}>
      {reading.sum != null && (
        <span aria-hidden="true" className="absolute inset-y-0.5 start-0 rounded-sm opacity-25"
          style={{ width: `${100 * reading.sum / max}%`, background: color }} />
      )}
      <span className="relative">{count(reading.sum)}</span>
      {reading.sum != null && reading.slots < slots && <span className="relative ms-1 text-muted-foreground">({reading.slots}/{slots})</span>}
    </td>
  );
}

export function StrikeVolume({ flow, spot }: { flow: IntradayFlow; spot: number | null }) {
  const [minutes, setMinutes] = useState<WindowMinutes>(15);
  const profile = useMemo(() => strikeVolumeProfile(flow, spot, minutes), [flow, spot, minutes]);
  const { rows, times } = profile;
  const maximum = Math.max(1, ...rows.flatMap((row) => [row.call.sum ?? 0, row.put.sum ?? 0]));
  const available = rows.some((row) => row.call.sum != null || row.put.sum != null);
  const incomplete = rows.some((row) => row.call.slots < times.length || row.put.slots < times.length);
  const findBusiest = (side: "call" | "put") => {
    const values = rows.map((row) => row[side].sum ?? 0);
    const highest = Math.max(0, ...values);
    return highest > 0 ? rows.filter((_, i) => values[i] === highest).map((row) => row.strike.toLocaleString("en-IN")).join(", ") : "—";
  };
  return (
    <section className={`${CARD} overflow-x-auto`} aria-labelledby="nifty-strike-volume">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="nifty-strike-volume" className="text-sm font-semibold">Traded volume by strike</h2>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          Volume window
          <select className={SELECT} value={minutes} onChange={(event) => setMinutes(Number(event.target.value) as WindowMinutes)}>
            {WINDOWS.map((window) => <option key={window} value={window}>{window ? `Last ${window} min` : "All recorded slots"}</option>)}
          </select>
        </label>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        {flow.date} · Expiry {flow.expiry} · {times[0] ?? "—"}–{times[times.length - 1] ?? "—"} IST bucket times · {flow.bucket_minutes}-minute buckets.
        {" "}The page checks for new readings every {POLL_MS / 1000}s while the market is open and the tab is visible.
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        Calls and puts use the same scale. The bars show how many contracts traded at each strike. The latest bucket may still be forming.
        {" "}The feed cannot identify the initiating buyer or seller.
        {incomplete && " Counts use recorded slots only. A fraction shows coverage; a dash means no comparable readings."}
      </p>
      {available && (
        <p className="mt-3 text-xs font-medium tabular-nums">
          Busiest recorded strikes · Calls {findBusiest("call")} · Puts {findBusiest("put")}
        </p>
      )}
      {!available ? (
        <p className="mt-3 text-sm text-muted-foreground">No comparable volume readings in this window.</p>
      ) : (
        <table className="mt-3 w-full text-xs">
          <thead><tr className="text-muted-foreground"><th scope="col" className="p-1 text-start">Strike</th><th scope="col" className="p-1 text-end">Calls</th><th scope="col" className="p-1 text-end">Puts</th></tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.strike} className="border-t border-border/40">
                <th scope="row" className="p-1 text-start tabular-nums">{row.strike.toLocaleString("en-IN")}</th>
                <VolumeCell reading={row.call} slots={times.length} max={maximum} color={CALL} side="Calls" />
                <VolumeCell reading={row.put} slots={times.length} max={maximum} color={PUT} side="Puts" />
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
