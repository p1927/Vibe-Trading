import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StockHistoryCoveragePanel } from "../StockHistoryCoveragePanel";
import { api } from "@/lib/api";
import { localIsoDate } from "@/lib/utils";

vi.mock("@/components/scheduler/LiveLogTail", () => ({ LiveLogTail: () => null }));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getHubStockHistoryCoverage: vi.fn(),
      getActiveHubStockHistoryBackfillRun: vi.fn(),
      startHubStockHistoryBackfillRun: vi.fn(),
    },
  };
});

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

/** One week's response: its five weekdays, each with bucket "nifty_ohlcv_daily" in the given state. */
function week(weekStart: string, present = true) {
  const monday = new Date(`${weekStart}T00:00:00`);
  const days = [0, 1, 2, 3, 4].map((i) => {
    const day = localIsoDate(new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i));
    const bucket = "nifty_ohlcv_daily";
    return {
      day,
      is_session: true,
      is_complete: present,
      present: present ? [bucket] : [],
      missing: present ? [] : [bucket],
      buckets: { [bucket]: { bucket, present, primary_source: "x", fetch_command: "cmd", fallback: null } },
    };
  });
  return {
    status: "ok",
    week_start: weekStart,
    week_end: days[4].day,
    symbol: "NIFTY",
    is_complete: present,
    missing_days: present ? [] : days.map((d) => d.day),
    bucket_labels: ["nifty_ohlcv_daily"],
    fetch_list: [],
    days,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocked.getHubStockHistoryCoverage.mockImplementation(async ({ week: w }: { week: string }) => week(w));
  mocked.getActiveHubStockHistoryBackfillRun.mockResolvedValue({ run: null });
});

describe("year view", () => {
  it("draws every fetched day as a clickable cell", async () => {
    render(<StockHistoryCoveragePanel initialWeekStart="2026-10-12" />);
    fireEvent.click(screen.getByRole("button", { name: "Year" }));
    await waitFor(() => expect(mocked.getHubStockHistoryCoverage.mock.calls.length).toBeGreaterThan(52));
    // 52 weeks x 5 returned weekdays.
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: /^\d{4}-\d{2}-\d{2}$/ })).toHaveLength(260),
    );
  });
});

describe("calendar days across a DST change", () => {
  const tz = process.env.TZ;
  afterEach(() => {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  });

  it("requests 52 Mondays and draws every fetched day in a DST time zone", async () => {
    process.env.TZ = "Australia/Sydney";
    render(<StockHistoryCoveragePanel initialWeekStart="2026-10-12" />);
    fireEvent.click(screen.getByRole("button", { name: "Year" }));
    await waitFor(() => expect(mocked.getHubStockHistoryCoverage.mock.calls.length).toBeGreaterThan(52));
    const weeks = mocked.getHubStockHistoryCoverage.mock.calls.map(([q]) => q.week as string);
    expect(weeks.filter((w) => new Date(`${w}T00:00:00`).getDay() !== 1)).toEqual([]);
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: /^\d{4}-\d{2}-\d{2}$/ })).toHaveLength(260),
    );
  });
});

describe("date range picker", () => {
  async function open(initial: string) {
    render(<StockHistoryCoveragePanel initialWeekStart={initial} />);
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(`${initial} — `) }));
    return screen.getByRole("dialog", { name: "Pick a date range" });
  }

  it("puts each date under its own weekday header (Mon first)", async () => {
    const dialog = await open("2026-10-12");
    const cells = within(dialog).getAllByTitle(/^\d{4}-\d{2}-\d{2}$/);
    expect(new Date(`${cells[0].title}T00:00:00`).getDay()).toBe(1);
  });

  it("steps one month at a time from a week starting on the 31st", async () => {
    const dialog = await open("2026-08-31");
    fireEvent.click(within(dialog).getByRole("button", { name: "Next month" }));
    expect(within(dialog).getByText("September 2026")).toBeInTheDocument();
  });
});

describe("cell drawer", () => {
  it("shows the bucket as present once a backfill run has filled it", async () => {
    mocked.getHubStockHistoryCoverage.mockImplementation(async ({ week: w }: { week: string }) => week(w, false));
    mocked.startHubStockHistoryBackfillRun.mockResolvedValue({
      run: {
        run_id: "r1", stream_key: "k", status: "done", day: "2026-10-12", buckets: ["nifty_ohlcv_daily"],
        summary: { ok_count: 1, failed_count: 0, skipped_count: 0, results: [], coverage_after: week("2026-10-12") },
      },
    });
    render(<StockHistoryCoveragePanel initialWeekStart="2026-10-12" />);
    fireEvent.click(await screen.findByRole("button", { name: "nifty_ohlcv_daily on 2026-10-12: missing" }));
    const drawer = screen.getByRole("dialog", { name: "nifty_ohlcv_daily on 2026-10-12" });
    fireEvent.click(within(drawer).getByRole("button", { name: /Backfill this bucket/ }));
    await waitFor(() => expect(within(drawer).getByText("present")).toBeInTheDocument());
  });
});
