/** NSE end-of-day NIFTY positioning (`/trade/hub/market-data/nifty-positioning`). All counts are contracts. */

export type Activity = "writing" | "buying" | "short_covering" | "long_unwinding";

export interface PositioningLeg {
  oi: number | null;
  oi_change: number | null;
  volume: number | null;
  trades: number | null;
  close: number | null;
  price_change: number | null;
  activity: Activity | null;
}

export interface PositioningStrike {
  strike: number;
  ce: PositioningLeg | null;
  pe: PositioningLeg | null;
}

export interface PositioningExpiry {
  lot_size: number | null;
  summary: {
    spot_price: number | null;
    max_pain_strike: number | null;
    pcr_oi: number | null;
    pcr_volume: number | null;
    total_ce_oi: number | null;
    total_pe_oi: number | null;
  };
  strikes: PositioningStrike[];
}

export const PARTICIPANTS = ["FII", "DII", "Pro", "Client"] as const;
export type Participant = (typeof PARTICIPANTS)[number];

export type ParticipantLegs = Record<
  | "fut_idx_long"
  | "fut_idx_short"
  | "fut_stk_long"
  | "fut_stk_short"
  | "call_long"
  | "call_short"
  | "put_long"
  | "put_short",
  number | null
>;

export interface ParticipantDay {
  date: string;
  oi: Record<Participant, ParticipantLegs>;
  volume: Record<Participant, ParticipantLegs> | null;
}

export interface NiftyPositioningData {
  chain_date: string | null;
  chain: {
    expiries: Record<string, PositioningExpiry>;
    futures: (PositioningLeg & { expiry: string })[];
  } | null;
  participants_date: string | null;
  participants: ParticipantDay[];
  intraday?: IntradayFlow | { error: string } | null;
}

/** Front-expiry open interest and cumulative day volume by strike (row) and time (column), from recorded
 *  chain snapshots. Columns are consecutive buckets; null is a reading that was not recorded. */
export interface IntradayFlow {
  date: string;
  expiry: string;
  bucket_minutes: number;
  source: string;
  recorded: number;
  times: string[];
  strikes: number[];
  ce: (number | null)[][];
  pe: (number | null)[][];
  ce_volume: (number | null)[][];
  pe_volume: (number | null)[][];
}

export interface NiftyPositioningResponse {
  status: string;
  data: NiftyPositioningData | null;
  error?: string | null;
}

export const ACTIVITY_LABEL: Record<Activity, string> = {
  writing: "Writing",
  buying: "Buying",
  short_covering: "Short covering",
  long_unwinding: "Long exit",
};

/** The strikes nearest spot, `each` on both sides, highest strike first. */
export function strikesAround(strikes: PositioningStrike[], spot: number | null, each: number): PositioningStrike[] {
  const sorted = [...strikes].sort((a, b) => a.strike - b.strike);
  if (spot === null) return sorted.reverse();
  let atm = 0;
  sorted.forEach((s, i) => {
    if (Math.abs(s.strike - spot) < Math.abs(sorted[atm].strike - spot)) atm = i;
  });
  return sorted.slice(Math.max(0, atm - each), atm + each + 1).reverse();
}

/** The strike with the most open interest on one side: the call "resistance" / put "support" wall. */
export function oiWall(strikes: PositioningStrike[], side: "ce" | "pe"): number | null {
  let best: PositioningStrike | null = null;
  for (const s of strikes) {
    if ((s[side]?.oi ?? 0) > (best?.[side]?.oi ?? 0)) best = s;
  }
  return best?.strike ?? null;
}

/** ATM call plus ATM put close: the move the option market is pricing into expiry. */
export function straddleRange(strikes: PositioningStrike[], spot: number | null): number | null {
  if (spot === null) return null;
  const [atm] = strikesAround(strikes, spot, 0);
  const ce = atm?.ce?.close;
  const pe = atm?.pe?.close;
  return ce != null && pe != null ? ce + pe : null;
}

/** Each cell's change since that strike's first reading of the day. */
export function changeSinceOpen(row: (number | null)[]): (number | null)[] {
  const open = row.find((v) => v !== null);
  return row.map((v) => (v === null || open == null ? null : v - open));
}

/** Each cell's change from the bucket just before it; unknown when either reading is missing. */
export function intervalChange(row: (number | null)[]): (number | null)[] {
  return row.map((v, i) => {
    const before = i > 0 ? row[i - 1] : null;
    return v === null || before === null ? null : v - before;
  });
}

/** Volume traded inside each bucket, from the day's running total. A total that fell is a bad reading. */
export function intervalVolume(row: (number | null)[]): (number | null)[] {
  return intervalChange(row).map((v) => (v !== null && v < 0 ? null : v));
}

export const BOOKS = [
  { id: "fut", label: "Index futures", long: "fut_idx_long", short: "fut_idx_short" },
  { id: "call", label: "Index calls", long: "call_long", short: "call_short" },
  { id: "put", label: "Index puts", long: "put_long", short: "put_short" },
] as const;

export type Measure = "volume" | "oi";

/** One participant's long plus short as a percentage of all four participants', for one book. */
export function share(day: ParticipantDay, measure: Measure, who: Participant, book: (typeof BOOKS)[number]): number | null {
  const table = day[measure];
  if (!table) return null;
  let all = 0;
  let own = 0;
  for (const p of PARTICIPANTS) {
    const long = table[p]?.[book.long];
    const short = table[p]?.[book.short];
    if (long == null || short == null) return null;
    all += long + short;
    if (p === who) own = long + short;
  }
  return all > 0 ? (own / all) * 100 : null;
}

/** The newest session's share and its distance, in percentage points, from the average of the earlier
 *  sessions that have the figure (`sessions` of them). */
export function composition(
  days: ParticipantDay[],
  measure: Measure,
  who: Participant,
  book: (typeof BOOKS)[number],
): { share: number | null; change: number | null; sessions: number } {
  const latest = days.length ? share(days[days.length - 1], measure, who, book) : null;
  const before = days
    .slice(0, -1)
    .map((d) => share(d, measure, who, book))
    .filter((v): v is number => v !== null);
  const mean = before.length ? before.reduce((a, b) => a + b, 0) / before.length : null;
  return { share: latest, change: latest === null || mean === null ? null : latest - mean, sessions: before.length };
}

export function net(long: number | null, short: number | null): number | null {
  return long === null || short === null ? null : long - short;
}

export function longShare(long: number | null, short: number | null): number | null {
  if (long === null || short === null || long + short <= 0) return null;
  return (long / (long + short)) * 100;
}
