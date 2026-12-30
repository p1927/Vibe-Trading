import { afterEach, describe, expect, it, vi } from "vitest";
import { daysToExpiry } from "@/lib/strategyMath";
import { tradePlanLegsToStrategyLegs, widgetPayoffInputs } from "@/lib/tradePlanLegs";
import type { TradePlanWidget } from "@/lib/api";

describe("trade plan expiry", () => {
  afterEach(() => vi.useRealTimers());

  it("reads the plan's ISO expiry", () => {
    const now = new Date(Date.UTC(2026, 11, 29, 10, 0, 0));
    expect(daysToExpiry("2027-01-05", now)).toBe(7);
  });

  it("prices a calendar's far leg at its own expiry", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.UTC(2026, 11, 29, 10, 0, 0)));
    const leg = { option_type: "CE", strike: 22600, quantity: 65 };
    const legs = tradePlanLegsToStrategyLegs(
      [
        { ...leg, side: "SELL", price: 145.25, symbol: "A", expiry: "2027-01-05" },
        { ...leg, side: "BUY", price: 221.75, symbol: "B", expiry: "2027-01-12" },
      ],
      "NIFTY",
      "2027-01-05",
    );
    const widget = { spot: 22600, expiry: "2027-01-05", prediction: { atm_iv: 18 } } as unknown as TradePlanWidget;
    const { payoff, tYears } = widgetPayoffInputs(widget, legs);
    expect(tYears * 365).toBeCloseTo(7);
    expect(payoff.maxProfit).toBeGreaterThan(0); // was the flat net debit, -4972.5
    expect(payoff.maxLoss).toBeCloseTo(-4972.5);
  });
});

describe("a plan leg with no quantity", () => {
  it("builds no payoff legs instead of pricing one unit", () => {
    const priced = { side: "BUY", option_type: "CE", strike: 24000, price: 200, symbol: "A" };
    expect(tradePlanLegsToStrategyLegs([{ ...priced, quantity: 75 }, priced], "NIFTY", "2027-01-05")).toEqual([]);
    expect(tradePlanLegsToStrategyLegs([{ ...priced, quantity: 75 }], "NIFTY", "2027-01-05")[0]).toMatchObject({ lots: 1, lotSize: 75 });
  });
});
