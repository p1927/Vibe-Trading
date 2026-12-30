import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PayoffChart } from "../PayoffChart";

vi.mock("@/lib/Plot2D", () => ({ default: () => null }));

const leg = { id: "leg-0", segment: "OPTION", side: "BUY", lots: 1, lotSize: 120, expiry: "2027-01-25", strike: 13100, optionType: "CE", price: 40, iv: 0, active: true, symbol: "X" };
const payoff = { samples: [12000, 14000].map((underlying) => ({ underlying, expiry: 0, tplus0: 0 })), maxProfit: 0, maxLoss: 0, breakevens: [], zeroCrossings: [] };

function chart(listed: number[], onStrikeChange = vi.fn()) {
  render(<PayoffChart title="t" spot={13000} atmIv={18} tYears={0.05} payoff={payoff as never} legs={[leg] as never} strikesFor={() => listed} onStrikeChange={onStrikeChange} />);
  return onStrikeChange;
}

describe("PayoffChart strike sliders", () => {
  it("moves a leg only to the next listed strike, whatever the gap", () => {
    const moved = chart([13000, 13100, 13150, 13300]);
    fireEvent.change(screen.getByRole("slider"), { target: { value: "2" } });
    expect(moved).toHaveBeenCalledWith("leg-0", 13150);
  });

  it("says the step is unknown instead of guessing one", () => {
    chart([]);
    expect(screen.queryByRole("slider")).toBeNull();
    expect(screen.getByText(/listed strikes unknown/i)).toBeTruthy();
  });
});
