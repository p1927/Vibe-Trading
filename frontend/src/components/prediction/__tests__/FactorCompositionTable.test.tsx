import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FactorCompositionTable } from "../FactorCompositionTable";

describe("FactorCompositionTable", () => {
  it("shows each reading's own date, and says when a value is missing or undated", () => {
    render(
      <FactorCompositionTable
        globalFactors={[
          { factor: "us_10y", value: 4.1, effective_date: "2026-12-28" },
          { factor: "is_budget_week", value: 0 },
        ]}
        contributors={[{ factor: "oil_brent", contribution_pct: 0.1 }]}
      />,
    );
    const row = (key: string) => within(screen.getByText(key).closest("tr") as HTMLElement);
    expect(row("us_10y").getByText("2026-12-28")).toBeTruthy();
    expect(row("is_budget_week").getByText("not recorded")).toBeTruthy();
    expect(row("oil_brent").getByText("missing")).toBeTruthy();
  });

  it("marks a macro factor as Context, not In forecast, when the headline has no model edge", () => {
    const props = { globalFactors: [{ factor: "us_10y", value: 4.1 }] };
    const { unmount } = render(<FactorCompositionTable {...props} />);
    expect(screen.getByText("Yes")).toBeTruthy();
    unmount();
    render(<FactorCompositionTable {...props} noModelEdge />);
    expect(screen.queryByText("Yes")).toBeNull();
    expect(screen.getByText("Context")).toBeTruthy();
    expect(screen.getByText(/do not feed the headline/)).toBeTruthy();
  });
});
