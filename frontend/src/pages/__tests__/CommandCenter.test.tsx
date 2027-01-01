import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenter } from "@/pages/CommandCenter";
import { api } from "@/lib/api";
import { useConnectionStore } from "@/stores/connection";

vi.mock("@/components/board/PnlForecastBandChart", () => ({ PnlForecastBandChart: () => null }));
vi.mock("@/components/charts/IndexEventsForecastChart", () => ({
  IndexEventsForecastChart: (p: { spot: number; expectedReturnPct: number }) => (
    <div data-testid="forecast-chart">{`${p.spot}/${p.expectedReturnPct}`}</div>
  ),
}));
vi.mock("@/components/charts/PriorDayPriceStrip", () => ({ PriorDayPriceStrip: () => null }));
vi.mock("@/components/prediction/NewsImpactPanel", () => ({
  NewsImpactPanel: (p: { dataWarnings?: string[]; noReportText?: string }) => (
    <div data-testid="news-panel">
      {p.dataWarnings?.join("|")}
      <span data-testid="news-note">{p.noReportText}</span>
    </div>
  ),
}));
vi.mock("@/components/news/EventsCalendar", () => ({ EventsCalendar: () => null }));

// useSSE is the transport; the page's own logic (per-leg errors, placeholders) is what is tested.
const sse = vi.hoisted(() => ({ handlers: {} as Record<string, (d: Record<string, unknown>) => void>, status: "connected" }));
vi.mock("@/hooks/useSSE", () => ({
  useSSE: () => ({
    connect: (_url: string, handlers: typeof sse.handlers) => {
      sse.handlers = handlers;
    },
    disconnect: () => {},
    onStatusChange: (cb: (s: string) => void) => cb(sse.status),
  }),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      listAutonomousAgents: vi.fn(),
      getHubIndexHistoryDays: vi.fn().mockResolvedValue({ status: "ok", days: [] }),
      getHubIndexHistoryBars: vi.fn(),
      commandCenterStreamUrl: vi.fn().mockReturnValue("http://test/stream"),
    },
  };
});

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const renderPage = () =>
  render(
    <MemoryRouter>
      <CommandCenter />
    </MemoryRouter>,
  );

/** Render and wait until agent a1's stream is the connected one. The agent's name shows a tick before the page resets
 * the positions and reconnects for that agent, so a frame pushed on the name alone could be wiped (a flaky test). */
const renderForAlpha = async () => {
  renderPage();
  await waitFor(() => expect(mocked.commandCenterStreamUrl).toHaveBeenLastCalledWith("a1", "NIFTY"));
};

beforeEach(() => {
  mocked.commandCenterStreamUrl.mockClear();
  sse.status = "connected";
  mocked.listAutonomousAgents.mockResolvedValue({ agents: [{ id: "a1", name: "Alpha" }] });
});

