/** The live half of Nifty positioning (`/trade/hub/market-data/nifty-positioning/intraday`): one session's
 *  recorded option chain as levels over time. Counts are contracts; null is a figure that was not recorded. */

import type { IntradayFlow } from "@/lib/niftyPositioning";

export interface Levels {
  spot: number | null;
  put_wall: number | null;
  call_wall: number | null;
  max_pain: number | null;
  pcr: number | null;
  straddle: number | null;
}

export interface CapturedChainOI {
  as_of: string;
  strike_count: number;
  low: number;
  high: number;
  total_ce_oi: number | null;
  total_pe_oi: number | null;
  pcr_oi: number | null;
}

export interface LivePoint extends Levels {
  chain_oi?: CapturedChainOI;
  /** "HH:MM" IST */
  time: string;
  ce_oi_change: number | null;
  pe_oi_change: number | null;
}

export interface LiveLeg {
  oi: number | null;
  oi_change: number | null;
  volume: number | null;
  close: number | null;
}

export interface NiftyIntradayData {
  date: string;
  today: string;
  market_open: boolean;
  replay: boolean;
  as_of: string | null;
  source?: string | null;
  expiry: string | null;
  /** `partial`: readings that do not hold every strike from `low` to `high`, so have no levels */
  strike_range: { each: number; low: number; high: number; partial: number } | null;
  series: LivePoint[];
  ladder: { strike: number; ce: LiveLeg | null; pe: LiveLeg | null }[];
  grid: IntradayFlow | null;
  volume_grid?: IntradayFlow;
  spot: number | null;
  previous_date: string | null;
  previous_close: number | null;
}

export interface NiftyIntradayResponse {
  status: string;
  data: NiftyIntradayData | null;
  error?: string | null;
}

export const POLL_MS = 30_000;
/** An open market's newest reading older than this is stale. */
export const STALE_SECONDS = 120;
/** A line breaks across a hole wider than this; readings arrive about a minute apart. */
const MAX_JOIN_MINUTES = 5;
export const SESSION = { open: 9 * 60 + 15, close: 15 * 60 + 30 };

export type Status = "Live" | "Stale" | "Closed" | "Replay" | "No data";

/** Whether the newest reading is what the market is doing now. */
export function isToday(data: NiftyIntradayData | null): boolean {
  return !!data && data.market_open && data.date === data.today;
}

/** The first minutes of an NSE weekday: a tab left open from before the bell asks again only then. */
export function atOpen(now: number): boolean {
  const ist = new Date(now + 330 * 60_000);
  const minute = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return ist.getUTCDay() % 6 !== 0 && minute >= SESSION.open && minute < SESSION.open + 5;
}

export function ageSeconds(asOf: string, now: number): number {
  return Math.max(0, Math.round((now - Date.parse(asOf)) / 1000));
}

export function status(data: NiftyIntradayData | null, now: number): Status {
  // A replay says so even with no reading: it is why there is none.
  if (data?.replay) return "Replay";
  if (!data?.as_of) return "No data";
  if (!isToday(data)) return "Closed";
  return ageSeconds(data.as_of, now) > STALE_SECONDS ? "Stale" : "Live";
}

export const minutesOf = (time: string): number => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
export const clockOf = (minutes: number): string =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(Math.round(minutes % 60)).padStart(2, "0")}`;

/** [minute, value] pairs for a line, with a null wherever the line must break. */
export function withGaps(points: LivePoint[], key: keyof Omit<LivePoint, "time" | "chain_oi">): [number, number | null][] {
  const out: [number, number | null][] = [];
  for (const p of points) {
    const at = minutesOf(p.time);
    const last = out[out.length - 1];
    if (last && at - last[0] > MAX_JOIN_MINUTES) out.push([last[0] + 1, null]);
    out.push([at, p[key]]);
  }
  return out;
}

/** The latest known value of one level and its move since the first known one. */
export function sinceFirst(points: Levels[], key: keyof Levels): { value: number | null; change: number | null } {
  const known = points.map((p) => p[key]).filter((v): v is number => v !== null);
  if (!known.length) return { value: null, change: null };
  const value = known[known.length - 1];
  return { value, change: known.length > 1 ? value - known[0] : null };
}
