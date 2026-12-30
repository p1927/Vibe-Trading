import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MarketReplayPanel } from "../MarketReplayPanel";

const apiMock = vi.hoisted(() => ({
  getMarketReplayCalendar: vi.fn(),
  getMultiMarketStatus: vi.fn(),
  armMultiMarketReplay: vi.fn(),
  pauseMultiMarketReplay: vi.fn(),
  resumeMultiMarketReplay: vi.fn(),
  setMultiMarketReplaySpeed: vi.fn(),
  stopMultiMarketReplay: vi.fn(),
  seekMultiMarketReplay: vi.fn(),
}));

const MockApiError = vi.hoisted(
  () =>
    class MockApiError extends Error {
      constructor(message: string, public status: number) {
        super(message);
      }
    },
);

vi.mock("@/lib/api", () => ({
  api: apiMock,
  ApiError: MockApiError,
  errorText: (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback),
}));

const CALENDAR = {
  status: "ok",
  days: [
    { date: "2024-05-01", has_spx: true, spx_rows: 1 },
    { date: "2024-04-29", has_spx: true, spx_rows: 1 },
  ],
  indices: ["SPX", "NASDAQ", "DOW"],
};

const STATUS = {
  status: "ok",
  markets: ["US"],
  clock: {
    start_utc: "2024-05-01T00:00:00Z",
    sim_now_utc: "2024-05-01T00:00:00Z",
    speed: 1,
    paused: false,
    end_utc: null,
    loop: false,
    completed: false,
  },
  market_status: {
    US: { market: "US", session_open: false, local_time: "2024-04-30T20:00:00-04:00", timezone: "America/New_York" },
  },
};

