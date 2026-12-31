import { render, screen } from "@testing-library/react";
import { IndexCard } from "../IndexCard";
import { dailyIndexCardData, indexSparklineDomain } from "../indexCardData";

const base = { name: "NIFTY 50", price: 24500, changePct: null, sparkline: [] as number[] };

// D410: an index with no previous close has an unknown change - never a green "up".
describe("IndexCard change colour", () => {
  it("a missing change is neutral (em dash, neither green nor red)", () => {
    render(<IndexCard {...base} change={null} />);
    const change = screen.getByText("—");
    expect(change.className).not.toMatch(/emerald|red-/);
  });

  it("a real gain is green and a real loss is red", () => {
    const { rerender } = render(<IndexCard {...base} change={12.5} changePct={0.05} />);
    expect(screen.getByText(/\+12\.5/).className).toMatch(/emerald/);
    rerender(<IndexCard {...base} change={-3} changePct={-0.01} />);
    expect(screen.getByText(/-3/).className).toMatch(/red-/);
  });

  it("a genuine zero change is neutral-up (green), not hidden", () => {
    render(<IndexCard {...base} change={0} changePct={0} />);
    expect(screen.getByText(/^\+0 \+0\.00%$/).className).toMatch(/emerald/);
  });
});


describe("daily index cards", () => {
  const row = (day: string, close: number | null) => ({
    day, close, open: null, low: null, high: null, volume: null,
  });

  it("uses the previous distinct trading day for the point and percentage move", () => {
    const data = dailyIndexCardData([
      row("2026-12-28", 50000),
      row("2026-12-24", 49950),
      row("2026-12-29", 50050),
      row("2026-12-29", 50045),
    ]);
    expect(data.sparkline).toEqual([49950, 50000, 50045]);
    expect(data.previousClose).toBe(50000);
    expect(indexSparklineDomain(data.sparkline.map((value) => ({ value })))).toEqual([49940.5, 50054.5]);
    render(<IndexCard name="Nikkei 225" badge="EOD" {...data} sparkline={[]} />);
    expect(screen.getByText("2026-12-29")).toBeInTheDocument();
    expect(screen.getByTitle("Previous trading close: 50,000")).toHaveTextContent("+45 pts (+0.09%)");
  });

  it("does not substitute an older close for a missing previous-session close", () => {
    expect(dailyIndexCardData([
      row("2026-12-25", 100),
      row("2026-12-28", null),
      row("2026-12-29", 110),
    ])).toMatchObject({ price: 110, previousClose: null, change: null, changePct: null });
  });

  it("gives a truly unchanged series a nonzero chart domain", () => {
    const [low, high] = indexSparklineDomain([{ value: 3200 }, { value: 3200 }]);
    expect(low).toBeLessThan(3200);
    expect(high).toBeGreaterThan(3200);
  });
});
