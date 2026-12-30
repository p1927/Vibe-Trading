import { usePolling } from "@/hooks/usePolling";
import { useOnServerRecovered } from "@/stores/connection";
import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import {
  api,
  errorText,
  type AgentBoardHindsightSummary,
  type AgentBoardSummary,
  type AgentBoardWealthCurvePoint,
  type AgentBoardHindsightCurve,
  type AgentDecisionQualityMetrics,
  type AgentGradedDecision,
  type AutonomousAgentInstance,
  type ModelVersionTimelineEntry,
  type PendingWeightProposal,
  type RetrainProposal,
  type RetrainProposalDiff,
  type LearningActivityEntry,
} from "@/lib/api";
import { LedgerMissesSummary } from "@/components/prediction/LedgerMissesPanel";
import { carriedForwardActualCount } from "@/lib/agentBoardWealth";
import { useLatestRequest } from "@/hooks/useLatestRequest";
import { AgentPnlCurveChart, type PnlSeries } from "@/components/board/AgentPnlCurveChart";
import { cn } from "@/lib/utils";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { formatIst } from "@/lib/istTime";
import { formatFractionPercent } from "@/lib/formatters";
import { evidenceText, oneSideRate } from "@/lib/ledgerAccuracy";

const CANDIDATE_COLORS = ["#3b82f6", "#8b5cf6", "#f59e0b", "#14b8a6", "#ec4899", "#6366f1"];

// This board's data changes per-closed-trade, not per-tick like Autonomous.tsx's runtime
// strip (RUNTIME_POLL_MS=15s there) — a slower interval is enough to avoid staleness
// without polling 5 endpoints needlessly often.
const BOARD_POLL_MS = 60_000;

