// Every success rate on the Agent Board shows what stands behind it (D846/D855).
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { AgentBoard } from "../AgentBoard";

const perf = {
  trade_count: 3, win_rate: 0.6667, expectancy: -33, net_pnl: -100, breakeven_win_rate: 0.75,
  independent_calls: 1, win_rate_ci_low: 0.12, win_rate_ci_high: 0.94,
};

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(api, "listAutonomousAgents").mockResolvedValue({ agents: [{ id: "a1", name: "A1" }] } as never);
  vi.spyOn(api, "getAgentBoardSummary").mockResolvedValue({
    agent_id: "a1",
    pnl_summary: { trade_count: 3 },
    alignment: { total: 0, alignment_rate: null },
    performance: { shadow: perf, agent_actual: perf },
  } as never);
  vi.spyOn(api, "getAgentBoardWealthCurve").mockResolvedValue({ agent_id: "a1", points: [] } as never);
  vi.spyOn(api, "getAgentBoardHindsight").mockResolvedValue({ candidates: [], attribution_factor_rollup: [] } as never);
  vi.spyOn(api, "getAgentBoardHindsightCurves").mockResolvedValue({ curves: [] } as never);
  vi.spyOn(api, "getModelVersionTimeline").mockResolvedValue({ timeline: [] } as never);
  vi.spyOn(api, "getAgentDecisionQuality").mockResolvedValue({
    metrics: {
      horizon: "T+1d", decisions_total: 40, decisions_scored: 40, confidence_brier: 0.21, confidence_brier_constant: 0.16,
      regret_free_rate: 0.5, regret_count: 40, independent_calls: 1, market_decisions: 40, market_hit_rate: 1,
      market_readable: false,
      market_track: { independent_calls: 1, direction_ci_low: 0.21, direction_ci_high: 1, baseline_hit_rate: 0.6 },
    },
  } as never);
  vi.spyOn(api, "getAgentGradedDecisions").mockResolvedValue({ decisions: [] } as never);
  vi.spyOn(api, "getPendingWeightProposals").mockResolvedValue({ proposals: [] });
  vi.spyOn(api, "getAppliedWeightProposals").mockResolvedValue({ proposals: [] });
  vi.spyOn(api, "getLearningActivity").mockResolvedValue({ entries: [] });
  vi.spyOn(api, "getIndexLedgerMisses").mockResolvedValue({ status: "empty", report: null } as never);
  vi.spyOn(api, "getPendingRetrainProposals").mockResolvedValue({
    proposals: [{
      id: "r1", created_at: "2026-12-30T10:00:00+00:00", status: "pending", reason: "drift",
      diff: {
        previous_mae: 1.2, candidate_mae: 1.1, features_added: [], features_removed: [], horizon_name: "B",
        previous_direction: null,
        candidate_direction: { rate: 0.7, up_rate: 0.6, rows: 140, independent_calls: 10, ci_low: 0.4, ci_high: 0.89 },
      },
    }],
  } as never);
});

describe("AgentBoard rate evidence", () => {
  it("states sample, range and baseline beside each rate", async () => {
    render(<AgentBoard />);
    expect((await screen.findAllByText(/1 separate window, 95% range 12%–94%, could be chance; breaks even at 75/)).length).toBe(2);
    expect(screen.getByText(/always saying how often these were good scores 0\.160/)).toBeInTheDocument();
    expect(screen.getByText(/40 scored decisions cover 1 separate window/)).toBeInTheDocument();
    expect(screen.getByText(/hit rate on 1 separate window, 95% range 21%–100%/)).toBeInTheDocument();
    expect(screen.getByText("Regret-free rate (40 priced)")).toBeInTheDocument();
    expect(screen.getByText(/Candidate: 70% \(10 separate windows, 95% range 40%–89%, could be chance; one side 60%\)/)).toBeInTheDocument();
    expect(screen.getByText(/Live: —/)).toBeInTheDocument();
  });
});
