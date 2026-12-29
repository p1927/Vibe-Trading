import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

/* A run started for one recipe must not stream into the panel after the recipe changed. */
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getForecastEngineRuns: vi.fn().mockResolvedValue({ runs: [] }),
      startForecastEngineRun: vi.fn(),
      streamForecastEngineRunJob: vi.fn(),
    },
  };
});

import { api } from "@/lib/api";
import { ForecastEngineRunPanel } from "../ForecastEngineRunPanel";

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

describe("ForecastEngineRunPanel", () => {
  it("drops a run whose start answers after the recipe changed", async () => {
    let answer!: (value: unknown) => void;
    mocked.startForecastEngineRun.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const view = render(<ForecastEngineRunPanel recipe="a" />);
    fireEvent.change(screen.getByLabelText("Run start date"), { target: { value: "2026-01-01" } });
    fireEvent.change(screen.getByLabelText("Run end date"), { target: { value: "2026-02-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    view.rerender(<ForecastEngineRunPanel recipe="b" />);
    await act(async () => answer({ job_id: "j1", job_status: "running" }));
    expect(mocked.streamForecastEngineRunJob).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Run" })).toBeInTheDocument();
  });
});
