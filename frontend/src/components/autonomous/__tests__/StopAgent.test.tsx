import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { toast } from "sonner";
import { vi } from "vitest";
import { AutonomousAgentHub } from "../AutonomousAgentHub";
import { api } from "@/lib/api";

describe("stopping an agent for good", () => {
  afterEach(() => vi.restoreAllMocks());

  async function mount(status: string) {
    vi.spyOn(api, "listAutonomousAgents").mockResolvedValue({
      agents: [{ id: "aa_1", name: "Alpha", status, symbols: ["NIFTY"] }],
    } as never);
    vi.spyOn(api, "getLiveStatus").mockResolvedValue({ global_halted: false } as never);
    render(
      <MemoryRouter>
        <AutonomousAgentHub onCreateAgent={() => {}} />
      </MemoryRouter>,
    );
    await screen.findByText("Alpha");
    fireEvent.click(screen.getByRole("button", { name: "More" }));
  }

  it("says positions stay open before it asks, and only a yes sends it", async () => {
    const stop = vi.spyOn(api, "stopAutonomousAgent").mockResolvedValue({ status: "ok", notice: "Its stops are still watched." } as never);
    const info = vi.spyOn(toast, "info");
    await mount("running");

    fireEvent.click(screen.getByRole("button", { name: "Stop for good" }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveTextContent("does NOT close positions");
    expect(dialog).toHaveTextContent("cannot be resumed");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(stop).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Stop for good" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Stop agent" }));
    await vi.waitFor(() => expect(info).toHaveBeenCalledWith("Its stops are still watched."));
    expect(stop).toHaveBeenCalledExactlyOnceWith("aa_1");
  });

  it("is not offered for an agent already stopped", async () => {
    await mount("stopped");
    expect(screen.queryByRole("button", { name: "Stop for good" })).not.toBeInTheDocument();
  });
});
