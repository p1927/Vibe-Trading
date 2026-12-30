import { fireEvent, render, screen } from "@testing-library/react";
import { vi } from "vitest";
import { ExecutionAdvisor, adviceAge, STALE_ADVICE_MS } from "../ExecutionAdvisor";
import { api } from "@/lib/api";
import type { ExecutionAdvisorAdvisory } from "@/lib/options";

const NOW = Date.parse("2026-10-13T10:00:00Z");

function advice(overrides: Partial<ExecutionAdvisorAdvisory> = {}): ExecutionAdvisorAdvisory {
  return {
    symbol: "NIFTY24OCT25000CE",
    strategy_group_id: null,
    fsm_state: "trailing",
    action: "tighten_stop",
    reason: "confidence_dropped",
    advised_at: new Date(Date.now() - 5 * 60_000).toISOString(),
    recommended_stop_price: 101.5,
    entry_price: 100,
    entry_direction: "bullish",
    confidence_ema: 0.62,
    consecutive_flip_count: 1,
    ltp: 104,
    ...overrides,
  };
}

function mount(advisories: ExecutionAdvisorAdvisory[]) {
  vi.spyOn(api, "getExecutionAdvisorAdvisories").mockResolvedValue({
    ok: true,
    count: advisories.length,
    advisories,
    grouped: { ungrouped: advisories },
  });
  vi.spyOn(api, "getKnowledgeTrackRecord").mockRejectedValue(new Error("no track record"));
  return render(<ExecutionAdvisor />);
}

describe("adviceAge", () => {
  it("is fresh within the stale window and stale beyond it", () => {
    expect(adviceAge(new Date(NOW - 60_000).toISOString(), NOW)).toEqual({ label: "advised 1m ago", stale: false });
    expect(adviceAge(new Date(NOW - STALE_ADVICE_MS - 60_000).toISOString(), NOW).stale).toBe(true);
  });
  it("a timestamp slightly ahead of the browser clock reads 'just now', not a negative age", () => {
    expect(adviceAge(new Date(NOW + 90_000).toISOString(), NOW)).toEqual({ label: "advised just now", stale: false });
  });
  it("a missing or unparseable time is stale, never fresh", () => {
    expect(adviceAge(null, NOW).stale).toBe(true);
    expect(adviceAge("garbage", NOW).stale).toBe(true);
  });
});

describe("ExecutionAdvisor page", () => {
  afterEach(() => vi.restoreAllMocks());

  it("shows how old each advice is", async () => {
    mount([advice()]);
    expect(await screen.findByTestId("advice-age")).toHaveTextContent(/advised \d+m ago|advised just now/);
  });

  it("a position the sweep has not advised yet reads 'not yet advised', not a blank badge or a NaN", async () => {
    mount([
      { symbol: "BANKNIFTY24OCT52000PE", strategy_group_id: null, action: null, reason: "not_yet_advised", advised_at: null },
    ]);
    expect(await screen.findByText("not yet advised")).toBeInTheDocument();
    expect(screen.getByText(/no advice yet/)).toBeInTheDocument();
    expect(screen.queryByText(/NaN|undefined|null/)).not.toBeInTheDocument();
  });

  it("flags stale advice loudly", async () => {
    mount([advice({ advised_at: new Date(Date.now() - 5 * 3_600_000).toISOString() })]);
    expect(await screen.findByTestId("advice-age")).toHaveTextContent(/stale/);
  });

  it("one symbol held in two products gets two cards with distinct keys", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    mount([advice({ product: "MIS" }), advice({ product: "NRML" })]);
    expect(await screen.findAllByTestId("advisory-card")).toHaveLength(2);
    expect(errors.mock.calls.flat().join(" ")).not.toMatch(/same key/);
    expect(screen.getByText("MIS")).toBeInTheDocument();
  });

  it("one symbol held on two exchanges gets two cards that say which is which", async () => {
    mount([advice({ exchange: "NSE", product: "CNC" }), advice({ exchange: "BSE", product: "CNC" })]);
    expect(await screen.findByText("NSE CNC")).toBeInTheDocument();
    expect(screen.getByText("BSE CNC")).toBeInTheDocument();
  });

  it("a failed poll keeps the cards already loaded, next to the error", async () => {
    mount([advice()]);
    await screen.findByTestId("advisory-card");
    vi.spyOn(api, "getExecutionAdvisorAdvisories").mockRejectedValue(new Error("poll blew up"));
    fireEvent.click(screen.getByRole("button", { name: /refresh/i }));
    expect(await screen.findByText(/poll blew up/)).toBeInTheDocument();
    expect(screen.getByTestId("advisory-card")).toBeInTheDocument();
  });
});

describe("ExecutionAdvisor plain words", () => {
  afterEach(() => vi.restoreAllMocks());

  it("shows an advised exit as advice on a position still open, never as raw codes", async () => {
    mount([advice({ fsm_state: "exit_pending", action: "exit", reason: "confidence_direction_flip" })]);
    const card = await screen.findByTestId("advisory-card");
    expect(card).toHaveTextContent("Still open");
    expect(card).toHaveTextContent("Advice: exit");
    expect(card).toHaveTextContent("The forecast has turned against this position");
    expect(card.textContent).not.toMatch(/exit_pending|confidence_direction_flip|confidence direction flip/);
  });

  it.each([
    ["in_trade", "hold", "no_trigger", ["In trade", "Advice: hold", "Nothing has triggered"]],
    ["trailing", "tighten_stop", "trailing", ["Trailing", "Advice: tighten stop", "the stop follows"]],
  ])("state %s / action %s reads in words", async (fsm_state, action, reason, words) => {
    mount([advice({ fsm_state, action, reason } as never)]);
    const card = await screen.findByTestId("advisory-card");
    for (const w of words) expect(card).toHaveTextContent(w);
    expect(card.textContent).not.toContain("_");
  });
});
