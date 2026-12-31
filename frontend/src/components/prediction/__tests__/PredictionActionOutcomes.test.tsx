import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DataCapturePanel } from "@/components/prediction/DataCapturePanel";
import { PredictionScheduledJobsPanel } from "@/components/prediction/PredictionScheduledJobsPanel";
import { ReplayBanner } from "@/components/prediction/ReplayBanner";
import { api } from "@/lib/api";

describe("Prediction tab actions that answer 200 without doing the work", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("says a skipped chain capture captured nothing, and why", async () => {
    vi.spyOn(api, "getCaptureRegistry").mockResolvedValue({ status: "ok" } as never);
    vi.spyOn(api, "runCaptureIntraday").mockResolvedValue({ status: "skipped", reason: "nse_closed", entities: {} });
    render(<DataCapturePanel />);
    const button = await screen.findByRole("button", { name: "Capture chain now" });
    await vi.waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(await screen.findByRole("status")).toHaveTextContent("Nothing was captured: NSE is closed.");
  });

  it("shows why Run now was refused", async () => {
    vi.spyOn(api, "getIndexPredictionJobs").mockResolvedValue({
      status: "ok",
      jobs: [{ id: "j1", label: "Factor snapshot", status: "pending" }],
    } as never);
    vi.spyOn(api, "triggerIndexPredictionJob").mockResolvedValue({
      status: "error",
      message: "index job j1 is paused; resume it in the Scheduler tab first",
    });
    render(<PredictionScheduledJobsPanel />, { wrapper: MemoryRouter });
    fireEvent.click(await screen.findByRole("button", { name: /run now/i }));
    expect(await screen.findByText(/resume it in the Scheduler tab first/)).toBeInTheDocument();
  });
});

describe("replay on the Prediction tab", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("keeps the after-hours forecast on settled data while the simulator replays", async () => {
    vi.spyOn(api, "getReplayStatus").mockResolvedValue({
      status: "ok",
      replay: { mode: "replay", mode_reason: "market_closed_fallback", clock: { sim_now: "2026-12-31T05:30:00Z" } },
    } as never);
    render(<ReplayBanner showSettledForecast />);
    expect(await screen.findByRole("status")).toHaveTextContent("forecast uses the latest available settled data");
  });

  it("names the replayed instant in IST", async () => {
    vi.spyOn(api, "getReplayStatus").mockResolvedValue({
      status: "ok",
      replay: { mode: "replay", mode_reason: "explicit", clock: { sim_now: "2026-11-04T05:30:00+00:00" } },
    } as never);
    render(<ReplayBanner />);
    expect(await screen.findByRole("status")).toHaveTextContent("Replay: this page is as of 04 Nov 2026, 11:00 IST, not live.");
  });
});
