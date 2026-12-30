import { Newspaper, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";

// The refresh gate's and light refresh's own codes; anything else is already a sentence.
const REASON_TEXT: Record<string, string> = {
  replay_armed: "a replay is running",
  market_closed: "market closed",
  simulator_unavailable: "the stock simulator is not answering",
  refresh_in_flight: "a refresh is already running",
  unknown: "reason not reported",
  refreshing: "refreshing",
  scheduled_poll: "updated",
  spot_touch: "price updated",
  material_news: "updated for new headlines",
  macro_drift: "updated for macro changes",
  input_gap: "updated for a missing input",
  overnight_gap: "updated for the overnight gap",
  forced: "updated",
  superseded_by_full_run: "a full analysis already replaced it",
  refresh_failed: "refresh failed",
};

function reasonText(reason: string): string {
  const skipped = reason.startsWith("skipped: ");
  const code = skipped ? reason.slice("skipped: ".length) : reason;
  return `${skipped ? "skipped, " : ""}${REASON_TEXT[code] ?? code}`;
}

interface Props {
  /** null = unknown (the read failed or has not landed): shown as n/a, never as 0. */
  materialNewsCount?: number | null;
  lastReason?: string | null;
  countdownSec?: number;
  pollMs?: number;
  monitorEnabled?: boolean;
  pausedForAnalysis?: boolean;
}

export function NewsTriggerPanel({
  materialNewsCount = null,
  lastReason,
  countdownSec = 0,
  pollMs = 0,
  monitorEnabled,
  pausedForAnalysis = false,
}: Props) {
  if (!monitorEnabled) {
    return (
      <div className="rounded-xl border border-dashed bg-muted/20 px-4 py-3 text-[12px] text-muted-foreground">
        Live refresh off — enable an interval above to update prediction as news and macro factors shift.
      </div>
    );
  }

  const mins = Math.floor(pollMs / 60_000);

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card px-4 py-3 shadow-sm">
      <div className="flex items-center gap-2 text-[12px]">
        <Newspaper className="h-4 w-4 text-muted-foreground" />
        <span>
          Material headlines since last run:{" "}
          <span className={cn("font-semibold", materialNewsCount != null && materialNewsCount > 0 && "text-amber-600 dark:text-amber-400")}>
            {materialNewsCount ?? "n/a"}
          </span>
        </span>
      </div>
      <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
        <RefreshCw className="h-3.5 w-3.5" />
        <span>
          {pausedForAnalysis
            ? "Live refresh paused during analysis"
            : `Next refresh in ${countdownSec}s`}
          {lastReason ? ` · last: ${reasonText(lastReason)}` : ""}
          {mins > 0 ? ` · every ${mins}m` : ""}
        </span>
      </div>
    </div>
  );
}
