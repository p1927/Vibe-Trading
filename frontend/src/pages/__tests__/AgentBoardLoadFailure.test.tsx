import { act, fireEvent, render, screen } from "@testing-library/react";
import { vi } from "vitest";
import { AgentBoard } from "../AgentBoard";
import { api } from "@/lib/api";

function stubQueues() {
  vi.spyOn(api, "getAppliedWeightProposals").mockResolvedValue({ proposals: [] } as never);
  vi.spyOn(api, "getPendingRetrainProposals").mockResolvedValue({ proposals: [] } as never);
  vi.spyOn(api, "getLearningActivity").mockResolvedValue({ entries: [] } as never);
}

describe("AgentBoard failed reads", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("never claims there is nothing when the read failed, and Refresh retries the agent list", async () => {
    stubQueues();
    const list = vi.spyOn(api, "listAutonomousAgents").mockRejectedValue(new Error("boom"));
    vi.spyOn(api, "getPendingWeightProposals").mockRejectedValue(new Error("down"));
    render(<AgentBoard />);
    expect(await screen.findByText(/Failed to load agents: boom/)).toBeInTheDocument();
    expect(screen.getByText(/Failed to load pending weight proposals: down/)).toBeInTheDocument();
    expect(screen.queryByText(/No autonomous agents exist yet/)).not.toBeInTheDocument();
    expect(screen.queryByText(/No pending weight proposals/)).not.toBeInTheDocument();

    list.mockResolvedValue({ agents: [] } as never);
    fireEvent.click(screen.getByRole("button", { name: "Refresh now" }));
    expect(await screen.findByText(/No autonomous agents exist yet/)).toBeInTheDocument();
    expect(screen.queryByText(/Failed to load agents/)).not.toBeInTheDocument();
  });

  it("drops a proposal read error once the next poll succeeds", async () => {
    vi.useFakeTimers();
    stubQueues();
    vi.spyOn(api, "listAutonomousAgents").mockResolvedValue({ agents: [] } as never);
    vi.spyOn(api, "getPendingWeightProposals")
      .mockRejectedValueOnce(new Error("blip"))
      .mockResolvedValue({ proposals: [] } as never);
    render(<AgentBoard />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByText(/blip/)).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.queryByText(/blip/)).not.toBeInTheDocument();
    expect(screen.getByText(/No pending weight proposals/)).toBeInTheDocument();
  });
});
