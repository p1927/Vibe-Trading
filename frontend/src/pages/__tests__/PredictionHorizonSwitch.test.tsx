import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { Prediction } from "../Prediction";

const pending = vi.hoisted(() => () => new Promise<never>(() => {}));
vi.mock("@/lib/api", () => ({
  api: {
    getIndexTrackScoreboard: (_t: string, _d: number, horizon: number) =>
      horizon === 14 ? Promise.resolve({ status: "ok", report: { label: "report for 14d" } }) : Promise.reject(new Error("down")),
    getIndexPredictionHistory: pending,
    getIndexFactorHistory: pending,
    getIndexPredictionBacktest: pending,
    getIndexPredictionMissAnalysis: pending,
    getIndexPredictionCounterfactual: pending,
  },
}));
vi.mock("@/hooks/useIndexPrediction", () => ({ useIndexPrediction: () => ({ artifact: null, running: false, pipelineLogs: [] }) }));
vi.mock("@/hooks/useExternalPredictions", () => ({ useExternalPredictions: () => ({}) }));
vi.mock("@/hooks/useIndexPredictionLive", () => ({ useIndexPredictionLive: () => ({}) }));
vi.mock("@/components/prediction/PredictionRunningStrip", () => ({ PredictionRunningStrip: () => null }));
vi.mock("@/components/prediction/ReplayBanner", () => ({ ReplayBanner: () => null }));
vi.mock("@/components/prediction/TrackScoreboardProgressPanel", () => ({ TrackScoreboardProgressPanel: () => null }));
vi.mock("@/components/prediction/TrackScoreboardPanel", () => ({
  TrackScoreboardPanel: ({ report, error, onHorizonChange }: { report: { label: string } | null; error: string | null; onHorizonChange: (d: number) => void }) => (
    <div>
      <button onClick={() => onHorizonChange(30)}>30d</button>
      <p>{report?.label ?? "no report"}</p>
      <p>{error}</p>
    </div>
  ),
}));

it("never leaves the previous horizon's report up when the new horizon's load fails", async () => {
  render(<MemoryRouter initialEntries={["/prediction?mode=scoreboard"]}><Prediction /></MemoryRouter>);
  expect(await screen.findByText("report for 14d")).toBeInTheDocument();
  fireEvent.click(screen.getByText("30d"));
  expect(await screen.findByText("down")).toBeInTheDocument();
  expect(screen.queryByText("report for 14d")).not.toBeInTheDocument();
});
