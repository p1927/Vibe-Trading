import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";
import { Autonomous } from "../Autonomous";
import { api, type AutonomousAgentInstance } from "@/lib/api";

// Journey J-SEAM-004 (CORE): the autonomous agents UI. The list, start/stop, and a state shown truthfully: a
// queued, blocked or rejected agent never looks done or healthy. Fake agents behind a fake server that holds
// their state; nothing reaches a network or a broker.

vi.mock("@/pages/Agent", () => ({ Agent: () => null }));

type Agent = AutonomousAgentInstance;

function fakeAgent(id: string, over: Partial<Agent> = {}): Agent {
  return {
    id,
    name: `Agent ${id}`,
    status: "running",
    symbols: ["NIFTY"],
    bootstrap_status: "done",
    vibe_session_id: `s-${id}`,
    runtime: { scheduler_health: "ok", nautilus_state: "node_on" },
    ...over,
  } as Agent;
}

/** The one store the fake server reads and writes, so the screen is checked against what was really changed. */
function fakeServer(initial: Agent[]) {
  const rows = new Map(initial.map((a) => [a.id, a]));
  const set = (id: string, over: Partial<Agent>) => rows.set(id, { ...rows.get(id)!, ...over });
  let halted = false;
  const calls = {
    list: vi.spyOn(api, "listAutonomousAgents").mockImplementation(async () => ({ agents: [...rows.values()] }) as never),
    pause: vi.spyOn(api, "pauseAutonomousAgent").mockImplementation((async (id: string) => {
      set(id, { status: "paused", pause_reason: "user" });
      return { status: "ok" };
    }) as never),
    resume: vi.spyOn(api, "resumeAutonomousAgent").mockImplementation((async (id: string) => {
      set(id, { status: "running", pause_reason: null, trading_halted: false });
      return { status: "ok" };
    }) as never),
    halt: vi.spyOn(api, "haltLive").mockImplementation((async () => {
      halted = true;
      return { halted: true };
    }) as never),
  };
  vi.spyOn(api, "getLiveStatus").mockImplementation(async () => ({ global_halted: halted, brokers: [] }) as never);
  return { rows, calls };
}

function open() {
  const router = createMemoryRouter([{ path: "/autonomous", element: <Autonomous /> }], {
    initialEntries: ["/autonomous"],
  });
  render(<RouterProvider router={router} />);
}

const card = async (name: string) => (await screen.findByText(name)).closest("div.rounded-xl") as HTMLElement;
const statusDot = (el: HTMLElement) => el.querySelector("span.rounded-full") as HTMLElement;
const expand = (el: HTMLElement) => fireEvent.click(within(el).getByRole("button", { name: "More" }));

