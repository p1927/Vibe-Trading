import { useMemo } from "react";
import type { IndexPredictionHistoryMeta, IndexPredictionHistoryRow } from "@/lib/api";
import { IndexForecastLevelChart } from "@/components/charts/IndexForecastLevelChart";
import { IndexForecastReturnChart } from "@/components/charts/IndexForecastReturnChart";
import { useReplayView } from "@/components/prediction/forecast-replay/useReplayView";
import { issueTimeline } from "@/lib/forecastReplay/timeline";
import { formatIstTime } from "@/lib/istTime";
import { formatSignedPercent } from "@/lib/formatters";

const HEADLINE = ["headline"];
const LIVE: ["live"] = ["live"];

const fmtTime = (iso: string): string => formatIstTime(iso, false);

function fmtLevel(v: number | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return v.toLocaleString("en-IN", { maximumFractionDigits: 0 });
}


interface Props {
  daily: IndexPredictionHistoryRow[];
  intraday: IndexPredictionHistoryRow[];
  meta?: IndexPredictionHistoryMeta;
  horizonDays?: number;
  onOpenCounterfactual?: () => void;
}

export function ForecastHistorySection({
  daily,
  intraday,
  meta,
  horizonDays = 14,
  onOpenCounterfactual,
}: Props) {
  // The charts read the headline forecasts from the replay (the one read path for them); the tables below keep the
  // ledger rows because Bottom-up / Macro / revision triggers exist only there.
  const view = useReplayView({ ticker: "NIFTY", horizon: horizonDays, defaultSources: HEADLINE, defaultProvenance: LIVE, windowDays: 90 });
  const chartRows = useMemo(() => issueTimeline(view.records, horizonDays), [view.records, horizonDays]);
  const revisions = meta?.intraday_revisions ?? intraday.length;
  const uniqueDays = chartRows.length;

  return (
    <div className="space-y-3">
      <div>
        <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
          Forecast history
        </p>
        <p className="mt-1 text-[11px] text-muted-foreground">
          {!view.bundle && view.loading
            ? "Loading forecast history…"
            : uniqueDays === 0 && view.error
              ? "Forecast history failed to load."
              : uniqueDays === 0
              ? "No recorded forecasts in the last 90 days."
              : uniqueDays < 2
                ? `${uniqueDays} calendar day recorded — charts show today's forecast; more daily points accumulate after each Run analysis on different days.`
                : `${uniqueDays} days of ${horizonDays}d-horizon forecasts.`}
          {revisions > 1 ? ` ${revisions} intraday refreshes logged for today.` : ""}
          {onOpenCounterfactual ? (
            <>
              {" "}
              <button
                type="button"
                onClick={onOpenCounterfactual}
                className="text-primary underline-offset-2 hover:underline"
              >
                View counterfactual decomposition
              </button>{" "}
              for matured misses.
            </>
          ) : null}
        </p>
      </div>

      {view.error ? (
        <p className="text-[11px] text-red-600 dark:text-red-400">Forecast history failed: {view.error}</p>
      ) : null}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2" data-testid="forecast-history-charts">
        <IndexForecastLevelChart rows={chartRows} horizonDays={horizonDays} height={240} error={view.error} />
        <IndexForecastReturnChart rows={chartRows} horizonDays={horizonDays} height={240} error={view.error} />
      </div>

      {daily.length >= 1 ? (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full text-left text-[11px]">
            <thead>
              <tr className="border-b bg-muted/30 text-[10px] uppercase tracking-wide text-muted-foreground">
                <th className="px-3 py-2">Date</th>
                <th className="px-3 py-2">Spot</th>
                <th className="px-3 py-2">{horizonDays}d target</th>
                <th className="px-3 py-2">Return</th>
                <th className="px-3 py-2">Bottom-up</th>
                <th className="px-3 py-2">Macro + overlays</th>
                <th className="px-3 py-2">Actual</th>
              </tr>
            </thead>
            <tbody>
              {[...daily].reverse().map((row, idx) => (
                <tr
                  key={`${row.predicted_at}:${row.horizon_days}:${idx}`}
                  className="border-b border-border/40"
                >
                  <td className="px-3 py-2 tabular-nums">{row.issue_day ?? "—"}</td>
                  <td className="px-3 py-2 tabular-nums">{fmtLevel(row.spot_at_prediction)}</td>
                  <td className="px-3 py-2 tabular-nums">{fmtLevel(row.implied_level)}</td>
                  <td className="px-3 py-2 tabular-nums">{formatSignedPercent(row.expected_return_pct)}</td>
                  <td className="px-3 py-2 tabular-nums">{formatSignedPercent(row.bottom_up_return_pct)}</td>
                  <td className="px-3 py-2 tabular-nums">{formatSignedPercent(row.macro_delta_pct)}</td>
                  <td className="px-3 py-2 tabular-nums">
                    {row.actual_return_pct != null ? formatSignedPercent(row.actual_return_pct) : "pending"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {revisions > 0 && intraday.length > 0 ? (
        <div className="rounded-xl border bg-card p-3">
          <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
            Today&apos;s model revisions ({revisions})
          </p>
          <p className="mt-1 mb-2 text-[11px] text-muted-foreground">
            Live poll / light refresh updates on the same day — watch the forecast drift intraday.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[11px]">
              <thead>
                <tr className="border-b text-muted-foreground">
                  <th className="py-1.5 pr-3 font-medium">Time</th>
                  <th className="py-1.5 pr-3 font-medium">Spot</th>
                  <th className="py-1.5 pr-3 font-medium">{horizonDays}d target</th>
                  <th className="py-1.5 pr-3 font-medium">Return %</th>
                  <th className="py-1.5 font-medium">Trigger</th>
                </tr>
              </thead>
              <tbody>
                {[...intraday]
                  .sort((a, b) => b.predicted_at.localeCompare(a.predicted_at))
                  .slice(0, 30)
                  .map((row, idx) => (
                    <tr
                      key={`${row.predicted_at}:${row.horizon_days}:${idx}`}
                      className="border-b border-border/40"
                    >
                      <td className="py-1.5 pr-3 tabular-nums">{fmtTime(row.predicted_at)}</td>
                      <td className="py-1.5 pr-3 tabular-nums">{fmtLevel(row.spot_at_prediction)}</td>
                      <td className="py-1.5 pr-3 tabular-nums">{fmtLevel(row.implied_level)}</td>
                      <td className="py-1.5 pr-3 tabular-nums">{formatSignedPercent(row.expected_return_pct)}</td>
                      <td className="py-1.5 text-muted-foreground">{row.refresh ?? "—"}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </div>
  );
}
