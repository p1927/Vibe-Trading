/**
 * SimulatorLiveIndexPanel — Phase 9
 *
 * Small always-visible panel showing the selected underlying's live spot
 * (LTP, prev-close delta) plus a TradingView Lightweight Chart line series
 * of recent price ticks. Polls /trade/hub/market-data/{ticks,spot} at
 * 2 s when a recording is active, 5 s when idle.
 *
 * Auto-switches underlying when `symbol` prop changes (driven by the
 * Record section's underlying checkboxes).
 *
 * When `isReplayArmed` is true, the panel sends `?replay=1` with both
 * ticks + spot requests so the bridge routes through the simulator's
 * ReplayService (advancing the sim clock and reading the catalog bar)
 * instead of the live broker or Timescale. The header badge reflects which
 * of the three sources actually answered (see `modeBadge` below): a true
 * broker quote ("BROKER · LIVE"), recently-recorded Timescale ticks
 * ("RECENT · RECORDED"), or a replay session ("REPLAY") — rather than
 * calling everything "LIVE".
 */
import { useEffect, useRef, useState } from "react";
import {
  LineSeries,
  type IChartApi,
  type ISeriesApi,
  type Time,
} from "lightweight-charts";
import { createLightweightChart, fitLightweightChart } from "@/lib/lightweightChartOptions";
import { getChartTheme } from "@/lib/chart-theme";
import { useDarkMode } from "@/hooks/useDarkMode";
import { api } from "@/lib/api";
import { replayPollMs } from "@/lib/simSpeed";
import { changeFromClose } from "./indexCardData";

interface Props {
  symbol: string;
  exchange?: string;
  isRecordingActive?: boolean;
  isReplayArmed?: boolean;
  /** Current replay speed, while armed — drives the poll cadence up to a
   *  4/sec cap instead of the fixed 2s/5s idle/recording cadence. Ignored
   *  when `isReplayArmed` is false. */
  replaySpeed?: number;
  height?: number;
  /** Reports the backend's `session_open` read on every non-replay poll, so
   *  a parent can show a page-level "market closed" state. `null` means the
   *  backend's own check failed — treat as unknown, not "closed". */
  onSessionOpenChange?: (open: boolean | null) => void;
}

interface Tick {
  ts: string;
  price: number;
  volume?: number | null;
  open?: number | null;
}

function formatLtp(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return v.toLocaleString("en-IN", { maximumFractionDigits: 2 });
}

function formatPct(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  const sign = v >= 0 ? "+" : "";
  return `${sign}${v.toFixed(2)}%`;
}

// The badge used to say "LIVE" regardless of where the number actually came
// from, which conflated three different sources behind one word. Map the
// backend's `spot.source` (see get_live_spot_quote in _market_data.py) to a
// label that tells the truth: "timescale" is recently-recorded playback,
// not the broker tape; "openalgo" is the only genuinely-live path;
// "parquet_fallback" is from the replay bundle (the chart is showing
// recent intraday bars because the recorder's hot tier is empty — the
// recorder or Timescale writer has stalled).
export function modeBadge(
  isReplayArmed: boolean,
  source: string | undefined,
  sessionOpen: boolean | null,
  lastSessionDay: string | null,
): { label: string; live: boolean } {
  if (isReplayArmed || source === "simulator") return { label: "REPLAY", live: false };
  if (source === "openalgo") return { label: "BROKER · LIVE", live: true };
  if (source === "timescale") return { label: "RECENT · RECORDED", live: false };
  if (source === "parquet_fallback") return { label: "RECENT · FALLBACK", live: false };
  if (lastSessionDay) return { label: `LAST SESSION · ${lastSessionDay}`, live: false };
  if (sessionOpen === false) return { label: "MARKET CLOSED", live: false };
  // Still loading, or the read failed: nothing says this number is live.
  return { label: "SOURCE UNKNOWN", live: false };
}

