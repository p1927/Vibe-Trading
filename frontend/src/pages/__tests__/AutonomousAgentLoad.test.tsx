import { act, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";
import { Autonomous } from "../Autonomous";
import { api } from "@/lib/api";

vi.mock("@/pages/Agent", () => ({ Agent: () => null }));

const agent = (id: string) => ({ id, name: `Agent ${id}`, status: "running", symbols: ["NIFTY"] }) as never;

function open(id: string) {
  const router = createMemoryRouter([{ path: "/autonomous", element: <Autonomous /> }], {
    initialEntries: [`/autonomous?agent=${id}&session=s`],
  });
  render(<RouterProvider router={router} />);
  return router;
}

describe("Autonomous agent page load", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("shows the agent from the first answer, without waiting for the next poll", async () => {
    vi.useFakeTimers();
    vi.spyOn(api, "getAutonomousAgent").mockImplementation((async (id: string) => agent(id)) as never);
    open("a");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByText("Agent a")).toBeInTheDocument();
    expect(api.getAutonomousAgent).toHaveBeenCalledTimes(1);
  });

  it("a poll in flight for the previous agent neither overwrites the new one nor keeps polling", async () => {
    vi.useFakeTimers();
    let release: () => void = () => {};
    let callsForA = 0;
    vi.spyOn(api, "getAutonomousAgent").mockImplementation(((id: string) => {
      if (id === "a" && ++callsForA === 2) return new Promise((resolve) => (release = () => resolve(agent("a"))));
      return Promise.resolve(agent(id));
    }) as never);
    const router = open("a");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000); // the first poll of "a" is now in flight
    });
    await act(async () => {
      await router.navigate("/autonomous?agent=b&session=s");
    });
    await act(async () => {
      release();
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.getByText("Agent b")).toBeInTheDocument();
    expect(screen.queryByText("Agent a")).not.toBeInTheDocument();
    expect(callsForA).toBe(2);
  });
});

describe("Create agent", () => {
  it("makes one draft however fast the button is clicked", async () => {
    vi.spyOn(api, "listAutonomousAgents").mockResolvedValue({ agents: [] } as never);
    const create = vi.spyOn(api, "createDraftAutonomousAgent").mockReturnValue(new Promise(() => {}) as never);
    const router = createMemoryRouter([{ path: "/autonomous", element: <Autonomous /> }], {
      initialEntries: ["/autonomous"],
    });
    render(<RouterProvider router={router} />);
    const button = await screen.findByRole("button", { name: /Create agent/ });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(create).toHaveBeenCalledTimes(1);
  });
});
