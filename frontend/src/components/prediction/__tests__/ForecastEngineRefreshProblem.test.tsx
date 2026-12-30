import { render, screen } from "@testing-library/react";
import { ForecastEnginePredictedVsActualChart } from "../ForecastEnginePredictedVsActualChart";

vi.mock("@/lib/echarts", () => ({ initEChart: vi.fn(), echarts: { init: vi.fn() }, CHART_GROUP: "g", connectCharts: vi.fn() }));
vi.mock("@/lib/api", () => ({
  api: {
    getForecastEngineEvaluation: () =>
      Promise.resolve({ status: "ok", available: false, refresh_problem: "engine failed", refresh_at: "2026-12-29T15:00:00+00:00" }),
    getIndexFactorHistory: () => Promise.resolve({ status: "ok", series: [] }),
  },
}));

it("says the last backtest refresh failed, with its IST time", async () => {
  render(<ForecastEnginePredictedVsActualChart ticker="NIFTY" recipe="r" />);
  expect((await screen.findByRole("alert")).textContent).toContain("29 Dec 2026, 20:30 IST did not succeed: engine failed");
});
