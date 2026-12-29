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

/** Front-expiry open interest by strike (row) and time (column), from recorded chain snapshots. */
export interface IntradayFlow {
  date: string;
  expiry: string;
  times: string[];
  strikes: number[];
  ce: (number | null)[][];
  pe: (number | null)[][];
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

export function net(long: number | null, short: number | null): number | null {
  return long === null || short === null ? null : long - short;
}

export function longShare(long: number | null, short: number | null): number | null {
  if (long === null || short === null || long + short <= 0) return null;
  return (long / (long + short)) * 100;
}
