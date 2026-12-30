import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { vi } from "vitest";
import { AutonomousAgentHub } from "../AutonomousAgentHub";
import { AutonomousAgentCard } from "../AutonomousAgentCard";
import { api, type AutonomousAgentInstance } from "@/lib/api";
import { LIVE_STATUS_POLL_INTERVAL_MS } from "@/hooks/useLiveStatus";

// Lifting a halt is only ever done by a human after a second, explicit confirmation that says what is being
// cleared (D306: one confirm path - the Agent chat panel, the Hub banner and the agent card all use it).

describe("lifting a live-trading halt always needs the second confirmation", () => {
  afterEach(() => vi.restoreAllMocks());

  it("Hub global halt banner: Resume asks first, Keep halted leaves the halt, Yes resumes once", async () => {
    vi.spyOn(api, "listAutonomousAgents").mockResolvedValue({ agents: [] } as never);
    vi.spyOn(api, "getLiveStatus").mockResolvedValue({
      global_halted: true,
      brokers: [],
      halt: { by: "risk_engine", reason: "daily loss", tripped_at: "2026-10-15T04:00:00Z" },
    } as never);
    const resume = vi.spyOn(api, "resumeLive").mockResolvedValue({ halted: false } as never);
    render(<MemoryRouter><AutonomousAgentHub onCreateAgent={() => {}} /></MemoryRouter>);

    fireEvent.click(await screen.findByRole("button", { name: /Clear kill switch/ }));
    expect(resume).not.toHaveBeenCalled();
    expect(screen.getByText(/Clear the kill switch/)).toBeInTheDocument();
    expect(screen.getByTestId("halt-detail")).toHaveTextContent(/risk_engine/);

    fireEvent.click(screen.getByRole("button", { name: "Keep halted" }));
    expect(resume).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Clear kill switch/ }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, resume" }));
    await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
  });

  it("Hub with no OAuth runtime: Halt all agents asks first, then turns the kill switch on and shows it", async () => {
    vi.spyOn(api, "listAutonomousAgents").mockResolvedValue({ agents: [] } as never);
    let halted = false;
    vi.spyOn(api, "getLiveStatus").mockImplementation(async () => ({ global_halted: halted, brokers: [] }) as never);
    const halt = vi.spyOn(api, "haltLive").mockImplementation(async () => {
      halted = true;
      return { halted: true } as never;
    });
    render(<MemoryRouter><AutonomousAgentHub onCreateAgent={() => {}} /></MemoryRouter>);

    fireEvent.click(await screen.findByRole("button", { name: "Halt all agents" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent(/no agent places a new order.*Exits and loss checks still run/);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(halt).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Halt all agents" }));
    fireEvent.click(screen.getByRole("button", { name: "Halt all" }));
    expect(await screen.findByText("Global kill switch on")).toBeInTheDocument();
    expect(halt).toHaveBeenCalledTimes(1);
    expect(halt.mock.calls[0][1]).toBeUndefined(); // global, not one broker
    expect(screen.queryByRole("button", { name: "Halt all agents" })).toBeNull();
    expect(screen.getByRole("button", { name: /Clear kill switch/ })).toBeInTheDocument();
  });

  it("a halted snapshot that can no longer be read keeps Halt all agents on offer", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.spyOn(api, "listAutonomousAgents").mockResolvedValue({ agents: [] } as never);
      vi.spyOn(api, "getLiveStatus")
        .mockResolvedValueOnce({ global_halted: true, brokers: [] } as never)
        .mockRejectedValue(new Error("boom"));
      render(<MemoryRouter><AutonomousAgentHub onCreateAgent={() => {}} /></MemoryRouter>);
      await screen.findByText("Global kill switch on");
      expect(screen.queryByRole("button", { name: "Halt all agents" })).toBeNull();
      await vi.advanceTimersByTimeAsync(LIVE_STATUS_POLL_INTERVAL_MS);
      await screen.findByTestId("live-status-error");
      // The switch may have been cleared elsewhere since that read.
      expect(screen.getByRole("button", { name: "Halt all agents" })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  const agent = (overrides: Partial<AutonomousAgentInstance>) =>
    ({ id: "aa_1", name: "A", status: "paused", symbols: ["NIFTY"], ...overrides }) as AutonomousAgentInstance;

  it("agent card with a trading halt: Resume asks first and only the confirmation lifts it", () => {
    const onResume = vi.fn();
    render(<AutonomousAgentCard agent={agent({ trading_halted: true })} onOpen={() => {}} onResume={onResume} />);
    fireEvent.click(screen.getByRole("button", { name: /more/i }));
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(onResume).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Yes, resume" }));
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it("agent card that is only paused (no halt) still resumes with one click", () => {
    const onResume = vi.fn();
    render(<AutonomousAgentCard agent={agent({ trading_halted: false })} onOpen={() => {}} onResume={onResume} />);
    fireEvent.click(screen.getByRole("button", { name: /more/i }));
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(onResume).toHaveBeenCalledTimes(1);
  });
});

it("a stopped agent that was halted is not offered a Resume the server refuses", () => {
  const agent = { id: "aa_3", name: "C", status: "stopped", symbols: ["NIFTY"], trading_halted: true };
  render(<AutonomousAgentCard agent={agent as AutonomousAgentInstance} onOpen={() => {}} onResume={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: /more/i }));
  expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
  expect(screen.queryByText(/Resume lifts the halt/)).toBeNull();
});

it("a halted agent says so on the card face, not only inside More", () => {
  const agent = { id: "aa_2", name: "B", status: "running", symbols: ["NIFTY"], trading_halted: true };
  render(<AutonomousAgentCard agent={agent as AutonomousAgentInstance} onOpen={() => {}} />);
  expect(screen.getByText(/running · trading halted/)).toBeInTheDocument();
});

describe("the kill switch banner names the resting entry orders it leaves working", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    [[{ orderid: "42", symbol: "NIFTY31DEC3024000CE", action: "BUY", quantity: 65, pricetype: "LIMIT", price: 100 }], /can still fill.*BUY 65 NIFTY31DEC3024000CE LIMIT 100 \(order 42\)/],
    [null, /could not be read/],
  ])("orders %j", async (orders, text) => {
    vi.spyOn(api, "listAutonomousAgents").mockResolvedValue({ agents: [] } as never);
    vi.spyOn(api, "getLiveStatus").mockResolvedValue({ global_halted: true, brokers: [] } as never);
    vi.spyOn(api, "getRestingEntries").mockResolvedValue({ orders, order_book_url: "http://ui/?tab=openalgo" });
    render(<MemoryRouter><AutonomousAgentHub onCreateAgent={() => {}} /></MemoryRouter>);

    expect(await screen.findByTestId("resting-entries")).toHaveTextContent(text);
    expect(screen.getByRole("link")).toHaveAttribute("href", "http://ui/?tab=openalgo");
  });
});
