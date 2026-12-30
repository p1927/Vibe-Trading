import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { ForecastEnginePredictedVsActualChart } from "../ForecastEnginePredictedVsActualChart";
import { ForecastEngineRunPanel } from "../ForecastEngineRunPanel";

const hidden = "The forecast-engine backtest is hidden while the simulator replays 4 Nov 2026";

describe("forecast engine backtests withheld in an armed replay", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("says why, instead of 'none yet'", async () => {
    vi.spyOn(api, "getForecastEngineEvaluation").mockResolvedValue({ status: "ok", available: false, message: hidden } as never);
    vi.spyOn(api, "getForecastEngineRuns").mockResolvedValue({ status: "ok", runs: [], message: hidden });
    render(
      <>
        <ForecastEnginePredictedVsActualChart ticker="NIFTY" recipe="r" runId={null} />
        <ForecastEngineRunPanel ticker="NIFTY" recipe="r" onSelectRun={() => {}} selectedRunId={null} />
      </>,
    );
    await waitFor(() => expect(screen.getAllByText(hidden)).toHaveLength(2));
  });
});
