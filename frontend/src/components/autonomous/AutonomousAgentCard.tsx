import { useServerLost } from "@/stores/connection";
import { formatIst } from "@/lib/istTime";
import { ResumeHaltButton } from "@/components/common/ResumeHaltButton";
import { useState } from "react";
import { ChevronDown, ChevronUp, Loader2, Radio } from "lucide-react";
import { cn } from "@/lib/utils";
import { bootstrapFailureLabel } from "@/lib/bootstrapFailureLabel";
import type { AutonomousAgentExecutionContext, AutonomousAgentInstance } from "@/lib/api";

function statusColor(status: string): string {
  switch (status) {
    case "draft":
      return "bg-muted-foreground/60";
    case "running":
      return "bg-emerald-500";
    case "paused":
      return "bg-amber-500";
    case "halted":
    case "stopped":
      return "bg-muted-foreground";
    default:
      return "bg-primary";
  }
}

function schedulerChip(state: string | undefined, bootstrapError: string | null | undefined): string {
  switch (state) {
    case "ok":
      return "scheduler ok";
    case "initializing":
      return "initializing";
    case "bootstrap_failed":
      return bootstrapFailureLabel(bootstrapError);
    case "stale":
      return "scheduler stale";
    case "disabled":
      return "scheduler off";
    default:
      return "scheduler —";
  }
}

function nautilusChip(state: string | undefined, enabled: boolean | undefined): string {
  if (enabled === false) return "nautilus off";
  switch (state) {
    case "node_on":
      return "nautilus ok";
    case "poll_ok":
      return "nautilus poll";
    case "expected":
      return "nautilus expected";
    case "stale":
      return "nautilus down";
    default:
      return "nautilus down";
  }
}

/** `last_revision_at` is the agent's own clock. A replay stamps the past, so show that time, not an age. */
function revisionStamp(agent: AutonomousAgentInstance): string {
  const at = agent.last_revision_at;
  const skew = Date.parse(agent.last_watch_wall_at ?? "") - Date.parse(agent.last_watch_at ?? "");
  return skew > 3_600_000 ? `${formatIst(at)} (replay)` : relativeTime(at);
}

function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "never";
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  return `${Math.floor(ms / 3_600_000)}h ago`;
}

function executionContextLabel(ctx: AutonomousAgentExecutionContext | null | undefined): string | null {
  if (!ctx?.broker) return null;
  const mode = ctx.paper ? "sandbox" : "live";
  const region = ctx.market_region ?? "—";
  return `${ctx.broker} · ${mode} · ${region}`;
}

function formatRecheckInterval(sec: number): string {
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  if (sec < 86_400) return `${Math.round(sec / 3600)}h`;
  return `${Math.round(sec / 86_400)}d`;
}

interface Props {
  agent: AutonomousAgentInstance;
  onOpen: () => void;
  onPause?: () => void;
  onResume?: () => void;
  onDelete?: () => void;
  onClosePositions?: () => void;
}

function TermRows({ title, rows }: { title: string; rows?: [string, string][] }) {
  if (!rows?.length) return null;
  return (
    <div>
      <p className="font-medium text-foreground/80">{title}</p>
      {rows.map(([label, text]) => (
        <p key={label + text}>
          <span className="text-muted-foreground">{label}: </span>
          {text}
        </p>
      ))}
    </div>
  );
}

