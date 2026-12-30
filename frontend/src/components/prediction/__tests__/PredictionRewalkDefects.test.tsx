import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import "@/i18n";
import type { IndexPredictionArtifact } from "@/lib/api";
import { bottomUpHasInputs } from "@/lib/bottomUp";
import { runPredictionUiAudit } from "@/lib/predictionVerification";
import { FactorNewsEventPanel } from "../FactorNewsEventPanel";
import { PredictionLearningPanel } from "../PredictionLearningPanel";
import { bandSourceLabel, PredictionSummary } from "../PredictionSummary";
import { ForecastReplayPanel } from "../forecast-replay/ForecastReplayPanel";

vi.mock("@/lib/echarts", () => ({ initEChart: vi.fn(), echarts: { init: vi.fn() }, CHART_GROUP: "g", connectCharts: vi.fn() }));
vi.mock("@/hooks/useForecastReplay", () => ({
  useForecastReplay: () => ({ bundle: null, loading: false, error: "500", refetch: vi.fn() }),
}));
vi.mock("@/components/charts/ForecastReplayChart", () => ({ ForecastReplayChart: () => <p>No Nifty price history</p> }));

const artifact = (over: Record<string, unknown>) =>
  ({ ticker: "NIFTY", spot: 25000, prediction: { expected_return_pct: -0.7 }, ...over }) as unknown as IndexPredictionArtifact;

describe("prediction tab second walk", () => {
  it("an empty constituent list has no bottom-up inputs, and is not said to feed the forecast", () => {
    expect(bottomUpHasInputs([])).toBe(false);
    expect(bottomUpHasInputs(undefined)).toBe(true);
    const row = runPredictionUiAudit(artifact({ constituent_signals: [], prediction: { bottom_up_return_pct: 0 } }))
      .rows.find((r) => r.id === "constituents")!;
    expect(row.feedsForecast).toBe(false);
    expect(row.detail).toContain("no inputs");
  });

  it("a failed load is not a count of zero, and an old spot is not graded ok", () => {
    const { rows } = runPredictionUiAudit(
      artifact({ as_of: "2020-01-01T04:00:00+00:00", spot_source: "openalgo" }),
      { dailyHistoryCount: 0, historyError: "500", backtestError: "500" },
    );
    const chart = rows.find((r) => r.id === "forecast-chart")!;
    expect(chart.status).toBe("error");
    expect(chart.userValue).not.toContain("0 ledger days");
    expect(chart.userValue).not.toContain("0 backtest");
    const spot = rows.find((r) => r.id === "spot-live")!;
    expect(spot.status).toBe("warn");
    expect(spot.detail).toContain("IST");
  });

  it("failed headlines and forecast replay show the failure, not empty data", () => {
    const { container } = render(
      <>
        <FactorNewsEventPanel headlines={[]} events={[]} selectedId={null} onSelect={vi.fn()} failed />
        <ForecastReplayPanel horizon={14} defaultSources={["headline"]} />
      </>,
    );
    expect(container.textContent).toContain("Headlines failed to load");
    expect(container.textContent).toContain("Forecast replay failed: 500");
    expect(container.textContent).not.toMatch(/No headlines|No upcoming|No sources loaded|No Nifty price history|0 days/);
  });

  it("titles say OOS only for the walk-forward figure, and the ledger count names its horizon", () => {
    const live = render(<PredictionSummary artifact={artifact({ accuracy: { sample_count: 9, direction_hit_rate_14d: 0.5 } })} />);
    expect(live.container.textContent).toContain("Direction accuracy (live ledger)");
    const wf = render(<PredictionSummary artifact={artifact({ accuracy: { direction_hit_rate_walk_forward: 0.6 } })} />);
    expect(wf.container.textContent).toContain("Direction accuracy (OOS)");
    const learning = render(<PredictionLearningPanel artifact={artifact({})} history={[]} horizonDays={7} />);
    expect(learning.container.textContent).toContain("0 of the latest 0 7d forecasts in ledger matured");
    expect(bandSourceLabel(null)).toBe("width not recorded for this run");
  });
});
