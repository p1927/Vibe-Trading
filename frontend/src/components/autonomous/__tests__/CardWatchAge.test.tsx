import { render, screen } from "@testing-library/react";
import { AutonomousAgentCard } from "../AutonomousAgentCard";

it("ages the last watch by the host clock, not the replay's sim instant", () => {
  render(
    <AutonomousAgentCard
      agent={{ id: "a", name: "A", status: "running", symbols: ["NIFTY"],
        last_watch_at: "2020-01-01T10:00:00+05:30", last_watch_wall_at: new Date().toISOString() } as never}
      onOpen={() => {}}
    />,
  );
  expect(screen.getByText("watch just now")).toBeInTheDocument();
});

describe("replay revision stamp", () => {
  it("shows the simulator's time, not an age against the wall clock", () => {
    render(<AutonomousAgentCard onOpen={() => {}} agent={{
      id: "aa", name: "a", status: "running", symbols: ["NIFTY"],
      last_watch_at: "2026-07-02T04:47:35Z", last_watch_wall_at: new Date().toISOString(),
      last_revision_at: "2026-07-02T04:48:09Z",
    }} />);
    expect(screen.getByText(/^revise 0?2 Jul 2026, 10:18 IST \(replay\)$/)).toBeInTheDocument();
  });
});

it("shows unconfirmed orders and open problems without opening the card, and nothing when there are none", () => {
  const agent = { id: "a", name: "A", status: "running", symbols: ["NIFTY"] };
  const { rerender } = render(
    <AutonomousAgentCard onOpen={() => {}} agent={{ ...agent, runtime: { unconfirmed_orders: 2, open_problems: 1 } } as never} />,
  );
  expect(screen.getByText("2 unconfirmed order(s)")).toBeInTheDocument();
  expect(screen.getByText("1 open problem(s)")).toBeInTheDocument();

  rerender(<AutonomousAgentCard onOpen={() => {}} agent={{ ...agent, runtime: { unconfirmed_orders: 0 } } as never} />);
  expect(screen.queryByText(/unconfirmed order|open problem/)).not.toBeInTheDocument();
});
