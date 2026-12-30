import { fireEvent, render, renderHook, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { Prediction } from "../Prediction";
import { useAgentTradeExtensions } from "../agentTradeExtensions";

const api = vi.hoisted(() => ({
  createNewsScenarioSession: vi.fn(() => Promise.reject(new Error("RuntimeError"))),
  listRecentNewsScenarios: vi.fn(() => Promise.resolve({ scenarios: [] })),
}));
vi.mock("@/lib/api", () => ({
  api: new Proxy(api, { get: (t, k) => (t as Record<string | symbol, unknown>)[k] ?? (() => new Promise(() => {})) }),
}));
vi.mock("@/hooks/useIndexPrediction", () => ({
  useIndexPrediction: () => ({ artifact: { as_of: "2026-12-29T10:00:00+00:00" }, running: false, pipelineLogs: [] }),
}));
vi.mock("@/hooks/useExternalPredictions", () => ({ useExternalPredictions: () => ({}) }));
vi.mock("@/hooks/useIndexPredictionLive", () => ({ useIndexPredictionLive: () => ({}) }));
vi.mock("@/components/prediction/PredictionRunningStrip", () => ({ PredictionRunningStrip: () => null }));
vi.mock("@/components/prediction/ReplayBanner", () => ({ ReplayBanner: () => null }));
vi.mock("@/components/prediction/NewsImpactPanel", () => ({ NewsImpactPanel: () => null }));
vi.mock("@/pages/Agent", () => ({ Agent: () => null }));
vi.mock("@/lib/echarts", () => ({ initEChart: vi.fn(), echarts: { init: vi.fn() }, CHART_GROUP: "g", connectCharts: vi.fn() }));

it("names a failed advisor session and retries it", async () => {
  render(<MemoryRouter initialEntries={["/prediction?mode=news-scenarios"]}><Prediction /></MemoryRouter>);
  expect(await screen.findByText("Advisor session failed: RuntimeError")).toBeInTheDocument();
  const before = api.createNewsScenarioSession.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByText("Advisor session failed: RuntimeError");
  expect(api.createNewsScenarioSession.mock.calls.length).toBe(before + 1);
});

it("locks the advisor chat until there is an advisor session", () => {
  const blocked = (urlSessionId: string | null) =>
    renderHook(
      () => useAgentTradeExtensions({
        props: { embedded: true, newsScenarioMode: true },
        sessionId: null, urlSessionId, urlAgentId: null, scrollToBottom: () => {},
      }),
      { wrapper: MemoryRouter },
    ).result.current.blockedReason;
  expect(blocked(null)).toMatch(/No advisor session/);
  expect(blocked("s1")).toBeNull();
});
