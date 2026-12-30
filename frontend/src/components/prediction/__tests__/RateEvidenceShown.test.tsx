import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BacktestEvaluationPanel } from "../BacktestEvaluationPanel";
import { PredictionLearningPanel } from "../PredictionLearningPanel";
import { SourceComparisonTable } from "../forecast-replay/SourceComparisonTable";

vi.mock("../NiftyHistoricalChart", () => ({ NiftyHistoricalChart: () => null }));

describe("every direction rate has its baseline and separate-window count beside it", () => {
  it("replay comparison table", () => {
    const stats = { a: { eval_count: 12, mae_pct: 1, bias_pct: 0, direction_hit_rate: 0.75, direction_up_rate: 0.25,
      independent_calls: 4, direction_ci_low: 0.3, direction_ci_high: 0.95 } };
    const records = [{ source_id: "a", points: [{ horizon_days: 14, matured: true }] }] as never;
    render(<SourceComparisonTable ids={["a"]} stats={stats} styles={{}} records={records} horizon={14} />);
    expect(screen.getByText("One side")).toBeTruthy();
    expect(screen.getByText("4 (30–95%)")).toBeTruthy();
  });

  it("backtest panel compares hybrid with macro on the same days only", () => {
    const report = { status: "ok", scope: "hybrid", horizon_days: 14, eval_count: 40, limitations: [],
      metrics: { direction_hit_rate: 0.6, macro_only_direction_hit_rate: 0.6, hybrid_direction_hit_rate: 0.8,
        hybrid_eval_count: 5, paired_eval_count: 5, paired_macro_hit_rate: 0.8, paired_hybrid_hit_rate: 0.8,
        outcome_up_rate: 0.6 } } as never;
    render(<BacktestEvaluationPanel report={report} />);
    expect(screen.getAllByText(/Same 5 days: macro 80% · hybrid 80%/).length).toBeGreaterThan(0);
    expect(screen.getByText("always one side on the same calls: 60%")).toBeTruthy();
  });

  it("learning panel names the separate windows and what is not graded", () => {
    const artifact = { accuracy: { sample_count: 20, direction_hit_rate_14d: 1, direction_sample_count_14d: 10,
      direction_independent_count_14d: 1, direction_ci_low_14d: 0.21, direction_ci_high_14d: 1,
      overdue_ungraded_count: 3 } } as never;
    render(<PredictionLearningPanel artifact={artifact} history={[]} />);
    expect(screen.getByText(/1 separate window, 95% range 21%–100%, could be chance/)).toBeTruthy();
    expect(screen.getByText(/3 past their date and not yet graded/)).toBeTruthy();
  });
});
