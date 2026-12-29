import { render, screen } from "@testing-library/react";
import { AutonomousAgentCard } from "../AutonomousAgentCard";
import { AutonomousSessionEmptyState } from "../AutonomousSessionEmptyState";
import type { AutonomousAgentInstance } from "@/lib/api";

function agent(error: string): AutonomousAgentInstance {
  return {
    id: "aa_test",
    name: "Test agent",
    status: "paused",
    pause_reason: "user",
    symbols: ["NIFTY"],
    bootstrap_status: "failed",
    bootstrap_error: error,
    runtime: { scheduler_health: "bootstrap_failed" },
  } as AutonomousAgentInstance;
}

describe("a bootstrap stopped by a pause reads as interrupted, not failed", () => {
  it("card and session say interrupted", () => {
    const a = agent("bootstrap interrupted by user pause");
    const { container } = render(
      <>
        <AutonomousAgentCard agent={a} onOpen={() => {}} />
        <AutonomousSessionEmptyState agent={a} />
      </>,
    );
    expect(screen.getAllByText(/bootstrap interrupted/i).length).toBeGreaterThan(1);
    expect(container.textContent).not.toMatch(/bootstrap failed/i);
  });

  it("a real failure still says failed", () => {
    const { container } = render(<AutonomousAgentCard agent={agent("bootstrap timed out")} onOpen={() => {}} />);
    expect(container.textContent).toMatch(/bootstrap failed/);
  });
});
