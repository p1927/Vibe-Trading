import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import "@/i18n";
import { api, type IndexBacktestReport, type IndexPredictionArtifact } from "@/lib/api";
import { runPredictionUiAudit } from "@/lib/predictionVerification";
import { BacktestEvaluationPanel } from "../BacktestEvaluationPanel";
import { EquationCard } from "../EquationCard";
import { FactorImpactWorkbench } from "../FactorImpactWorkbench";
import { IndexFactorLedgerPanel } from "../IndexFactorLedgerPanel";
import { PredictionLearningPanel } from "../PredictionLearningPanel";
import { PredictionMissAnalysisPanel } from "../PredictionMissAnalysisPanel";
import { PredictionScheduledJobsPanel } from "../PredictionScheduledJobsPanel";
import { PredictionSummary } from "../PredictionSummary";
import { IndexForecastLevelChart } from "@/components/charts/IndexForecastLevelChart";
import { IndexFactorTimelineChart } from "@/components/charts/IndexFactorTimelineChart";
import { NiftyMarketContextChart } from "@/components/charts/NiftyMarketContextChart";

vi.mock("@/lib/echarts", () => ({ initEChart: vi.fn(), echarts: { init: vi.fn() }, CHART_GROUP: "g", connectCharts: vi.fn() }));
vi.mock("@/components/charts/NiftyHistoricalChart", () => ({ NiftyHistoricalChart: () => null }));
vi.mock("@/components/prediction/FactorImpactInteractiveChart", () => ({ FactorImpactInteractiveChart: () => null }));

const artifact = (over: Record<string, unknown>) =>
  ({ ticker: "NIFTY", spot: 25000, prediction: { expected_return_pct: -0.7 }, ...over }) as unknown as IndexPredictionArtifact;
const noInputs = [{ symbol: "A", sentiment_score: null, momentum_7d_pct: null, contribution_to_index_pct: 0 }];

