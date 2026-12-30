import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { vi } from "vitest";
import { AdvisoryBoard } from "../AdvisoryBoard";
import { api } from "@/lib/api";

const candidate = (name: string) =>
  ({ name, net_ev_inr: 100, max_loss_inr: -50, base_score: 1, risk_reward_ratio: 2, payoff_samples: [], trajectory_band: [] }) as never;
const board = (name: string) =>
  ({ NIFTY: { confidence: { direction: "up", confidence: 0.6, is_stale: false }, candidates: [candidate(name)] } }) as never;

const renderBoard = () => render(<MemoryRouter><AdvisoryBoard /></MemoryRouter>);

describe("AdvisoryBoard live candidates", () => {
  afterEach(() => vi.restoreAllMocks());

  it("a slow earlier poll never overwrites the newer candidates", async () => {
    let releaseFirst: (v: unknown) => void = () => {};
    vi.spyOn(api, "getAdvisoryCandidates")
      .mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = resolve; }))
      .mockResolvedValue(board("Fresh Spread"));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }); // only the 60s poll tick is faked
    renderBoard();
    await waitFor(() => expect(api.getAdvisoryCandidates).toHaveBeenCalledTimes(1));
    act(() => { vi.advanceTimersByTime(60_000); }); // the next poll tick answers while the first is still pending
    vi.useRealTimers();
    expect(await screen.findByText("Fresh Spread")).toBeInTheDocument();
    releaseFirst(board("Stale Spread"));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText("Stale Spread")).not.toBeInTheDocument();
    expect(screen.getByText("Fresh Spread")).toBeInTheDocument();
  });

  it("a failed refresh never leaves an Approve button on the earlier candidates", async () => {
    vi.spyOn(api, "getAdvisoryCandidates")
      .mockResolvedValueOnce(board("Old Spread"))
      .mockRejectedValue(new Error("boom"));
    renderBoard();
    expect(await screen.findByText("Old Spread")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Refresh now" }));
    expect(await screen.findByText(/Failed to load live candidates/)).toBeInTheDocument();
    expect(screen.queryByText("Old Spread")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
  });
  it("a failed first load is not reported as an empty board", async () => {
    vi.spyOn(api, "getAdvisoryCandidates").mockRejectedValue(new Error("boom"));
    renderBoard();
    expect(await screen.findByText(/Failed to load live candidates\. boom/)).toBeInTheDocument();
    expect(screen.queryByText(/No advisory candidates/)).not.toBeInTheDocument();
  });

  it("an unpriced candidate is not called negative", async () => {
    const unpriced = { ...(candidate("Unpriced") as object), net_ev_inr: null };
    vi.spyOn(api, "getAdvisoryCandidates").mockResolvedValue(
      { NIFTY: { confidence: { direction: "up", confidence: 0.6, is_stale: false }, candidates: [unpriced] } } as never,
    );
    renderBoard();
    expect(await screen.findByText("Net EV unknown")).toBeInTheDocument();
    expect(screen.queryByText("Net EV negative")).not.toBeInTheDocument();
  });

  it("a double click on Approve & execute places the basket once", async () => {
    vi.spyOn(api, "getAdvisoryCandidates").mockResolvedValue(board("Iron Condor"));
    vi.spyOn(api, "prepareAdvisoryWidget").mockResolvedValue({ widget_id: "w1", orders: [{ symbol: "NIFTY" }] } as never);
    let finish: (v: unknown) => void = () => {};
    const exec = vi.spyOn(api, "executeTradeBasket").mockImplementation((() => new Promise((resolve) => { finish = resolve; })) as never);
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue({ mode: "live", analyze_mode: false, paper_env: false, live_allowed: true });
    renderBoard();
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText(/LIVE order: this reaches your broker with real money/)).toBeInTheDocument();
    await userEvent.dblClick(screen.getByRole("button", { name: "Approve & execute" }));
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0][0]).toMatchObject({ confirmed_mode: "live" });
    finish({ message: "ok", execution_mode: "paper" });
  });
  it("the confirm dialog lists the orders that will be sent", async () => {
    vi.spyOn(api, "getAdvisoryCandidates").mockResolvedValue(board("Iron Condor"));
    vi.spyOn(api, "prepareAdvisoryWidget").mockResolvedValue(
      { widget_id: "w1", orders: [{ action: "SELL", quantity: 75, symbol: "NIFTY30DEC2624000CE" }] } as never,
    );
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue({ mode: "paper", analyze_mode: true, paper_env: false, live_allowed: false });
    renderBoard();
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByRole("listitem")).toHaveTextContent(/SELL 75 units NIFTY30DEC2624000CE/));
  });

  it("an earlier Approve whose prepare answers last never replaces the later one", async () => {
    const two = ({ NIFTY: { confidence: { direction: "up", confidence: 0.6, is_stale: false },
      candidates: [candidate("First Spread"), candidate("Second Spread")] } }) as never;
    vi.spyOn(api, "getAdvisoryCandidates").mockResolvedValue(two);
    const replies: Array<(v: unknown) => void> = [];
    vi.spyOn(api, "prepareAdvisoryWidget").mockImplementation((() => new Promise((resolve) => { replies.push(resolve); })) as never);
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue({ mode: "paper", analyze_mode: true, paper_env: false, live_allowed: false });
    const exec = vi.spyOn(api, "executeTradeBasket").mockResolvedValue({ message: "ok", execution_mode: "paper" } as never);
    renderBoard();
    const [first, second] = await screen.findAllByRole("button", { name: "Approve" });
    await userEvent.click(first);
    await userEvent.click(second);
    await act(async () => {
      replies[1]({ widget_id: "second", orders: [{ symbol: "NIFTY" }] });
      replies[0]({ widget_id: "first", orders: [{ symbol: "NIFTY" }] });
    });
    await userEvent.click(await screen.findByRole("button", { name: "Approve & execute" }));
    expect(exec.mock.calls[0][0]).toMatchObject({ widget_id: "second" });
  });

  it("an exit plan without a profit fraction shows the target day, not a measured 0% profit (D410)", async () => {
    const withPlan = (exit_plan: Record<string, unknown>) =>
      ({ NIFTY: { confidence: { direction: "up", confidence: 0.6, is_stale: false }, candidates: [{ ...candidate("Plan Spread"), exit_plan }] } }) as never;
    vi.spyOn(api, "getAdvisoryCandidates").mockResolvedValue(withPlan({ kind: "target_day", target_day: 5, rationale: "r" }));
    renderBoard();
    const exit = (await screen.findByText(/Exit:/)).textContent ?? "";
    expect(exit).toContain("~D+5");
    expect(exit).not.toMatch(/0% profit/);
  });

  it("a real profit fraction is still shown", async () => {
    vi.spyOn(api, "getAdvisoryCandidates").mockResolvedValue(
      ({ NIFTY: { confidence: { direction: "up", confidence: 0.6, is_stale: false }, candidates: [{ ...candidate("Plan Spread"), exit_plan: { kind: "target_day", target_day: 5, target_fraction_of_max_profit: 0.5, rationale: "r" } }] } }) as never,
    );
    renderBoard();
    expect((await screen.findByText(/Exit:/)).textContent).toContain("~D+5 (50% profit)");
  });
});
