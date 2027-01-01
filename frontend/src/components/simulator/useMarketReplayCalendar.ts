import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type MarketReplayCalendarResponse } from "@/lib/api";
import { istToday, istTodayIso } from "@/lib/istTime";
import { localIsoDate } from "@/lib/utils";

const WINDOW_DAYS = 120;

function recentDates(end: string, count: number): string[] {
  const out: string[] = [];
  const cursor = new Date(end + "T00:00:00");
  for (let i = 0; i < count; i++) {
    out.push(localIsoDate(cursor));
    cursor.setDate(cursor.getDate() - 1);
  }
  return out.reverse();
}

export interface WeekGridCell {
  date: string;
}

/** Lays a flat run of consecutive ISO dates out into Mon..Sun week columns, plus month-label
 * positions — the same "weeks as columns, weekday/month text around the grid" shape India's
 * `StockHistoryCoveragePanel` `YearHeatmap` uses, so non-India's day-presence grid can show the
 * same date/week orientation instead of an unlabeled flat wrap of cells. */
function buildWeekGrid(dates: string[]): {
  weeks: (WeekGridCell | null)[][];
  monthLabels: { col: number; label: string }[];
} {
  if (dates.length === 0) return { weeks: [], monthLabels: [] };

  const start = new Date(dates[0] + "T00:00:00");
  const end = new Date(dates[dates.length - 1] + "T00:00:00");
  const startDow = (start.getDay() + 6) % 7; // Mon=0..Sun=6
  const gridStart = new Date(start);
  gridStart.setDate(gridStart.getDate() - startDow);
  const endDow = (end.getDay() + 6) % 7;
  const gridEnd = new Date(end);
  gridEnd.setDate(gridEnd.getDate() + (6 - endDow));

  const totalDays = Math.round((gridEnd.getTime() - gridStart.getTime()) / 86_400_000) + 1;
  const totalWeeks = totalDays / 7;
  const dateSet = new Set(dates);

  const weeks: (WeekGridCell | null)[][] = [];
  const monthLabels: { col: number; label: string }[] = [];
  const seenMonth = new Set<string>();
  let lastLabelCol = -Infinity;
  const MIN_MONTH_LABEL_GAP_COLS = 3;

  for (let w = 0; w < totalWeeks; w++) {
    const week: (WeekGridCell | null)[] = [];
    for (let d = 0; d < 7; d++) {
      const cell = new Date(gridStart);
      cell.setDate(cell.getDate() + w * 7 + d);
      const key = localIsoDate(cell);
      week.push(dateSet.has(key) ? { date: key } : null);
      if (d === 0) {
        const mkey = `${cell.getFullYear()}-${cell.getMonth()}`;
        if (!seenMonth.has(mkey)) {
          seenMonth.add(mkey);
          if (w - lastLabelCol >= MIN_MONTH_LABEL_GAP_COLS) {
            monthLabels.push({ col: w, label: cell.toLocaleString("en-IN", { month: "short" }) });
            lastLabelCol = w;
          }
        }
      }
    }
    weeks.push(week);
  }
  return { weeks, monthLabels };
}

/** Shared data-loading for the per-country `market_ticks` day calendar — used by both
 * `MarketReplayPanel` (replay arm/seek) and `MarketCoveragePanel` (coverage only), which
 * render the same day-presence grid for two different purposes.
 *
 * Pages a `WINDOW_DAYS`-day window at a time via the backend's `lookback_days`/`before` params
 * (see `history_data.py`'s `/replay/calendar` route) rather than fetching everything —
 * `goOlder`/`goNewer`/`goToLatest` mirror India's `SimulatorReplayCalendar` year-paging, just
 * server-side (round-tripping per page) instead of client-side windowing over an
 * already-fully-loaded array, since non-India history lives in `market_ticks` behind a
 * deliberately-bounded query, not a fully-loaded parquet read. */
export function useMarketReplayCalendar(country: string) {
  const [result, setResult] = useState<{ key: string; data?: MarketReplayCalendarResponse; error?: string }>();
  const [refresh, setRefresh] = useState(0);
  const [windowEnd, setWindowEnd] = useState<string | null>(null);
  const key = JSON.stringify([country, windowEnd, refresh]);
  const current = result?.key === key ? result : undefined;
  const data = current?.data;

  useEffect(() => {
    let active = true;
    api.getMarketReplayCalendar(country, { lookbackDays: WINDOW_DAYS, before: windowEnd ?? undefined })
      .then((data) => { if (active) setResult({ key, data }); })
      .catch((error: unknown) => {
        if (active) setResult({ key, error: error instanceof Error ? error.message : String(error) });
      });
    return () => { active = false; };
  }, [country, key, windowEnd]);

  const grid = useMemo(() => {
    const latest = data?.days.reduce((max, d) => d.date > max ? d.date : max, "");
    return recentDates(windowEnd ?? data?.through ?? (latest || istTodayIso()), WINDOW_DAYS);
  }, [data, windowEnd]);

  const { weeks, monthLabels } = useMemo(() => buildWeekGrid(grid), [grid]);

  const isLatestWindow = windowEnd === null;

  const goOlder = useCallback(() => {
    const cursor = new Date(grid[0] + "T00:00:00");
    cursor.setDate(cursor.getDate() - 1);
    setWindowEnd(localIsoDate(cursor));
  }, [grid]);

  const goNewer = useCallback(() => {
    setWindowEnd((current) => {
      if (current === null) return current;
      const cursor = new Date(current + "T00:00:00");
      cursor.setDate(cursor.getDate() + WINDOW_DAYS);
      return cursor >= istToday() ? null : localIsoDate(cursor);
    });
  }, []);

  const goToLatest = useCallback(() => setWindowEnd(null), []);

  return {
    days: data?.days ?? [],
    indices: data?.indices ?? [],
    loading: !current,
    error: current?.error,
    reload: () => setRefresh((n) => n + 1),
    sessionDates: data?.session_dates,
    settledSessionDates: data?.settled_session_dates,
    grid,
    weeks,
    monthLabels,
    windowDays: WINDOW_DAYS,
    isLatestWindow,
    goOlder,
    goNewer,
    goToLatest,
  };
}
