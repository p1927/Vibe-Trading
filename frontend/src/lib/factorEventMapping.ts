import type { PlaygroundTrigger } from "@/lib/api";

export function triggerToWorkbenchState(trigger: PlaygroundTrigger): {
  primaryFactor: string;
  shockPct: number;
  eventPresetId?: string;
} {
  return {
    primaryFactor: trigger.primary_factor || "index_sentiment",
    // No calibrated magnitude -> the slider stays at 0 (no invented shock, D64); the user picks one.
    shockPct: trigger.suggested_shock_pct ?? 0,
    eventPresetId: trigger.event_preset_id,
  };
}

export const FACTOR_LABELS: Record<string, string> = {
  oil_brent: "Brent crude",
  oil_wti: "WTI crude",
  usd_inr: "USD/INR",
  india_vix: "India VIX",
  sp500: "S&P 500",
  us_10y: "US 10Y yield",
  fii_net_5d: "FII net (5d)",
  dii_net_5d: "DII net (5d)",
  nifty_pcr: "Nifty PCR",
  fii_idx_opt_put_call_short_ratio: "FII idx-opt short put/call",
  repo_rate: "Repo rate",
  gold: "Gold",
  index_sentiment: "Index sentiment",
  constituent_momentum_7d: "Constituent momentum",
  fii_fut_long_short_ratio: "FII fut long/short",
};

export function factorLabel(key: string): string {
  return FACTOR_LABELS[key] || key.replace(/_/g, " ");
}
