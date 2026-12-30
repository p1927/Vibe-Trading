import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentBoard } from "../AgentBoard";
import { AdvisoryBoard } from "../AdvisoryBoard";
import { ExecutionAdvisor } from "../ExecutionAdvisor";
import { PositionsBoard } from "../PositionsBoard";
import { AutonomousAgentHub } from "@/components/autonomous/AutonomousAgentHub";
import { TradePlanWidgetCard } from "@/components/chat/TradePlanWidgetCard";
import { IndiaSelectorPanel } from "@/components/options/IndiaSelectorPanel";
import { ForecastStaleNote } from "@/components/board/ForecastStaleNote";
import { ApiError, api, type TradePlanWidget } from "@/lib/api";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? k }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("@/components/charts/PayoffChart", () => ({ PayoffChart: () => null }));
vi.mock("@/components/charts/MiniPnlOverTimeChart", () => ({ MiniPnlOverTimeChart: () => null }));

const order = (action: string, symbol: string) => ({ symbol, exchange: "NFO", action, quantity: "130", pricetype: "MARKET", product: "NRML" });
const ORDERS = [order("BUY", "NIFTY30DEC2624500CE"), order("SELL", "NIFTY30DEC2624700CE")];
const paper = { mode: "paper", paper_env: true, live_allowed: false } as never;

const widget = {
  type: "trade_plan.widget",
  widget_id: "tp_1",
  asset_type: "options",
  underlying: "NIFTY",
  spot: 24510,
  expiry: "2026-12-30",
  staleness: { status: "stale", spot_drift_pct: 1.4 },
  agent_recommended_strategy: "bull_call_spread",
  recommended: {
    name: "bull_call_spread",
    legs: [
      { side: "BUY", symbol: "NIFTY30DEC2624500CE", quantity: 130, strike: 24500, option_type: "CE", price: 182 },
      { side: "SELL", symbol: "NIFTY30DEC2624700CE", quantity: 130, strike: 24700, option_type: "CE", price: 91 },
    ],
  },
  implementation_steps: [{ step: 4, action: "execute_basket", payload: { orders: ORDERS } }],
} as unknown as TradePlanWidget;

function stubCard() {
  vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
  vi.spyOn(api, "getTradeMargin").mockResolvedValue({ margin_inr: 1 });
  vi.spyOn(api, "getPlanContext").mockResolvedValue({ monitor_enabled: false });
}

const lines = () => within(within(screen.getByRole("alertdialog")).getByRole("list", { name: "Orders" })).getAllByRole("listitem").map((li) => li.textContent);

afterEach(() => vi.restoreAllMocks());

describe("an order confirm shows what is sent", () => {
  it("trade card: every order with side, units, symbol, type and product, plus the stale warning", async () => {
    stubCard();
    const send = vi.spyOn(api, "executeTradeBasket").mockResolvedValue({ status: "success" });
    render(<TradePlanWidgetCard widget={widget} />);
    fireEvent.click(await screen.findByRole("button", { name: "Execute (Paper)" }));
    expect(lines()).toEqual([
      "BUY 130 units NIFTY30DEC2624500CE · NFO · MARKET · NRML",
      "SELL 130 units NIFTY30DEC2624700CE · NFO · MARKET · NRML",
    ]);
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Plan may be outdated · spot moved 1.4%");
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Place paper basket" })));
    expect(send).toHaveBeenCalledWith({ widget_id: "tp_1", orders: ORDERS, confirmed_mode: "paper" });
  });

  it("plan approval lists the planned orders", async () => {
    stubCard();
    render(<TradePlanWidgetCard widget={widget} autonomousMode approvalState="pending" agentId="a1" />);
    await screen.findByText(/Execution mode follows OpenAlgo/);
    fireEvent.click(screen.getByRole("button", { name: /Approve & start watching/ }));
    expect(lines()).toHaveLength(2);
    expect(lines()[1]).toBe("SELL 130 units NIFTY30DEC2624700CE · NFO · MARKET");
    expect(screen.getByRole("alertdialog")).toHaveTextContent("OpenAlgo order mode now: PAPER");
  });

  it("selector: the prepared orders are listed", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
    vi.spyOn(api, "getIndiaOptionsSelector").mockResolvedValue({
      ok: true,
      ticker: "NIFTY",
      candidates: [{ name: "spread", legs: [], event_risks: [] }],
    } as never);
    vi.spyOn(api, "prepareSelectorWidget").mockResolvedValue({ ok: true, widget_id: "tp_2", orders: ORDERS });
    render(<IndiaSelectorPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    await screen.findByRole("alertdialog");
    expect(lines()).toHaveLength(2);
    expect(lines()[0]).toContain("BUY 130 units NIFTY30DEC2624500CE");
  });

  it("an unread order mode is not shown as Live", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockRejectedValue(new Error("HTTP 503"));
    vi.spyOn(api, "getTradeMargin").mockResolvedValue({ margin_inr: 1 });
    vi.spyOn(api, "getPlanContext").mockResolvedValue({ monitor_enabled: false });
    render(<TradePlanWidgetCard widget={widget} />);
    await screen.findByText(/Execution mode unknown/);
    expect(screen.queryByText("Live")).toBeNull();
  });

  it("a superseded plan offers no approval and claims no watcher update", async () => {
    stubCard();
    render(<TradePlanWidgetCard widget={widget} autonomousMode approvalState="superseded" agentId="a1" />);
    await screen.findByText("Not the plan awaiting approval");
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
    expect(screen.queryByText(/Updated by watcher/)).toBeNull();
  });
});

