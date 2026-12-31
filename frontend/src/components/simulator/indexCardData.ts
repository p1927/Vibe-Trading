import type { MarketIndexOhlcRow } from "@/lib/api";

export function changeFromClose(price: number | null, previousClose: number | null) {
  if (price == null || previousClose == null || !Number.isFinite(price) || !Number.isFinite(previousClose)) {
    return { change: null, changePct: null };
  }
  const change = price - previousClose;
  return { change, changePct: previousClose === 0 ? null : (change / previousClose) * 100 };
}

/** Compare consecutive trading sessions. Multiple rows for one day count as one session. */
export function dailyIndexCardData(rows: MarketIndexOhlcRow[]) {
  const byDay = new Map<string, number | null>();
  for (const { day, close } of rows) {
    if (!day) continue;
    if (close != null && Number.isFinite(close)) byDay.set(day, close);
    else if (!byDay.has(day)) byDay.set(day, null);
  }
  const sessions = [...byDay.entries()].sort(([left], [right]) => left.localeCompare(right));
  let latestIndex = sessions.length - 1;
  while (latestIndex >= 0 && sessions[latestIndex][1] == null) latestIndex--;
  const [asOfDay, price] = sessions[latestIndex] ?? [undefined, null];
  const previousClose = sessions[latestIndex - 1]?.[1] ?? null;
  const sparkline = sessions
    .slice(Math.max(0, latestIndex - 29), latestIndex + 1)
    .flatMap(([, close]) => close == null ? [] : [close]);
  return { price, asOfDay, previousClose, sparkline, ...changeFromClose(price, previousClose) };
}

export function indexSparklineDomain(points: { value: number }[]): [number, number] {
  let low = Infinity;
  let high = -Infinity;
  for (const { value } of points) {
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  const padding = (high - low) * 0.1 || Math.abs(high) * 0.001 || 1;
  return [low - padding, high + padding];
}
