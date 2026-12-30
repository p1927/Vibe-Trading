import "@/tests/isolateAnalysisState";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { toast } from "sonner";
import { AutonomousAgentHub } from "@/components/autonomous/AutonomousAgentHub";
import { AutonomousAgentCard } from "@/components/autonomous/AutonomousAgentCard";
import { RunnerStatus } from "@/components/chat/RunnerStatus";
import { OptionsChainTable } from "@/components/options/OptionsChainTable";
import { api, type AutonomousAgentInstance } from "@/lib/api";
import { Prediction } from "../Prediction";

const pending = vi.hoisted(() => () => new Promise<never>(() => {}));
vi.mock("@/hooks/useIndexPrediction", () => ({ useIndexPrediction: () => ({ artifact: null, running: false, pipelineLogs: [] }) }));
vi.mock("@/hooks/useExternalPredictions", () => ({ useExternalPredictions: () => ({ load: () => Promise.resolve() }) }));
vi.mock("@/hooks/useIndexPredictionLive", () => ({ useIndexPredictionLive: () => ({}) }));
vi.mock("@/components/prediction/PredictionRunningStrip", () => ({ PredictionRunningStrip: () => null }));
vi.mock("@/components/prediction/TrackScoreboardProgressPanel", () => ({ TrackScoreboardProgressPanel: () => null }));
vi.mock("@/components/prediction/ExternalPredictionsPanel", async () => {
  const { useState } = await vi.importActual<typeof import("react")>("react");
  return {
    ExternalPredictionsPanel: ({ onApprovePath, onRemoveSource }: Record<"onApprovePath" | "onRemoveSource", (id: string) => Promise<void>>) => {
      const [error, setError] = useState("");
      const run = (fn: (id: string) => Promise<void>) => () => void fn("moneycontrol").catch((e: Error) => setError(e.message));
      return (<div><button onClick={run(onApprovePath)}>approve</button><button onClick={run(onRemoveSource)}>remove</button><p>{error}</p></div>);
    },
  };
});

afterEach(() => vi.restoreAllMocks());

it.each([["approve", "approveExternalPredictionPath", "No saved path to approve"], ["remove", "removeExternalPredictionSource", "Cannot remove source"]] as const)(
  "a refused %s (HTTP 200) is shown, not passed off as done",
  async (button, method, message) => {
    for (const name of ["getIndexPredictionHistory", "getIndexFactorHistory", "getIndexPredictionBacktest", "getIndexPredictionMissAnalysis", "getIndexPredictionCounterfactual"] as const) {
      vi.spyOn(api, name).mockImplementation(pending);
    }
    vi.spyOn(api, method).mockResolvedValue({ status: "not_found", ticker: "NIFTY", sources: [], message } as never);
    render(<MemoryRouter initialEntries={["/prediction?mode=external-predictions"]}><Prediction /></MemoryRouter>);
    fireEvent.click(await screen.findByText(button));
    expect(await screen.findByText(message)).toBeInTheDocument();
  },
);

const agent = (id: string, mode: string) =>
  ({ id, name: id, status: "running", symbols: ["NIFTY"], constraints: { mode } }) as AutonomousAgentInstance;

it("the kill switch banner covers every agent, and clear-all says where the closing orders go", async () => {
  vi.spyOn(api, "listAutonomousAgents").mockResolvedValue({ agents: [agent("a", "live"), agent("b", "paper")] } as never);
  vi.spyOn(api, "getLiveStatus").mockResolvedValue({ global_halted: true, brokers: [] } as never);
  render(<MemoryRouter><AutonomousAgentHub onCreateAgent={() => {}} /></MemoryRouter>);
  expect(await screen.findByText(/No agent places a new order, paper or live/)).toBeInTheDocument();
  fireEvent.click(await screen.findByRole("button", { name: /Clear all agents/ }));
  expect(await screen.findByText(/1 LIVE agent\(s\): their closing orders reach your broker/)).toBeInTheDocument();
});

it.each([["live", "LIVE"], ["paper", "paper"]])("a collapsed %s agent card says its mode", (mode, label) => {
  render(<AutonomousAgentCard agent={agent("a", mode)} onOpen={() => {}} />);
  expect(screen.getByText(new RegExp(`running · ${label}`))).toBeInTheDocument();
});

it("Stop that stopped nothing is not reported as stopped", async () => {
  vi.spyOn(api, "stopLiveRunner").mockResolvedValue({ broker: "robinhood", stopped: false, was_running: false });
  const warning = vi.spyOn(toast, "warning");
  const success = vi.spyOn(toast, "success");
  const row = { auth: { broker: "robinhood", oauth_token_present: true, is_live_broker: true }, mandate: null,
    runner: { broker: "robinhood", alive: true, last_tick: null }, halted: false };
  render(<RunnerStatus status={{ global_halted: false, brokers: [row] }} onRefresh={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: /connector runtime/i }));
  fireEvent.click(screen.getByRole("button", { name: /stop runner/i }));
  await waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringContaining("Nothing was stopped"), expect.anything()));
  expect(success).not.toHaveBeenCalled();
});

it("a replay leg priced from an earlier session is marked on the chain", async () => {
  const leg = (strike: number, stale?: boolean) => ({ contract_symbol: `C${strike}`, strike, last_price: 100, bid: null,
    ask: null, volume: null, open_interest: null, implied_volatility: null, in_the_money: false, expiration: 1799280000, stale });
  vi.spyOn(api, "getOptionsChain").mockResolvedValue({ ok: true, market: "india_equity", source: "stock_simulator",
    data: { ticker: "NIFTY", expiration: 1799280000, expirations: [1799280000], underlying_ltp: 24200,
      calls_count: 2, puts_count: 0, puts: [], calls: [leg(24200), leg(24250, true)] } } as never);
  render(<OptionsChainTable market="india_equity" source="stock_simulator" underlying="NIFTY" />);
  await waitFor(() => expect(screen.getAllByTitle("An old price with no recent trade, not a current quote")).toHaveLength(1));
});
