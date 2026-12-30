import "@/tests/isolateAnalysisState";
import { render, screen } from "@testing-library/react";
import { api } from "@/lib/api";
import type { OptionsChainResponse } from "@/lib/options";
import { LegsTable } from "../LegsTable";
import { OptionsChainTable } from "../OptionsChainTable";

const { t } = vi.hoisted(() => ({
  t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t, i18n: { language: "en" } }) }));
vi.mock("@/lib/api", () => ({ api: { getOptionsChain: vi.fn() } }));

afterEach(() => vi.resetAllMocks());

it("says which quote each leg's premium is", () => {
  const leg = (side: string, strike: number, price: number, price_source: string) =>
    ({ side, option_type: "CE", strike, quantity: 65, price, price_source });
  render(<LegsTable legs={[leg("BUY", 24100, 133.94, "ask"), leg("SELL", 24500, 39.92, "bid"), leg("BUY", 24600, 12, "ltp")]} />);
  const rows = screen.getAllByRole("row").slice(1).map((row) => row.textContent);
  expect(rows[0]).toContain("133.94(ask)");
  expect(rows[1]).toContain("39.92(bid)");
  expect(rows[2]).toContain("12(last trade)");
});

const chain = (age: { stale?: boolean; stale_reason?: string }): OptionsChainResponse => ({
  ok: true, market: "india_equity", source: "stock_simulator", data: {
    ticker: "NIFTY", expiration: 1798934400, expirations: [1798934400], underlying_ltp: 24120,
    calls_count: 0, puts_count: 0, calls: [], puts: [], ...age,
  },
});

it("says a recorded chain is from an old session", async () => {
  const reason = "the latest recorded option chain is from 2026-12-15";
  vi.mocked(api.getOptionsChain).mockResolvedValue(chain({ stale: true, stale_reason: reason }));
  render(<OptionsChainTable market="india_equity" source="stock_simulator" underlying="NIFTY" />);
  expect(await screen.findByRole("alert")).toHaveTextContent(reason);
});

it("shows no age warning on a current chain", async () => {
  vi.mocked(api.getOptionsChain).mockResolvedValue(chain({}));
  render(<OptionsChainTable market="india_equity" source="stock_simulator" underlying="NIFTY" />);
  expect(await screen.findByTestId("options-chain-source")).toHaveTextContent("Source: Stock Simulator");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});
