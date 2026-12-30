import { useCallback, useEffect, useState } from "react";
import { api, type IndexReportResponse, type ExecutionBacktestReport } from "@/lib/api";
import { formatIst } from "@/lib/istTime";
import { statusCodeLabel } from "@/lib/statusCodeLabels";

const pct = (v: number | null | undefined) => (v == null ? "—" : `${v.toFixed(2)}%`);

/** What trading the track's calls would have returned after India futures charges, on rows the threshold never saw. */
export function ExecutionBacktestPanel() {
  const [res, setRes] = useState<IndexReportResponse<ExecutionBacktestReport> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (refresh: boolean) => {
    setLoading(true);
    setError(null);
    try {
      setRes(await api.getIndexExecutionBacktest(refresh));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Execution backtest request failed");
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load(false);
  }, [load]);

  const report = res?.report;
  const holdout = report?.holdout_result;
  return (
    <div className="rounded-xl border border-border/60 bg-card p-3 text-[11px] shadow-sm">
      {error || !report?.threshold_sweep ? (
        <p className="text-muted-foreground">
          {error ?? (res ? statusCodeLabel(res.message || report?.message || "No execution backtest yet.") : "Loading…")}
        </p>
      ) : (
        <>
          {report.stale_reason ? (
            <p
              className="mb-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-amber-900 dark:text-amber-200"
              data-testid="execution-backtest-stale"
            >
              Old result: {report.stale_reason}. The figures below are not current.
            </p>
          ) : null}
          <p className="tabular-nums">
            Threshold {report.best_threshold} chosen on {report.selection_rows} windows; hold-out ({report.eval_rows} windows):{" "}
            {holdout ? `net ${pct(holdout.net_return_pct)}, gross ${pct(holdout.gross_return_pct)}, ${holdout.trades} trades` : "too few rows"}
          </p>
          <p className="mt-1 text-muted-foreground">Computed {formatIst(report.as_of)}</p>
        </>
      )}
      <button type="button" className="mt-2 underline" disabled={loading} onClick={() => void load(true)}>
        {loading ? "Running…" : "Recompute"}
      </button>
    </div>
  );
}
