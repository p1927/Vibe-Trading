import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { toast } from "sonner";
import { vi } from "vitest";
import { AutonomousAgentHub } from "../AutonomousAgentHub";
import { ApiError, api } from "@/lib/api";
import { useConnectionStore } from "@/stores/connection";

// D929: while the server is lost, closing stays as reachable as Halt; delete and clear-all stay blocked.
describe("closing positions while the server is lost", () => {
  afterEach(() => {
    useConnectionStore.setState({ lostSince: null });
    vi.restoreAllMocks();
  });

  async function mount() {
    vi.spyOn(api, "listAutonomousAgents").mockResolvedValue({
      agents: [{ id: "aa_1", name: "Alpha", status: "running", symbols: ["NIFTY"] }],
    } as never);
    vi.spyOn(api, "getLiveStatus").mockResolvedValue({ global_halted: false } as never);
    render(
      <MemoryRouter>
        <AutonomousAgentHub onCreateAgent={() => {}} />
      </MemoryRouter>,
    );
    await screen.findByText("Alpha");
    act(() => useConnectionStore.setState({ lostSince: Date.now() }));
  }

  const confirmIn = (name: string) => within(screen.getByRole("alertdialog")).getByRole("button", { name });

  async function closeAll() {
    fireEvent.click(screen.getByRole("button", { name: "Close all positions" }));
    fireEvent.click(confirmIn("Close all positions"));
  }

  it("keeps Clear all blocked, sends a close, and reports no success without a confirmed flat reply", async () => {
    const clear = vi.spyOn(api, "clearAllAutonomousAgents");
    const close = vi.spyOn(api, "closeAgentPositions").mockRejectedValueOnce(new ApiError("no reply", 0));
    const success = vi.spyOn(toast, "success");
    const error = vi.spyOn(toast, "error");
    const warning = vi.spyOn(toast, "warning");
    await mount();

    fireEvent.click(screen.getByRole("button", { name: "Clear all agents" }));
    expect(confirmIn("Clear all")).toBeDisabled();
    fireEvent.click(confirmIn("Cancel"));
    expect(clear).not.toHaveBeenCalled();

    await closeAll();
    await waitFor(() => expect(error).toHaveBeenCalledWith("no reply", expect.anything()));

    close.mockResolvedValueOnce({ status: "partial", agents: { aa_1: { status: "partial", remaining_positions: null, error: null } } });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    await closeAll();
    await waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringContaining("UNKNOWN, not flat"), expect.anything()));
    expect(success).not.toHaveBeenCalled();
  });

  it("closes one agent from its card", async () => {
    const close = vi
      .spyOn(api, "closeAgentPositions")
      .mockResolvedValue({ status: "ok", agents: { aa_1: { status: "ok", remaining_positions: 0, error: null } } });
    const success = vi.spyOn(toast, "success");
    await mount();
    fireEvent.click(screen.getByRole("button", { name: /more/i }));
    fireEvent.click(screen.getByRole("button", { name: "Close positions" }));
    fireEvent.click(confirmIn("Close positions"));
    await waitFor(() => expect(close).toHaveBeenCalledWith("aa_1"));
    await waitFor(() => expect(success).toHaveBeenCalled());
  });
});
