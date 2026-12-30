import { act, fireEvent, render, screen } from "@testing-library/react";
import { vi } from "vitest";
import { AutonomousAgentProposalCard } from "../AutonomousAgentProposalCard";
import type { AutonomousAgentProposal } from "@/lib/api";

function proposal(over: Partial<AutonomousAgentProposal> = {}): AutonomousAgentProposal {
  return { proposal_id: "aap_1", status: "ready", name: "Alpha", symbols: ["NIFTY"], ...over } as AutonomousAgentProposal;
}

describe("AutonomousAgentProposalCard", () => {
  afterEach(() => vi.useRealTimers());

  it("stops offering Confirm when the proposal expires while the card is open", () => {
    vi.useFakeTimers();
    render(<AutonomousAgentProposalCard proposal={proposal({ expires_at_ms: Date.now() + 60_000 })} onAdjust={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Confirm & start agent" }));
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(61_000); });
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirm & start agent" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Re-propose" })).toBeInTheDocument();
  });

  it("does not name an instrument the proposal has not settled", () => {
    const { rerender } = render(<AutonomousAgentProposalCard proposal={proposal()} onAdjust={() => {}} />);
    const instruments = () => screen.getByText("Instruments").nextElementSibling;
    expect(instruments()).toHaveTextContent("not set");
    const asked = proposal({ missing_fields: ["allowed_instruments"], mandate_config: { allowed_instruments: ["options"] } });
    rerender(<AutonomousAgentProposalCard proposal={asked} onAdjust={() => {}} />);
    expect(instruments()).toHaveTextContent("not set");
    rerender(<AutonomousAgentProposalCard proposal={proposal({ mandate_config: { allowed_instruments: ["options"] } })} onAdjust={() => {}} />);
    expect(instruments()).toHaveTextContent("Options");
  });
});