function fmtInr(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return v.toLocaleString("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });
}


/** What a queue entry changes: a number for a weight, the guidance line for an agent_guidance entry. */
function proposalChange(p: PendingWeightProposal): string {
  if (p.kind === "agent_guidance") return `Add guidance: "${p.guidance ?? ""}"`;
  if (p.kind === "promotion") return `Serve ${p.candidate ?? ""} on ${p.ticker ?? ""} (needs approval)`;
  const f = (v: number | null | undefined) => (v == null ? "—" : v.toFixed(3));
  return `${f(p.current_value)} → ${f(p.proposed_value)}`;
}

function StatCard({ label, value, tone }: { label: string; value: string; tone?: "up" | "down" | "neutral" }) {
  return (
    <div className="rounded-xl border bg-card p-4 shadow-sm">
      <div className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</div>
      <div
        className={cn(
          "mt-1 text-xl font-semibold",
          tone === "up" && "text-emerald-600 dark:text-emerald-400",
          tone === "down" && "text-red-600 dark:text-red-400",
        )}
      >
        {value}
      </div>
    </div>
  );
}

/** What stands behind a trade win rate: separate windows, the range, and the rate that would break even. */
function winRateEvidence(p: {
  independent_calls?: number | null;
  win_rate_ci_low?: number | null;
  win_rate_ci_high?: number | null;
  breakeven_win_rate?: number | null;
}): string {
  const breakeven = p.breakeven_win_rate ?? null;
  return [
    evidenceText(p.independent_calls, p.win_rate_ci_low, p.win_rate_ci_high, breakeven),
    breakeven == null ? "" : `breaks even at ${formatFractionPercent(breakeven)}`,
  ]
    .filter(Boolean)
    .join("; ");
}

/** A model's own walk-forward direction hits, with their baseline and sample. */
function directionText(d: RetrainProposalDiff["candidate_direction"]): string {
  if (!d) return "—";
  const behind = [evidenceText(d.independent_calls, d.ci_low, d.ci_high), d.up_rate == null ? "" : `one side ${oneSideRate(d.up_rate)}`]
    .filter(Boolean)
    .join("; ");
  return `${(d.rate * 100).toFixed(0)}%${behind ? ` (${behind})` : ""}`;
}

function toneFor(v: number | null | undefined): "up" | "down" | "neutral" {
  if (v == null || !Number.isFinite(v)) return "neutral";
  return v >= 0 ? "up" : "down";
}

export function AgentBoard() {
  const [agents, setAgents] = useState<AutonomousAgentInstance[]>([]);
  const [agentId, setAgentId] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [summary, setSummary] = useState<AgentBoardSummary | null>(null);
  const [wealthPoints, setWealthPoints] = useState<AgentBoardWealthCurvePoint[]>([]);
  const [hindsight, setHindsight] = useState<AgentBoardHindsightSummary | null>(null);
  const [hindsightCurves, setHindsightCurves] = useState<AgentBoardHindsightCurve[]>([]);
  const [decisionQuality, setDecisionQuality] = useState<AgentDecisionQualityMetrics | null>(null);
  const [gradedDecisions, setGradedDecisions] = useState<AgentGradedDecision[]>([]);
  const [timeline, setTimeline] = useState<ModelVersionTimelineEntry[]>([]);
  const [proposals, setProposals] = useState<PendingWeightProposal[]>([]);
  const [appliedProposals, setAppliedProposals] = useState<PendingWeightProposal[]>([]);
  // Apply / Revert / retrain-Apply change a live agent: every one asks through ConfirmDialog first (one confirm path).
  const [confirming, setConfirming] = useState<{ kind: "apply" | "revert" | "retrain"; id: string } | null>(null);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [revertingId, setRevertingId] = useState<string | null>(null);
  const [retrainProposals, setRetrainProposals] = useState<RetrainProposal[]>([]);
  const [retrainApplyingId, setRetrainApplyingId] = useState<string | null>(null);
  const [retrainRejectingId, setRetrainRejectingId] = useState<string | null>(null);
  const [retrainError, setRetrainError] = useState<string | null>(null);
  // Apply / Reject / Revert failures and the two queue reads fail separately: a good poll clears only its own.
  const [proposalError, setProposalError] = useState<string | null>(null);
  const [pendingError, setPendingError] = useState<string | null>(null);
  const [appliedError, setAppliedError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState({ agents: false, pending: false, applied: false, retrain: false, activity: false });
  const markLoaded = useCallback((key: "agents" | "pending" | "applied" | "retrain" | "activity") => {
    setLoaded((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  }, []);
  const [error, setError] = useState<string | null>(null);
  const [activity, setActivity] = useState<LearningActivityEntry[]>([]);
  const [activityFilter, setActivityFilter] = useState<string>("all");
  const [activityError, setActivityError] = useState<string | null>(null);

  const [agentsError, setAgentsError] = useState<string | null>(null);
  const loadAgents = useCallback(() => {
    setAgentsError(null);
    api
      .listAutonomousAgents()
      .then((res) => {
        setAgents(res.agents);
        markLoaded("agents");
        if (res.agents.length > 0) setAgentId((prev) => prev || res.agents[0].id);
      })
      .catch((err) => setAgentsError(`Failed to load agents: ${errorText(err, "request failed")}`));
  }, [markLoaded]);

  useEffect(() => {
    loadAgents();
  }, [loadAgents]);

  const begin = useLatestRequest();
  const loadBoard = useCallback((id: string) => {
    const isCurrent = begin(); // a slow answer for the previous agent / an earlier poll tick must not land
    setLoading(true);
    return Promise.all([
      api.getAgentBoardSummary(id),
      api.getAgentBoardWealthCurve(id),
      api.getAgentBoardHindsight(id),
      api.getAgentBoardHindsightCurves(id),
      api.getModelVersionTimeline({ agentId: id }),
      api.getAgentDecisionQuality(id),
      api.getAgentGradedDecisions(id),
    ])
      .then(([s, w, h, hc, t, dq, gd]) => {
        if (!isCurrent()) return;
        setSummary(s);
        setWealthPoints(w.points);
        setHindsight(h);
        setHindsightCurves(hc.curves);
        setTimeline(t.timeline);
        setDecisionQuality(dq.metrics);
        setGradedDecisions(gd.decisions);
        setError(null); // the last error stays up until a newer answer replaces it
      })
      .catch((err) => {
        if (!isCurrent()) return;
        setError(`Failed to load board data for this agent: ${errorText(err, "request failed")}`);
      })
      .finally(() => {
        if (isCurrent()) setLoading(false);
      });
  }, [begin]);

  useEffect(() => {
    if (!agentId) return;
    // Never keep the previous agent's numbers on screen while (or if) this agent's load fails.
    setSummary(null);
    setWealthPoints([]);
    setHindsight(null);
    setHindsightCurves([]);
    setTimeline([]);
    setDecisionQuality(null);
    setGradedDecisions([]);
    setError(null);
  }, [agentId]);
  const pollBoard = useCallback(() => loadBoard(agentId), [loadBoard, agentId]);
  usePolling(pollBoard, BOARD_POLL_MS, Boolean(agentId));

  // Pending/applied weight proposals are global to weight_model, not scoped to one agent —
  // load independently of the agent picker above.
  const loadProposals = useCallback(() => {
    api
      .getPendingWeightProposals()
      .then((res) => {
        setProposals(res.proposals);
        setPendingError(null);
        markLoaded("pending");
      })
      .catch((err) => setPendingError(`Failed to load pending weight proposals: ${errorText(err, "request failed")}`));
    api
      .getAppliedWeightProposals()
      .then((res) => {
        setAppliedProposals(res.proposals);
        setAppliedError(null);
        markLoaded("applied");
      })
      .catch((err) => setAppliedError(`Failed to load applied weight proposals: ${errorText(err, "request failed")}`));
  }, [markLoaded]);

  useEffect(() => {
    loadProposals();
    const timer = window.setInterval(loadProposals, BOARD_POLL_MS);
    return () => window.clearInterval(timer);
  }, [loadProposals]);

  // Unified read-only timeline over every learning mechanism's proposals (weight_model +
  // index calibrator retrains), pending/applied/rejected/reverted alike — refreshed whenever
  // either track's own write actions below resolve, plus its own poll.
  const loadActivity = useCallback(() => {
    api
      .getLearningActivity()
      .then((res) => {
        setActivity(res.entries);
        setActivityError(null);
        markLoaded("activity");
      })
      .catch((err) => setActivityError(`Failed to load learning activity: ${errorText(err, "request failed")}`));
  }, [markLoaded]);

  useEffect(() => {
    loadActivity();
    const timer = window.setInterval(loadActivity, BOARD_POLL_MS);
    return () => window.clearInterval(timer);
  }, [loadActivity]);

  const applyProposal = useCallback(
    (proposalId: string) => {
      setApplyingId(proposalId);
      setProposalError(null);
      api
        .applyWeightProposal(proposalId)
        .then(() => {
          loadProposals();
          loadActivity();
          if (agentId) loadBoard(agentId);
        })
        .catch((err) => setProposalError(`Failed to apply proposal ${proposalId}: ${errorText(err, "request failed")}`))
        .finally(() => setApplyingId(null));
    },
    [agentId, loadBoard, loadProposals, loadActivity],
  );

  const rejectProposal = useCallback(
    (proposalId: string) => {
      const reason = window.prompt("Why is this proposal being rejected?");
      if (reason === null || reason.trim() === "") return;
      setRejectingId(proposalId);
      setProposalError(null);
      api
        .rejectWeightProposal(proposalId, reason.trim())
        .then(() => {
          loadProposals();
          loadActivity();
        })
        .catch((err) => setProposalError(`Failed to reject proposal ${proposalId}: ${errorText(err, "request failed")}`))
        .finally(() => setRejectingId(null));
    },
    [loadProposals, loadActivity],
  );

  const revertProposal = useCallback(
    (proposalId: string) => {
      const reason = window.prompt("Why is this applied change being reverted?");
      if (reason === null || reason.trim() === "") return;
      setRevertingId(proposalId);
      setProposalError(null);
      api
        .revertWeightProposal(proposalId, reason.trim())
        .then(() => {
          loadProposals();
          loadActivity();
          if (agentId) loadBoard(agentId);
        })
        .catch((err) => setProposalError(`Failed to revert proposal ${proposalId}: ${errorText(err, "request failed")}`))
        .finally(() => setRevertingId(null));
    },
    [agentId, loadBoard, loadProposals, loadActivity],
  );

  // Index-calibrator retrain proposals are also global, separate from weight_model's queue —
  // see retrain_proposals.py's module docstring for why it's a parallel queue.
  const loadRetrainProposals = useCallback(() => {
    api
      .getPendingRetrainProposals()
      .then((res) => {
        setRetrainProposals(res.proposals);
        setRetrainError(null);
        markLoaded("retrain");
      })
      .catch((err) => setRetrainError(`Failed to load pending retrain proposals: ${errorText(err, "request failed")}`));
  }, [markLoaded]);

  useEffect(() => {
    loadRetrainProposals();
    const timer = window.setInterval(loadRetrainProposals, BOARD_POLL_MS);
    return () => window.clearInterval(timer);
  }, [loadRetrainProposals]);

  const applyRetrainProposal = useCallback(
    (proposalId: string) => {
      setRetrainApplyingId(proposalId);
      setRetrainError(null);
      api
        .applyRetrainProposal(proposalId)
        .then(() => {
          loadRetrainProposals();
          loadActivity();
        })
        .catch((err) => setRetrainError(`Failed to apply retrain proposal ${proposalId}: ${errorText(err, "request failed")}`))
        .finally(() => setRetrainApplyingId(null));
    },
    [loadRetrainProposals, loadActivity],
  );

  const rejectRetrainProposal = useCallback(
    (proposalId: string) => {
      const reason = window.prompt("Why is this retrain proposal being rejected?");
      if (reason === null || reason.trim() === "") return;
      setRetrainRejectingId(proposalId);
      setRetrainError(null);
      api
        .rejectRetrainProposal(proposalId, reason.trim())
        .then(() => {
          loadRetrainProposals();
          loadActivity();
        })
        .catch((err) => setRetrainError(`Failed to reject retrain proposal ${proposalId}: ${errorText(err, "request failed")}`))
        .finally(() => setRetrainRejectingId(null));
    },
    [loadRetrainProposals, loadActivity],
  );

  useOnServerRecovered(() => {
    setConfirming(null);
    loadAgents();
    loadProposals();
    loadRetrainProposals();
    loadActivity();
    if (agentId) loadBoard(agentId);
  });

  const filteredActivity =
    activityFilter === "all" ? activity : activity.filter((e) => e.status === activityFilter);

  const carriedForwardActual = carriedForwardActualCount(wealthPoints);

  const wealthSeries: PnlSeries[] = [
    {
      key: "actual",
      label: "Agent actual",
      color: "#22c55e",
      points: wealthPoints.map((p) => ({ at: p.exit_at, value: p.cumulative_agent_actual_pnl_inr })),
    },
    {
      key: "shadow",
      label: "Shadow (recommendation)",
      color: "#94a3b8",
      points: wealthPoints.map((p) => ({ at: p.exit_at, value: p.cumulative_shadow_pnl_inr })),
    },
  ];

  const hindsightSeries: PnlSeries[] = hindsightCurves.map((c, i) => ({
    key: `rank_${c.candidate_rank}`,
    label: c.candidate_rank === 0 ? "Chosen (rank 0)" : `Alternative (rank ${c.candidate_rank})`,
    color: CANDIDATE_COLORS[i % CANDIDATE_COLORS.length],
    points: c.points.map((p) => ({ at: p.exit_at, value: p.cumulative_shadow_pnl_inr })),
  }));

  const confirmCopy = {
    apply: { title: "Apply this weight change?", description: "It changes the live agent's weights from the next decision on.", label: "Confirm apply" },
    revert: { title: "Revert this applied change?", description: "It restores the previous weight on the live agent; you will be asked for a reason next.", label: "Confirm revert" },
    retrain: { title: "Apply this retrain proposal?", description: "It swaps the index calibrator the live agent reads.", label: "Confirm apply" },
  };
  // The dialog names what it changes: the row under it can leave the queue on the next poll.
  const confirmChange = () => {
    if (!confirming) return "";
    if (confirming.kind === "retrain") {
      const d = retrainProposals.find((p) => p.id === confirming.id)?.diff;
      return d ? ` ${d.horizon_name}: MAE ${d.previous_mae?.toFixed(4) ?? "—"} → ${d.candidate_mae.toFixed(4)}.` : "";
    }
    const p = (confirming.kind === "apply" ? proposals : appliedProposals).find((row) => row.id === confirming.id);
    return p ? ` ${p.weight_id}: ${proposalChange(p)}.` : "";
  };
  const runConfirmed = () => {
    if (!confirming) return;
    const { kind, id } = confirming;
    setConfirming(null);
    if (kind === "apply") applyProposal(id);
    else if (kind === "revert") revertProposal(id);
    else applyRetrainProposal(id);
  };

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6">
      <ConfirmDialog
        open={confirming !== null}
        blockWhenServerLost
        title={confirming ? confirmCopy[confirming.kind].title : ""}
        description={confirming ? confirmCopy[confirming.kind].description + confirmChange() : undefined}
        confirmLabel={confirming ? confirmCopy[confirming.kind].label : ""}
        cancelLabel="Cancel"
        onConfirm={runConfirmed}
        onCancel={() => setConfirming(null)}
      />
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Agent Board</h1>
          <p className="text-sm text-muted-foreground">
            Recommendation vs. actual, shadow-track P&amp;L, hindsight comparison, and model-version
            performance for one autonomous agent.
          </p>
        </div>
        <div className="flex min-w-0 max-w-full items-center gap-2">
          <select
            value={agentId}
            onChange={(e) => setAgentId(e.target.value)}
            className="min-w-0 rounded-md border bg-background px-3 py-2 text-sm"
          >
            {agents.length === 0 ? (
              <option value="">{loaded.agents ? "No agents" : agentsError ? "Agents not loaded" : "Loading agents…"}</option>
            ) : null}
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name || a.id}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => (agentId ? loadBoard(agentId) : loadAgents())}
            disabled={agentId ? loading : !agentsError}
            title="Refresh now"
            aria-label="Refresh now"
            className="rounded-md border bg-background p-2 text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={cn("h-4 w-4", agentId && loading && "animate-spin")} />
          </button>
        </div>
      </div>

      {agentsError || error ? (
        <div className="rounded-xl border border-red-500/40 bg-red-500/5 p-4 text-sm text-red-600 dark:text-red-400">
          {agentsError || error}
          {error && summary ? " The figures below are the last ones received, not current." : null}
        </div>
      ) : null}

      <section className="space-y-2">
        <h2 className="text-sm font-medium text-muted-foreground">
          Pending weight proposals
          {proposals.length > 0 ? ` (${proposals.length})` : ""}
        </h2>
        {[proposalError, pendingError, appliedError].map((message) =>
          message ? (
            <div key={message} className="rounded-xl border border-red-500/40 bg-red-500/5 p-3 text-sm text-red-600 dark:text-red-400">
              {message}
            </div>
          ) : null,
        )}
        {proposals.length === 0 ? (!loaded.pending ? null : (
          <div className="rounded-xl border border-dashed border-border/60 bg-muted/10 p-4 text-center text-[11px] text-muted-foreground">
            No pending weight proposals — every self-learning recalibration is either
            already applied or below its clamped-change threshold.
          </div>
        )) : (
          <div className="overflow-x-auto rounded-xl border bg-card">
            <table className="w-full text-left text-sm">
              <thead className="border-b bg-muted/40 text-[11px] uppercase text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">Proposed</th>
                  <th className="px-3 py-2">Weight</th>
                  <th className="px-3 py-2">Change</th>
                  <th className="px-3 py-2">Rationale</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {proposals.map((p) => (
                  <tr key={p.id} className="border-b last:border-0 align-top">
                    <td className="px-3 py-2 text-xs text-muted-foreground">
                      {formatIst(p.created_at)}
                    </td>
                    <td className="px-3 py-2 font-medium">{p.weight_id}</td>
                    <td className="px-3 py-2">
                      {proposalChange(p)}
                    </td>
                    <td className="px-3 py-2 max-w-md text-xs text-muted-foreground">
                      {p.rationale}
                      {p.correlated_weights?.map((c) => (
                        <div key={c.weight_id}>
                          Moved with {c.weight_id}: {c.correlation.toFixed(2)} ({c.n_observations} changes)
                        </div>
                      ))}
                      {p.factor_context && (
                        <div>
                          Causal graph ({p.factor_context.causal_factor_id}, information only):{" "}
                          {[...p.factor_context.edges_where_factor_is_target, ...p.factor_context.edges_where_factor_is_source]
                            .map((e) => `${e.source} → ${e.target} ${e.coefficient.toFixed(2)}`)
                            .join(", ")}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirming({ kind: "apply", id: p.id })}
                          disabled={applyingId === p.id || rejectingId === p.id || Boolean(pendingError)}
                          className="rounded-md border bg-background px-3 py-1.5 text-xs font-medium transition-colors hover:bg-muted disabled:opacity-50"
                        >
                          {applyingId === p.id ? "Applying…" : "Apply"}
                        </button>
                        <button
                          type="button"
                          onClick={() => rejectProposal(p.id)}
                          disabled={applyingId === p.id || rejectingId === p.id}
                          className="rounded-md border border-red-500/40 bg-background px-3 py-1.5 text-xs font-medium text-red-600 transition-colors hover:bg-red-500/10 disabled:opacity-50 dark:text-red-400"
                        >
                          {rejectingId === p.id ? "Rejecting…" : "Reject"}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-medium text-muted-foreground">
          Recently applied weight changes
          {appliedProposals.length > 0 ? ` (${appliedProposals.length})` : ""}
        </h2>
        {appliedProposals.length === 0 ? (!loaded.applied ? null : (
          <div className="rounded-xl border border-dashed border-border/60 bg-muted/10 p-4 text-center text-[11px] text-muted-foreground">
            No applied weight changes yet.
          </div>
        )) : (
          <div className="overflow-x-auto rounded-xl border bg-card">
            <table className="w-full text-left text-sm">
              <thead className="border-b bg-muted/40 text-[11px] uppercase text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">Applied</th>
                  <th className="px-3 py-2">Weight</th>
                  <th className="px-3 py-2">Change</th>
                  <th className="px-3 py-2">Rationale</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {[...appliedProposals]
                  .reverse()
                  .slice(0, 10)
                  .map((p) => (
                    <tr key={p.id} className="border-b last:border-0 align-top">
                      <td className="px-3 py-2 text-xs text-muted-foreground">
                        {p.applied_at ? formatIst(p.applied_at) : "—"}
                      </td>
                      <td className="px-3 py-2 font-medium">{p.weight_id}</td>
                      <td className="px-3 py-2">
                        {proposalChange(p)}
                      </td>
                      <td className="px-3 py-2 max-w-md text-xs text-muted-foreground">{p.rationale}</td>
                      <td className="px-3 py-2">
                        <button
                          type="button"
                          onClick={() => setConfirming({ kind: "revert", id: p.id })}
                          disabled={revertingId === p.id || Boolean(appliedError)}
                          className="rounded-md border border-amber-500/40 bg-background px-3 py-1.5 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-500/10 disabled:opacity-50 dark:text-amber-400"
                        >
                          {revertingId === p.id ? "Reverting…" : "Revert"}
                        </button>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-medium text-muted-foreground">
          Pending index calibrator retrain proposals
          {retrainProposals.length > 0 ? ` (${retrainProposals.length})` : ""}
        </h2>
        {retrainError ? (
          <div className="rounded-xl border border-red-500/40 bg-red-500/5 p-3 text-sm text-red-600 dark:text-red-400">
            {retrainError}
          </div>
        ) : null}
        {retrainProposals.length === 0 ? (!loaded.retrain ? null : (
          <div className="rounded-xl border border-dashed border-border/60 bg-muted/10 p-4 text-center text-[11px] text-muted-foreground">
            No pending retrain proposals — the live NIFTY Ridge model hasn't drifted since its
            last review.
          </div>
        )) : (
          <div className="overflow-x-auto rounded-xl border bg-card">
            <table className="w-full text-left text-sm">
              <thead className="border-b bg-muted/40 text-[11px] uppercase text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">Proposed</th>
                  <th className="px-3 py-2">MAE change</th>
                  <th className="px-3 py-2">Direction hit-rate change</th>
                  <th className="px-3 py-2">Features</th>
                  <th className="px-3 py-2">Reason</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {retrainProposals.map((p) => (
                  <tr key={p.id} className="border-b last:border-0 align-top">
                    <td className="px-3 py-2 text-xs text-muted-foreground">
                      {formatIst(p.created_at)}
                    </td>
                    <td className="px-3 py-2">
                      {p.diff.previous_mae != null ? p.diff.previous_mae.toFixed(4) : "—"} →{" "}
                      {p.diff.candidate_mae.toFixed(4)}
                    </td>
                    <td className="min-w-[14rem] px-3 py-2 text-xs">
                      <div>Live: {directionText(p.diff.previous_direction)}</div>
                      <div>Candidate: {directionText(p.diff.candidate_direction)}</div>
                    </td>
                    <td className="px-3 py-2 max-w-xs text-xs text-muted-foreground">
                      {p.diff.features_added.length === 0 && p.diff.features_removed.length === 0
                        ? "unchanged"
                        : [
                            p.diff.features_added.length > 0 ? `+${p.diff.features_added.length}` : null,
                            p.diff.features_removed.length > 0 ? `-${p.diff.features_removed.length}` : null,
                          ]
                            .filter(Boolean)
                            .join(" ")}
                    </td>
                    <td className="px-3 py-2 max-w-md text-xs text-muted-foreground">{p.reason}</td>
                    <td className="px-3 py-2">
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirming({ kind: "retrain", id: p.id })}
                          disabled={retrainApplyingId === p.id || retrainRejectingId === p.id}
                          className="rounded-md border bg-background px-3 py-1.5 text-xs font-medium transition-colors hover:bg-muted disabled:opacity-50"
                        >
                          {retrainApplyingId === p.id ? "Applying…" : "Apply"}
                        </button>
                        <button
                          type="button"
                          onClick={() => rejectRetrainProposal(p.id)}
                          disabled={retrainApplyingId === p.id || retrainRejectingId === p.id}
                          className="rounded-md border border-red-500/40 bg-background px-3 py-1.5 text-xs font-medium text-red-600 transition-colors hover:bg-red-500/10 disabled:opacity-50 dark:text-red-400"
                        >
                          {retrainRejectingId === p.id ? "Rejecting…" : "Reject"}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="space-y-2">
        <div className="flex items-center justify-between gap-4">
          <h2 className="text-sm font-medium text-muted-foreground">
            Learning activity
            {activity.length > 0 ? ` (${activity.length})` : ""}
          </h2>
          <select
            value={activityFilter}
            onChange={(e) => setActivityFilter(e.target.value)}
            className="rounded-md border bg-background px-2 py-1 text-xs"
          >
            <option value="all">All statuses</option>
            <option value="pending">Pending</option>
            <option value="applied">Applied</option>
            <option value="rejected">Rejected</option>
            <option value="reverted">Reverted</option>
          </select>
        </div>
        <p className="text-xs text-muted-foreground">
          Every self-learning proposal — weight-model recalibrations and index-calibrator
          retrains alike — in one timeline, regardless of which mechanism produced it or
          whether it's still pending, was applied, rejected, or later reverted.
        </p>
        {activityError ? (
          <div className="rounded-xl border border-red-500/40 bg-red-500/5 p-3 text-sm text-red-600 dark:text-red-400">
            {activityError}
          </div>
        ) : null}
        {filteredActivity.length === 0 ? (!loaded.activity ? null : (
          <div className="rounded-xl border border-dashed border-border/60 bg-muted/10 p-4 text-center text-[11px] text-muted-foreground">
            No learning activity{activityFilter !== "all" ? ` with status "${activityFilter}"` : ""} yet.
          </div>
        )) : (
          <div className="max-h-96 overflow-x-auto overflow-y-auto rounded-xl border bg-card">
            <table className="w-full text-left text-sm">
              <thead className="sticky top-0 border-b bg-muted/40 text-[11px] uppercase text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">Created</th>
                  <th className="px-3 py-2">Track</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2">Change</th>
                  <th className="px-3 py-2">Reason</th>
                </tr>
              </thead>
              <tbody>
                {filteredActivity.map((e) => (
                  <tr key={`${e.track}-${e.id}`} className="border-b last:border-0 align-top">
                    <td className="px-3 py-2 text-xs text-muted-foreground">
                      {formatIst(e.created_at)}
                    </td>
                    <td className="px-3 py-2 text-xs">
                      {e.track === "weight_model" ? "Weight model" : "Index calibrator"}
                    </td>
                    <td className="px-3 py-2">
                      <span
                        className={cn(
                          "rounded-full px-2 py-0.5 text-[11px] font-medium",
                          e.status === "applied" &&
                            "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
                          e.status === "pending" && "bg-amber-500/10 text-amber-700 dark:text-amber-400",
                          e.status === "rejected" && "bg-red-500/10 text-red-700 dark:text-red-400",
                          e.status === "reverted" &&
                            "bg-orange-500/10 text-orange-700 dark:text-orange-400",
                        )}
                      >
                        {e.status}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-xs">{e.summary}</td>
                    <td className="px-3 py-2 max-w-md text-xs text-muted-foreground">{e.reason || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {!agentId ? (!loaded.agents ? null : (
        <div className="rounded-xl border border-dashed border-border/60 bg-muted/10 p-6 text-center text-sm text-muted-foreground">
          No autonomous agents exist yet.
        </div>
      )) : loading && !summary ? (
        <div className="rounded-xl border border-dashed border-border/60 bg-muted/10 p-6 text-center text-sm text-muted-foreground">
          Loading…
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-4 md:grid-cols-5">
            <StatCard
              label="P&L after charges"
              value={fmtInr(summary?.performance?.agent_actual.trade_count ? summary.performance.agent_actual.net_pnl : undefined)}
              tone={toneFor(summary?.performance?.agent_actual.trade_count ? summary.performance.agent_actual.net_pnl : undefined)}
            />
            <StatCard
              label="Before charges"
              value={fmtInr(summary?.performance?.agent_actual.gross_pnl ?? summary?.pnl_summary.agent_actual_total_pnl_inr)}
              tone={toneFor(summary?.performance?.agent_actual.gross_pnl ?? summary?.pnl_summary.agent_actual_total_pnl_inr)}
            />
            <StatCard
              label="Shadow P&L"
              value={fmtInr(summary?.pnl_summary.shadow_total_pnl_inr)}
              tone={toneFor(summary?.pnl_summary.shadow_total_pnl_inr)}
            />
            <StatCard
              label={`Shadow − actual${summary?.pnl_summary.compared_trade_count != null ? ` (${summary.pnl_summary.compared_trade_count} of ${summary.pnl_summary.trade_count} trades)` : ""}`}
              value={fmtInr(summary?.pnl_summary.shadow_minus_actual_inr)}
              tone={toneFor(summary?.pnl_summary.shadow_minus_actual_inr)}
            />
            <StatCard
              label={`Choice alignment rate${summary?.alignment.total ? ` (${summary.alignment.total} choices)` : ""}`}
              value={formatFractionPercent(summary?.alignment.alignment_rate)}
            />
          </div>

          {summary?.performance ? (
            <section className="space-y-2">
              <h2 className="text-sm font-medium text-muted-foreground">Track performance — actual vs. shadow</h2>
              <div className="overflow-x-auto rounded-xl border bg-card">
                <table className="w-full text-left text-sm">
                  <thead className="border-b bg-muted/40 text-[11px] uppercase text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2">Track</th>
                      <th className="px-3 py-2">Trades</th>
                      <th className="px-3 py-2">Win rate</th>
                      <th className="px-3 py-2">Expectancy / trade</th>
                      <th className="px-3 py-2">P&amp;L</th>
                      <th className="px-3 py-2">Max drawdown</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(
                      [
                        ["Agent actual (after charges)", summary.performance.agent_actual],
                        ["Shadow (before charges)", summary.performance.shadow],
                      ] as const
                    ).map(([name, perf]) => (
                      <tr key={name} className="border-b last:border-0">
                        <td className="px-3 py-2 font-medium">{name}</td>
                        <td className="px-3 py-2">{perf.trade_count}</td>
                        <td className="px-3 py-2">
                          {formatFractionPercent(perf.win_rate)}
                          <div className="min-w-[14rem] text-[11px] text-muted-foreground">{winRateEvidence(perf)}</div>
                        </td>
                        <td className="px-3 py-2">{fmtInr(perf.expectancy)}</td>
                        <td className="px-3 py-2">{perf.trade_count > 0 ? fmtInr(perf.net_pnl) : "—"}</td>
                        <td className="px-3 py-2">{fmtInr(perf.max_drawdown)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="text-[11px] text-muted-foreground">
                Closed trades only; open positions are not in them. Max drawdown is the largest fall of the running total
                from its peak, trade by trade. The shadow track has no charges and only the trades a recommendation could
                be priced for.
              </p>
            </section>
          ) : null}

          {summary?.strategy_review_state?.last_decision || summary?.strategy_evolution?.length ? (
            <section className="space-y-2">
              <h2 className="text-sm font-medium text-muted-foreground">Strategy evolution</h2>
              {summary.strategy_review_state?.last_decision ? (
                <p className="text-xs text-muted-foreground">
                  Last review: {summary.strategy_review_state.last_decision}
                  {summary.strategy_review_state.last_reviewed_at
                    ? ` at ${formatIst(summary.strategy_review_state.last_reviewed_at)}`
                    : ""}
                  {summary.strategy_review_state.auto_tuned ? " (parameters auto-tuned)" : ""}
                </p>
              ) : null}
              {summary.strategy_evolution?.length ? (
                <div className="max-h-96 overflow-x-auto overflow-y-auto rounded-xl border bg-card">
                  <table className="w-full text-left text-sm">
                    <thead className="sticky top-0 border-b bg-muted/40 text-[11px] uppercase text-muted-foreground">
                      <tr>
                        <th className="px-3 py-2">When</th>
                        <th className="px-3 py-2">Ticker</th>
                        <th className="px-3 py-2">Decision</th>
                        <th className="px-3 py-2">Strategy</th>
                        <th className="px-3 py-2">Direction</th>
                        <th className="px-3 py-2">Conf.</th>
                        <th className="px-3 py-2">Thesis</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...summary.strategy_evolution].reverse().map((row, i) => (
                        <tr key={`${row.snapshot_at}-${i}`} className="border-b last:border-0 align-top">
                          <td className="px-3 py-2 whitespace-nowrap text-[11px] text-muted-foreground">
                            {formatIst(row.snapshot_at)}
                          </td>
                          <td className="px-3 py-2">{row.ticker ?? "—"}</td>
                          <td className="px-3 py-2 font-medium">{row.decision ?? "—"}</td>
                          <td className="px-3 py-2">{row.strategy ?? "—"}</td>
                          <td className="px-3 py-2">{row.direction ?? "—"}</td>
                          <td className="px-3 py-2">{row.confidence == null ? "—" : `${row.confidence}%`}</td>
                          <td className="px-3 py-2 max-w-md text-xs text-muted-foreground">{row.rationale ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </section>
          ) : null}

          <section className="space-y-2">
            <h2 className="text-sm font-medium text-muted-foreground">Wealth curve (before charges)</h2>
            {carriedForwardActual > 0 ? (
              <p className="text-xs text-muted-foreground">
                {carriedForwardActual} of {wealthPoints.length} points show the previous &quot;Agent actual&quot; value
                because that trade&apos;s agent P&amp;L is not reconciled yet; a flat stretch is not a no-change trade.
              </p>
            ) : null}
            <AgentPnlCurveChart series={wealthSeries} emptyLabel="No closed trades yet for this agent." />
          </section>

          <section className="space-y-2">
            <h2 className="text-sm font-medium text-muted-foreground">
              Hindsight comparison — every ranked candidate
              {hindsight?.best_candidate_rank != null
                ? ` (best in hindsight: rank ${hindsight.best_candidate_rank})`
                : ""}
            </h2>
            <AgentPnlCurveChart
              series={hindsightSeries}
              emptyLabel="No multi-candidate hindsight data yet for this agent."
            />
          </section>

          {hindsight && hindsight.attribution_factor_rollup.length > 0 ? (
            <section className="space-y-2">
              <h2 className="text-sm font-medium text-muted-foreground">
                Factor attribution — why the winning alternative did better
              </h2>
              <div className="overflow-x-auto rounded-xl border bg-card">
                <table className="w-full text-left text-sm">
                  <thead className="border-b bg-muted/40 text-[11px] uppercase text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2">Factor</th>
                      <th className="px-3 py-2">Favored winner</th>
                      <th className="px-3 py-2">Favored choice</th>
                      <th className="px-3 py-2">Avg magnitude</th>
                    </tr>
                  </thead>
                  <tbody>
                    {hindsight.attribution_factor_rollup.map((row) => (
                      <tr key={row.factor} className="border-b last:border-0">
                        <td className="px-3 py-2 font-medium">{row.factor}</td>
                        <td className="px-3 py-2">{row.favored_winner_count}</td>
                        <td className="px-3 py-2">{row.favored_choice_count}</td>
                        <td className="px-3 py-2">{row.average_magnitude.toFixed(4)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}

          <section className="space-y-2">
            <h2 className="text-sm font-medium text-muted-foreground">
              Decision quality — how well it decided, not just what it earned
              {decisionQuality ? ` (${decisionQuality.horizon})` : ""}
            </h2>
            {!decisionQuality || decisionQuality.decisions_total === 0 ? (
              <div className="rounded-xl border border-dashed border-border/60 bg-muted/10 p-4 text-center text-[11px] text-muted-foreground">
                No decisions have been graded yet. Decisions become gradeable once their
                horizon passes and market data for it lands.
              </div>
            ) : (
              <>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <StatCard
                    label="Regret vs. candidates"
                    value={fmtInr(decisionQuality.mean_regret_vs_candidates)}
                    tone={
                      decisionQuality.mean_regret_vs_candidates == null
                        ? "neutral"
                        : decisionQuality.mean_regret_vs_candidates > 0
                          ? "down"
                          : "up"
                    }
                  />
                  <StatCard
                    label="Action value vs. doing nothing"
                    value={fmtInr(decisionQuality.mean_action_value)}
                    tone={
                      decisionQuality.mean_action_value == null
                        ? "neutral"
                        : decisionQuality.mean_action_value > 0
                          ? "up"
                          : "down"
                    }
                  />
                  <StatCard
                    label={`Regret-free rate${decisionQuality.regret_count != null ? ` (${decisionQuality.regret_count} priced)` : ""}`}
                    value={formatFractionPercent(decisionQuality.regret_free_rate)}
                  />
                  <StatCard
                    label={`Confidence Brier${decisionQuality.confidence_sample_count ? ` (${decisionQuality.confidence_sample_count} graded)` : ""}`}
                    value={
                      decisionQuality.confidence_brier == null
                        ? "—"
                        : decisionQuality.confidence_brier.toFixed(3)
                    }
                  />
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {decisionQuality.confidence_brier_constant != null
                    ? `Lower Brier is better; always saying how often these were good scores ${decisionQuality.confidence_brier_constant.toFixed(3)}. `
                    : ""}
                  {decisionQuality.independent_calls != null
                    ? `${decisionQuality.decisions_scored} scored decisions cover ${evidenceText(decisionQuality.independent_calls)}: the rest saw the same move.`
                    : ""}
                </p>
                {decisionQuality.market_decisions ? (
                  <>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <StatCard
                        label="Market hit rate (all horizons)"
                        value={formatFractionPercent(decisionQuality.market_hit_rate)}
                      />
                      <StatCard
                        label="Market alpha vs. drift"
                        value={formatFractionPercent(decisionQuality.market_alpha)}
                        tone={decisionQuality.market_readable ? toneFor(decisionQuality.market_alpha) : "neutral"}
                      />
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      {decisionQuality.market_decisions} decisions scored against the market
                      {decisionQuality.market_track?.independent_calls != null
                        ? `; hit rate on ${evidenceText(
                            decisionQuality.market_track.independent_calls,
                            decisionQuality.market_track.direction_ci_low,
                            decisionQuality.market_track.direction_ci_high,
                            decisionQuality.market_track.baseline_hit_rate ?? null,
                          )}`
                        : ""}
                      .
                      {decisionQuality.market_readable
                        ? ""
                        : " Too few separate decision windows, or a one-way market so far: do not read this as skill yet."}
                    </p>
                  </>
                ) : null}
                {decisionQuality.unscored_coverage != null &&
                decisionQuality.unscored_coverage > 0 ? (
                  <p className="text-[11px] text-muted-foreground">
                    {formatFractionPercent(decisionQuality.unscored_coverage)} of decisions could not be
                    graded ({decisionQuality.decisions_scored} of{" "}
                    {decisionQuality.decisions_total} scored) — the numbers above cover only
                    the graded ones.
                  </p>
                ) : null}
              </>
            )}
          </section>

          {gradedDecisions.length > 0 ? (
            <section className="space-y-2">
              <h2 className="text-sm font-medium text-muted-foreground">
                Per-decision detail
              </h2>
              <div className="overflow-x-auto rounded-xl border bg-card">
                <table className="w-full text-left text-sm">
                  <thead className="border-b bg-muted/40 text-[11px] uppercase text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2">When</th>
                      <th className="px-3 py-2">Decision</th>
                      <th className="px-3 py-2">Conf.</th>
                      <th className="px-3 py-2">Move</th>
                      <th className="px-3 py-2">Actual</th>
                      <th className="px-3 py-2">Best candidate</th>
                      <th className="px-3 py-2">Ledger rec</th>
                      <th className="px-3 py-2">Oracle</th>
                      <th className="px-3 py-2">Verdict</th>
                    </tr>
                  </thead>
                  <tbody>
                    {gradedDecisions.map((row) => (
                      <tr key={`${row.decision_id}-${row.horizon}`} className="border-b last:border-0">
                        <td className="px-3 py-2 whitespace-nowrap text-[11px] text-muted-foreground">
                          {row.decision_at ? formatIst(row.decision_at) : "—"}
                        </td>
                        <td className="px-3 py-2 font-medium">{row.decision ?? "—"}</td>
                        <td className="px-3 py-2">
                          {row.confidence == null ? "—" : `${row.confidence}%`}
                        </td>
                        <td className="px-3 py-2">
                          {row.realized_move_pct == null
                            ? "—"
                            : `${row.realized_move_pct.toFixed(2)}%`}
                        </td>
                        <td className="px-3 py-2">{fmtInr(row.actual_pnl_inr)}</td>
                        <td className="px-3 py-2">
                          {fmtInr(row.best_candidate_pnl_inr)}
                          {row.best_candidate_strategy ? (
                            <span className="ml-1 text-[11px] text-muted-foreground">
                              {row.best_candidate_strategy}
                            </span>
                          ) : null}
                        </td>
                        <td className="px-3 py-2">{fmtInr(row.ledger_rec_pnl_inr)}</td>
                        <td className="px-3 py-2">{fmtInr(row.oracle_pnl_inr)}</td>
                        <td
                          className={cn(
                            "px-3 py-2 text-[11px]",
                            row.verdict === "good" && "text-emerald-600 dark:text-emerald-400",
                            row.verdict === "bad" && "text-red-600 dark:text-red-400",
                            row.verdict?.startsWith("unscored") && "text-muted-foreground",
                          )}
                        >
                          {row.verdict ?? "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}

          <section className="space-y-2">
            <h2 className="text-sm font-medium text-muted-foreground">Model-version timeline</h2>
            {timeline.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border/60 bg-muted/10 p-4 text-center text-[11px] text-muted-foreground">
                No weight changes have been applied yet.
              </div>
            ) : (
              <div className="overflow-x-auto rounded-xl border bg-card">
                <table className="w-full text-left text-sm">
                  <thead className="border-b bg-muted/40 text-[11px] uppercase text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2">Applied</th>
                      <th className="px-3 py-2">Weight</th>
                      <th className="px-3 py-2">Change</th>
                      <th className="px-3 py-2">Win rate before → after</th>
                      <th className="px-3 py-2">Net P&L before → after</th>
                    </tr>
                  </thead>
                  <tbody>
                    {timeline.map((entry) => (
                      <tr key={entry.proposal_id} className="border-b last:border-0 align-top">
                        <td className="px-3 py-2 text-xs text-muted-foreground">
                          {formatIst(entry.applied_at)}
                        </td>
                        <td className="px-3 py-2 font-medium">{entry.weight_id}</td>
                        <td className="px-3 py-2">
                          {/* a guidance or promotion proposal changes no number */}
                          {entry.value_before != null && entry.value_after != null
                            ? `${entry.value_before.toFixed(3)} → ${entry.value_after.toFixed(3)}`
                            : "—"}
                        </td>
                        <td className="px-3 py-2">
                          {formatFractionPercent(entry.performance_before.win_rate)} ({entry.performance_before.trade_count} trades) → {formatFractionPercent(entry.performance_after.win_rate)} ({entry.performance_after.trade_count} trades)
                          <div className="min-w-[14rem] text-[11px] text-muted-foreground">
                            Before: {winRateEvidence(entry.performance_before) || "no sample"}
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            After: {winRateEvidence(entry.performance_after) || "no sample"}
                          </div>
                        </td>
                        <td className="px-3 py-2">
                          {fmtInr(entry.performance_before.trade_count ? entry.performance_before.net_pnl : null)} →{" "}
                          {fmtInr(entry.performance_after.trade_count ? entry.performance_after.net_pnl : null)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <LedgerMissesSummary />
        </>
      )}
    </div>
  );
}
