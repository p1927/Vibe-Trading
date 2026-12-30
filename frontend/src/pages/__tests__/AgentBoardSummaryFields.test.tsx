import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentBoard } from "../AgentBoard";
import { api } from "@/lib/api";

describe("AgentBoard draws the board routes' summary and market-track fields", () => {
  afterEach(() => vi.restoreAllMocks());

  it("shows performance twins, strategy review, evolution and market track", async () => {
    const perf = { trade_count: 4, win_rate: 0.75, expectancy: 12, net_pnl: 48 };
    const stub = (name: keyof typeof api, value: unknown) => vi.spyOn(api, name as never).mockResolvedValue(value as never);
    stub("listAutonomousAgents", { agents: [{ id: "a", name: "Agent a" }] });
    stub("getAgentBoardSummary", {
      pnl_summary: {},
      alignment: {},
      performance: { shadow: perf, agent_actual: { ...perf, win_rate: 0.25 } },
      strategy_review_state: { last_decision: "hold_thesis", auto_tuned: true },
      strategy_evolution: [
        { snapshot_at: "2026-10-15T04:00:00Z", decision: "enter", rationale: "older thesis", confidence: 60 },
        { snapshot_at: "2026-10-16T04:00:00Z", decision: "hold", rationale: "newer thesis", confidence: 70 },
      ],
    });
    stub("getAgentBoardWealthCurve", { points: [] });
    stub("getAgentBoardHindsight", { attribution_factor_rollup: [], best_candidate_rank: null });
    stub("getAgentBoardHindsightCurves", { curves: [] });
    stub("getModelVersionTimeline", { timeline: [] });
    stub("getAgentDecisionQuality", {
      metrics: { decisions_total: 3, decisions_scored: 3, market_decisions: 3, market_hit_rate: 0.6667, market_alpha: 0.1, market_readable: false },
    });
    stub("getAgentGradedDecisions", { decisions: [] });
    stub("getPendingWeightProposals", { proposals: [] });
    stub("getAppliedWeightProposals", { proposals: [] });
    stub("getPendingRetrainProposals", { proposals: [] });
    stub("getLearningActivity", { entries: [] });

    render(<AgentBoard />);

    expect(await screen.findByText("Track performance — actual vs. shadow")).toBeTruthy();
    expect(screen.getByText(/Last review: hold_thesis.*auto-tuned/)).toBeTruthy();
    const theses = screen.getAllByText(/thesis$/).map((el) => el.textContent);
    expect(theses).toEqual(["newer thesis", "older thesis"]);
    expect(screen.getByText("Market hit rate (all horizons)")).toBeTruthy();
    expect(screen.getByText("Market alpha vs. drift")).toBeTruthy();
    expect(screen.getByText(/do not read this as skill yet/)).toBeTruthy();
  });

  it("draws a proposal with no number, an empty window as unknown and each track on its own charges basis", async () => {
    const perf = { trade_count: 4, win_rate: 0.75, expectancy: 12, net_pnl: 48 };
    const stub = (name: keyof typeof api, value: unknown) => vi.spyOn(api, name as never).mockResolvedValue(value as never);
    stub("listAutonomousAgents", { agents: [{ id: "a", name: "Agent a" }] });
    stub("getAgentBoardSummary", {
      pnl_summary: {},
      alignment: {},
      performance: { shadow: perf, agent_actual: { ...perf, win_rate: 0.25, net_pnl: 31, gross_pnl: 48, max_drawdown: 17 } },
      strategy_review_state: { last_decision: "hold_thesis", auto_tuned: true },
      strategy_evolution: [
        { snapshot_at: "2026-10-15T04:00:00Z", decision: "enter", rationale: "older thesis", confidence: 60 },
        { snapshot_at: "2026-10-16T04:00:00Z", decision: "hold", rationale: "newer thesis", confidence: 70 },
      ],
    });
    stub("getAgentBoardWealthCurve", { points: [] });
    stub("getAgentBoardHindsight", { attribution_factor_rollup: [], best_candidate_rank: null });
    stub("getAgentBoardHindsightCurves", { curves: [] });
    const empty = { trade_count: 0, win_rate: null, expectancy: null, net_pnl: 0 };
    stub("getModelVersionTimeline", {
      timeline: [{ proposal_id: "p1", weight_id: "guidance", applied_at: "2026-10-16T04:00:00Z", value_before: null,
        value_after: null, rationale: "r", window_days: 7, performance_before: empty, performance_after: empty }],
    });
    stub("getAgentDecisionQuality", {
      metrics: { decisions_total: 3, decisions_scored: 3, market_decisions: 3, market_hit_rate: 0.6667, market_alpha: 0.1, market_readable: false },
    });
    stub("getAgentGradedDecisions", { decisions: [] });
    stub("getPendingWeightProposals", { proposals: [] });
    stub("getAppliedWeightProposals", { proposals: [] });
    stub("getPendingRetrainProposals", { proposals: [] });
    stub("getLearningActivity", { entries: [] });

    render(<AgentBoard />);

    const row = (await screen.findByText("guidance")).closest("tr")!;
    expect(row.textContent).not.toContain("₹0");
    const actual = screen.getByText("Agent actual (after charges)").closest("tr")!;
    expect(actual.textContent).toContain("₹31");
    expect(actual.textContent).toContain("₹17");
    expect(screen.getByText("Shadow (before charges)")).toBeTruthy();
    expect(screen.getByText("Before charges").parentElement!.textContent).toContain("₹48");
  });
});
