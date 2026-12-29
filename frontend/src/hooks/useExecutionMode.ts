import { useEffect, useState } from "react";
import { api, type TradeExecutionMode } from "@/lib/api";
import { useLatestRequest } from "@/hooks/useLatestRequest";

/**
 * OpenAlgo's order mode, read on mount, on window focus and whenever `rereadKey` changes (pass the
 * confirm dialog's open state). `mode` is null until read and after a failed read: never assumed.
 */
export function useExecutionMode(rereadKey?: unknown) {
  const [mode, setMode] = useState<TradeExecutionMode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const begin = useLatestRequest();

  useEffect(() => {
    const load = () => {
      const isCurrent = begin();
      api
        .getTradeExecutionMode()
        .then((next) => {
          if (!isCurrent()) return;
          setMode(next);
          setError(null);
        })
        .catch((err: unknown) => {
          if (!isCurrent()) return;
          setMode(null);
          setError(err instanceof Error ? err.message : "request failed");
        });
    };
    load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [begin, rereadKey]);

  return { mode, error };
}

/** Strategy-module live runs ignore the Analyze toggle, so "Paper" alone can mislead. */
export function liveStrategyWarning(mode: TradeExecutionMode | null): string | null {
  if (mode?.live_strategy === true) return "A strategy is live";
  return mode?.live_strategy === null ? "Strategy status unknown" : null;
}

/** What the confirm dialog says about where the order goes. */
export function orderModeNotice(mode: TradeExecutionMode | null): string {
  if (!mode) return "Order mode unknown: nothing can be placed until it loads.";
  const notice =
    mode.mode === "paper"
      ? "Paper order: OpenAlgo sandbox, no broker."
      : "LIVE order: this reaches your broker with real money.";
  const warning = liveStrategyWarning(mode);
  return warning ? `${notice} ${warning}.` : notice;
}
