import { render, screen, fireEvent } from "@testing-library/react";
import { AutonomousAgentCard } from "../AutonomousAgentCard";
import type { AutonomousAgentInstance } from "@/lib/api";

function baseAgent(overrides: Partial<AutonomousAgentInstance> = {}): AutonomousAgentInstance {
  return {
    id: "aa_test",
    name: "Test agent",
    status: "running",
    symbols: ["NIFTY"],
    ...overrides,
  };
}

describe("AutonomousAgentCard — last HOLD decision display", () => {
  it("renders the HOLD rationale and next_check conditions once expanded", () => {
    const agent = baseAgent({
      last_decision: {
        decision: "HOLD",
        confidence: 62,
        rationale: "Hold flat and let the existing watch stand.",
        next_check: {
          conditions: ["NIFTY move 0.5%", "thesis break"],
          min_recheck_sec: 900,
        },
      },
    });

    render(<AutonomousAgentCard agent={agent} onOpen={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /more/i }));

    expect(screen.getByText(/Hold flat and let the existing watch stand\./)).toBeInTheDocument();
    expect(screen.getByText(/NIFTY move 0\.5%, thesis break/)).toBeInTheDocument();
    expect(screen.getByText(/min 15m/)).toBeInTheDocument();
  });

  it("does not render a next_check block for a non-HOLD decision", () => {
    const agent = baseAgent({
      last_decision: {
        decision: "ENTER",
        confidence: 80,
        rationale: "Entering on breakout confirmation.",
        next_check: { conditions: ["should not show"], min_recheck_sec: 60 },
      },
    });

    render(<AutonomousAgentCard agent={agent} onOpen={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /more/i }));

    expect(screen.queryByText(/should not show/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Next check:/)).not.toBeInTheDocument();
  });

  it("does not render a next_check block when the HOLD decision has no watch_spec rules", () => {
    const agent = baseAgent({
      last_decision: {
        decision: "HOLD",
        rationale: "No active watch conditions.",
        next_check: null,
      },
    });

    render(<AutonomousAgentCard agent={agent} onOpen={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /more/i }));

    expect(screen.queryByText(/Next check:/)).not.toBeInTheDocument();
  });
});

describe("AutonomousAgentCard — status dot", () => {
  it.each([
    [{ scheduler_health: "ok", nautilus_state: "node_on" }, false],
    [{ scheduler_health: "stale", nautilus_state: "node_on" }, true],
    [{ scheduler_health: "ok", nautilus_state: "stale" }, true],
    [{ scheduler_health: "ok", nautilus_state: "stale", nautilus_watch_enabled: false }, false],
  ])("a running agent with %j is amber: %s", (runtime, amber) => {
    const { container } = render(<AutonomousAgentCard agent={baseAgent({ runtime } as never)} onOpen={() => {}} />);
    expect(container.querySelector(".rounded-full.h-2")!.classList.contains("bg-amber-500")).toBe(amber);
  });
});

it("says when a held position's stops are not active", () => {
  render(
    <AutonomousAgentCard
      agent={{ id: "a", name: "n", status: "running", symbols: ["NIFTY"], runtime: { stops: { state: "not_armed", headline: "STOPS NOT ACTIVE", rows: [] } } } as never}
      onOpen={() => {}}
    />,
  );
  expect(screen.getByText("STOPS NOT ACTIVE")).toBeInTheDocument();
});

it("says a pause came from a restart", () => {
  render(<AutonomousAgentCard agent={baseAgent({ status: "paused", pause_reason: "restart" })} onOpen={() => {}} />);
  expect(screen.getByText(/paused by a restart/)).toBeTruthy();
});

it("shows legs the agent holds that its position count leaves out", () => {
  const runtime = { open_positions: 0, held_not_booked: 2 };
  render(<AutonomousAgentCard agent={baseAgent({ runtime } as never)} onOpen={() => {}} />);
  expect(screen.getByText(/2 leg\(s\) held, not booked yet/)).toBeTruthy();
});

it("says what went wrong, not only how many problems there are", () => {
  const runtime = { problems: ["Your agent: 2 of 4 ENTER legs did not go through."] };
  render(<AutonomousAgentCard agent={baseAgent({ runtime } as never)} onOpen={() => {}} />);
  expect(screen.getByText(/2 of 4 ENTER legs did not go through/)).toBeTruthy();
});
