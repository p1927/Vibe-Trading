import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { vi } from "vitest";
import { AutonomousAgentHub } from "../AutonomousAgentHub";
import { api } from "@/lib/api";

describe("Autonomous hub polling", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("a slow earlier poll cannot bring back an agent a newer poll no longer has", async () => {
    vi.useFakeTimers();
    let release: (v: unknown) => void = () => {};
    const old = { agents: [{ id: "a", name: "Deleted agent", status: "running", symbols: [] }] };
    vi.spyOn(api, "getLiveStatus").mockResolvedValue({ global_halted: false, brokers: [] } as never);
    vi.spyOn(api, "listAutonomousAgents")
      .mockImplementationOnce((() => new Promise((resolve) => (release = resolve))) as never)
      .mockResolvedValue({ agents: [] } as never);
    render(<MemoryRouter><AutonomousAgentHub onCreateAgent={() => {}} /></MemoryRouter>);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await act(async () => {
      release(old);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.queryByText("Deleted agent")).not.toBeInTheDocument();
    expect(screen.getByText(/No agents yet/)).toBeInTheDocument();
  });
});
