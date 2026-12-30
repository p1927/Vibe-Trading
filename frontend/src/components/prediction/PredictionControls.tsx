import { Loader2, PanelRight, Play } from "lucide-react";
import { ExecutionModeBadge } from "@/components/common/ExecutionModeBadge";
import { cn } from "@/lib/utils";
import { tradeUiDeepLink } from "@/lib/trade-ui";
import { formatIst } from "@/lib/istTime";

export const HORIZON_OPTIONS = [
  { label: "Tactical (2d)", days: 2, name: "A" },
  { label: "Short (7d)", days: 7, name: "A" },
  { label: "Default (14d)", days: 14, name: "B" },
  { label: "Swing (30d)", days: 30, name: "B" },
  { label: "Structural (60d)", days: 60, name: "C" },
] as const;

export const POLL_OPTIONS = [
  { label: "Off", ms: 0 },
  { label: "1 min", ms: 60_000 },
  { label: "5 min", ms: 300_000 },
  { label: "15 min", ms: 900_000 },
  { label: "30 min", ms: 1_800_000 },
] as const;

interface Props {
  horizonDays: number;
  onHorizonChange: (days: number) => void;
  pollMs: number;
  onPollChange: (ms: number) => void;
  refreshConstituents: boolean;
  onRefreshConstituentsChange: (value: boolean) => void;
  onRun: () => void;
  onCancel?: () => void;
  running?: boolean;
  runJobId?: string | null;
  lastUpdated?: string | null;
  spot?: number | null;
  spotError?: string | null;
  regime?: string | null;
  pipelinePanelOpen?: boolean;
  onTogglePipelinePanel?: () => void;
}

export function PredictionControls({
  horizonDays,
  onHorizonChange,
  pollMs,
  onPollChange,
  refreshConstituents,
  onRefreshConstituentsChange,
  onRun,
  onCancel,
  running,
  runJobId,
  lastUpdated,
  spot,
  spotError,
  regime,
  pipelinePanelOpen,
  onTogglePipelinePanel,
}: Props) {
  const regimeTone = (() => {
    const r = (regime || "").toLowerCase();
    if (r.includes("bull") || r.includes("risk_on")) return "text-emerald-600 dark:text-emerald-400";
    if (r.includes("bear") || r.includes("risk_off")) return "text-red-600 dark:text-red-400";
    return "text-muted-foreground";
  })();

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 rounded-xl border bg-card p-4 shadow-sm">
      <div className="min-w-0 max-w-full">
        <div className="flex flex-wrap items-baseline gap-2">
          <h1 className="whitespace-nowrap text-xl font-semibold tracking-tight">NIFTY 50 Prediction</h1>
          <ExecutionModeBadge />
          {spot != null && Number.isFinite(spot) ? (
            <span className="text-sm font-medium tabular-nums">{spot.toLocaleString("en-IN", { maximumFractionDigits: 2 })}</span>
          ) : null}
          {regime ? (
            <span className={cn("text-[11px] font-medium uppercase tracking-wide", regimeTone)}>
              {regime.replace(/_/g, " ")} regime
            </span>
          ) : null}
        </div>
        {lastUpdated ? (
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            Updated {formatIst(lastUpdated)}
          </p>
        ) : null}
        {spotError ? (
          <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">
            {spotError}{" "}
            <a
              href={tradeUiDeepLink("openalgo")}
              target="_blank"
              rel="noreferrer"
              className="font-medium underline underline-offset-2"
            >
              OpenAlgo login
            </a>
          </p>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <select
          className="h-9 rounded-lg border bg-background px-2 text-sm"
          value={horizonDays}
          onChange={(e) => onHorizonChange(Number(e.target.value))}
          aria-label="Prediction horizon"
        >
          {HORIZON_OPTIONS.map((o) => (
            <option key={o.days} value={o.days}>
              {o.label}
            </option>
          ))}
        </select>

        <select
          className="h-9 rounded-lg border bg-background px-2 text-sm"
          value={pollMs}
          onChange={(e) => onPollChange(Number(e.target.value))}
          aria-label="Live refresh interval"
        >
          {POLL_OPTIONS.map((o) => (
            <option key={o.ms} value={o.ms}>
              Live: {o.label}
            </option>
          ))}
        </select>

        <div className="flex flex-col gap-0.5">
          <label className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg border bg-background px-2 text-[11px]">
            <input
              type="checkbox"
              checked={refreshConstituents}
              onChange={(e) => onRefreshConstituentsChange(e.target.checked)}
              className="rounded border-border"
            />
            Refresh all 50 constituents
          </label>
          <p className="max-w-[220px] px-1 text-[10px] leading-snug text-muted-foreground">
            Unchecked: cached constituents + live macro (~15–30s). Checked: full 50-stock research (long run).
          </p>
        </div>

        <button
          type="button"
          onClick={onTogglePipelinePanel}
          className={cn(
            "inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-sm",
            pipelinePanelOpen ? "bg-muted" : "bg-background",
          )}
          aria-pressed={pipelinePanelOpen}
          aria-label="Toggle pipeline activity panel"
        >
          <PanelRight className="h-4 w-4" />
          Activity
        </button>

        <button
          type="button"
          onClick={onRun}
          disabled={running}
          className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-60"
        >
          {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
          {running ? "Analysis running…" : "Run analysis"}
        </button>
        {running && onCancel ? (
          <button
            type="button"
            onClick={onCancel}
            className="inline-flex h-9 items-center rounded-lg border px-3 text-sm text-muted-foreground hover:bg-muted"
          >
            Cancel
          </button>
        ) : null}
        {running && runJobId ? (
          <span className="text-[10px] tabular-nums text-muted-foreground">Run {runJobId.slice(0, 12)}…</span>
        ) : null}
      </div>
    </div>
  );
}
