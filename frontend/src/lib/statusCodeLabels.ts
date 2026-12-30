/** The one map from a server's machine-readable status/reason code to the words the pages show. */
const STATUS_CODE_LABELS: Record<string, string> = {
  hub_index_research_unavailable: "No saved index research yet",
  hub_cache_unavailable: "no saved index research yet",
  scoreboard_missing: "no track scoreboard has been computed yet",
  no_daily_evaluations: "the scoreboard holds no daily evaluations",
  too_few_non_overlapping_eval_rows: "too few separate evaluation windows to test",
  no_factor_history: "no factor history is stored yet",
  missing_ohlc_columns: "the price history lacks open, high, low or close",
  no_model_artifact: "no trained model is stored",
  deferred_phase3_gate_passed: "held back although it passed the accuracy gate",
  no_scenarios: "no scenarios are stored",
  no_ok_sources: "no source returned a forecast",
  insufficient_horizon_matched_sources: "too few sources forecast this horizon",
  // news_impact_engine._no_forecast
  uncalibrated_bucket: "no calibrated magnitude for this kind of story yet",
  no_directional_cause_indicators: "no directional cause was extracted from the story",
  direction_unresolved: "the extracted causes point in conflicting directions",
  evidence_too_weak: "the cause is real but its confidence is too low to size a move",
  no_spot_or_primary_factor: "no index level or primary factor to score against",
  calibration_lookup_failed: "the calibration lookup failed",
  simulate_index_prediction_failed: "the index simulation failed",
  ledger_row_had_no_forecast: "the stored ledger row carried no forecast",
  legacy_fabricated_forecast: "this story was scored by the retired fixed-constant model; no real forecast exists",
};

/** Words for a code. An unlisted snake_case code loses its underscores; anything else (a sentence) is kept. */
export function statusCodeLabel(code: string): string {
  return STATUS_CODE_LABELS[code] ?? (/^[a-z0-9]+(_[a-z0-9]+)+$/.test(code) ? code.replace(/_/g, " ") : code);
}

export function noForecastReasonLabel(reason?: string | null): string {
  return reason ? statusCodeLabel(reason) : "the engine declined to forecast (no reason recorded)";
}
