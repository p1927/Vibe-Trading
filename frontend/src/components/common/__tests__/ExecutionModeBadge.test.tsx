import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionModeBadge } from "@/components/common/ExecutionModeBadge";
import { orderModeNotice } from "@/hooks/useExecutionMode";

const getTradeExecutionMode = vi.fn();
vi.mock("@/lib/api", () => ({ api: { getTradeExecutionMode: () => getTradeExecutionMode() } }));

const paper = { mode: "paper", analyze_mode: true, paper_env: true };

describe("ExecutionModeBadge", () => {
  beforeEach(() => getTradeExecutionMode.mockReset());

  it("warns beside Paper when a live strategy run is active", async () => {
    getTradeExecutionMode.mockResolvedValue({ ...paper, live_strategy: true });
    render(<ExecutionModeBadge />);
    expect(await screen.findByText("A strategy is live")).toBeInTheDocument();
    expect(screen.getByText("Paper trading")).toBeInTheDocument();
  });

  it("says when the strategy status could not be read", async () => {
    getTradeExecutionMode.mockResolvedValue({ ...paper, live_strategy: null });
    render(<ExecutionModeBadge />);
    expect(await screen.findByText("Strategy status unknown")).toBeInTheDocument();
  });

  it("adds nothing when no strategy is live", async () => {
    getTradeExecutionMode.mockResolvedValue({ ...paper, live_strategy: false });
    render(<ExecutionModeBadge />);
    expect(await screen.findByText("Paper trading")).toBeInTheDocument();
    expect(screen.queryByText(/strategy/i)).not.toBeInTheDocument();
  });

  it("carries the warning into the confirm dialog notice", () => {
    expect(orderModeNotice({ ...paper, live_strategy: true })).toContain("A strategy is live");
  });
});
