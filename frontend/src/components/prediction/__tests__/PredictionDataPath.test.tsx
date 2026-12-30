import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { computeStreetSummary } from "@/lib/externalPredictionsUtils";
import { ConstituentHistoryPanel } from "@/components/prediction/ConstituentHistoryPanel";
import { ExecutionBacktestPanel } from "@/components/prediction/ExecutionBacktestPanel";
import { DerivativesFactorsPanel } from "@/components/prediction/DerivativesFactorsPanel";
import { EquationCard } from "@/components/prediction/EquationCard";
import { NewsImpactPanel } from "@/components/prediction/NewsImpactPanel";
import { NewsScenarioCanvas } from "@/components/prediction/NewsScenarioCanvas";
import { scenarioDocToWidget } from "@/lib/newsScenarioUtils";
import { ForecastEngineChart } from "@/components/prediction/ForecastEngineChart";
import { ForecastEnginePredictedVsActualChart } from "@/components/prediction/ForecastEnginePredictedVsActualChart";
import { ForecastEngineRunPanel } from "@/components/prediction/ForecastEngineRunPanel";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const chartOptions = vi.hoisted(() => [] as any[]);
vi.mock("@/lib/echarts", () => ({
  initEChart: () => ({ setOption: (o: unknown) => chartOptions.push(o), resize() {}, dispose() {} }),
}));
afterEach(() => vi.restoreAllMocks());

describe("Prediction tab data path", () => {
  it("takes the median of an even number of street targets, not the upper one", () => {
    const predictions = [27000, 28000].map((mid, i) => ({ source_id: `s${i}`, fetch_status: "ok", horizon_fit: true, target: { mid } }));
    expect(computeStreetSummary({ predictions } as never, 14).targetMedian).toBe(27500);
  });

  it("says there is no archived sentiment, never that a price proxy is shown", async () => {
    vi.spyOn(api, "getConstituentHistory").mockResolvedValue({
      status: "ok", snapshot_count: 0, has_research_archive: false, points: [{ date: "2026-12-29", sentiment_score: null }],
    } as never);
    const { container } = render(<ConstituentHistoryPanel symbol="TCS" />);
    expect(await screen.findByText(/No archived research sentiment for TCS/)).toBeTruthy();
    expect(container.textContent).not.toMatch(/proxy/i);
  });

  it("dates the execution backtest by the IST day it was computed", async () => {
    vi.spyOn(api, "getIndexExecutionBacktest").mockResolvedValue({
      status: "ok", report: { threshold_sweep: [{}], best_threshold: 0.25, as_of: "2026-12-29T20:30:00+00:00" },
    } as never);
    render(<ExecutionBacktestPanel />);
    expect(await screen.findByText(/Computed 30 Dec 2026, 02:00 IST/)).toBeTruthy();
  });

  it("marks an old engine forecast as old", async () => {
    vi.spyOn(api, "getForecastEngineLatest").mockResolvedValue({
      status: "ok", available: true, as_of: "2026-10-05", horizon_days: 5, stale: true, stale_sessions: 57,
      dataset: [], covariate_keys: [],
    } as never);
    render(<ForecastEngineChart recipe="r" />);
    expect(await screen.findByText(/57 NSE sessions ago/)).toBeTruthy();
    expect(screen.getByText(/window it forecast has already passed/)).toBeTruthy();
  });

  it("shows an unreadable past run as unreadable, not as a run with no edge", async () => {
    vi.spyOn(api, "getForecastEngineRuns").mockResolvedValue({
      status: "ok", runs: [{ run_id: "bad", error: "unreadable run file: JSONDecodeError" }],
    } as never);
    const { container } = render(<ForecastEngineRunPanel recipe="r" />);
    expect(await screen.findByText(/unreadable run file/)).toBeTruthy();
    expect(container.textContent).not.toMatch(/no edge/);
  });
});

describe("Prediction tab data path: missing and old", () => {
  it("shows a model with no terms as no reading, not 0.0000", () => {
    const { container } = render(<EquationCard prediction={{ equation: { form: "f", coefficients: {}, intercept: 0 }, raw_macro_delta_pct: 0 } as never} />);
    expect(container.textContent).toContain("the macro model has no terms");
    expect(container.textContent).toContain("— (no terms)");
    expect(container.textContent).not.toContain("0.0000");
  });

  it("warns on an old execution backtest", async () => {
    vi.spyOn(api, "getIndexExecutionBacktest").mockResolvedValue({
      status: "ok", report: { threshold_sweep: [{}], stale_reason: "it was computed more than a trading session ago" },
    } as never);
    render(<ExecutionBacktestPanel />);
    expect((await screen.findByTestId("execution-backtest-stale")).textContent).toContain("trading session ago");
  });

  it("warns on an old engine backtest", async () => {
    vi.spyOn(api, "getForecastEngineEvaluation").mockResolvedValue({
      status: "ok", available: true, stale: true, generated_at: "2026-10-05T12:00:00+00:00", observations: [],
    } as never);
    render(<ForecastEnginePredictedVsActualChart recipe="r" />);
    expect(await screen.findByText(/Old backtest: computed 05 Oct 2026/)).toBeTruthy();
  });
});

describe("Prediction tab data path: news and street views", () => {
  it("says the factor ranking failed instead of showing none", async () => {
    vi.spyOn(api, "getIndexPredictionNewsImpact").mockResolvedValue({
      report: { status: "ok", items: [], top_factors: [], top_factors_error: "OperationalError: x" },
    } as never);
    vi.spyOn(api, "getIndexPredictionJobs").mockResolvedValue({} as never);
    render(<NewsImpactPanel horizonDays={14} />);
    expect(await screen.findByText(/Factor ranking could not be computed/)).toBeTruthy();
  });

  it("offers past scenarios before any chart, and a reloaded partial run says what failed", () => {
    const onLoad = vi.fn();
    const recent = [{ scenario_id: "a", created_at: "2026-11-02T06:00:00+00:00", event: { title: "Oil shock" } }];
    const view = render(<NewsScenarioCanvas widget={null} recentScenarios={recent} onLoadScenario={onLoad} />);
    fireEvent.click(screen.getByRole("button", { name: /Oil shock · 2 Nov 2026/ }));
    expect(onLoad).toHaveBeenCalledWith("a");
    const widget = scenarioDocToWidget({ scenario_id: "a", status: "error", errors: ["outcome dn failed"], warnings: ["Brent is stale"] });
    expect(widget.plan_status).toBe("partial");
    view.rerender(<NewsScenarioCanvas widget={widget} />);
    expect(screen.getByText("outcome dn failed")).toBeTruthy();
    expect(screen.getByText("Brent is stale")).toBeTruthy();
  });
});

describe("Prediction tab data path: chart axes", () => {
  it("draws put/call ratios on their own axis, not on the rupee-crore one", async () => {
    chartOptions.length = 0;
    vi.spyOn(api, "getIndexDerivativesHistory").mockResolvedValue({
      series: [{ date: "2026-12-28", nifty_pcr: 1.1, fii_net_5d: -5000, nifty_close: 28000 }],
    } as never);
    render(<DerivativesFactorsPanel />);
    await waitFor(() => expect(chartOptions.length).toBeGreaterThan(0));
    const option = chartOptions.at(-1)!;
    const axisOf = (name: string) => option.yAxis[option.series.find((s: { name: string }) => s.name === name)!.yAxisIndex].name;
    expect([axisOf("Nifty PCR"), axisOf("FII net (5d, ₹ Cr)"), axisOf("Nifty 50")]).toEqual(["Ratio", "Flows ₹ Cr", "Nifty 50"]);
  });
});
