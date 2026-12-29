import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { api } from "@/lib/api";
import { FanDeltaPanel } from "../FanDeltaPanel";
import { ExecutionBacktestPanel } from "../ExecutionBacktestPanel";

describe("fan delta and execution backtest panels", () => {
  it("shows the fan's horizon deltas and matured error", async () => {
    vi.spyOn(api, "getIndexFanDelta").mockResolvedValue({
      status: "ok",
      report: {
        fan_id: "fan-1",
        matured_count: 1,
        pending_count: 5,
        consecutive_deltas: [
          { horizon_from: 1, horizon_to: 3, expected_return_pct_from: 0.2, expected_return_pct_to: -0.4, band_half_width_delta: 180.4, direction_flip: true },
        ],
        correction_factor: { daily: { sample_count: 1, mae_pct: 0.75, bias_pct: -0.1 } },
      },
    });
    const { container } = render(<FanDeltaPanel />);
    await screen.findByText("flips");
    expect(container.textContent).toContain("180 pts"); // index points, not a percent
    expect(container.textContent).toContain("daily: 1 matured, mean error 0.75%");
  });

  it("says why there is no fan report yet", async () => {
    vi.spyOn(api, "getIndexFanDelta").mockResolvedValue({ status: "pending", message: "no fan has matured a point yet" });
    render(<FanDeltaPanel />);
    expect(await screen.findByText("no fan has matured a point yet")).toBeTruthy();
  });

  it("shows the hold-out result and recomputes on demand", async () => {
    const get = vi.spyOn(api, "getIndexExecutionBacktest").mockResolvedValue({
      status: "ok",
      report: {
        best_threshold: 0.5,
        selection_rows: 12,
        eval_rows: 8,
        threshold_sweep: [],
        holdout_result: { gross_return_pct: 3, net_return_pct: 2.5, trades: 4 },
        backtrader: { status: "ok", return_pct: 2.9 },
      },
    });
    const { container } = render(<ExecutionBacktestPanel />);
    await screen.findByText("Recompute");
    expect(container.textContent).toContain("net 2.50%, gross 3.00%, 4 trades");
    expect(container.textContent).toContain("before charges: 2.90%");
    fireEvent.click(screen.getByText("Recompute"));
    expect(get).toHaveBeenLastCalledWith(true);
  });
});
