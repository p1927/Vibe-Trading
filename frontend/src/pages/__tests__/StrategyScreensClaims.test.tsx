/** Strategy screens state nothing no data supports (backlog 2026-12-29-strategy-screens-claims-without-data). */
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdvisoryBoard } from "../AdvisoryBoard";
import { ExecutionAdvisor } from "../ExecutionAdvisor";
import { Hub } from "../Hub";
import { KnowledgeEngine } from "../KnowledgeEngine";
import { Simulator } from "../Simulator";
import { IndiaStrategyPanel } from "@/components/options/IndiaStrategyPanel";
import { OptionsLedgerMissesPanel } from "@/components/options/OptionsLedgerMissesPanel";
import { api } from "@/lib/api";

afterEach(() => vi.restoreAllMocks());

describe("Advisory board", () => {
  it("dates the research behind the cards and says when there is no prediction", async () => {
    vi.spyOn(api, "getAdvisoryCandidates").mockResolvedValue({
      NIFTY: {
        confidence: { direction: null, confidence: null, is_stale: true, last_updated: null },
        candidates: [{ name: "Old Condor", as_of: "2026-10-01T04:00:00+00:00", stale: true, net_ev_inr: 100,
          max_loss_inr: -50, base_score: 1, risk_reward_ratio: 2, payoff_samples: [], trajectory_band: [] }],
      },
    } as never);
    render(<MemoryRouter><AdvisoryBoard /></MemoryRouter>);
    expect(await screen.findByText(/Strategies researched .*2026.*stale/)).toBeInTheDocument();
    expect(screen.getByText("no prediction yet")).toBeInTheDocument();
    expect(screen.queryByText("stale prediction")).not.toBeInTheDocument();
  });
});

describe("Execution advisor", () => {
  it("never says 'No open positions' while a held one is unreadable, and counts the hit rate's calls", async () => {
    vi.spyOn(api, "getExecutionAdvisorAdvisories").mockResolvedValue(
      { ok: true, count: 0, advisories: [], grouped: {}, unreadable: ["NIFTY24500CE"] });
    vi.spyOn(api, "getKnowledgeTrackRecord").mockResolvedValue({
      ok: true, ticker: "NIFTY", scope: "system-wide", sample_count: 40, eval_count: 200, window_days: 14,
      direction_hit_rate_14d: 1, direction_sample_count_14d: 2,
    } as never);
    render(<ExecutionAdvisor />);
    expect(await screen.findByText(/Held but not advised.*NIFTY24500CE/)).toBeInTheDocument();
    expect(screen.queryByText("No open positions.")).not.toBeInTheDocument();
    expect((await screen.findByText(/Direction, 14d/)).textContent).toContain("of 2 calls");
  });
});

describe("India ranked strategies", () => {
  it("does not print the chart window's edge as a max loss, and flags a guessed IV", async () => {
    vi.spyOn(api, "getIndiaOptionsResearch").mockResolvedValue({ ok: true, data: {
      underlying: "NIFTY", as_of: "2026-10-13T10:00:00Z", expiry: "2026-10-20", spot: 24000, atm_strike: 24000, pcr: 1,
      ranked_strategies: [{ name: "short_strangle", pop: 0.7, max_profit: 9000, max_loss: -123456, legs: [],
        payoff: { unlimited_loss: true }, iv_assumed: true }],
    } } as never);
    render(<IndiaStrategyPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(await screen.findByText("Unlimited")).toBeInTheDocument();
    expect(screen.queryByText(/1,23,456/)).not.toBeInTheDocument();
    expect(screen.getByText(/IV assumed/)).toBeInTheDocument();
  });
});

describe("Options ledger misses", () => {
  it("an absent expected move is a dash, not '—%'", async () => {
    vi.spyOn(api, "getOptionsLedgerMisses").mockResolvedValue({ status: "ok", report: {
      misses: [{ predicted_at: "2026-10-01", expiry_date: "2026-10-08", strategy_name: "s", prediction_view: "bullish",
        expected_move_pct: null, actual_return_pct: -1, miss_category: "wrong_direction", surprise_flag: false }],
      summary: { miss_count: 1, surprise_count: 0 },
    } } as never);
    render(<OptionsLedgerMissesPanel underlying="NIFTY" />);
    expect(await screen.findByText("—")).toBeInTheDocument();
    expect(screen.queryByText("—%")).not.toBeInTheDocument();
  });
});

describe("Knowledge engine", () => {
  it("a failed search drops the previous query's results", async () => {
    vi.spyOn(api, "queryKnowledgeWiki")
      .mockResolvedValueOnce({ ok: true, count: 1, results: [{ slug: "a", title: "Kelly", summary: "s", score: 1 }] } as never)
      .mockRejectedValue(new Error("down"));
    render(<KnowledgeEngine />);
    await screen.findByText("Kelly");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "iron condor" } });
    expect(await screen.findByText(/request failed/i)).toBeInTheDocument();
    expect(screen.queryByText("Kelly")).not.toBeInTheDocument();
  });
});

describe("Simulator replay calendar", () => {
  const pendingAll = () => {
    for (const key of Object.keys(api) as (keyof typeof api)[]) {
      if (typeof api[key] === "function") vi.spyOn(api, key as never).mockImplementation((() => new Promise(() => {})) as never);
    }
  };

  it("a failed calendar read is not 'No replay data on disk'", async () => {
    pendingAll();
    vi.spyOn(api, "getReplayCalendar").mockRejectedValue(new Error("boom"));
    render(<MemoryRouter><Simulator /></MemoryRouter>);
    expect(await screen.findByText("boom")).toBeInTheDocument();
    expect(screen.queryByText(/No replay data on disk/)).not.toBeInTheDocument();
  });

  it("an unanswered calendar read says it is loading", async () => {
    pendingAll();
    render(<MemoryRouter><Simulator /></MemoryRouter>);
    expect(await screen.findByText(/Loading the recording calendar/)).toBeInTheDocument();
    expect(screen.queryByText(/No replay data on disk/)).not.toBeInTheDocument();
  });
});

describe("Hub factor coverage", () => {
  it("no NIFTY history read is 'not reported', not 0% coverage", async () => {
    vi.spyOn(api, "getHubStatus").mockResolvedValue(
      { hub: { factor_coverage: { trading_days: 0, factors: {}, min_pct: 0, passes_gate: false } } } as never);
    vi.spyOn(api, "getHubNewsPipelineConfig").mockRejectedValue(new Error("x"));
    vi.spyOn(api, "getObservabilitySummary").mockRejectedValue(new Error("x"));
    render(<MemoryRouter><Hub /></MemoryRouter>);
    expect((await screen.findAllByText(/Not reported/i)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Gate min/)).not.toBeInTheDocument();
  });
});
