import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { api, type IndexLedgerMissesResponse } from "@/lib/api";
import { LedgerMissesPanel, LedgerMissesSummary } from "../LedgerMissesPanel";

const miss = (horizon_days: number) => ({
  prediction_date: "2026-06-01",
  horizon_days,
  predicted_return_pct: 1,
  actual_return_pct: -1,
  miss_category: "event_gap",
  learning_note: `note ${horizon_days}d`,
});

const response = {
  status: "ok",
  report: { misses: [miss(1), miss(3)], summary: { miss_count: 2, mae_pct: 2, surprise_count: 1, miss_categories: { event_gap: 2 } } },
  counterfactual: [],
} as unknown as IndexLedgerMissesResponse;

describe("ledger misses", () => {
  it("opens one row of two horizons issued the same day", async () => {
    vi.spyOn(api, "getIndexLedgerMisses").mockResolvedValue(response);
    render(<LedgerMissesPanel />);
    fireEvent.click(await screen.findByText("+3d"));
    expect(screen.getByText("note 3d")).toBeTruthy();
    expect(screen.queryByText("note 1d")).toBeNull();
  });

  it("digests the summary", async () => {
    vi.spyOn(api, "getIndexLedgerMisses").mockResolvedValue(response);
    const { container } = render(<LedgerMissesSummary />);
    await screen.findByText(/2 wrong calls/);
    expect(container.textContent).toContain("1 flagged surprise, mostly event gap");
  });
});
