import { render, screen } from "@testing-library/react";
import { StackHealthStrip } from "../AutonomousAgentHub";
import type { AutonomousStackHealth } from "@/lib/api";

function baseHealth(overrides: Partial<AutonomousStackHealth> = {}): AutonomousStackHealth {
  return {
    scheduler_health: "ok",
    nautilus_watch_enabled: false,
    agent_trading_enabled: true,
    ...overrides,
  };
}

describe("StackHealthStrip — tradability reason", () => {
  it("renders cannot_trade_reason with the broker reconnect hint when the broker session is dead", () => {
    render(
      <StackHealthStrip
        health={baseHealth({ can_trade: false, cannot_trade_reason: "broker_session_dead" })}
      />,
    );

    expect(screen.getByText(/broker session dead/)).toBeInTheDocument();
    expect(screen.getByText(/log in to the broker in the OpenAlgo UI/)).toBeInTheDocument();
  });

  it("says OpenAlgo is not responding, not a token problem, when it is unreachable", () => {
    render(
      <StackHealthStrip
        health={baseHealth({ can_trade: false, cannot_trade_reason: "openalgo_unreachable" })}
      />,
    );

    expect(screen.getByText(/OpenAlgo is not responding/)).toBeInTheDocument();
    expect(screen.queryByText(/pasted/)).not.toBeInTheDocument();
  });

  it("does not render a cannot-trade chip when can_trade is true", () => {
    render(<StackHealthStrip health={baseHealth({ can_trade: true, cannot_trade_reason: null })} />);

    expect(screen.queryByText(/cannot trade/)).not.toBeInTheDocument();
  });

  it("says trading is on, not live: a paper stack has it enabled too", () => {
    render(<StackHealthStrip health={baseHealth()} />);

    expect(screen.getByText(/trading on/)).toBeInTheDocument();
    expect(screen.queryByText(/trading live/)).not.toBeInTheDocument();
  });

  it("never says trading is on when the halt state cannot be read", () => {
    render(<StackHealthStrip health={baseHealth({ agent_trading_enabled: null })} />);

    expect(screen.getByText(/trading halt state unknown/)).toBeInTheDocument();
    expect(screen.queryByText(/trading (on|off)/)).not.toBeInTheDocument();
  });
});

describe("StackHealthStrip — phone alerts", () => {
  it("says when alerts are not reaching the owner, and stays quiet when they are", () => {
    const { rerender } = render(
      <StackHealthStrip health={baseHealth({ phone_alerts: { ok: false, problem: "No alert channel is ready.", unsent: 2 } })} />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("NOT reaching you: No alert channel is ready. (2 waiting)");

    rerender(<StackHealthStrip health={baseHealth({ phone_alerts: { ok: true, problem: null, unsent: 0 } })} />);
    expect(screen.queryByText(/phone alerts/)).not.toBeInTheDocument();
  });
});