describe("MarketReplayPanel", () => {
  beforeEach(() => {
    Object.values(apiMock).forEach((fn) => fn.mockReset());
    apiMock.getMarketReplayCalendar.mockResolvedValue(CALENDAR);
    apiMock.getMultiMarketStatus.mockRejectedValue(new MockApiError("no multi-market session armed", 400));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("a day with no data is not selectable", async () => {
    render(<MarketReplayPanel country="US" label="US" />);

    await waitFor(() =>
      expect(apiMock.getMarketReplayCalendar).toHaveBeenCalledWith("US", { lookbackDays: 120, before: undefined }),
    );
    // "2024-04-30" is inside the 120-day window ending 2024-05-01 (the only recorded day) but
    // isn't in `CALENDAR.days` itself, so it's a deterministic "missing" cell.
    const missingDay = await screen.findByTestId("market-replay-day-2024-04-30");
    expect(missingDay).toBeDisabled();
    fireEvent.click(missingDay);
    expect(apiMock.armMultiMarketReplay).not.toHaveBeenCalled();
  });

  it("selecting the recorded day and arming calls armMultiMarketReplay scoped to the country", async () => {
    apiMock.armMultiMarketReplay.mockResolvedValue(STATUS);

    render(<MarketReplayPanel country="US" label="US" />);

    const recordedDay = await screen.findByTestId("market-replay-day-2024-05-01");
    fireEvent.click(recordedDay);

    await waitFor(() => expect(screen.getByRole("button", { name: /arm replay/i })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /arm replay/i }));

    await waitFor(() =>
      expect(apiMock.armMultiMarketReplay).toHaveBeenCalledWith({
        markets: ["US"],
        start_utc: "2024-05-01T00:00:00Z",
        end_utc: undefined,
        speed: 1,
        loop: false,
      }),
    );
    await waitFor(() => expect(screen.getByText("Stop")).toBeInTheDocument());
  });

  it("selecting two days arms a date range with the loop flag", async () => {
    apiMock.armMultiMarketReplay.mockResolvedValue(STATUS);

    render(<MarketReplayPanel country="US" label="US" />);

    fireEvent.click(await screen.findByTestId("market-replay-day-2024-04-29"));
    fireEvent.click(await screen.findByTestId("market-replay-day-2024-05-01"));

    await waitFor(() => expect(screen.getByTestId("market-replay-loop")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("market-replay-loop"));
    fireEvent.click(screen.getByRole("button", { name: /arm replay/i }));

    await waitFor(() =>
      expect(apiMock.armMultiMarketReplay).toHaveBeenCalledWith({
        markets: ["US"],
        start_utc: "2024-04-29T00:00:00Z",
        end_utc: "2024-05-01T23:59:59Z",
        speed: 1,
        loop: true,
      }),
    );
  });

  it("clicking a recorded day while armed seeks instead of re-arming", async () => {
    apiMock.getMultiMarketStatus.mockResolvedValue(STATUS);
    const sought = { ...STATUS, clock: { ...STATUS.clock, sim_now_utc: "2024-04-29T00:00:00Z" } };
    apiMock.seekMultiMarketReplay.mockResolvedValue(sought);

    render(<MarketReplayPanel country="US" label="US" />);

    await waitFor(() => expect(screen.getByText("Stop")).toBeInTheDocument());

    fireEvent.click(await screen.findByTestId("market-replay-day-2024-04-29"));

    await waitFor(() =>
      expect(apiMock.seekMultiMarketReplay).toHaveBeenCalledWith("2024-04-29T00:00:00Z"),
    );
    expect(apiMock.armMultiMarketReplay).not.toHaveBeenCalled();
  });

  it("paging older re-fetches the calendar with a before cursor, then Latest resets it", async () => {
    render(<MarketReplayPanel country="US" label="US" />);

    await waitFor(() =>
      expect(apiMock.getMarketReplayCalendar).toHaveBeenCalledWith("US", { lookbackDays: 120, before: undefined }),
    );

    fireEvent.click(screen.getByTitle("Older"));

    await waitFor(() =>
      expect(apiMock.getMarketReplayCalendar).toHaveBeenLastCalledWith("US", {
        lookbackDays: 120,
        before: "2024-01-02",
      }),
    );

    const latestButton = await screen.findByRole("button", { name: "Latest" });
    fireEvent.click(latestButton);

    await waitFor(() =>
      expect(apiMock.getMarketReplayCalendar).toHaveBeenLastCalledWith("US", { lookbackDays: 120, before: undefined }),
    );
  });

  it("not armed (400) is the quiet idle state, not an error", async () => {
    render(<MarketReplayPanel country="US" label="US" />);
    await waitFor(() => expect(apiMock.getMultiMarketStatus).toHaveBeenCalled());
    expect(screen.queryByTestId("market-replay-status-error")).not.toBeInTheDocument();
  });

  it("an unreachable simulator says so and keeps the last status instead of reading as not armed", async () => {
    apiMock.getMultiMarketStatus.mockRejectedValue(new MockApiError("simulator down", 503));
    render(<MarketReplayPanel country="US" label="US" />);
    const alert = await screen.findByTestId("market-replay-status-error");
    expect(alert).toHaveTextContent(/simulator down/);
  });

  it("offers only the allowed replay speeds 1x, 2x, 5x (D19), never a free number box", async () => {
    render(<MarketReplayPanel country="US" label="US" />);
    await waitFor(() => expect(apiMock.getMultiMarketStatus).toHaveBeenCalled());
    const speed = screen.getByRole("combobox", { name: "Replay speed" });
    expect(Array.from(speed.querySelectorAll("option")).map((o) => o.value)).toEqual(["1", "2", "5"]);
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument();
  });

  it("re-reads the status after a failed first read, and shows the armed clock's speed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    apiMock.getMarketReplayCalendar.mockResolvedValue(CALENDAR);
    apiMock.getMultiMarketStatus
      .mockRejectedValueOnce(new MockApiError("bad gateway", 502))
      .mockResolvedValue({ ...STATUS, clock: { ...STATUS.clock, speed: 5 } });
    render(<MarketReplayPanel country="US" label="US" />);
    await screen.findByTestId("market-replay-status-error");
    await vi.advanceTimersByTimeAsync(5_500);
    expect(await screen.findByRole("button", { name: "Stop" })).toBeInTheDocument();
    expect((screen.getByLabelText("Replay speed") as HTMLSelectElement).value).toBe("5");
    vi.useRealTimers();
  });
});