export function AutonomousAgentCard({ agent, onOpen, onPause, onResume, onDelete, onClosePositions }: Props) {
  const serverLost = useServerLost();
  const [expanded, setExpanded] = useState(false);
  const runtime = agent.runtime;
  const isDraft = agent.status === "draft";
  const mandate = runtime?.mandate_summary;
  const lastDecision = (runtime?.last_decision || agent.last_decision) as {
    decision?: string;
    confidence?: number;
    rationale?: string;
    next_check?: { conditions?: string[]; min_recheck_sec?: number } | null;
  } | null;
  const isHold = lastDecision?.decision?.toUpperCase() === "HOLD";
  const nextCheck = isHold ? lastDecision?.next_check : null;
  const confidence = agent.thesis?.confidence ?? lastDecision?.confidence;
  const executionLabel = executionContextLabel(runtime?.execution_context);
  const watchStrategy = runtime?.watch_strategy ?? agent.thesis?.strategy;

  const schedState = runtime?.scheduler_health ?? "unknown";
  const nautilusState = runtime?.nautilus_state;
  const isBootstrapping =
    agent.streaming ||
    schedState === "initializing" ||
    agent.bootstrap_status === "pending" ||
    agent.bootstrap_status === "running" ||
    agent.bootstrap_status === "awaiting_plan_approval" ||
    agent.plan_approval_required ||
    runtime?.bootstrap_status === "pending" ||
    runtime?.bootstrap_status === "running";
  const awaitingPlanApproval =
    agent.bootstrap_status === "awaiting_plan_approval" || Boolean(agent.plan_approval_required);
  const bootstrapFailed =
    schedState === "bootstrap_failed" ||
    agent.bootstrap_status === "failed" ||
    runtime?.bootstrap_status === "failed";
  const bootstrapError = agent.bootstrap_error || runtime?.bootstrap_error;
  const waitingForInfra =
    agent.pause_reason === "infra" ||
    (Array.isArray(agent.infra_pending) && agent.infra_pending.length > 0);

  const planRejected = agent.bootstrap_status === "plan_rejected";
  const watchDead = schedState === "stale" || (runtime?.nautilus_watch_enabled !== false && nautilusState === "stale");
  // Green means "running and able to act": a rejected, queued, blocked or unwatched agent is not.
  const notTrading = watchDead || planRejected || isBootstrapping || bootstrapFailed || Boolean(agent.trading_halted);

  return (
    <div
      className={cn(
        "rounded-xl border bg-card p-4 shadow-sm transition-colors hover:border-primary/40",
        isBootstrapping && "ring-1 ring-primary/30",
      )}
    >
      <button type="button" onClick={onOpen} className="w-full text-left">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className={cn("h-2 w-2 shrink-0 rounded-full", agent.status === "running" && notTrading ? "bg-amber-500" : statusColor(agent.status))} />
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-foreground">{agent.name}</p>
              <p className="truncate text-xs text-muted-foreground">
                {isDraft
                  ? "Draft · tap to continue setup"
                  : `${(agent.symbols ?? []).join(" · ") || "—"} · ${agent.status}${agent.status === "paused" && agent.pause_reason === "restart" ? " by a restart" : ""}${agent.trading_halted ? " · trading halted" : ""} · ${agent.constraints?.mode === "live" ? "LIVE" : "paper"}${waitingForInfra ? " · waiting for infra" : ""}${awaitingPlanApproval ? " · awaiting plan approval" : ""}${planRejected ? " · plan rejected" : ""}${bootstrapFailed ? ` · ${bootstrapFailureLabel(bootstrapError)}` : isBootstrapping && !awaitingPlanApproval ? " · starting" : ""}`}
              </p>
            </div>
          </div>
          {isBootstrapping ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
          ) : (
            <Radio className="h-4 w-4 shrink-0 text-muted-foreground" />
          )}
        </div>

        {mandate?.holding_period && (
          <div className="mt-2 flex flex-wrap gap-1">
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
              {mandate.holding_period.replace("_", " ")}
            </span>
            {mandate.flatten_policy && (
              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                flatten: {mandate.flatten_policy.replace("_", " ")}
              </span>
            )}
            {mandate.allowed_instruments?.length ? (
              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                {mandate.allowed_instruments.join(", ")}
              </span>
            ) : null}
          </div>
        )}

        <div className="mt-2 flex flex-wrap gap-2 text-[11px] text-muted-foreground">
          {confidence != null && <span>conf {confidence}%</span>}
          {lastDecision?.decision && (
            <span className="font-medium text-foreground/80">last {lastDecision.decision}</span>
          )}
          <span>watch {relativeTime(agent.last_watch_wall_at ?? agent.last_watch_at)}</span>
          {agent.last_revision_at && <span>revise {revisionStamp(agent)}</span>}
        </div>

        <div className="mt-1.5 flex flex-wrap gap-1.5 text-[10px]">
          {executionLabel && !isDraft && (
            <span
              className="rounded border border-primary/30 px-1.5 py-0.5 text-primary"
              title="OpenAlgo market context"
            >
              {executionLabel}
            </span>
          )}
          {watchStrategy && !isDraft && (
            <span className="rounded border border-muted px-1.5 py-0.5 text-muted-foreground">
              watch: {watchStrategy}
            </span>
          )}
          {awaitingPlanApproval ? (
            <span className="rounded border border-amber-500/40 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
              awaiting plan approval
            </span>
          ) : null}
          {planRejected ? (
            <span className="rounded border border-red-500/40 px-1.5 py-0.5 text-red-600">plan rejected</span>
          ) : null}
          {waitingForInfra ? (
            <span className="rounded border border-amber-500/40 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
              waiting for infra
              {agent.infra_pending?.[0] ? `: ${agent.infra_pending[0]}` : ""}
            </span>
          ) : null}
          <span
            className={cn(
              "rounded border px-1.5 py-0.5",
              schedState === "ok" && "border-emerald-500/40 text-emerald-600",
              schedState === "initializing" && "border-primary/40 text-primary",
              schedState === "bootstrap_failed" && "border-red-500/40 text-red-600",
              schedState === "stale" && "border-amber-500/40 text-amber-600",
              schedState === "disabled" && "text-muted-foreground",
            )}
          >
            {schedulerChip(schedState, bootstrapError)}
          </span>
          <span
            className={cn(
              "rounded border px-1.5 py-0.5",
              nautilusState === "node_on" && "border-emerald-500/40 text-emerald-600",
              nautilusState === "poll_ok" && "border-emerald-500/40 text-emerald-600",
              nautilusState === "expected" && "border-muted text-muted-foreground",
              nautilusState === "stale" && "border-amber-500/40 text-amber-600",
              nautilusState !== "node_on" &&
                nautilusState !== "poll_ok" &&
                nautilusState !== "expected" &&
                nautilusState !== "stale" &&
                runtime?.nautilus_watch_enabled !== false &&
                "border-amber-500/40 text-amber-600",
              runtime?.nautilus_watch_enabled === false && "text-muted-foreground",
            )}
          >
            {nautilusChip(nautilusState, runtime?.nautilus_watch_enabled)}
          </span>
          {runtime?.watch_configured && !runtime?.position_tracked && (
            <span className="rounded border border-muted px-1.5 py-0.5 text-muted-foreground">watch ready</span>
          )}
          {runtime?.position_tracked && (
            <span className="rounded border border-primary/30 px-1.5 py-0.5 text-primary">position tracked</span>
          )}
          {runtime?.held_not_booked ? (
            <span className="rounded border border-amber-500/40 px-1.5 py-0.5 text-amber-600">
              {runtime.held_not_booked} leg(s) held, not booked yet
            </span>
          ) : null}
          {runtime?.unconfirmed_orders ? (
            <span className="rounded border border-amber-500/40 px-1.5 py-0.5 text-amber-600">
              {runtime.unconfirmed_orders} unconfirmed order(s)
            </span>
          ) : null}
          {runtime?.open_problems ? (
            <span className="rounded border border-amber-500/40 px-1.5 py-0.5 text-amber-600">
              {runtime.open_problems} open problem(s)
            </span>
          ) : null}
          {runtime?.watch_path && (
            <span
              className={cn(
                "rounded border px-1.5 py-0.5",
                runtime.nautilus_in_registry
                  ? "border-emerald-500/40 text-emerald-600"
                  : "border-amber-500/40 text-amber-600",
              )}
              title={
                runtime.nautilus_in_registry
                  ? "Detached Nautilus watch active for this agent"
                  : "Not in Nautilus registry — scheduler poll fallback"
              }
            >
              {runtime.watch_path.replace(/_/g, " ")}
            </span>
          )}
        </div>
      </button>

      {isDraft && onDelete && (
        <div className="mt-2 flex justify-end">
          <button
            type="button"
            onClick={onDelete}
            className="rounded border border-destructive/40 px-2 py-0.5 text-[11px] text-destructive hover:bg-destructive/10"
          >
            Delete draft
          </button>
        </div>
      )}

      {!isDraft && (
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="mt-2 flex w-full items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
      >
        {expanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
        {expanded ? "Less" : "More"}
      </button>
      )}

      {!isDraft && runtime?.stops && (
        <p
          className={cn(
            "mt-1.5 text-[11px] font-medium",
            runtime.stops.state === "not_armed" ? "text-red-600" : runtime.stops.state === "armed" ? "text-emerald-700" : "text-muted-foreground",
          )}
        >
          {runtime.stops.headline}
        </p>
      )}

      {!isDraft && runtime?.problems?.map((problem) => (
        <p key={problem} className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
          {problem}
        </p>
      ))}

      {expanded && !isDraft && (
        <div className="mt-2 space-y-2 border-t border-border/60 pt-2 text-[11px]">
          <TermRows title={runtime?.stops?.state === "armed" ? "Armed now" : "Written stops"} rows={runtime?.stops?.rows} />
          <TermRows title="Agreed terms" rows={runtime?.enforced_terms} />
          {agent.trading_halted && (
            <p className="text-red-600/90">
              <span className="font-medium">Trading halted: </span>
              {agent.trading_halt_reason || "no reason recorded"} — exits still run{agent.status === "stopped" ? "." : "; Resume lifts the halt."}
            </p>
          )}
          {bootstrapFailed && bootstrapError && (
            <p className="text-red-600/90">{bootstrapError}</p>
          )}
          {agent.thesis?.rationale && (
            <p className="text-muted-foreground line-clamp-3">{agent.thesis.rationale}</p>
          )}
          {isHold && lastDecision?.rationale && (
            <p className="text-muted-foreground line-clamp-3">
              <span className="font-medium text-foreground/80">Hold: </span>
              {lastDecision.rationale}
            </p>
          )}
          {nextCheck?.conditions?.length ? (
            <p className="text-muted-foreground">
              <span className="font-medium text-foreground/80">Next check: </span>
              {nextCheck.conditions.join(", ")}
              {nextCheck.min_recheck_sec != null &&
                ` (min ${formatRecheckInterval(nextCheck.min_recheck_sec)})`}
            </p>
          ) : null}
          <p className="text-muted-foreground">{agent.mandate}</p>
          {runtime?.market_open != null && (
            <p className="text-muted-foreground">
              Market {runtime.market_open ? "open" : "closed"}
              {runtime.open_positions != null ? ` · ${runtime.open_positions} open position(s)` : ""}
            </p>
          )}
          {runtime?.watch_spec_updated_at && (
            <p className="text-muted-foreground">
              Watch rules updated {relativeTime(runtime.watch_spec_updated_at)}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {agent.status === "running" && onPause && (
              <button type="button" onClick={onPause} className="rounded border px-2 py-0.5 hover:bg-muted">
                Pause
              </button>
            )}
            {(agent.status === "paused" || agent.trading_halted) && agent.status !== "stopped" && onResume && (
              agent.trading_halted ? (
                // Lifting a trading halt is the same human-confirmed act as the global kill switch (D306).
                <ResumeHaltButton
                  label="Resume"
                  prompt="Lift this agent's trading halt and let it trade again?"
                  onConfirm={onResume}
                />
              ) : (
                <button type="button" onClick={onResume} disabled={serverLost} className="rounded border px-2 py-0.5 hover:bg-muted disabled:opacity-40">
                  Resume
                </button>
              )
            )}
            {onClosePositions && (
              <button type="button" onClick={onClosePositions} className="rounded border px-2 py-0.5 hover:bg-muted">
                Close positions
              </button>
            )}
            {onDelete && (
              <button
                type="button"
                onClick={onDelete}
                className="rounded border border-destructive/40 px-2 py-0.5 text-destructive hover:bg-destructive/10"
              >
                Delete
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