describe("prediction tab walk defects", () => {
  it("equation card: the model term is the ridge figure, not the one carrying the news overlay", () => {
    const { container } = render(
      <EquationCard prediction={{ equation: { form: "f" }, macro_delta_pct: -0.735, raw_macro_delta_pct: 0.12, bottom_up_return_pct: 0 } as never} signals={noInputs} />,
    );
    expect(container.textContent).toContain("Macro polynomial (before caps and overlays)+0.12%");
    expect(container.textContent).toContain("Bottom-up block— (no inputs)");
  });

  it("summary: no sentiment anywhere is not 'leans on sentiment', and 0.00% with no inputs is not a reading", () => {
    const { container } = render(
      <PredictionSummary
        artifact={artifact({
          constituent_signals: noInputs,
          prediction: { bottom_up_return_pct: 0, macro_delta_pct: -0.7, momentum_coverage: { with_momentum: 0, total: 1, coverage_pct: 0 } },
          accuracy: { sample_count: 9, direction_hit_rate_14d: 0.5, direction_sample_count_14d: 4 },
        })}
      />,
    );
    expect(container.textContent).not.toContain("leans on sentiment");
    expect(container.textContent).toContain("none has sentiment");
    expect(container.textContent).toContain("Bottom-up no inputs");
    expect(container.textContent).toContain("on 4 directional calls");
  });

  it("learning panel: the hit rate says its call count; a failed history load is not '0 of 0'", () => {
    const { container } = render(
      <PredictionLearningPanel artifact={artifact({ accuracy: { direction_hit_rate_14d: 0.5, direction_sample_count_14d: 4 } })} history={[]} historyError="500" />,
    );
    expect(container.textContent).toContain("on 4 directional calls");
    expect(container.textContent).toContain("Ledger history failed to load: 500");
    expect(container.textContent).not.toContain("0 of 0");
  });

  it("a failed request is not an empty ledger or chart", () => {
    const { container } = render(
      <>
        <IndexFactorLedgerPanel daily={[]} error="500" />
        <IndexForecastLevelChart rows={[]} error="500" />
        <IndexFactorTimelineChart series={[]} error="500" />
        <NiftyMarketContextChart series={[]} error="500" />
      </>,
    );
    expect(screen.getAllByRole("alert")).toHaveLength(4);
    expect(container.textContent).not.toMatch(/ledger empty|Run analysis|No macro factor history|loading/i);
  });

  it("jobs: paused jobs are registered, and a paused failed job names the button it has", async () => {
    vi.spyOn(api, "getIndexPredictionJobs").mockResolvedValue({
      jobs: [{ id: "a", label: "A", status: "failed", paused: true }],
      env: { index_research_enable_scheduler: false },
      master_scheduler_env_enabled: true,
      executor_is_running: true,
    } as never);
    const { container } = render(<MemoryRouter><PredictionScheduledJobsPanel /></MemoryRouter>);
    expect((await screen.findByText(/Index jobs:/)).textContent).toBe("Index jobs: registered, paused");
    expect(container.textContent).toContain("resume it in the Scheduler to retry");
    expect(container.textContent).not.toContain("click Run now");
  });

  it("verification labels a figure with the stored run's horizon, not the selected one", () => {
    const audit = runPredictionUiAudit(artifact({ horizon: { days: 14 } }), { horizonDays: 7 });
    expect(audit.rows.find((r) => r.id === "summary")?.userValue).toContain("14d target");
  });

  it("backtest: error is actual minus predicted, and MAE carries no gain sign", () => {
    const report = {
      metrics: { mae_pct: 1.5 },
      daily_evaluations: [{ date: "2026-12-01", predicted_return_pct: 2, actual_forward_return_pct: -1, error_pct: 3 }],
    } as unknown as IndexBacktestReport;
    const { container } = render(<BacktestEvaluationPanel report={report} />);
    expect(container.textContent).toContain("Out-of-sample MAE1.50%");
    expect(container.textContent).toContain("-3.00%");
    expect(container.textContent).not.toContain("+3.00%");
  });

  it("miss analysis: no directional call is not '0 / 59 misses'", () => {
    const { container } = render(
      <PredictionMissAnalysisPanel report={{ eval_count: 59, summary: { hit_count: 0, miss_count: 0 } } as never} />,
    );
    expect(container.textContent).not.toContain("/ 59");
    expect(container.textContent).toContain("no directional calls");
  });

  it("workbench: a factor with no current value offers no shock", () => {
    vi.spyOn(api, "getIndexPlaygroundContext").mockReturnValue(new Promise(() => {}));
    const { container } = render(
      <MemoryRouter>
        <FactorImpactWorkbench artifact={artifact({ global_factors: [{ factor: "india_vix" }] })} horizonDays={14} />
      </MemoryRouter>,
    );
    const slider = screen.getByRole("slider") as HTMLInputElement;
    expect(slider.disabled).toBe(true);
    fireEvent.change(slider, { target: { value: "10" } });
    expect(container.textContent).toContain("No current value for");
  });
});

describe("bottom-up row names only what the figure was made from", () => {
  const detail = (signals: object[]) =>
    runPredictionUiAudit({
      prediction: { bottom_up_return_pct: 0.4 },
      constituent_signals: signals,
    } as unknown as IndexPredictionArtifact).rows.find((r) => r.id === "constituents")?.detail;

  it("says momentum only when no stock has sentiment", () => {
    expect(detail([{ momentum_7d_pct: 1 }, { momentum_7d_pct: 2 }])).toBe(
      "Bottom-up block 0.40% (momentum only: 0 of 2 stocks have sentiment)",
    );
  });
  it("says sentiment only when no stock has momentum", () => {
    expect(detail([{ sentiment_score: 0.2 }])).toBe("Bottom-up block 0.40% (sentiment only: 0 of 1 stocks have momentum)");
  });
  it("counts the stocks behind each input when both are present", () => {
    expect(detail([{ sentiment_score: 0.2, momentum_7d_pct: 1 }, { momentum_7d_pct: 2 }])).toBe(
      "Bottom-up block 0.40% (sentiment for 1 of 2 stocks, momentum for 2; a missing one counts as 0)",
    );
  });
});
