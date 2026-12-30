import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { TradePlanWidgetCard } from "@/components/chat/TradePlanWidgetCard";
import { api, ApiError, type TradePlanWidget } from "@/lib/api";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), info: vi.fn(), warning: vi.fn(), error: vi.fn(), message: vi.fn() } }));

const planWidget = {
  type: "trade_plan.widget",
  widget_id: "w1",
  asset_type: "stock",
  underlying: "INFY",
  scenarios: [],
  recommended: {
    name: "buy_stock",
    legs: [{ symbol: "INFY", side: "BUY", quantity: 1, price: 100, segment: "EQUITY" }],
  },
} as unknown as TradePlanWidget;

const newsWidget = {
  type: "trade_plan.widget",
  widget_id: "w2",
  widget_kind: "news_event_scenario",
  underlying: "NIFTY",
  outcomes: [],
} as unknown as TradePlanWidget;

const paper = { mode: "paper", paper_env: false, live_allowed: true } as never;
const live = { mode: "live", paper_env: false, live_allowed: true } as never;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("TradePlanWidgetCard order safety", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(api, "getPlanContext").mockResolvedValue({ monitor_enabled: false } as never);
  });
  afterEach(() => cleanup());

  it("shows the margin for the basket and says max loss is before charges", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
    const quote = vi.spyOn(api, "getTradeMargin").mockResolvedValue({ margin_inr: 12345 });
    render(<TradePlanWidgetCard widget={planWidget} />);
    await waitFor(() => expect(screen.getByText(/Margin required: .*12,345/)).toBeTruthy());
    expect(quote).toHaveBeenCalledWith(planWidget.recommended?.legs);
    expect(screen.getByText("Max P / Max L are at the plan's prices, before charges.")).toBeTruthy();
  });

  it("reads the margin again when the confirm dialog opens, and drops the old figure if that fails", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
    vi.spyOn(api, "getTradeMargin").mockResolvedValueOnce({ margin_inr: 12345 }).mockRejectedValue(new ApiError("session expired", 403));
    render(<TradePlanWidgetCard widget={planWidget} />);
    await waitFor(() => expect(screen.getByText(/Margin required: .*12,345/)).toBeTruthy());
    fireEvent.click(await screen.findByText("Execute (Paper)"));
    await waitFor(() => expect(screen.getByText(/Margin required: unavailable/)).toBeTruthy());
  });

  it("says when the margin is the paper simulator's estimate", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
    vi.spyOn(api, "getTradeMargin").mockResolvedValue({ margin_inr: 12345, estimate: true });
    render(<TradePlanWidgetCard widget={planWidget} />);
    await waitFor(() => expect(screen.getByText(/12,345 \(paper simulator estimate/)).toBeTruthy());
  });

  it("switching the same card to a news scenario widget does not break the hook order", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { rerender } = render(<TradePlanWidgetCard widget={planWidget} />);
    await waitFor(() => expect(screen.getByText("Execute (Paper)")).toBeTruthy());
    expect(() => rerender(<TradePlanWidgetCard widget={newsWidget} />)).not.toThrow();
    expect(screen.getByText(/News scenario/)).toBeTruthy();
    expect(() => rerender(<TradePlanWidgetCard widget={planWidget} />)).not.toThrow();
    expect(errors.mock.calls.some((call) => /hook/i.test(String(call[0])))).toBe(false);
  });

  it("the execution mode shown is the latest read, not whichever answer arrives last", async () => {
    const first = deferred<never>();
    const second = deferred<never>();
    vi.spyOn(api, "getTradeExecutionMode")
      .mockReturnValueOnce(first.promise as never)
      .mockReturnValueOnce(second.promise as never);
    render(<TradePlanWidgetCard widget={planWidget} />);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      second.resolve(live);
    });
    await waitFor(() => expect(screen.getByText("Execute (Live)")).toBeTruthy());
    await act(async () => {
      first.resolve(paper);
    });
    expect(screen.getByText("Execute (Live)")).toBeTruthy();
    expect(screen.queryByText("Execute (Paper)")).toBeNull();
  });

  it("offers no Execute button while the execution mode is still unknown", async () => {
    const pending = deferred<never>();
    vi.spyOn(api, "getTradeExecutionMode").mockReturnValue(pending.promise as never);
    render(<TradePlanWidgetCard widget={planWidget} />);
    expect(screen.queryByText(/^Execute/)).toBeNull();
    await act(async () => {
      pending.resolve(paper);
    });
    expect(await screen.findByText("Execute (Paper)")).toBeTruthy();
  });

  it("approving an autonomous plan asks first and fires once on a double click", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
    const slow = deferred<never>();
    const approve = vi.spyOn(api, "approveAutonomousPlan").mockReturnValue(slow.promise as never);
    render(<TradePlanWidgetCard widget={planWidget} autonomousMode approvalState="pending" agentId="a1" />);
    fireEvent.click(await screen.findByText(/Approve & start watching/));
    expect(approve).not.toHaveBeenCalled();
    const confirmButton = await screen.findByRole("button", { name: "Approve plan" });
    fireEvent.click(confirmButton);
    fireEvent.click(confirmButton);
    await waitFor(() => expect(approve).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByText(/Approve & start watching/));
    expect(approve).toHaveBeenCalledTimes(1);
    await act(async () => {
      slow.resolve({ status: "ok" } as never);
    });
  });

  it("cannot approve while another strategy than the agent's pick is shown", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
    const widget = {
      ...planWidget,
      ranked_strategies: [{ name: "buy_stock" }, { name: "covered_call" }],
    } as unknown as TradePlanWidget;
    render(<TradePlanWidgetCard widget={widget} autonomousMode approvalState="pending" agentId="a1" />);
    const approve = (await screen.findByText(/Approve & start watching/)).closest("button")!;
    expect(approve).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Next strategy" }));
    expect(approve).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Back to the agent's plan" }));
    expect(approve).not.toBeDisabled();
  });

  it("approval with watch warnings does not claim the watchers are live", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
    vi.spyOn(api, "approveAutonomousPlan").mockResolvedValue({ status: "ok", watch_activation_warnings: ["no watch"] } as never);
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.warning).mockClear();
    render(<TradePlanWidgetCard widget={planWidget} autonomousMode approvalState="pending" agentId="a1" />);
    fireEvent.click(await screen.findByText(/Approve & start watching/));
    fireEvent.click(await screen.findByRole("button", { name: "Approve plan" }));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("no watch"), expect.anything()));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("an approval whose reply is lost re-reads the plan", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
    vi.spyOn(api, "approveAutonomousPlan").mockRejectedValue(new ApiError("connection lost", 0));
    const changed = vi.fn();
    render(<TradePlanWidgetCard widget={planWidget} autonomousMode approvalState="pending" agentId="a1" onPlanApprovalChange={changed} />);
    fireEvent.click(await screen.findByText(/Approve & start watching/));
    fireEvent.click(await screen.findByRole("button", { name: "Approve plan" }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
  });

  it("cancelling the approve confirm sends nothing", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
    const approve = vi.spyOn(api, "approveAutonomousPlan").mockResolvedValue({ status: "ok" } as never);
    render(<TradePlanWidgetCard widget={planWidget} autonomousMode approvalState="pending" agentId="a1" />);
    fireEvent.click(await screen.findByText(/Approve & start watching/));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(approve).not.toHaveBeenCalled();
  });

  it("an executed basket does not stay 'Submitted' when the card is given another plan", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
    const exec = vi.spyOn(api, "executeTradeBasket").mockResolvedValue({ message: "ok", execution_mode: "paper" } as never);
    const { rerender } = render(<TradePlanWidgetCard widget={planWidget} />);
    fireEvent.click(await screen.findByText("Execute (Paper)"));
    fireEvent.click(await screen.findByRole("button", { name: "Place paper basket" }));
    expect(await screen.findByText("Submitted")).toBeTruthy();
    expect(exec.mock.calls[0][0]).toMatchObject({ confirmed_mode: "paper" });
    rerender(<TradePlanWidgetCard widget={{ ...planWidget, widget_id: "w3" } as TradePlanWidget} />);
    await waitFor(() => expect(screen.getByText("Execute (Paper)")).toBeTruthy());
  });

  it("a partly placed basket stays on the card as an error, not 'Submitted'", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
    vi.spyOn(api, "executeTradeBasket").mockResolvedValue({
      status: "partial",
      message: "ORDERS WERE PLACED only in part. Refused: X",
      execution_mode: "paper",
    } as never);
    render(<TradePlanWidgetCard widget={planWidget} />);
    fireEvent.click(await screen.findByText("Execute (Paper)"));
    fireEvent.click(await screen.findByRole("button", { name: "Place paper basket" }));
    expect((await screen.findByRole("alert")).textContent).toContain("only in part");
    expect(screen.getByText("Partly placed").closest("button")).toBeDisabled();
  });

  it("a basket only queued for approval never reads as submitted", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
    vi.spyOn(api, "executeTradeBasket").mockResolvedValue({ status: "queued", message: "queued for approval: not placed" } as never);
    vi.mocked(toast.success).mockClear();
    render(<TradePlanWidgetCard widget={planWidget} />);
    fireEvent.click(await screen.findByText("Execute (Paper)"));
    fireEvent.click(await screen.findByRole("button", { name: "Place paper basket" }));
    expect((await screen.findByRole("alert")).textContent).toContain("not placed");
    expect(screen.getByText("Awaiting approval").closest("button")).toBeDisabled();
    expect(screen.queryByText("Submitted")).toBeNull();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("after an unknown outcome the card keeps Execute off and says to check the order book", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
    vi.spyOn(api, "executeTradeBasket").mockRejectedValue(new ApiError("Order outcome unknown: check the book", 502));
    render(<TradePlanWidgetCard widget={planWidget} />);
    fireEvent.click(await screen.findByText("Execute (Paper)"));
    fireEvent.click(await screen.findByRole("button", { name: "Place paper basket" }));
    expect((await screen.findByText("Check order book")).closest("button")).toBeDisabled();
  });

  it.each(["javascript:alert(1)", "data:text/html,<b>x", "//evil.example/x", "/relative"])(
    "a widget link that is not an absolute http(s) url (%s) renders no anchor",
    async (bad) => {
      vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue({ ...(paper as object), switch_url: bad } as never);
      const widget = { ...planWidget, meta: { strategy_builder_url: bad } } as unknown as TradePlanWidget;
      render(<TradePlanWidgetCard widget={widget} />);
      await screen.findByText("Execute (Paper)");
      expect(screen.queryByText("Open Strategy Builder")).toBeNull();
      expect(screen.queryByText("Switch in OpenAlgo")).toBeNull();
    },
  );

  it("a normal https builder link and switch link still render", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue({ ...(paper as object), switch_url: "http://127.0.0.1:5001/" } as never);
    const widget = { ...planWidget, meta: { strategy_builder_url: "https://trade.example/?tab=x" } } as unknown as TradePlanWidget;
    render(<TradePlanWidgetCard widget={widget} />);
    expect((await screen.findByText("Open Strategy Builder")).closest("a")).toHaveAttribute("href", "https://trade.example/?tab=x");
    expect(screen.getByText("Switch in OpenAlgo").closest("a")).toHaveAttribute("href", "http://127.0.0.1:5001/");
  });

  it("a ranked strategy without a tier is not printed as '(undefined)'", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
    const widget = {
      ...planWidget,
      ranked_strategies: [
        { name: "a", score: 1 },
        { name: "b", score: 0.5 },
      ],
    } as unknown as TradePlanWidget;
    render(<TradePlanWidgetCard widget={widget} />);
    await screen.findByText(/Also ranked/);
    expect(document.body.textContent).not.toContain("undefined");
  });

  it("a waiting plan it cannot draw still says so and can be rejected", async () => {
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue(paper);
    const reject = vi.spyOn(api, "rejectAutonomousPlan").mockResolvedValue({ status: "ok" } as never);
    const bare = { type: "trade_plan.widget", widget_id: "w3", asset_type: "options", underlying: "NIFTY",
      recommended: { name: "bull_call_spread", legs: [{ symbol: "NIFTY31DEC2625000CE", side: "BUY", quantity: 75 }] },
    } as unknown as TradePlanWidget;
    render(<TradePlanWidgetCard widget={bare} autonomousMode approvalState="pending" agentId="aa_1" />);
    expect(screen.getByRole("alert").textContent).toMatch(/cannot be shown/);
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    await waitFor(() => expect(reject).toHaveBeenCalledWith("aa_1"));
  });
});
