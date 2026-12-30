import { rowState } from "@/lib/forecastReplay/horizon";
import { oneSideRate } from "@/lib/ledgerAccuracy";
import type { SourceStyle } from "@/lib/forecastReplay/sourceStyle";
import type { ReplayRecord, ReplaySource } from "@/lib/forecastReplay/types";
import { sourceNote } from "@/lib/forecastReplay/view";
import { RecordBadges } from "./RecordBadges";

type Stats = Record<string, Record<string, number | string | null>>;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const num = (v: unknown, d = 2) => (finite(v) ? v.toFixed(d) : "—");
const rate = (v: unknown) => (finite(v) ? `${(v * 100).toFixed(0)}%` : "—");

interface Props {
  ids: string[];
  stats: Stats;
  styles: Record<string, SourceStyle>;
  /** Loaded records of the shown sources (all horizons): tells "no point at this horizon" from "no evaluations". */
  records: ReplayRecord[];
  horizon: number;
  /** The bundle's source list: an errored or empty source shows the server's reason instead of "no point". */
  sources?: ReplaySource[];
}

/** One row per server summary. A source with both live and replay records is summarised per provenance
 *  (`id:live`, `id:replay`), never pooled, so each row also counts only its own records. */
function statsRows(id: string, stats: Stats, records: ReplayRecord[]) {
  const keys = stats[id] ? [] : Object.keys(stats).filter((k) => k.startsWith(`${id}:`)).sort();
  if (!keys.length) return [{ key: id, id, label: "", s: stats[id], rows: records }];
  return keys.map((key) => {
    const provenance = key.slice(id.length + 1);
    return { key, id, label: ` (${provenance})`, s: stats[key], rows: records.filter((r) => r.provenance === provenance) };
  });
}

/** Server-computed accuracy per source at the chosen horizon (no client recomputation). */
export function SourceComparisonTable({ ids, stats, styles, records, horizon, sources = [] }: Props) {
  return (
    <div className="overflow-x-auto rounded-lg border border-border/50">
      <table className="w-full text-[11px]" data-testid="source-comparison">
        <thead>
          <tr className="border-b bg-muted/30 text-left text-muted-foreground">
            <th className="px-2 py-1 font-medium">Source</th>
            <th className="px-2 py-1 text-right font-medium">n</th>
            <th className="px-2 py-1 text-right font-medium">MAE %</th>
            <th className="px-2 py-1 text-right font-medium">Bias %</th>
            <th className="px-2 py-1 text-right font-medium">Direction hit</th>
            <th className="px-2 py-1 text-right font-medium" title="What always calling the commoner side scores on the same calls">One side</th>
            <th className="px-2 py-1 text-right font-medium" title="Calls whose windows share no session; the 95% range is on that many">Separate</th>
            <th className="px-2 py-1 text-right font-medium">In band</th>
          </tr>
        </thead>
        <tbody>
          {ids.flatMap((id) => statsRows(id, stats, records)).map(({ key, id, label, s, rows: records }) => {
            const info = sources.find((x) => x.source_id === id);
            const state = rowState(records, s, id, horizon, info);
            return (
              <tr key={key} className="border-b last:border-0">
                <td className="px-2 py-1">
                  <span className="mr-1.5 inline-block h-2 w-2 rounded-full" style={{ background: styles[id]?.color }} />
                  {styles[id]?.label ?? id}{label}
                  <RecordBadges records={records.filter((r) => r.source_id === id)} />
                </td>
                {state !== "ok" ? (
                  <td colSpan={7} className="px-2 py-1 text-right text-muted-foreground" data-testid={`row-state-${state}`}>
                    {(state === "error" || state === "empty") && info ? sourceNote(info) : state === "no-point" ? `no ${horizon}d point` : state === "pending" ? `no matured ${horizon}d point yet` : `no evaluations at ${horizon}d`}
                  </td>
                ) : (
                  <>
                    <td className="px-2 py-1 text-right tabular-nums">{finite(s?.eval_count) ? s.eval_count : "—"}</td>
                    <td className="px-2 py-1 text-right tabular-nums">{num(s?.mae_pct)}</td>
                    <td className="px-2 py-1 text-right tabular-nums">{num(s?.bias_pct)}</td>
                    <td className="px-2 py-1 text-right tabular-nums">{rate(s?.direction_hit_rate)}</td>
                    <td className="px-2 py-1 text-right tabular-nums">{oneSideRate(finite(s?.direction_up_rate) ? s.direction_up_rate : null)}</td>
                    <td className="px-2 py-1 text-right tabular-nums whitespace-nowrap">
                      {finite(s?.independent_calls) ? s.independent_calls : "—"}
                      {finite(s?.direction_ci_low) && finite(s?.direction_ci_high) ? ` (${Math.round(s.direction_ci_low * 100)}–${rate(s.direction_ci_high)})` : ""}
                    </td>
                    <td className="px-2 py-1 text-right tabular-nums" title="matured points inside the recorded p10-p90 band / matured points with a band">
                      {finite(s?.in_band_rate) ? `${rate(s.in_band_rate)}${finite(s.in_band_total) ? ` (${s.in_band_count}/${s.in_band_total})` : ""}` : "—"}
                    </td>
                  </>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
