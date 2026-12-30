/**
 * The live ledger's error and hit rate with the span they were measured over: the `*_14d` fields cover the last
 * `window_days` CALENDAR days of settled forecasts (not 14 forecasts, and never the walk-forward backtest).
 */
export function ledgerAccuracy(a: {
  mae_pct?: number | null;
  mae_14d_pct?: number | null;
  direction_hit_rate?: number | null;
  direction_hit_rate_14d?: number | null;
  direction_sample_count?: number | null;
  direction_sample_count_14d?: number | null;
  window_days?: number | null;
  outcome_up_rate?: number | null;
  outcome_up_rate_14d?: number | null;
  mae_zero_pct?: number | null;
  mae_zero_14d_pct?: number | null;
}): {
  mae: number | null;
  maeSpan: string;
  hitRate: number | null;
  hitSpan: string;
  hitCalls: number | null;
  /** Baselines over the same rows: share of the directional calls where the market rose, and the MAE of forecasting no move. */
  upRate: number | null;
  zeroMae: number | null;
} {
  const recent = `last ${a.window_days ?? 14} days`;
  return {
    mae: a.mae_14d_pct ?? a.mae_pct ?? null,
    maeSpan: a.mae_14d_pct != null ? recent : "all settled",
    hitRate: a.direction_hit_rate_14d ?? a.direction_hit_rate ?? null,
    hitSpan: a.direction_hit_rate_14d != null ? recent : "all settled",
    hitCalls: (a.direction_hit_rate_14d != null ? a.direction_sample_count_14d : a.direction_sample_count) ?? null,
    upRate: (a.direction_hit_rate_14d != null ? a.outcome_up_rate_14d : a.outcome_up_rate) ?? null,
    zeroMae: (a.mae_14d_pct != null ? a.mae_zero_14d_pct : a.mae_zero_pct) ?? null,
  };
}
