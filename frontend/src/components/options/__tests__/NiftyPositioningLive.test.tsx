import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNiftyIntraday } from "@/hooks/useNiftyIntraday";
import { api } from "@/lib/api";
import { POLL_MS, status, withGaps, type NiftyIntradayData, type LivePoint } from "@/lib/niftyIntraday";
import { Intraday, liveExpiry } from "../NiftyPositioning";
import { LiveHeader, Today } from "../positioning/Today";
import { rollovers } from "../positioning/Sessions";

vi.mock("@/lib/echarts", () => ({ initEChart: () => ({ setOption: vi.fn(), resize: vi.fn(), dispose: vi.fn() }) }));

const NOW = Date.parse("2026-12-29T11:00:00+05:30");
const point = (time: string, extra: Partial<LivePoint> = {}): LivePoint => ({
  time,
  spot: 25000,
  put_wall: 24900,
  call_wall: 25100,
  max_pain: 25000,
  pcr: 0.8,
  straddle: 120,
  ce_oi_change: 10,
  pe_oi_change: -5,
  ...extra,
});
const day = (extra: Partial<NiftyIntradayData> = {}): NiftyIntradayData => ({
  date: "2026-12-29",
  today: "2026-12-29",
  market_open: true,
  replay: false,
  as_of: "2026-12-29T10:59:30+05:30",
  expiry: "2026-12-29",
  strike_range: { each: 10, low: 24500, high: 25500, partial: 0 },
  series: [point("10:58"), point("10:59", { put_wall: 24950, pcr: 0.9 })],
  ladder: [],
  grid: null,
  spot: 25010,
  previous_date: "2026-12-28",
  previous_close: 25390,
  ...extra,
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("status of the newest reading", () => {
  it.each([
    ["Live", day()],
    ["Stale", day({ as_of: "2026-12-29T10:57:00+05:30" })],
    ["Closed", day({ market_open: false })],
    ["Closed", day({ date: "2026-12-28" })],
    ["Replay", day({ replay: true })],
    ["Replay", day({ replay: true, as_of: null })],
    ["No data", day({ as_of: null })],
    ["No data", null],
  ])("%s", (word, data) => {
    expect(status(data, NOW)).toBe(word);
    render(<LiveHeader data={data} error={null} />);
    if (data) expect(screen.getByRole("status")).toHaveTextContent(word);
    else expect(screen.queryByRole("status")).toBeNull();
  });

  it("keeps the last reading on screen when a poll fails, and says so", () => {
    render(<LiveHeader data={day()} error="boom" />);
    expect(screen.getByText(/OI as of 10:59:30 \(30 s ago\)/)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Update failed, showing the last reading: boom");
  });
});

describe("Today", () => {
  it("shows each level with its change since the first reading", () => {
    render(<Today data={day()} close={null} />);
    expect(screen.getByText("24,950")).toBeInTheDocument();
    expect(screen.getByText("+50 since 10:58")).toBeInTheDocument();
    expect(screen.getByText("+0.10 since 10:58")).toBeInTheDocument();
  });

  it("says how many readings have no levels and why", () => {
    render(<Today data={day({ strike_range: { each: 10, low: 24500, high: 25500, partial: 2 } })} close={null} />);
    expect(screen.getByText(/2 of \d+ readings do not hold every strike in that range/)).toBeInTheDocument();
  });

  it("falls back to the last close when nothing was recorded", () => {
    const levels = { spot: 25390, put_wall: 25000, call_wall: 26000, max_pain: 25350, pcr: 0.93, straddle: 141 };
    render(<Today data={day({ series: [] })} close={{ date: "2026-12-28", levels }} />);
    expect(screen.getByText("At the close, 2026-12-28")).toBeInTheDocument();
    expect(screen.getByText("26,000")).toBeInTheDocument();
  });
});

describe("lines and rows", () => {
  it("breaks a line across a hole and keeps an unknown figure unknown", () => {
    const line = withGaps([point("09:15", { pcr: null }), point("09:17"), point("09:40")], "pcr");
    expect(line).toEqual([[555, null], [557, 0.8], [558, null], [580, 0.8]]);
  });

  it("keeps the last close's writing label on a live ladder row", () => {
    const eod = { lot_size: 65, summary: {} as never, strikes: [{ strike: 25000, ce: { activity: "writing" } as never, pe: null }] };
    const leg = { oi: 5, oi_change: 1, volume: 2, close: 10 };
    const out = liveExpiry(eod, day({ ladder: [{ strike: 25000, ce: leg, pe: null }] }));
    expect(out.strikes[0].ce).toMatchObject({ oi: 5, oi_change: 1, activity: "writing" });
    expect(out.strikes[0].pe).toBeNull();
  });

  it("marks the session where the levels moved to a new expiry", () => {
    const d = (date: string, expiry: string) => ({ date, levels: { expiry } }) as never;
    expect(rollovers([d("a", "e1"), d("b", "e1"), d("c", "e2")])).toEqual(["c"]);
  });
});

describe("intraday flow cells", () => {
  it("paints a measured zero grey and leaves a missing reading blank", () => {
    const row = [100, 100, 101, null];
    const flow = {
      date: "d", expiry: "e", bucket_minutes: 5, source: "indmoney", recorded: 3,
      times: ["09:15", "09:20", "09:25", "09:30"], strikes: [25000],
      ce: [row], pe: [row], ce_volume: [row], pe_volume: [row],
    };
    const { container } = render(<Intraday flow={flow} spot={25000} />);
    const fill = [...container.querySelectorAll("tbody td")].map((td) => td.querySelector("span[aria-hidden]")?.className);
    expect(fill[0]).toContain("bg-muted");
    expect(fill[1]).toContain("bg-muted");
    expect(fill[2]).toContain("bg-success");
    expect(fill[3]).toBeUndefined();
  });
});

describe("polling", () => {
  const answer = (data: NiftyIntradayData) => ({ status: "ok", data });
  const visibility = (state: "visible" | "hidden") => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  it("asks every 30 s while the market is open and the tab is visible, not while hidden", async () => {
    const call = vi.spyOn(api, "getHubNiftyPositioningIntraday").mockResolvedValue(answer(day()));
    renderHook(() => useNiftyIntraday(""));
    await tick(POLL_MS * 2);
    expect(call).toHaveBeenCalledTimes(3);
    await act(async () => visibility("hidden"));
    await tick(POLL_MS * 3);
    expect(call).toHaveBeenCalledTimes(3);
    await act(async () => visibility("visible"));
    expect(call).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["a closed market", "", day({ market_open: false })],
    ["a picked day", "2026-12-28", day()],
  ])("asks once for %s", async (_name, picked, data) => {
    const call = vi.spyOn(api, "getHubNiftyPositioningIntraday").mockResolvedValue(answer(data));
    renderHook(() => useNiftyIntraday(picked));
    await tick(0);
    await tick(POLL_MS * 3);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("asks again when the market opens under a tab left open from before", async () => {
    vi.setSystemTime(Date.parse("2026-12-29T09:14:00+05:30"));
    const call = vi
      .spyOn(api, "getHubNiftyPositioningIntraday")
      .mockResolvedValueOnce(answer(day({ market_open: false })))
      .mockResolvedValue(answer(day()));
    renderHook(() => useNiftyIntraday(""));
    await tick(0);
    await tick(POLL_MS);
    expect(call).toHaveBeenCalledTimes(1);
    await tick(POLL_MS * 3);
    expect(call).toHaveBeenCalledTimes(4);
  });

  it("drops an answer that arrives after a newer one, and keeps data when a poll fails", async () => {
    let late: (v: unknown) => void = () => {};
    vi.spyOn(api, "getHubNiftyPositioningIntraday")
      .mockReturnValueOnce(new Promise((resolve) => (late = resolve)) as never)
      .mockResolvedValueOnce(answer(day({ spot: 2 })))
      .mockRejectedValueOnce(new Error("down"));
    const { result } = renderHook(() => useNiftyIntraday(""));
    await tick(POLL_MS);
    await act(async () => late(answer(day({ spot: 1 }))));
    expect(result.current.data?.spot).toBe(2);
    await tick(POLL_MS);
    expect(result.current.data?.spot).toBe(2);
    expect(result.current.error).toBe("down");
  });
});

it("a failed intraday read is not shown as still waiting for it", () => {
  render(<Today data={null} close={null} failed />);
  expect(screen.queryByText(/Waiting for the recorded/)).toBeNull();
  expect(screen.getByText(/could not be read/)).toBeTruthy();
});

it("shows candle volume per slot without subtracting it or offering an OI mode", () => {
  render(<Intraday flow={{
    date: "2026-12-31", expiry: "2027-01-05", bucket_minutes: 5,
    source: "indmoney", volume_kind: "candles", recorded: 2,
    strikes: [25300], times: ["09:15", "09:20"], ce: [[null, null]], pe: [[null, null]],
    ce_volume: [[100, 70]], pe_volume: [[50, null]],
  }} spot={25300} />);
  expect(screen.getByRole("heading", { name: /historical volume heatmap/i })).toBeTruthy();
  expect(screen.queryByLabelText("Flow measure")).toBeNull();
  expect(screen.getByTitle("25300 09:15: 100")).toBeTruthy();
  expect(screen.getByTitle("25300 09:20: 70")).toBeTruthy();
});

it("retains captured OI and offers the separate recovered volume history", () => {
  const base = { date: "2027-01-01", expiry: "2027-01-05", bucket_minutes: 5, source: "indmoney", strikes: [25300] };
  render(<Intraday
    spot={25300}
    flow={{...base, recorded: 1, times: ["15:15"], ce: [[50]], pe: [[55]], ce_volume: [[100]], pe_volume: [[100]]}}
    candleFlow={{...base, volume_kind: "candles", recorded: 2, times: ["09:15", "09:20"],
      ce: [[null, null]], pe: [[null, null]], ce_volume: [[100, 70]], pe_volume: [[60, 65]]}}
  />);
  expect(screen.getByText(/Captured window: 15:15/)).toBeInTheDocument();
  const measure = screen.getByLabelText("Flow measure");
  fireEvent.change(measure, { target: { value: "volume" } });
  expect(screen.getByTitle("25300 09:15: 100")).toBeInTheDocument();
  expect(screen.getByTitle("25300 09:20: 70")).toBeInTheDocument();
  fireEvent.change(measure, { target: { value: "since" } });
  expect(screen.getByText(/Captured window: 15:15/)).toBeInTheDocument();
});
