import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { OptionsChainTable } from "../OptionsChainTable";
import { api } from "@/lib/api";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { ...actual.api, getOptionsChain: vi.fn() } };
});

const row = (strike: number, itm: boolean) => ({
  contract_symbol: `C${strike}`, strike, last_price: 1, bid: 1, ask: 1, volume: 1,
  open_interest: 1, implied_volatility: 0.3, in_the_money: itm, expiration: 1_800_000_000,
});

describe("OptionsChainTable ATM", () => {
  it("marks the strike at the chain's own spot, not the builder's placeholder spot", async () => {
    // A US chain carries no underlying_ltp; its ITM flags place spot between 200 and 210.
    vi.mocked(api.getOptionsChain).mockResolvedValue({
      ok: true, market: "us", source: "yahoo",
      data: {
        ticker: "AAPL", expiration: 1_800_000_000, expirations: [1_800_000_000], calls_count: 4, puts_count: 0,
        calls: [row(100, true), row(200, true), row(210, false), row(300, false)], puts: [],
      },
    });
    render(<OptionsChainTable market="us" source="stock_simulator" referenceSpot={100} />);
    const badge = await screen.findByText("options.chain.atm").catch(() => screen.findByText("ATM"));
    expect(badge.closest("tr")?.querySelector("td")?.textContent).toMatch(/^(200|210)/);
  });
});
