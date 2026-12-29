import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import "@/i18n";
import { api } from "@/lib/api";
import { PredictionScheduledJobsPanel } from "../PredictionScheduledJobsPanel";

describe("prediction panels after a failed load", () => {
  it("say unknown, not 'not registered' or OFF", async () => {
    vi.spyOn(api, "getIndexPredictionJobs").mockRejectedValue(new Error("Cannot reach the API server."));
    render(<MemoryRouter><PredictionScheduledJobsPanel /></MemoryRouter>);

    expect(await screen.findByText("Cannot reach the API server.")).toBeTruthy();
    expect(screen.getByText(/Index jobs:/).textContent).toBe("Index jobs: unknown");
    expect(screen.getByText(/Live monitor:/).textContent).toBe("Live monitor: unknown");
    expect(screen.queryByText(/checking/)).toBeNull();
  });
});
