import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { vi } from "vitest";
import { AgentBoard } from "../AgentBoard";
import { PositionsBoard } from "../PositionsBoard";
import { AutonomousAgentHub } from "@/components/autonomous/AutonomousAgentHub";
import { api } from "@/lib/api";

// jsdom lays nothing out: these pin the classes that keep a long agent name inside a 390px screen.
const never = () => new Promise<never>(() => {});

describe("agent pages at phone width", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(never));
    vi.spyOn(api, "listAutonomousAgents").mockImplementation(never as never);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([["positions", PositionsBoard], ["agent board", AgentBoard]])(
    "%s: the agent picker shrinks and its row wraps",
    (_name, Page) => {
      render(<MemoryRouter><Page /></MemoryRouter>);
      const picker = screen.getAllByRole("combobox")[0];
      expect(picker).toHaveClass("min-w-0");
      expect(picker.parentElement).toHaveClass("min-w-0", "max-w-full");
      expect(picker.parentElement?.parentElement).toHaveClass("flex-wrap");
    },
  );

  it("the hub's one-column grid cannot grow past the screen", () => {
    render(<MemoryRouter><AutonomousAgentHub onCreateAgent={() => {}} /></MemoryRouter>);
    expect(screen.getByRole("button", { name: /Create agent/ }).parentElement).toHaveClass("grid-cols-1");
  });
});
