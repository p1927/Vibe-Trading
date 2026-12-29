import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import "@/i18n";
import { api } from "@/lib/api";
import { PredictionScheduledJobsPanel } from "../PredictionScheduledJobsPanel";

describe("prediction scheduled jobs with a paused executor", () => {
  it("says it is paused and where to resume it, not to restart the API", async () => {
    vi.spyOn(api, "getIndexPredictionJobs").mockResolvedValue({
      jobs: [],
      env: {},
      master_scheduler_env_enabled: true,
      executor_is_running: false,
    } as never);
    render(<MemoryRouter><PredictionScheduledJobsPanel /></MemoryRouter>);

    expect(await screen.findByText(/executor is paused/)).toBeTruthy();
    expect(screen.getByText("Resume it on the Scheduler tab").getAttribute("href")).toBe("/scheduled");
    expect(screen.queryByText(/restart the API/)).toBeNull();
  });
});