describe("other confirms and warnings", () => {
  it("delete-and-flatten says how many positions will be closed", async () => {
    vi.spyOn(api, "listAutonomousAgents").mockResolvedValue({ agents: [{ id: "a1", name: "A", status: "paused", symbols: ["NIFTY"] }] } as never);
    vi.spyOn(api, "getLiveStatus").mockResolvedValue({ global_halted: false } as never);
    vi.spyOn(api, "deleteAutonomousAgent").mockRejectedValueOnce(
      new ApiError("HTTP 409", 409, undefined, { error: "open_positions", count: 2 }),
    );
    render(
      <MemoryRouter>
        <AutonomousAgentHub onCreateAgent={() => {}} />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /more/i }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.getByRole("alertdialog")).toHaveTextContent("This agent has 2 open position(s)."));
    expect(screen.getByRole("alertdialog")).not.toHaveTextContent("HTTP 409");
  });

  it("the weight apply dialog names the weight and its old and new value", async () => {
    const weight = { id: "w1", weight_id: "momentum", created_at: "2026-10-15T04:00:00Z", status: "pending", current_value: 0.2, proposed_value: 0.3, rationale: "r" };
    vi.spyOn(api, "listAutonomousAgents").mockResolvedValue({ agents: [] });
    vi.spyOn(api, "getPendingWeightProposals").mockResolvedValue({ proposals: [weight] } as never);
    vi.spyOn(api, "getAppliedWeightProposals").mockResolvedValue({ proposals: [] } as never);
    vi.spyOn(api, "getPendingRetrainProposals").mockResolvedValue({ proposals: [] } as never);
    vi.spyOn(api, "getLearningActivity").mockResolvedValue({ entries: [] } as never);
    render(<AgentBoard />);
    fireEvent.click(await screen.findByRole("button", { name: "Apply" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("momentum: 0.200 → 0.300.");
  });

  it("a stale forecast is stamped in IST with its underlying", () => {
    render(<ForecastStaleNote named group={{ underlying: "NIFTY", forecast_stale_days: 2, forecast_as_of: "2026-12-28T04:00:00+00:00" } as never} />);
    expect(screen.getByText(/NIFTY: Forecast band is 2d stale \(as of 28 Dec 2026, 09:30 IST\)/)).toBeInTheDocument();
  });
});

describe("position and approval screens say the order mode", () => {
  it.each([
    ["Positions", () => <PositionsBoard />],
    ["Advisory Board", () => <AdvisoryBoard />],
    ["Execution Advisor", () => <ExecutionAdvisor />],
  ])("%s shows paper", async (_name, page) => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue({ mode: "paper", analyze_mode: true, live_strategy: false } as never);
    vi.spyOn(api, "listAutonomousAgents").mockResolvedValue({ agents: [] });
    vi.spyOn(api, "getAdvisoryCandidates").mockResolvedValue({});
    vi.spyOn(api, "getExecutionAdvisorAdvisories").mockResolvedValue({ ok: true, advisories: [], grouped: {} });
    vi.spyOn(api, "getKnowledgeTrackRecord").mockRejectedValue(new Error("none"));
    render(page());
    expect(await screen.findByText("Paper trading")).toBeInTheDocument();
  });
});
