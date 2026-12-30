import { render, screen } from "@testing-library/react";
import { BacktestEvaluationPanel } from "../BacktestEvaluationPanel";
import { PredictionMissAnalysisPanel } from "../PredictionMissAnalysisPanel";
import { PredictionSummary } from "../PredictionSummary";

vi.mock("@/components/charts/NiftyHistoricalChart", () => ({ NiftyHistoricalChart: () => null }));

it("says a newer run failed, in IST, even when the forecast is minutes old", () => {
  render(
    <PredictionSummary
      artifact={{
        ticker: "NIFTY",
        as_of: new Date().toISOString(),
        prediction: {},
        newer_run_failed: { at: "2026-12-30T07:00:00+00:00", error: "no_live_spot: token expired" },
      } as never}
    />,
  );
  const banner = screen.getByTestId("newer-run-failed").textContent;
  expect(banner).toContain("30 Dec 2026, 12:30 IST");
  expect(banner).toContain("no live price (the INDmoney token usually expired): token expired");
  expect(banner).toContain("Showing the forecast from");
});

it("shows a failed re-run over the report already on screen", () => {
  render(
    <>
      <BacktestEvaluationPanel report={{ status: "ok" } as never} error="backtest timed out" />
      <PredictionMissAnalysisPanel report={{ status: "ok" } as never} counterfactual={null} error="miss run failed" />
    </>,
  );
  expect(screen.getByText(/backtest timed out\. Showing the last successful backtest/)).toBeInTheDocument();
  expect(screen.getByText("miss run failed")).toBeInTheDocument();
});