// Falls back to the most recently recorded full trading day's bars when the
// live rolling-window tick fetch comes back empty because the market has
// been closed longer than that window — otherwise a closed market with a
// perfectly good recorded session on disk still renders a blank chart.
// Bounded to one day's bars (~375 rows), never the endpoint's unbounded
// default range — see 2026-08-27-global-markets-india-card-unbounded-history-fetch.
async function fetchLastSessionTicks(
  symbol: string,
  exchange: string,
): Promise<{ day: string; ticks: Tick[] } | null> {
  try {
    const daysRes = await api.getHubIndexHistoryDays({ symbol, exchange });
    if (daysRes.status !== "ok" || !daysRes.days.length) return null;
    const day = daysRes.days.reduce((latest, d) => (d > latest ? d : latest));
    const barsRes = await api.getHubIndexHistoryBars({
      symbol,
      exchange,
      since_ist: `${day}T09:15:00+05:30`,
      until_ist: `${day}T15:31:00+05:30`, // past the 15:30 closing bar
    });
    if (barsRes.status !== "ok" || !barsRes.bars.length) return null;
    const ticks: Tick[] = barsRes.bars.map((b) => ({
      ts: b.ts_ist,
      price: b.close,
      volume: b.volume ?? null,
      open: b.open ?? null,
    }));
    return { day, ticks };
  } catch {
    return null;
  }
}

/** Longest wait between two replay polls that keep coming back empty. */
export const EMPTY_REPLAY_MAX_POLL_MS = 30_000;

/**
 * Delay before the next poll. A replay poll that answers "no recorded bars" (an empty
 * list with a reason, not an error) cannot change until the sim clock moves to a day
 * with bars, so each consecutive empty answer doubles the delay up to
 * `EMPTY_REPLAY_MAX_POLL_MS`; the first non-empty answer, or a change of symbol, armed
 * state or speed (the fetch effect re-runs), goes back to `pollMs`. Without this the
 * chart asked at up to 4/sec for hours on a day with no bars
 * (2026-09-23-replay-chart-backoff-no-bars).
 */
export function nextPollDelay(pollMs: number, emptyReplayStreak: number): number {
  if (emptyReplayStreak <= 0) return pollMs;
  return Math.max(pollMs, Math.min(pollMs * 2 ** emptyReplayStreak, EMPTY_REPLAY_MAX_POLL_MS));
}

