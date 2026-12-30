import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TradePlanWidgetCard } from "@/components/chat/TradePlanWidgetCard";
import { api, type TradePlanWidget } from "@/lib/api";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock("@/components/charts/PayoffChart", () => ({ PayoffChart: () => null }));
vi.mock("@/components/charts/MiniPnlOverTimeChart", () => ({ MiniPnlOverTimeChart: () => null }));

const widget = {
  type: "trade_plan.widget",
  widget_id: "w3",
  underlying: "NIFTY",
  asset_type: "options",
  spot: 22000,
  payoff: { samples: [{ spot: 22000, pnl: 0 }] },
  scenarios: [{ name: "Base case", trigger: "range", strategy_hint: "iron_condor", probability: 0.35 }],
  recommended: { name: "iron_condor", legs: [{ symbol: "NIFTYX22000CE", side: "SELL", quantity: 65, price: 100 }] },
} as unknown as TradePlanWidget;

describe("TradePlanWidgetCard scenario weights", () => {
  afterEach(() => cleanup());

  it("labels a scenario's share as an assumed weight, not a measured probability", async () => {
    vi.spyOn(api, "getPlanContext").mockResolvedValue({ monitor_enabled: false } as never);
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue({ mode: "paper" } as never);
    render(<TradePlanWidgetCard widget={widget} />);
    expect(await screen.findByText(/assumed weight 35(\.0)?% · iron_condor/)).toBeTruthy();
  });
});
