import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AutonomousAgentHub } from "../AutonomousAgentHub";
import { api, orderOutcomeUnknown, ApiError } from "@/lib/api";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), info: vi.fn(), warning: vi.fn(), error: vi.fn(), message: vi.fn() } }));

describe("a lost reply to a write", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("does not say the server was unreachable for a write, and still does for a read", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))));
    await expect(api.pauseAutonomousAgent("a")).rejects.toThrow("may have received the request");
    await expect(api.listAutonomousAgents()).rejects.toThrow("Cannot reach the API server");
  });

  it("a gateway error on a basket is unknown; a refusal is not", () => {
    for (const status of [500, 504]) expect(orderOutcomeUnknown(new ApiError("x", status))).toContain("unknown");
    for (const status of [403, 503]) expect(orderOutcomeUnknown(new ApiError("x", status))).toBeNull();
  });

  it("a pause whose reply is lost re-reads the agents", async () => {
    vi.spyOn(api, "getLiveStatus").mockResolvedValue({ global_halted: false, brokers: [] } as never);
    const agent = (status: string) => ({ agents: [{ id: "a", name: "Momentum", status, symbols: [] }] }) as never;
    vi.spyOn(api, "listAutonomousAgents").mockResolvedValueOnce(agent("running")).mockResolvedValue(agent("paused"));
    vi.spyOn(api, "pauseAutonomousAgent").mockRejectedValue(new ApiError("connection lost", 0));
    render(<MemoryRouter><AutonomousAgentHub onCreateAgent={() => {}} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: "More" }));
    const pause = screen.getByRole("button", { name: "Pause" });
    fireEvent.click(pause);
    await waitFor(() => expect(screen.getByRole("button", { name: "Resume" })).toBeInTheDocument());
  });
});
