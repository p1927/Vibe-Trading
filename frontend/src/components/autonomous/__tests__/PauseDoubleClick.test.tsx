import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { vi } from "vitest";
import { AutonomousAgentHub } from "../AutonomousAgentHub";
import { api } from "@/lib/api";

describe("Autonomous hub agent card", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends one pause for a double click, and another once the first has finished", async () => {
    const agent = { id: "a", name: "Agent A", status: "running", symbols: [] };
    vi.spyOn(api, "getLiveStatus").mockResolvedValue({ global_halted: false, brokers: [] } as never);
    vi.spyOn(api, "listAutonomousAgents").mockResolvedValue({ agents: [agent] } as never);
    let release: (v: unknown) => void = () => {};
    const pause = vi
      .spyOn(api, "pauseAutonomousAgent")
      .mockImplementation((() => new Promise((resolve) => (release = resolve))) as never);
    render(<MemoryRouter><AutonomousAgentHub onCreateAgent={() => {}} /></MemoryRouter>);
    fireEvent.click(await screen.findByText("More"));
    const button = screen.getByRole("button", { name: "Pause" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(pause).toHaveBeenCalledTimes(1);
    await act(async () => release({}));
    fireEvent.click(button);
    expect(pause).toHaveBeenCalledTimes(2);
  });
});
