import { liveStrategyWarning, useExecutionMode } from "@/hooks/useExecutionMode";
import { cn } from "@/lib/utils";

const TONE = {
  paper: "border-info/40 bg-info/10 text-info",
  live: "border-danger/50 bg-danger/10 text-danger",
  unknown: "border-warning/50 bg-warning/10 text-warning",
} as const;

/** OpenAlgo's order mode, re-read on window focus. Anything unreadable shows UNKNOWN, never PAPER. */
export function ExecutionModeBadge() {
  const read = useExecutionMode().mode;
  const mode: keyof typeof TONE = read ? (read.analyze_mode ? "paper" : "live") : "unknown";

  const warning = liveStrategyWarning(read);
  const pill = "inline-flex shrink-0 items-center rounded-md border px-2 py-0.5 text-xs font-semibold";

  return (
    <span role="status" title="Order mode reported by OpenAlgo" className="inline-flex shrink-0 items-center gap-1">
      <span className={cn(pill, TONE[mode])}>
        {mode === "paper" ? "Paper trading" : mode === "live" ? "LIVE orders" : "Mode unknown"}
      </span>
      {warning && (
        <span className={cn(pill, read?.live_strategy ? TONE.live : TONE.unknown)}>{warning}</span>
      )}
    </span>
  );
}
