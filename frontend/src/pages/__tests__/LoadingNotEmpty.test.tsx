import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentBoard } from "@/pages/AgentBoard";
import { PositionsBoard } from "@/pages/PositionsBoard";
import { PaperTrading } from "@/pages/PaperTrading";
import { Portfolio } from "@/pages/Portfolio";
import { api, paperApi } from "@/lib/api";

const hang = () => new Promise<never>(() => {});

describe("a read still out, or failed, is not an empty list", () => {
  afterEach(() => vi.restoreAllMocks());

  for (const [name, Page] of [["Positions", PositionsBoard], ["Agent Board", AgentBoard]] as const) {
    it(`${name} picker says loading, then not loaded - never "No agents"`, async () => {
      let fail!: (e: Error) => void;
      vi.spyOn(api, "listAutonomousAgents").mockReturnValue(new Promise((_, reject) => { fail = reject; }));
      render(<MemoryRouter><Page /></MemoryRouter>);
      expect(screen.getByRole("option", { name: "Loading agents…" })).toBeInTheDocument();
      expect(screen.queryByRole("option", { name: "No agents" })).toBeNull();
      fail(new Error("boom"));
      expect(await screen.findByRole("option", { name: "Agents not loaded" })).toBeInTheDocument();
      expect(screen.queryByRole("option", { name: "No agents" })).toBeNull();
    });
  }

  it("Paper trading says it is loading while the account list hangs", () => {
    vi.spyOn(paperApi, "list").mockImplementation(hang);
    render(<MemoryRouter><PaperTrading /></MemoryRouter>);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
  });

  it("Paper trading distinguishes a successfully loaded empty account list", async () => {
    vi.spyOn(paperApi, "list").mockResolvedValue([]);
    render(<MemoryRouter><PaperTrading /></MemoryRouter>);
    expect(await screen.findByText("No paper accounts to show.")).toBeInTheDocument();
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
  });

  it("Portfolio says it is loading while its reads hang", () => {
    vi.spyOn(api, "getPortfolio").mockImplementation(hang);
    vi.spyOn(api, "getPortfolioHistory").mockImplementation(hang);
    vi.spyOn(api, "getPortfolioSettings").mockImplementation(hang);
    render(<MemoryRouter><Portfolio /></MemoryRouter>);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
  });
});
