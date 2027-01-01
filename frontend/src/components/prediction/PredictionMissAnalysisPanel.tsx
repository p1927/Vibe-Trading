import { oneSideRate } from "@/lib/ledgerAccuracy";
import { Fragment, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import type { IndexCounterfactualRow, IndexMissAnalysisReport, IndexMissAnalysisRow } from "@/lib/api";
import { DayMoveCauses } from "@/components/prediction/DayMoveCauses";
import { formatIst } from "@/lib/istTime";
import { formatSignedPercent } from "@/lib/formatters";


interface Props {
  report: IndexMissAnalysisReport | null;
  counterfactual?: IndexCounterfactualRow[] | null;
  loading?: boolean;
  error?: string | null;
  onRefresh?: () => void;
  highlightDate?: string | null;
}

function ContribBars({
  title,
  rows,
  valueKey,
}: {
  title: string;
  rows: Array<Record<string, unknown>>;
  valueKey: string;
}) {
  if (!rows.length) return null;
  const valueOf = (r: Record<string, unknown>): number | null => {
    const raw = r[valueKey];
    if (raw === null || raw === undefined || raw === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  };
  const max = Math.max(...rows.map((r) => Math.abs(valueOf(r) ?? 0)), 0.01);
  return (
    <div>
      <p className="mb-1 font-medium text-muted-foreground">{title}</p>
      <ul className="space-y-1">
        {rows.slice(0, 6).map((r) => {
          const val = valueOf(r);
          const width = val == null ? 0 : Math.min(100, (Math.abs(val) / max) * 100);
          return (
            <li key={String(r.term)} className="flex items-center gap-2 text-[10px]">
              <span className="w-28 truncate text-muted-foreground">{String(r.term)}</span>
              <span
                className={`h-2 rounded-sm ${val != null && val < 0 ? "bg-red-500/70" : "bg-emerald-500/70"}`}
                style={{ width: `${width}%` }}
              />
              <span className="tabular-nums">{formatSignedPercent(val)}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function PredictionMissAnalysisPanel({
  report,
  counterfactual,
  loading,
  error,
  onRefresh,
  highlightDate,
}: Props) {
  const [expandedDate, setExpandedDate] = useState<string | null>(highlightDate ?? null);
  // "Open in miss analysis panel" changes highlightDate on a panel that is already mounted.
  useEffect(() => {
    if (highlightDate) setExpandedDate(highlightDate);
  }, [highlightDate]);

  if (loading && !report) {
    return (
      <div className="rounded-xl border bg-card p-4 text-[12px] text-muted-foreground">
        Analyzing wrong predictions (T0 vs maturity factor diff)…
      </div>
    );
  }

  if (!report) {
    return (
      <div className="rounded-xl border bg-card p-4 text-[12px] text-muted-foreground">
        {error ? (
          <span className="text-amber-700 dark:text-amber-400">{error}</span>
        ) : (
          "Miss analysis not available yet."
        )}
      </div>
    );
  }

  const summary = report.summary ?? {};
  const misses = report.misses ?? [];
  // Legacy backtest rows do not have an issue timestamp or a horizon. Retain maturity in the
  // join, and use the archived return values to disambiguate multiple counterfactual matches.
  const reportKey = (row: IndexMissAnalysisRow | IndexCounterfactualRow) => JSON.stringify([
    row.predicted_at ?? row.prediction_date, row.horizon_days,
  ]);
  const counterfactualsByKey = new Map<string, IndexCounterfactualRow[]>();
  for (const row of counterfactual ?? []) {
    const key = reportKey(row);
    const matches = counterfactualsByKey.get(key) ?? [];
    matches.push(row);
    counterfactualsByKey.set(key, matches);
  }
  const missesByKey = new Map<string, number>();
  for (const row of misses) {
    const key = reportKey(row);
    missesByKey.set(key, (missesByKey.get(key) ?? 0) + 1);
  }
  const occurrences = new Map<string, number>();
  const displayRows = misses.map((row) => {
    const key = reportKey(row);
    const identity = JSON.stringify([key, row.maturity_date, row.predicted_return_pct, row.actual_return_pct, row.miss_category]);
    const occurrence = (occurrences.get(identity) ?? 0) + 1;
    occurrences.set(identity, occurrence);
    const matches = (counterfactualsByKey.get(key) ?? []).filter(
      (candidate) => !candidate.maturity_date || candidate.maturity_date === row.maturity_date,
    );
    const [singleMatch] = matches;
    const unambiguous = matches.length === 1 && (singleMatch.maturity_date || missesByKey.get(key) === 1);
    const matchingReturns = matches.filter((candidate) =>
      candidate.predicted_t0_pct === row.predicted_return_pct && candidate.actual_return_pct === row.actual_return_pct,
    );
    return {
      row,
      id: `${identity}:${occurrence}`,
      counterfactual: unambiguous ? singleMatch : matchingReturns.length === 1 ? matchingReturns[0] : undefined,
    };
  });
  const expandedRow = displayRows.find(({ id }) => id === expandedDate)
    ?? displayRows.find(({ row }) => row.prediction_date === expandedDate);
  const patterns = summary.top_miss_patterns ?? [];
  const categories = summary.miss_categories ?? {};
  // no call had a direction: "0 misses" out of them would read as a clean record
  const noCalls = summary.hit_count === 0 && summary.miss_count === 0;

  return (
    <div className="space-y-4 rounded-xl border bg-card p-4 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
            Prediction miss root-cause
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            Compares macro factors at prediction date (T0) vs maturity{report.horizon_days != null ? ` (T0+${report.horizon_days}d)` : ""} for
            every direction miss — learn what changed while the forecast was live.
            {report.as_of ? ` Computed ${formatIst(report.as_of)}.` : ""}
          </p>
        </div>
        {onRefresh ? (
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-md border border-border/60 px-2 py-1 text-[10px] text-muted-foreground hover:bg-muted/50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
            {loading ? "Recomputing…" : "Recompute miss analysis"}
          </button>
        ) : null}
      </div>

      {error ? (
        <div role="alert" className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-[11px] text-red-800 dark:text-red-300">
          {error}
        </div>
      ) : null}

      {loading ? (
        <div className="rounded-lg border border-primary/25 bg-primary/5 px-3 py-2 text-[11px] text-primary">
          Recomputing miss root-cause analysis (T0 vs maturity factor diff)…
          {report.as_of ? (
            <span className="ml-1 text-muted-foreground">
              (showing cached results from {String(report.as_of).slice(0, 16)})
            </span>
          ) : null}
        </div>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="text-[11px]">
          <span className="text-muted-foreground">Direction hit rate</span>
          <p className="text-lg font-semibold tabular-nums">
            {summary.direction_hit_rate != null
              ? `${Math.round(summary.direction_hit_rate * 100)}%`
              : "—"}
          </p>
          {summary.outcome_up_rate != null ? (
            <p className="text-[10px] text-muted-foreground">always one side: {oneSideRate(summary.outcome_up_rate)}</p>
          ) : null}
          {summary.hit_count != null && summary.miss_count != null ? (
            <p className="text-[10px] text-muted-foreground">on {summary.hit_count + summary.miss_count} directional calls</p>
          ) : null}
        </div>
        <div className="text-[11px]">
          <span className="text-muted-foreground">Misses</span>
          <p className="text-lg font-semibold tabular-nums">
            {noCalls ? "—" : summary.miss_count ?? misses.length}
            {!noCalls && report.eval_count != null ? ` / ${report.eval_count}` : null}
          </p>
          {noCalls ? <p className="text-[10px] text-muted-foreground">no directional calls</p> : null}
        </div>
        <div className="text-[11px]">
          <span className="text-muted-foreground">MAE</span>
          <p className="text-lg font-semibold tabular-nums">{summary.mae_pct != null ? `${summary.mae_pct.toFixed(2)}%` : "—"}</p>
          {summary.mae_zero_pct != null ? (
            <p className="text-[10px] text-muted-foreground">forecasting no move: {summary.mae_zero_pct.toFixed(2)}%</p>
          ) : null}
        </div>
        <div className="text-[11px]">
          <span className="text-muted-foreground">Top miss type</span>
          <p className="text-lg font-semibold">
            {patterns[0]?.category?.replace(/_/g, " ") ?? "—"}
          </p>
        </div>
      </div>

      {Object.keys(categories).length ? (
        <div className="flex flex-wrap gap-2">
          {Object.entries(categories).map(([cat, count]) => (
            <span
              key={cat}
              className="rounded-full border border-border/60 bg-muted/30 px-2 py-0.5 text-[10px] tabular-nums"
            >
              {cat.replace(/_/g, " ")}: {count}
            </span>
          ))}
        </div>
      ) : null}

      {patterns.length ? (
        <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-[11px]">
          <p className="font-medium text-amber-900 dark:text-amber-200">Systematic patterns</p>
          <ul className="mt-1 space-y-1 text-muted-foreground">
            {patterns.map((p) => (
              <li key={p.category}>
                <span className="font-medium text-foreground">{p.category?.replace(/_/g, " ")}</span> ({p.count}
                ×): {p.action}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {misses.length ? (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[11px]">
            <thead>
              <tr className="border-b text-muted-foreground">
                <th className="py-1.5 pr-3">T0</th>
                <th className="py-1.5 pr-3">Maturity</th>
                <th className="py-1.5 pr-3">Predicted</th>
                <th className="py-1.5 pr-3">Actual</th>
                <th className="py-1.5 pr-3">Category</th>
              </tr>
            </thead>
            <tbody>
              {displayRows.map(({ row, id, counterfactual: cf }) => {
                const open = expandedRow?.id === id;
                const highlighted = highlightDate === row.prediction_date;
                return (
                  <Fragment key={id}>
                    <tr
                      className={`cursor-pointer border-b border-border/40 hover:bg-muted/30 ${
                        highlighted ? "bg-red-500/10" : ""
                      }`}
                      onClick={() => setExpandedDate(open ? null : id)}
                    >
                      <td className="py-1.5 pr-3 tabular-nums">
                        {row.prediction_date}
                        {row.horizon_days != null ? <span className="text-muted-foreground"> +{row.horizon_days}d</span> : null}
                      </td>
                      <td className="py-1.5 pr-3 tabular-nums">{row.maturity_date}</td>
                      <td className="py-1.5 pr-3 tabular-nums">{formatSignedPercent(row.predicted_return_pct)}</td>
                      <td className="py-1.5 pr-3 tabular-nums">{formatSignedPercent(row.actual_return_pct)}</td>
                      <td className="py-1.5">{row.miss_category?.replace(/_/g, " ") ?? "—"}</td>
                    </tr>
                    {open ? (
                      <tr className="border-b border-border/40 bg-muted/20">
                        <td colSpan={5} className="px-2 py-2">
                          {row.learning_note ? (
                            <p className="mb-2 text-[11px] text-foreground">{row.learning_note}</p>
                          ) : null}
                          <div className="grid gap-3 md:grid-cols-2">
                            <div>
                              <p className="mb-1 font-medium text-muted-foreground">
                                Factor drift T0 → maturity
                              </p>
                              <ul className="space-y-0.5">
                                {(row.factor_delta_horizon ?? []).map((d) => (
                                  <li key={d.factor}>
                                    {d.label}: {d.t0} → {d.t1} (Δ {d.delta != null ? `${d.delta > 0 ? "+" : ""}${d.delta}` : "—"})
                                  </li>
                                ))}
                              </ul>
                            </div>
                            <div>
                              <p className="mb-1 font-medium text-muted-foreground">Headlines at maturity</p>
                              {(row.headlines_at_maturity ?? []).length ? (
                                <ul className="space-y-0.5 text-muted-foreground">
                                  {row.headlines_at_maturity!.map((h) => (
                                    <li key={h.title}>• {h.title}</li>
                                  ))}
                                </ul>
                              ) : (
                                <p className="text-muted-foreground">No headlines fetched</p>
                              )}
                            </div>
                          </div>
                          {cf ? (
                            <div className="mt-3 grid gap-3 md:grid-cols-2">
                              <ContribBars
                                title={`T0 mapping (${cf.classification?.replace(/_/g, " ") ?? "counterfactual"})`}
                                rows={(cf.t0_contributions ?? []) as Array<Record<string, unknown>>}
                                valueKey="contribution_pct"
                              />
                              <ContribBars
                                title="Horizon drift attribution"
                                rows={(cf.drift_contributions ?? []) as Array<Record<string, unknown>>}
                                valueKey="delta_contribution_pct"
                              />
                              <p className="md:col-span-2 text-[10px] text-muted-foreground">
                                Residual {formatSignedPercent(cf.residual_pct)} · Drift explains {formatSignedPercent(cf.explained_by_drift_pct)} ·
                                Unexplained {formatSignedPercent(cf.unexplained_pct)}
                              </p>
                            </div>
                          ) : null}
                          {(row.causal_hypotheses ?? []).length ? (
                            <div className="mt-3">
                              <DayMoveCauses causalHypotheses={row.causal_hypotheses} compact />
                            </div>
                          ) : null}
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground">No direction misses in the current eval window.</p>
      )}
    </div>
  );
}