describe("J-SEAM-004: autonomous agents UI", () => {
  beforeEach(() => {
    // No request may leave the test: an unfaked call is a failure, not a real order.
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("unfaked request"))));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("lists every agent with its own state and mode", async () => {
    fakeServer([
      fakeAgent("run"),
      fakeAgent("live", { constraints: { mode: "live" } as never }),
      fakeAgent("off", { status: "paused", pause_reason: "user" }),
      fakeAgent("end", { status: "stopped" }),
      fakeAgent("new", { status: "draft", bootstrap_status: null }),
    ]);
    open();
    expect(await card("Agent run")).toHaveTextContent("NIFTY · running · paper");
    expect(statusDot(await card("Agent run"))).toHaveClass("bg-emerald-500");
    expect(await card("Agent live")).toHaveTextContent("running · LIVE");
    expect(await card("Agent off")).toHaveTextContent("paused");
    expect(await card("Agent end")).toHaveTextContent("stopped");
    expect(await card("Agent new")).toHaveTextContent("Draft · tap to continue setup");
    expect(screen.getAllByText(/^Agent /)[0]).toHaveTextContent("Agent new"); // drafts first
  });

  it("a list that cannot be read is an error with Retry, never 'no agents'", async () => {
    const list = vi.spyOn(api, "listAutonomousAgents").mockRejectedValue(new Error("server down"));
    vi.spyOn(api, "getLiveStatus").mockResolvedValue({ global_halted: false, brokers: [] } as never);
    open();
    expect(await screen.findByText("server down")).toBeInTheDocument();
    expect(screen.queryByText(/No agents yet/)).not.toBeInTheDocument();
    list.mockResolvedValue({ agents: [] } as never);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/No agents yet/)).toBeInTheDocument();
  });

  it("stops and starts one agent, and shows what the server then holds", async () => {
    const { rows, calls } = fakeServer([fakeAgent("a"), fakeAgent("b")]);
    open();
    const a = await card("Agent a");
    expand(a);
    fireEvent.click(within(a).getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(a).toHaveTextContent("paused"));
    expect(rows.get("a")!.status).toBe("paused");
    expect(await card("Agent b")).toHaveTextContent("running");

    fireEvent.click(within(a).getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(a).toHaveTextContent("running"));
    expect(calls.resume).toHaveBeenCalledTimes(1);
    expect(rows.get("a")!.status).toBe("running");
  });

  it("a refused stop leaves the agent shown running", async () => {
    const { calls } = fakeServer([fakeAgent("a")]);
    calls.pause.mockRejectedValue(new Error("refused"));
    open();
    const a = await card("Agent a");
    expand(a);
    fireEvent.click(within(a).getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(calls.list.mock.calls.length).toBeGreaterThan(1)); // re-read after the failure
    expect(a).toHaveTextContent("running");
    expect(a).not.toHaveTextContent("paused");
    expect(within(a).getByRole("button", { name: "Pause" })).toBeInTheDocument();
  });

  it("Halt all asks first, then turns the kill switch on and says so", async () => {
    const { calls } = fakeServer([fakeAgent("a")]);
    open();
    await card("Agent a");
    fireEvent.click(screen.getByRole("button", { name: "Halt all agents" }));
    expect(calls.halt).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Halt all" }));
    });
    expect(await screen.findByText("Global kill switch on")).toBeInTheDocument();
  });

  it.each([
    ["queued for its first turn", { bootstrap_status: "pending" }, "starting"],
    ["queued for the owner's approval", { bootstrap_status: "awaiting_plan_approval" }, "awaiting plan approval"],
    ["its plan rejected", { bootstrap_status: "plan_rejected" }, "plan rejected"],
    ["blocked by a trading halt", { trading_halted: true, trading_halt_reason: "daily loss" }, "trading halted"],
    ["blocked on infrastructure", { status: "paused", pause_reason: "infra" }, "waiting for infra"],
    ["blocked by a failed start", { bootstrap_status: "failed", bootstrap_error: "no chain" }, "bootstrap failed"],
  ] as [string, Partial<Agent>, string][])("an agent %s says so and never looks healthy or done", async (_, over, words) => {
    fakeServer([fakeAgent("x", over)]);
    open();
    const x = await card("Agent x");
    expect(x.querySelector("p.text-xs")).toHaveTextContent(words);
    expect(statusDot(x)).not.toHaveClass("bg-emerald-500");
    expect(x).not.toHaveTextContent(/\b(done|complete|filled)\b/i);
  });

  it("orders nobody can account for and open problems are counted on the card", async () => {
    fakeServer([
      fakeAgent("x", {
        last_decision: { decision: "SKIP" },
        runtime: { scheduler_health: "ok", unconfirmed_orders: 2, open_problems: 1 } as never,
      }),
    ]);
    open();
    const x = await card("Agent x");
    expect(x).toHaveTextContent("2 unconfirmed order(s)");
    expect(x).toHaveTextContent("1 open problem(s)");
    expect(x).toHaveTextContent("last SKIP");
  });

  it("the opened agent's header says its plan was rejected, for an observe agent too", async () => {
    fakeServer([]);
    vi.spyOn(api, "getAutonomousAgent").mockResolvedValue(
      fakeAgent("x", { bootstrap_status: "plan_rejected", mandate_config: { agent_mode: "observe" } }) as never,
    );
    const router = createMemoryRouter([{ path: "/autonomous", element: <Autonomous /> }], {
      initialEntries: ["/autonomous?agent=x&session=s-x"],
    });
    render(<RouterProvider router={router} />);
    expect(await screen.findByText("plan rejected")).toBeInTheDocument();
  });
});
