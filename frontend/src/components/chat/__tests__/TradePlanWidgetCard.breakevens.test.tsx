import { render, screen } from "@testing-library/react";
import { vi } from "vitest";
import { TradePlanWidgetCard } from "@/components/chat/TradePlanWidgetCard";
import { api, type TradePlanWidget } from "@/lib/api";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock("@/components/charts/PayoffChart", () => ({ PayoffChart: () => null }));
vi.mock("@/components/charts/MiniPnlOverTimeChart", () => ({ MiniPnlOverTimeChart: () => null }));

it("lists breakevens that fall outside the payoff chart's window", async () => {
  vi.spyOn(api, "getPlanContext").mockResolvedValue({ monitor_enabled: false } as never);
  vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue({ mode: "paper", paper_env: false, live_allowed: true } as never);
  // A straddle costing 3,700 on a 24,100 strike breaks even past +/-10% of spot: the chart shows neither level.
  const leg = (type: string) => ({
    side: "BUY", option_type: type, strike: 24100, price: 1850, quantity: 65, symbol: `NIFTY05JAN2724100${type}`,
  });
  const widget = {
    type: "trade_plan.widget", widget_id: "w1", underlying: "NIFTY", asset_type: "options", scenarios: [],
    spot: 24120, expiry: "2027-01-05", plan_status: "ready",
    recommended: { name: "long_straddle", legs: [leg("CE"), leg("PE")] },
  } as unknown as TradePlanWidget;
  render(<TradePlanWidgetCard widget={widget} />);
  expect(await screen.findByText(/Breakevens:/)).toHaveTextContent("20,400");
  expect(screen.getByText(/Breakevens:/)).toHaveTextContent("27,800");
});
