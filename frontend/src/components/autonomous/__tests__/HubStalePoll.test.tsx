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

  it("a slow earlier read cannot bring back an agent a newer read no longer has", async () => {
    vi.useFakeTimers();
    let release: (v: unknown) => void = () => {};
    const old = { agents: [{ id: "a", name: "Deleted agent", status: "running", symbols: [] }] };
    vi.spyOn(api, "getLiveStatus").mockResolvedValue({ global_halted: false, brokers: [] } as never);
    vi.spyOn(api, "listAutonomousAgents")
      .mockImplementationOnce((() => new Promise((resolve) => (release = resolve))) as never)
      .mockResolvedValue({ agents: [] } as never);
    render(<MemoryRouter><AutonomousAgentHub onCreateAgent={() => {}} /></MemoryRouter>);
    await act(async () => {
      window.dispatchEvent(new Event("autonomous-agents-refresh"));
      await vi.advanceTimersByTimeAsync(5_000);
    });
    await act(async () => {
      release(old);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.queryByText("Deleted agent")).not.toBeInTheDocument();
    expect(screen.getByText(/No agents yet/)).toBeInTheDocument();
  });

  it("a failed poll does not leave the last trading pill standing beside the error", async () => {
    vi.useFakeTimers();
    vi.spyOn(api, "getLiveStatus").mockResolvedValue({ global_halted: false, brokers: [] } as never);
    vi.spyOn(api, "listAutonomousAgents")
      .mockResolvedValueOnce({ agents: [], stack_health: { agent_trading_enabled: true } } as never)
      .mockRejectedValue(new Error("agents unreachable"));
    render(<MemoryRouter><AutonomousAgentHub onCreateAgent={() => {}} /></MemoryRouter>);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByText(/trading on/)).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(screen.getByText("agents unreachable")).toBeInTheDocument();
    expect(screen.queryByText(/trading on/)).not.toBeInTheDocument();
  });
});