describe("CommandCenter page", () => {
  it("a failed agents call is an error, not 'No autonomous agents exist yet.'", async () => {
    mocked.listAutonomousAgents.mockRejectedValue(new Error("agents 500"));
    renderPage();
    expect(await screen.findByText(/Could not load the autonomous agents: agents 500/)).toBeInTheDocument();
    expect(screen.queryByText("No autonomous agents exist yet.")).toBeNull();
  });

  it("says 'No autonomous agents exist yet.' only after the list loaded empty", async () => {
    mocked.listAutonomousAgents.mockResolvedValue({ agents: [] });
    renderPage();
    expect(await screen.findByText("No autonomous agents exist yet.")).toBeInTheDocument();
  });

  it("a frame without its data keeps the last figures and says the leg could not be read", async () => {
    await renderForAlpha();
    act(() => sse.handlers.positions({ groups: [], skipped: [{ underlying: "BANKNIFTY", reason: "kept row" }] }));
    for (const bad of [null, {}, { raw: "<html>" }]) {
      act(() => sse.handlers.positions(bad as unknown as Record<string, unknown>));
      act(() => sse.handlers.prediction(bad as unknown as Record<string, unknown>));
      act(() => sse.handlers.news(bad as unknown as Record<string, unknown>));
    }
    expect(screen.getByText(/kept row/)).toBeInTheDocument();
    for (const leg of ["positions", "prediction", "news"]) {
      expect(screen.getByText(`${leg}: the server sent a reply that could not be read`)).toBeInTheDocument();
    }
  });

  it("one leg recovering does not hide another leg's error", async () => {
    await renderForAlpha();
    act(() => sse.handlers.prediction_error({ message: "prediction down" }));
    act(() => sse.handlers.positions({ groups: [], skipped: [] }));
    expect(screen.getByRole("alert")).toHaveTextContent("prediction: prediction down");
    act(() => sse.handlers.prediction({ artifact: null }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a refused stream that is being retried says disconnected too", async () => {
    sse.status = "reconnecting";
    await renderForAlpha();
    expect(screen.getAllByText("Live feed disconnected — reconnecting…").length).toBeGreaterThan(0);
    expect(screen.queryByText("Connecting…")).toBeNull();
  });

  it("a dead stream says disconnected, not 'Connecting…' forever", async () => {
    sse.status = "disconnected";
    await renderForAlpha();
    expect(screen.getAllByText("Live feed disconnected — no data.").length).toBeGreaterThan(0);
    expect(screen.queryByText("Connecting…")).toBeNull();
  });

  it("a failed prior-day history fetch says so instead of leaving the strip unexplained", async () => {
    mocked.getHubIndexHistoryDays.mockRejectedValueOnce(new Error("history 503"));
    await renderForAlpha();
    act(() => sse.handlers.prediction({ artifact: { as_of: "2026-10-13", spot: 25000, prediction: { expected_return_pct: 1 }, upcoming_events: [] } }));
    expect(await screen.findByTestId("prior-day-error")).toHaveTextContent("history 503");
  });

  it("an error-shaped history reply is unavailable, not empty, and the strip recovers when the server answers again", async () => {
    mocked.getHubIndexHistoryDays.mockResolvedValueOnce({ status: "error", days: [], error: "could not reach the Simulator" });
    await renderForAlpha();
    act(() => sse.handlers.prediction({ artifact: { as_of: "2026-10-13", spot: 25000, prediction: { expected_return_pct: 1 }, upcoming_events: [] } }));
    expect(await screen.findByTestId("prior-day-error")).toHaveTextContent("could not reach the Simulator");

    mocked.getHubIndexHistoryDays.mockResolvedValueOnce({ status: "ok", days: ["2020-01-01"] });
    mocked.getHubIndexHistoryBars.mockResolvedValueOnce({ status: "ok", bars: [{ ts: "2020-01-01T09:15:00+05:30", close: 1 }] });
    act(() => useConnectionStore.setState((s) => ({ recoveries: s.recoveries + 1 })));
    await waitFor(() => expect(screen.queryByTestId("prior-day-error")).toBeNull());
    expect(mocked.getHubIndexHistoryBars).toHaveBeenCalledTimes(1);
  });

  it("says loading, not empty or unavailable, while the history is still being read", async () => {
    mocked.getHubIndexHistoryDays.mockReturnValueOnce(new Promise(() => {}));
    await renderForAlpha();
    act(() => sse.handlers.prediction({ artifact: { as_of: "2026-10-13", spot: 25000, prediction: { expected_return_pct: 1 }, upcoming_events: [] } }));
    expect(await screen.findByTestId("prior-day-loading")).toBeInTheDocument();
    expect(screen.queryByTestId("prior-day-error")).toBeNull();
  });

  it("does not draw a 0-level 0% forecast when the artifact has no spot or expected return", async () => {
    await renderForAlpha();
    act(() => sse.handlers.prediction({ artifact: { as_of: "2026-10-13", prediction: {}, upcoming_events: [] } }));
    expect(screen.queryByTestId("forecast-chart")).toBeNull();
    expect(screen.getByText(/Forecast chart unavailable/)).toBeInTheDocument();
  });

  it("draws the chart with the real values when they are present, including a real 0% return", async () => {
    await renderForAlpha();
    act(() =>
      sse.handlers.prediction({
        artifact: { as_of: "2026-10-13", spot: 25000, prediction: { expected_return_pct: 0 }, upcoming_events: [] },
      }),
    );
    expect(screen.getByTestId("forecast-chart")).toHaveTextContent("25000/0");
  });

  it("total P&L is unknown (not 0) when a group has no observed trajectory", async () => {
    await renderForAlpha();
    act(() =>
      sse.handlers.positions({
        groups: [{ underlying: "NIFTY", expiry_days: 3, trajectory: [], pnl_forecast_band: [] }],
        skipped: [],
      }),
    );
    expect(screen.getByText(/a group has no observed P&L/)).toBeInTheDocument();
  });

  it("says the total leaves out positions that were skipped", async () => {
    await renderForAlpha();
    act(() =>
      sse.handlers.positions({
        groups: [{ underlying: "NIFTY", expiry_days: 3, trajectory: [{ pnl_inr: 10 }], pnl_forecast_band: [] }],
        skipped: [
          { underlying: "BANKNIFTY", reason: "greeks lookup failed for A" },
          { underlying: "BANKNIFTY", reason: "greeks lookup failed for B" },
          { underlying: "RELIANCE", reason: "no quote" },
        ],
      }),
    );
    expect(screen.getByText(/excludes positions on BANKNIFTY, RELIANCE\)/)).toBeInTheDocument();
  });

  it("switching agent drops the previous agent's positions until the new agent's frame arrives", async () => {
    mocked.listAutonomousAgents.mockResolvedValue({ agents: [{ id: "a1", name: "Alpha" }, { id: "a2", name: "Beta" }] });
    await renderForAlpha();
    act(() =>
      sse.handlers.positions({
        groups: [{ underlying: "NIFTYOLD", expiry_days: 3, trajectory: [{ pnl_inr: 10 }], pnl_forecast_band: [] }],
        skipped: [],
      }),
    );
    expect(screen.getAllByText("NIFTYOLD").length).toBeGreaterThan(0);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "a2" } });
    await waitFor(() => expect(screen.queryByText("NIFTYOLD")).toBeNull());
  });

  it("hands the artifact's data warnings to the news factor ranking", async () => {
    await renderForAlpha();
    act(() =>
      sse.handlers.prediction({
        artifact: { as_of: "2026-10-13", prediction: {}, upcoming_events: [], data_warnings: ["News feed missing: b"] },
      }),
    );
    expect(screen.getByTestId("news-panel")).toHaveTextContent("News feed missing: b");
  });

  it("shows when the forecast on screen was made", async () => {
    await renderForAlpha();
    act(() => sse.handlers.prediction({ artifact: { as_of: "2026-10-13T04:30:00Z", prediction: {}, upcoming_events: [] } }));
    expect(screen.getByTestId("command-center-forecast-as-of")).toHaveTextContent(/Forecast as of/);
  });

  it("a leg that failed to read is not reported as empty", async () => {
    await renderForAlpha();
    act(() => {
      sse.handlers.positions_error({ message: "book down" });
      sse.handlers.prediction_error({ message: "artifact unreadable" });
      sse.handlers.news_error({ message: "news unreadable" });
    });
    expect(screen.queryByText("No open positions for this agent.")).toBeNull();
    expect(screen.queryByText("No prediction artifact available yet.")).toBeNull();
    expect(screen.getAllByText("Could not be read — see the error above.")).toHaveLength(3);
  });

  it("P&L kept after a failed positions read is marked as not current until a read succeeds", async () => {
    await renderForAlpha();
    const frame = {
      groups: [{ underlying: "NIFTY", expiry_days: 3, trajectory: [{ pnl_inr: 10 }], pnl_forecast_band: [] }],
      skipped: [],
    };
    act(() => sse.handlers.positions(frame));
    act(() => sse.handlers.positions_error({ message: "book down" }));
    expect(screen.getByText(/last ones received, not current/)).toBeInTheDocument();
    expect(screen.getByText("₹10")).not.toHaveClass("text-emerald-600");
    act(() => sse.handlers.positions(frame));
    expect(screen.queryByText(/not current/)).toBeNull();
    expect(screen.getByText("₹10")).toHaveClass("text-emerald-600");
  });

  it("figures kept from a dropped stream are marked as not updating", async () => {
    sse.status = "reconnecting";
    await renderForAlpha();
    expect(screen.queryByText(/are not updating/)).toBeNull();
    act(() =>
      sse.handlers.positions({
        groups: [{ underlying: "NIFTY", expiry_days: 3, trajectory: [{ pnl_inr: 10 }], pnl_forecast_band: [] }],
        skipped: [],
      }),
    );
    expect(screen.getByRole("alert")).toHaveTextContent(/are not updating \(last received .* IST\)/);
  });

  it("counts days to expiry, not to a planned exit", async () => {
    await renderForAlpha();
    act(() =>
      sse.handlers.positions({
        groups: [{ underlying: "NIFTY", expiry_days: 3, trajectory: [{ pnl_inr: 10 }], pnl_forecast_band: [] }],
        skipped: [],
      }),
    );
    expect(screen.getByText("3d to expiry")).toBeInTheDocument();
  });
});