export function SimulatorLiveIndexPanel({
  symbol,
  exchange = "NSE_INDEX",
  isRecordingActive = false,
  isReplayArmed = false,
  replaySpeed,
  height = 200,
  onSessionOpenChange,
}: Props) {
  const [ticks, setTicks] = useState<Tick[]>([]);
  const [spot, setSpot] = useState<{
    ltp: number;
    prev_close: number | null;
    source: string;
    as_of: string | null;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [sessionOpen, setSessionOpen] = useState<boolean | null>(null);
  // Why the spot call came back empty (the server names the cause, e.g. a capture loop waiting for
  // credentials); without it a dead feed looked like an endless "Loading".
  const [spotError, setSpotError] = useState<string | null>(null);
  // The backend's real reason for empty replay ticks/spot (not armed, no
  // bars in the window, an exception) — preferred over the guessed
  // messages below so the empty state tells the truth instead of a plausible
  // but possibly wrong guess.
  const [emptyReason, setEmptyReason] = useState<string | null>(null);
  // Set when the chart is showing the last recorded session's bars instead
  // of a live tape — the market-closed empty state below used to leave the
  // graph blank even though a full recorded day exists to show instead.
  const [lastSessionDay, setLastSessionDay] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const needsInitialFit = useRef(true);
  const seriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const { dark } = useDarkMode();
  // Per-symbol cache of the last-recorded-session fallback so a closed
  // market doesn't re-fetch the same day's bars on every 5s poll.
  const lastSessionCacheRef = useRef<Map<string, { day: string; ticks: Tick[] }>>(new Map());

  // Poll cadence: while armed for replay, scales with replay speed (capped
  // at 4/sec, see replayPollMs); otherwise 2s while recording, 5s idle.
  const pollMs = isReplayArmed
    ? replayPollMs(replaySpeed)
    : isRecordingActive
      ? 2000
      : 5000;
  const prevCloseRef = useRef<number | null>(null);

  // Reset chart when symbol changes, or when switching into/out of replay
  // mode (avoids stale live/replay data bleeding into the other view while
  // the next poll is in flight).
  const symbolKey = `${symbol}:${exchange}`;

  useEffect(() => {
    setTicks([]);
    setSpot(null);
    setError(null);
    setLoading(true);
    setSessionOpen(null);
    setSpotError(null);
    setEmptyReason(null);
    setLastSessionDay(null);
    prevCloseRef.current = null;
    needsInitialFit.current = true;
    if (seriesRef.current) {
      seriesRef.current.setData([]);
    }
  }, [symbolKey, isReplayArmed]);

  // Fetch loop: a setTimeout chain, so the next poll waits for this one and its
  // delay can back off (`nextPollDelay`). `tick` returns true when a replay poll
  // came back empty with a reason.
  useEffect(() => {
    let cancelled = false;
    let handle: number | undefined;
    let emptyReplayStreak = 0;
    const tick = async (): Promise<boolean> => {
      let replayEmpty = false;
      try {
        const [ticksRes, spotRes] = await Promise.all([
          api.getHubMarketDataTicks({
            symbol,
            exchange,
            // In replay mode the user can seek anywhere in the trading
            // session (09:15-15:30 IST, 375 minutes) and expects the chart
            // to keep showing everything from session open up to the new
            // sim clock position. A fixed 240-minute lookback would silently
            // drop the earlier candles once sim_now is more than 4 hours
            // past open, since every poll fully replaces the chart's
            // dataset with just this window. Live mode keeps the tighter
            // rolling window since it isn't seekable.
            since_minutes: isReplayArmed ? 400 : 240,
            limit: 500,
            replay: isReplayArmed,
          }),
          api.getHubMarketDataSpot({ symbol, exchange, replay: isReplayArmed }),
        ]);
        if (cancelled) return false;
        let nextSessionOpen: boolean | null = null;
        if (!isReplayArmed) {
          nextSessionOpen = spotRes.session_open ?? null;
          setSessionOpen(nextSessionOpen);
          onSessionOpenChange?.(nextSessionOpen);
        }
        setSpotError(spotRes.status === "ok" ? null : spotRes.error ?? "spot unavailable");
        let lastTickPrice: number | null = null;
        if (ticksRes.status === "ok") {
          const next: Tick[] = ticksRes.ticks.map((t) => ({
            ts: t.ts,
            price: t.price,
            volume: t.volume ?? null,
            open: t.open ?? null,
          }));
          replayEmpty = isReplayArmed && next.length === 0 && Boolean(ticksRes.error);
          if (next.length === 0 && !isReplayArmed && nextSessionOpen === false) {
            // Live window is empty because the market's been closed longer
            // than the rolling lookback — fall back to the last full
            // recorded session so the chart still shows something instead
            // of staying blank. Cached per symbol so a closed market doesn't
            // re-fetch the same day's bars on every poll.
            const cached = lastSessionCacheRef.current.get(symbolKey);
            if (cached) {
              setTicks(cached.ticks);
              setLastSessionDay(cached.day);
              if (cached.ticks.length) lastTickPrice = cached.ticks[cached.ticks.length - 1].price;
              setEmptyReason(null);
            } else {
              const fallback = await fetchLastSessionTicks(symbol, exchange);
              if (cancelled) return false;
              if (fallback) {
                lastSessionCacheRef.current.set(symbolKey, fallback);
                setTicks(fallback.ticks);
                setLastSessionDay(fallback.day);
                if (fallback.ticks.length) lastTickPrice = fallback.ticks[fallback.ticks.length - 1].price;
                setEmptyReason(null);
              } else {
                setTicks(next);
                setLastSessionDay(null);
                setEmptyReason(ticksRes.error ?? null);
              }
            }
          } else {
            setTicks(next);
            setLastSessionDay(null);
            if (next.length) lastTickPrice = next[next.length - 1].price;
            setEmptyReason(next.length === 0 ? ticksRes.error ?? null : null);
          }
          if (next.length && prevCloseRef.current == null && next[0].open != null) {
            prevCloseRef.current = next[0].open ?? null;
          }
        } else {
          setEmptyReason(ticksRes.error ?? null); // an unreadable feed says why the chart has nothing
        }
        if (spotRes.status === "ok" && spotRes.spot) {
          // In replay mode the ticks and spot requests are two independent
          // calls that each read the simulator's sim clock — if a replay day
          // rolls over between the two, they can land on different days and
          // report wildly different prices (e.g. LTP from the new day, chart
          // still showing the old day's last bars). Prefer the ticks
          // response's own last price when we have one: it's exactly what
          // the chart just rendered, so the header number can never disagree
          // with what's plotted next to it.
          setSpot({
            ltp: isReplayArmed && lastTickPrice != null ? lastTickPrice : spotRes.spot.ltp,
            prev_close: spotRes.spot.prev_close ?? null,
            source: spotRes.spot.source,
            as_of: spotRes.spot.as_of ?? null,
          });
          if (spotRes.spot.prev_close != null && prevCloseRef.current == null) {
            prevCloseRef.current = spotRes.spot.prev_close;
          }
        } else if (isReplayArmed && lastTickPrice != null) {
          // Spot failed/empty but ticks succeeded — still show a value
          // consistent with the chart instead of leaving the header blank.
          setSpot((prev) => ({
            ltp: lastTickPrice as number,
            prev_close: prev?.prev_close ?? null,
            source: "simulator",
            as_of: null,
          }));
        } else if (isReplayArmed && lastTickPrice == null && spotRes.error) {
          // Neither call returned data — prefer the spot error over the
          // ticks one when ticks didn't give a reason of its own.
          setEmptyReason((prev) => prev ?? spotRes.error ?? null);
        }
        setError(null);
        setLoading(false);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "fetch failed");
          setLoading(false);
        }
      }
      return replayEmpty;
    };
    const loop = async () => {
      const empty = await tick();
      if (cancelled) return;
      emptyReplayStreak = empty ? emptyReplayStreak + 1 : 0;
      handle = window.setTimeout(loop, nextPollDelay(pollMs, emptyReplayStreak));
    };
    void loop();
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [symbolKey, pollMs, isReplayArmed]);

  // Mount chart once.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const chart = createLightweightChart(container, height);
    chart.applyOptions({ timeScale: { lockVisibleTimeRangeOnResize: true, minBarSpacing: 0.25 } });
    needsInitialFit.current = true;
    const t = getChartTheme();
    seriesRef.current = chart.addSeries(LineSeries, {
      color: t.infoColor,
      lineWidth: 2,
      title: symbol,
      lastValueVisible: true,
      priceLineVisible: false,
    });
    chartRef.current = chart;
    const ro = new ResizeObserver(() => {
      if (!container) return;
      const w = container.clientWidth;
      if (w > 0) chart.applyOptions({ width: w });
    });
    ro.observe(container);
    return () => {
      ro.disconnect();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
  }, [height, dark, symbolKey]);

  // Sync ticks → series. Lightweight Charts wants ascending time.
  // We use UTCTimestamp (seconds since epoch) for sub-day resolution —
  // string formats get auto-validated as BusinessDay which rejects ISO strings.
  useEffect(() => {
    if (!seriesRef.current) return;
    const series = seriesRef.current;
    if (ticks.length === 0) {
      series.setData([]);
      return;
    }
    // Compute the numeric time first, then sort/dedupe on that — sorting on
    // the raw ISO string is unsafe because bars and the live simulator tick
    // can use different timestamp formats (naive vs tz-aware, whole-second
    // vs sub-second), so string order doesn't always match time order. At
    // higher simulator speeds the live tick's sub-second drift grows large
    // enough to violate ascending order and crash setData().
    const mapped = ticks
      .filter((t) => Number.isFinite(t.price))
      .map((t) => {
        const ms = Date.parse(t.ts);
        // Lightweight Charts always renders a numeric `Time` on its axis as
        // UTC clock time — it has no timezone option. `t.ts` is IST (NSE's
        // trading hours), so the *true* UTC epoch displays 5:30 earlier
        // than the actual IST wall clock (09:15 IST would show as 03:45).
        // Shift the instant forward by IST's UTC offset before truncating
        // to seconds, so the axis's "UTC" label happens to read the real
        // IST time instead.
        const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
        return { time: Math.floor((ms + IST_OFFSET_MS) / 1000) as Time, value: t.price };
      })
      .filter((p) => Number.isFinite(p.time));
    mapped.sort((a, b) => (a.time as number) - (b.time as number));
    // Lightweight Charts requires strictly ascending, unique times — two
    // ticks landing in the same second (sub-second polling) would tie.
    // Keep the latest value for each timestamp.
    const data: { time: Time; value: number }[] = [];
    for (const p of mapped) {
      const last = data[data.length - 1];
      if (last && last.time === p.time) {
        last.value = p.value;
      } else {
        data.push({ time: p.time, value: p.value });
      }
    }
    series.setData(data);
    const chart = chartRef.current;
    if (chart && needsInitialFit.current && data.length > 1) {
      fitLightweightChart(chart);
      // Leave zoom and pan where the user set them on subsequent polls.
      needsInitialFit.current = false;
    }
  }, [ticks, height, dark]);

  const { change, changePct } = changeFromClose(spot?.ltp ?? null, spot?.prev_close ?? null);

  const positive = (change ?? 0) >= 0;
  // A failed re-read leaves the last price on screen: it is old, whatever source once gave it.
  const frozen = !isReplayArmed && spot != null && Boolean(spotError || error);
  const badge = frozen ? { label: "NOT UPDATING", live: false } : modeBadge(isReplayArmed, spot?.source, sessionOpen, lastSessionDay);

  return (
    <div className="rounded-xl border bg-card p-4 shadow-sm">
      <div className="flex items-center justify-between">
        <p className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
          <span
            className={
              isReplayArmed
                ? "inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300"
                : !badge.live
                ? "inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5"
                : "inline-flex items-center gap-1"
            }
            data-testid="live-spot-mode"
            title={
              isReplayArmed
                ? "Replaying a recorded session through the simulator clock."
                : badge.live
                ? "Live quote from the broker (OpenAlgo)."
                : frozen
                ? "The last price read. It could not be re-read."
                : sessionOpen === false
                ? "The market is closed right now — no live tape to show."
                : "Recently recorded ticks from TimescaleDB, not a live broker tape."
            }
          >
            {symbol}
            <span>·</span>
            <span>{badge.label}</span>
          </span>
          {isRecordingActive && !isReplayArmed && (
            <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-red-500 align-middle" />
          )}
          {isReplayArmed && (
            <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-amber-500 align-middle" />
          )}
        </p>
        {spot?.source && (
          <span className="text-[10px] uppercase tracking-wide text-muted-foreground">
            via {spot.source}
          </span>
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-3xl font-semibold tabular-nums" data-testid="live-spot-ltp">
          {formatLtp(spot?.ltp)}
        </span>
        {change != null && (
          <span
            className={`text-sm tabular-nums ${
              positive ? "text-emerald-600 dark:text-emerald-400" : "text-red-600 dark:text-red-400"
            }`}
            data-testid="live-spot-change"
            title={`Previous trading close: ${formatLtp(spot?.prev_close)}`}
          >
            {positive ? "▲" : "▼"} {formatLtp(Math.abs(change))} pts ({formatPct(changePct)})
          </span>
        )}
      </div>
      {!loading && spotError && !isReplayArmed && (
        <p className="mt-1 text-xs text-destructive" data-testid="live-spot-unavailable">
          {spotError}
          {spot ? " - the price shown is old." : ""}
        </p>
      )}
      {loading && !spot && (
        <p className="mt-1 text-xs text-muted-foreground">Loading live data…</p>
      )}
      {error && (
        <p className="mt-1 text-xs text-destructive" data-testid="live-spot-error">
          {error}
        </p>
      )}
      {lastSessionDay && ticks.length > 0 && !loading && !error && (
        <p className="mt-1 text-xs text-muted-foreground">
          Market is closed — showing the last recorded session ({lastSessionDay}). Arm a replay
          day below to see it move.
        </p>
      )}
      {ticks.length === 0 && !loading && !error && (
        <p className="mt-1 text-xs text-muted-foreground">
          {isReplayArmed
            ? emptyReason ??
              "No replay ticks at the current sim clock — try a different speed or check the replay day."
            : sessionOpen === false
            ? "Market is closed and no recorded session exists yet — arm a replay day below once one does."
            : "No live ticks — start a recording or check TimescaleDB."}
        </p>
      )}
      {ticks.length > 1 && (
        <div className="mt-2 flex justify-end">
          <button
            type="button"
            className="min-h-9 rounded-md px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
            onClick={() => {
              if (chartRef.current) fitLightweightChart(chartRef.current);
            }}
          >
            Fit chart
          </button>
        </div>
      )}
      <div ref={containerRef} className="mt-3 w-full" style={{ height }} />
    </div>
  );
}

export default SimulatorLiveIndexPanel;
