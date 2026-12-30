import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { computeStreetSummary } from "@/lib/externalPredictionsUtils";
import { ConstituentHistoryPanel } from "@/components/prediction/ConstituentHistoryPanel";
import { ExecutionBacktestPanel } from "@/components/prediction/ExecutionBacktestPanel";
import { ForecastEngineChart } from "@/components/prediction/ForecastEngineChart";
import { ForecastEngineRunPanel } from "@/components/prediction/ForecastEngineRunPanel";

vi.mock("@/lib/echarts", () => ({ initEChart: () => ({ setOption() {}, resize() {}, dispose() {} }) }));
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
