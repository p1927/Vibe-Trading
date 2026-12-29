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
