import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { Prediction } from "../Prediction";

// The server answers a failed walk-forward as 200 {status:"error", report:{status:"error"}}.
const failed = vi.hoisted(() => () => Promise.resolve({ status: "error", message: "", report: { status: "error", message: "No aligned factor history" } }));
const pending = vi.hoisted(() => () => new Promise<never>(() => {}));
vi.mock("@/lib/api", () => ({
  api: {
    getIndexTrackScoreboard: pending,
    getIndexPredictionHistory: pending,
    getIndexFactorHistory: pending,
    getIndexPredictionBacktest: failed,
    getIndexPredictionMissAnalysis: failed,
    getIndexPredictionCounterfactual: failed,
  },
}));
vi.mock("@/hooks/useIndexPrediction", () => ({
  useIndexPrediction: () => ({ artifact: { prediction: {} }, running: false, pipelineLogs: [], factorCatalog: [] }),
}));
vi.mock("@/hooks/useExternalPredictions", () => ({ useExternalPredictions: () => ({}) }));
vi.mock("@/hooks/useIndexPredictionLive", () => ({ useIndexPredictionLive: () => ({}) }));
vi.mock("@/components/prediction/BacktestEvaluationPanel", () => ({
  BacktestEvaluationPanel: ({ report, error }: { report: object | null; error: string | null }) => (
    <p>backtest: {report ? "report drawn" : error}</p>
  ),
}));
vi.mock("@/components/prediction/PredictionMissAnalysisPanel", () => ({
  PredictionMissAnalysisPanel: ({ report, error }: { report: object | null; error: string | null }) => (
    <p>misses: {report ? "report drawn" : error}</p>
  ),
}));
const none = vi.hoisted(() => () => null);
vi.mock("@/components/prediction/PredictionRunningStrip", () => ({ PredictionRunningStrip: none }));
vi.mock("@/components/prediction/ReplayBanner", () => ({ ReplayBanner: none }));
vi.mock("@/components/prediction/PredictionControls", () => ({ PredictionControls: none }));
vi.mock("@/components/prediction/NewsTriggerPanel", () => ({ NewsTriggerPanel: none }));
vi.mock("@/components/prediction/PredictionScheduledJobsPanel", () => ({ PredictionScheduledJobsPanel: none }));
vi.mock("@/components/prediction/DataCapturePanel", () => ({ DataCapturePanel: none }));
vi.mock("@/components/prediction/PredictionPipelinePanel", () => ({ PredictionPipelinePanel: none }));
vi.mock("@/components/prediction/PredictionVerificationPanel", () => ({ PredictionVerificationPanel: none }));
vi.mock("@/components/prediction/PredictionSummary", () => ({ PredictionSummary: none }));
vi.mock("@/components/prediction/CauseAttributionPanel", () => ({ CauseAttributionPanel: none }));
vi.mock("@/components/prediction/TechnicalContextStrip", () => ({ TechnicalContextStrip: none }));
vi.mock("@/components/prediction/forecast-replay", () => ({ ForecastReplayPanel: none, ForecastTrackRecord: none }));
vi.mock("@/components/prediction/FactorImpactWorkbench", () => ({ FactorImpactWorkbench: none }));
vi.mock("@/components/prediction/ScenarioTiles", () => ({ ScenarioTiles: none }));
vi.mock("@/components/prediction/ConstituentDrivers", () => ({ ConstituentDrivers: none }));
vi.mock("@/components/prediction/FactorCompositionTable", () => ({ FactorCompositionTable: none }));
vi.mock("@/components/prediction/DerivativesFactorsPanel", () => ({ DerivativesFactorsPanel: none }));
vi.mock("@/components/charts/IndexFactorTimelineChart", () => ({ IndexFactorTimelineChart: none }));
vi.mock("@/components/prediction/SectorBreadthPanel", () => ({ SectorBreadthPanel: none }));
vi.mock("@/components/charts/NiftyMarketContextChart", () => ({ NiftyMarketContextChart: none }));
vi.mock("@/components/prediction/EquationCard", () => ({ EquationCard: none }));
vi.mock("@/components/prediction/NewsImpactPanel", () => ({ NewsImpactPanel: none }));
vi.mock("@/components/prediction/ForecastHistorySection", () => ({ ForecastHistorySection: none }));
vi.mock("@/components/prediction/IndexFactorLedgerPanel", () => ({ IndexFactorLedgerPanel: none }));
vi.mock("@/components/prediction/LedgerMissesPanel", () => ({ LedgerMissesPanel: none }));
vi.mock("@/components/prediction/FanDeltaPanel", () => ({ FanDeltaPanel: none }));
vi.mock("@/components/prediction/ExecutionBacktestPanel", () => ({ ExecutionBacktestPanel: none }));
vi.mock("@/components/prediction/QuantReviewPanel", () => ({ QuantReviewPanel: none }));
vi.mock("@/components/prediction/PredictionLearningPanel", () => ({ PredictionLearningPanel: none }));
vi.mock("@/components/charts/PredictionDecompositionChart", () => ({ PredictionDecompositionChart: none }));

it("shows a failed backtest and miss analysis as failures, not as reports", async () => {
  render(<MemoryRouter initialEntries={["/prediction"]}><Prediction /></MemoryRouter>);
  expect(await screen.findByText("backtest: No aligned factor history")).toBeInTheDocument();
  expect(await screen.findByText("misses: No aligned factor history")).toBeInTheDocument();
});
