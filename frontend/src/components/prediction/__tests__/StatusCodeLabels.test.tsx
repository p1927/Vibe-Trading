import { describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { api, type IndexTrackScoreboardReport } from "@/lib/api";
import { statusCodeLabel } from "@/lib/statusCodeLabels";
import { TrackScoreboardPanel } from "../TrackScoreboardPanel";
import { ExecutionBacktestPanel } from "../ExecutionBacktestPanel";

vi.mock("@/components/charts/TrackScoreboardChart", () => ({ TrackScoreboardChart: () => null }));
vi.mock("@/components/prediction/TrackScoreboardReplaySection", () => ({ TrackScoreboardReplaySection: () => null }));

const RAW = /[a-z]+_[a-z]+_[a-z]+/;
const textOf = (r: unknown) => render(<TrackScoreboardPanel report={r as IndexTrackScoreboardReport} />).container.textContent ?? "";

describe("status codes are shown as words", () => {
  it("labels the scoreboard's live note and a track's unavailable reason", () => {
    const t = textOf({
      status: "ok", eval_count: 0, tracks: {}, combiners: {},
      live_enrichment_note: "hub_index_research_unavailable",
      live: { forecast_tracks: { macro_only: { available: false, provenance: { reason: "deferred_phase3_gate_passed" } } } },
    });
    expect(t).toContain("No saved index research yet — use Run analysis");
    expect(t).toContain("held back although it passed the accuracy gate");
    expect(t).not.toContain("hub_index_research_unavailable");
  });

  it("labels the message of a scoreboard that could not be built", () => {
    const t = textOf({ status: "error", message: "no_factor_history" });
    expect(t).toContain("no factor history is stored yet");
  });

  it("labels the execution backtest's refusal", async () => {
    vi.spyOn(api, "getIndexExecutionBacktest").mockResolvedValue({ status: "error", message: "too_few_non_overlapping_eval_rows" } as never);
    const { container } = render(<ExecutionBacktestPanel />);
    await waitFor(() => expect(container.textContent).toContain("too few separate evaluation windows"));
    expect(container.textContent).not.toMatch(RAW);
  });

  it("turns an unknown code into words and leaves a sentence alone", () => {
    expect(statusCodeLabel("some_new_code")).toBe("some new code");
    expect(statusCodeLabel("Set INDEX_PREDICTION_LAB_ENABLED=1 first")).toBe("Set INDEX_PREDICTION_LAB_ENABLED=1 first");
  });
});
