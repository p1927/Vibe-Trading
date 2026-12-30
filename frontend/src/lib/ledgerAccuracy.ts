const pct = (v: number) => `${Math.round(v * 100)}%`;

/**
 * What stands behind a direction rate: forecasts over overlapping days repeat one outcome, so the count that matters is
 * how many of their windows share no session, with the 95% interval on that many. "" when the server gave none.
 * `chance` is the rate that would mean nothing (a coin flip for a direction, break-even for a win rate); null when
 * there is no such rate to compare with.
 */
export function evidenceText(
  windows: number | null | undefined,
  low?: number | null,
  high?: number | null,
  chance: number | null = 0.5,
): string {
  if (windows == null) return "";
  const count = `${windows} separate window${windows === 1 ? "" : "s"}`;
  if (low == null || high == null) return count;
  const unsure = chance != null && low <= chance && high >= chance;
  return `${count}, 95% range ${pct(low)}–${pct(high)}${unsure ? ", could be chance" : ""}`;
}

/** What always calling the commoner side scores on the same rows. */
export function oneSideRate(upRate: number | null | undefined): string {
  return upRate == null ? "—" : pct(Math.max(upRate, 1 - upRate));
}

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
  direction_independent_count?: number | null;
  direction_ci_low?: number | null;
  direction_ci_high?: number | null;
  direction_independent_count_14d?: number | null;
  direction_ci_low_14d?: number | null;
  direction_ci_high_14d?: number | null;
  overdue_ungraded_count?: number | null;
}): {
  mae: number | null;
  maeSpan: string;
  hitRate: number | null;
  hitSpan: string;
  hitCalls: number | null;
  /** Baselines over the same rows: share of the directional calls where the market rose, and the MAE of forecasting no move. */
  upRate: number | null;
  zeroMae: number | null;
  /** `evidenceText` of `hitRate`'s rows. */
  evidence: string;
  /** Matured forecasts with no outcome yet, so in none of these figures; "" when none. */
  notGraded: string;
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
    evidence:
      a.direction_hit_rate_14d != null
        ? evidenceText(a.direction_independent_count_14d, a.direction_ci_low_14d, a.direction_ci_high_14d)
        : evidenceText(a.direction_independent_count, a.direction_ci_low, a.direction_ci_high),
    notGraded: a.overdue_ungraded_count ? `${a.overdue_ungraded_count} past their date and not yet graded, so not counted` : "",
  };
}
