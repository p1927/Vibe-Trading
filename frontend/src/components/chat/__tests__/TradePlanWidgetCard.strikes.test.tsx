import { render, waitFor } from "@testing-library/react";
import { vi } from "vitest";
import { TradePlanWidgetCard } from "@/components/chat/TradePlanWidgetCard";
import { api, type TradePlanWidget } from "@/lib/api";
import type { PayoffChartProps } from "@/components/charts/PayoffChart";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
const seen = vi.hoisted(() => ({ strikes: [] as number[][] }));
vi.mock("@/components/charts/PayoffChart", () => ({
  PayoffChart: (p: PayoffChartProps) => {
    seen.strikes = (p.legs ?? []).map((leg) => p.strikesFor?.(leg) ?? []);
    return null;
  },
}));
vi.mock("@/components/charts/MiniPnlOverTimeChart", () => ({ MiniPnlOverTimeChart: () => null }));

it("gives a near leg the chain's listed strikes and a calendar's far leg none", async () => {
  vi.spyOn(api, "getPlanContext").mockResolvedValue({ monitor_enabled: false } as never);
  vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue({ mode: "paper", paper_env: false, live_allowed: true } as never);
  const leg = (side: string, expiry?: string) => ({
    side, option_type: "CE", strike: 13100, price: 40, quantity: 120, symbol: "X", ...(expiry ? { expiry } : {}),
  });
  const widget = {
    type: "trade_plan.widget", widget_id: "w1", underlying: "MIDCPNIFTY", asset_type: "options", scenarios: [],
    spot: 13050, expiry: "2027-01-25", plan_status: "ready", listed_strikes: [13000, 13100, 13125],
    recommended: { name: "calendar_spread", legs: [leg("SELL"), leg("BUY", "2027-02-22")] },
  } as unknown as TradePlanWidget;
  render(<TradePlanWidgetCard widget={widget} />);
  await waitFor(() => expect(seen.strikes).toEqual([[13000, 13100, 13125], []]));
});
