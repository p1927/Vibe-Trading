import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { TrackScoreboardProgressPanel } from "@/components/prediction/TrackScoreboardProgressPanel";
import { TrackScoreboardReplaySection } from "@/components/prediction/TrackScoreboardReplaySection";

const report = { status: "empty", needs_refresh: true, schema_version: 6, combiners: {} };

describe("a hub with no scoreboard yet", () => {
  it("says nothing was computed, not that a cache is stale", () => {
    render(
      <>
        <TrackScoreboardReplaySection horizonDays={14} report={report} />
        <TrackScoreboardProgressPanel open loading={false} recomputing={false} startedAt={null} report={report} horizonDays={14} />
      </>,
    );
    expect(screen.getByTestId("backtest-replay-stale").textContent).toContain("no scoreboard has been computed yet");
    expect(document.body.textContent).not.toMatch(/stale/i);
    expect(screen.getByText("Run recompute to score combiners.")).toBeTruthy();
  });
});
