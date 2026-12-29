import { useEffect, useState } from "react";
import { api, type IndexReportResponse, type FanDeltaReport } from "@/lib/api";

const pct = (v: number | null | undefined) => (v == null ? "—" : `${v.toFixed(2)}%`);
// The band is in index points (`range_low`/`range_high` are levels), unlike the expected move.
const pts = (v: number | null | undefined) => (v == null ? "—" : `${v.toFixed(0)} pts`);

/** The newest forecast fan's horizon-to-horizon deltas and, once points mature, its error per granularity bucket. */
export function FanDeltaPanel() {
  const [res, setRes] = useState<IndexReportResponse<FanDeltaReport> | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api
      .getIndexFanDelta()
      .then((r) => live && setRes(r))
      .catch((e) => live && setError(e instanceof Error ? e.message : "Fan delta request failed"));
    return () => {
      live = false;
    };
  }, []);

  const report = res?.report;
  if (!report?.consecutive_deltas) {
    return <p className="text-xs text-muted-foreground">{error ?? (res ? (res.message || report?.message || "No fan report yet.") : "Loading…")}</p>;
  }
  return (
    <div className="rounded-xl border border-border/60 bg-card p-3 text-[11px] shadow-sm">
      <p className="text-muted-foreground">
        Fan {report.fan_id}: {report.matured_count} matured, {report.pending_count} pending
      </p>
      <table className="mt-2 w-full tabular-nums">
        <thead>
          <tr className="text-left text-muted-foreground">
            <th>Horizon</th>
            <th>Expected move</th>
            <th>Band half-width change</th>
            <th>Direction</th>
          </tr>
        </thead>
        <tbody>
          {report.consecutive_deltas.map((d) => (
            <tr key={`${d.horizon_from}-${d.horizon_to}`}>
              <td>{d.horizon_from}d to {d.horizon_to}d</td>
              <td>{pct(d.expected_return_pct_from)} to {pct(d.expected_return_pct_to)}</td>
              <td>{pts(d.band_half_width_delta)}</td>
              <td>{d.direction_flip ? "flips" : "same"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {Object.entries(report.correction_factor ?? {}).map(([bucket, m]) => (
        <p key={bucket} className="mt-1">
          {bucket}: {m.sample_count} matured, mean error {pct(m.mae_pct)}, bias {pct(m.bias_pct)}
        </p>
      ))}
    </div>
  );
}
