import { usePolling } from "@/hooks/usePolling";
import { useOnServerRecovered } from "@/stores/connection";
import { useCallback, useEffect, useState } from "react";
import { ExecutionModeBadge } from "@/components/common/ExecutionModeBadge";
import { RefreshCw } from "lucide-react";
import {
  api,
  errorText,
  type AutonomousAgentInstance,
  type LivePositionGroup,
  type LivePositionSkipped,
} from "@/lib/api";
import { useLatestRequest } from "@/hooks/useLatestRequest";
import { PnlForecastBandChart } from "@/components/board/PnlForecastBandChart";
import { ForecastStaleNote } from "@/components/board/ForecastStaleNote";
import { cn } from "@/lib/utils";
import { formatIstTime } from "@/lib/istTime";
import { formatFractionPercent } from "@/lib/formatters";

// Live spot/IV re-price, not per-closed-trade data like AgentBoard.tsx's 60s wealth-curve
// poll — a shorter interval keeps this genuinely "live" without hammering the OpenAlgo
// position-book + Greeks calls compute_live_pop_for_agent makes per refresh.
const BOARD_POLL_MS = 20_000;

function fmtInr(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return v.toLocaleString("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });
}


function LegsTable({ legs }: { legs: LivePositionGroup["legs"] }) {
  if (legs.length === 0) return null;
  return (
    <table className="mt-2 w-full text-[11px] text-muted-foreground">
      <thead>
        <tr className="border-b border-border/50 text-left">
          <th className="py-0.5 pr-2 font-medium">Side</th>
          <th className="py-0.5 pr-2 font-medium">Type</th>
          <th className="py-0.5 pr-2 font-medium">Strike</th>
          <th className="py-0.5 font-medium">Qty</th>
        </tr>
      </thead>
      <tbody>
        {legs.map((leg, i) => (
          <tr key={i} className="border-b border-border/30 last:border-0">
            <td className="py-0.5 pr-2">{leg.side}</td>
            <td className="py-0.5 pr-2">{leg.option_type}</td>
            <td className="py-0.5 pr-2">{leg.strike}</td>
            <td className="py-0.5">{leg.quantity}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function PositionCard({ group }: { group: LivePositionGroup }) {
  const currentPnl = group.trajectory[0]?.pnl_inr;
  return (
    <div className="rounded-xl border border-border/60 bg-card p-4 shadow-sm">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-semibold">
            {group.underlying} · {group.expiry_days}d to expiry
          </div>
          <div className="text-xs text-muted-foreground">
            Live spot {fmtInr(group.live_spot)} · IV{" "}
            {group.live_iv_pct != null && Number.isFinite(group.live_iv_pct) ? `${group.live_iv_pct.toFixed(1)}%` : "—"} · POP{" "}
            {formatFractionPercent(group.probability_of_profit)}
          </div>
        </div>
        <div
          className={cn(
            "rounded px-2 py-1 text-xs font-medium",
            // No observed P&L is "unknown" (neutral), not a green zero.
            currentPnl == null || !Number.isFinite(currentPnl)
              ? "bg-muted text-muted-foreground"
              : currentPnl >= 0
                ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                : "bg-red-500/10 text-red-600 dark:text-red-400",
          )}
        >
          Current P&amp;L {fmtInr(currentPnl)}
        </div>
      </div>
      <ForecastStaleNote group={group} />
      <PnlForecastBandChart band={group.pnl_forecast_band} />
      <LegsTable legs={group.legs} />
    </div>
  );
}

export function PositionsBoard() {
  const [agents, setAgents] = useState<AutonomousAgentInstance[]>([]);
  const [agentsLoaded, setAgentsLoaded] = useState(false); // "no agents" only once the list has answered
  const [agentId, setAgentId] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [groups, setGroups] = useState<LivePositionGroup[]>([]);
  const [skipped, setSkipped] = useState<LivePositionSkipped[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [lastOkAt, setLastOkAt] = useState<Date | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listAutonomousAgents()
      .then((res) => {
        if (cancelled) return;
        setAgents(res.agents);
        setAgentsLoaded(true);
        if (res.agents.length > 0) setAgentId((prev) => prev || res.agents[0].id);
      })
      .catch((err) => {
        if (!cancelled) setError(`Failed to load agents: ${errorText(err, "request failed")}`);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const begin = useLatestRequest();
  const load = useCallback((id: string) => {
    const isCurrent = begin(); // a slow answer for the previous agent / an earlier poll tick must not land
    setLoading(true);
    return api // the last error stays up until a newer answer replaces it
      .getAgentLivePositions(id)
      .then((res) => {
        if (!isCurrent()) return;
        setGroups(res.groups);
        setSkipped(res.skipped);
        setLastOkAt(new Date());
        setError(null);
      })
      .catch((err) => {
        if (!isCurrent()) return;
        setError(`Failed to load live positions for this agent: ${errorText(err, "request failed")}`);
      })
      .finally(() => {
        if (isCurrent()) setLoading(false);
      });
  }, [begin]);

  useEffect(() => {
    if (!agentId) return;
    // Never show the previous agent's positions under this agent while (or if) its load fails.
    setGroups([]);
    setSkipped([]);
    setLastOkAt(null);
    setError(null);
  }, [agentId]);
  const poll = useCallback(() => load(agentId), [load, agentId]);
  usePolling(poll, BOARD_POLL_MS, Boolean(agentId));
  useOnServerRecovered(() => agentId && load(agentId));

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-semibold">Positions</h1>
            <ExecutionModeBadge />
          </div>
          <p className="text-sm text-muted-foreground">
            Live POP re-run and day-by-day P&amp;L forecast band per open position. Display
            only — no auto-trigger or exit decision happens here.
          </p>
        </div>
        <div className="flex min-w-0 max-w-full items-center gap-2">
          <select
            value={agentId}
            onChange={(e) => setAgentId(e.target.value)}
            className="min-w-0 rounded-md border bg-background px-3 py-2 text-sm"
          >
            {agents.length === 0 ? (
              <option value="">{agentsLoaded ? "No agents" : error ? "Agents not loaded" : "Loading agents…"}</option>
            ) : null}
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name || a.id}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => agentId && load(agentId)}
            disabled={!agentId || loading}
            title="Refresh now"
            aria-label="Refresh now"
            className="rounded-md border bg-background p-2 text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} />
          </button>
        </div>
      </div>

      {error ? (
        <div className="rounded-xl border border-red-500/40 bg-red-500/5 p-4 text-sm text-red-600 dark:text-red-400">
          {error}
          {lastOkAt ? ` Showing data from ${formatIstTime(lastOkAt)} — it is stale.` : null}
        </div>
      ) : null}

      {/* An empty state is a claim about the book: made only from an answer, never from a pending or failed load. */}
      {!(agentId ? lastOkAt : agentsLoaded) ? (
        error ? null : (
          <div className="rounded-xl border border-dashed border-border/60 bg-muted/10 p-6 text-center text-sm text-muted-foreground">
            Loading…
          </div>
        )
      ) : !agentId ? (
        <div className="rounded-xl border border-dashed border-border/60 bg-muted/10 p-6 text-center text-sm text-muted-foreground">
          No autonomous agents exist yet.
        </div>
      ) : groups.length === 0 && skipped.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border/60 bg-muted/10 p-6 text-center text-sm text-muted-foreground">
          No open option positions for this agent.
        </div>
      ) : (
        <div className="space-y-4">
          {groups.map((group) => (
            <PositionCard key={`${group.underlying}-${group.expiry_days}`} group={group} />
          ))}
          {skipped.map((row, i) => (
            <div
              key={`${row.underlying}-${i}`}
              className="rounded-lg border border-dashed border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-400"
            >
              {row.underlying}: not shown — {row.reason}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
