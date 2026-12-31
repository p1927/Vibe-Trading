import { Line, LineChart, ReferenceLine, ResponsiveContainer, YAxis } from "recharts";
import { cn } from "@/lib/utils";
import { formatSignedPercent } from "@/lib/formatters";
import { indexSparklineDomain } from "./indexCardData";

export interface IndexCardProps {
  name: string;
  price: number | null;
  change: number | null;
  changePct: number | null;
  /** Closing/last-traded values, oldest first — rendered as a chromeless sparkline. */
  sparkline: number[];
  /** Trading date of the displayed close, if available. */
  asOfDay?: string;
  /** Undefined for non-index cards. Null means the prior session close is unavailable. */
  previousClose?: number | null;
  /** Short freshness label, e.g. "LIVE" or "EOD". */
  badge?: string;
  loading?: boolean;
  error?: string | null;
}

// This card renders every market now (US/China/Japan/Russia/Middle East/Latin America/
// currencies/global factors, not just India), so the number grouping needs to be
// locale-neutral — "en-IN"'s lakh/crore grouping (e.g. "1,71,031.73") reads as broken for a
// non-Indian index; "en-US"'s standard thousands grouping is the universal convention.
function fmtPrice(v: number | null): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return v.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function fmtChange(v: number | null): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${v >= 0 ? "+" : ""}${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}


/** Compact ticker card: name, price, change, and a chromeless sparkline —
 * the "quick glance" style used by the market-overview strip this mirrors. */
export function IndexCard({ name, price, change, changePct, sparkline, asOfDay, previousClose, badge, loading, error }: IndexCardProps) {
  // No previous close means an unknown change: neutral, never a green "up".
  const known = change != null && Number.isFinite(change);
  const up = known && change >= 0;
  const color = !known ? "#6b7280" : up ? "#16a34a" : "#dc2626";
  const points = sparkline.filter(Number.isFinite).map((value) => ({ value }));
  const isIndex = previousClose !== undefined;
  const pct = formatSignedPercent(changePct, 2, "");

  return (
    <div className="flex min-w-0 flex-col rounded-xl border bg-card p-3">
      <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
        <p className="min-w-0 break-words text-sm font-semibold">{name}</p>
        {badge && !error && (
          <span className="rounded-full bg-muted px-1.5 py-0.5 text-[9px] font-medium text-muted-foreground">
            {badge}{asOfDay && <> · <time dateTime={asOfDay}>{asOfDay}</time></>}
          </span>
        )}
      </div>
      {error ? (
        <p className="mt-2 text-[11px] text-destructive">{error}</p>
      ) : loading ? (
        <p className="mt-2 text-[11px] text-muted-foreground">Loading…</p>
      ) : (
        <>
          <p className="mt-1 break-words text-lg font-semibold tabular-nums">{fmtPrice(price)}</p>
          <p
            className={cn("text-xs tabular-nums", !known ? "text-muted-foreground" : up ? "text-emerald-600" : "text-red-600")}
            title={isIndex && previousClose != null ? `Previous trading close: ${fmtPrice(previousClose)}` : undefined}
          >
            {isIndex && <span className="sr-only">Daily change: </span>}
            {fmtChange(change)}{isIndex && known ? " pts" : ""}{pct ? (isIndex ? ` (${pct})` : ` ${pct}`) : ""}
          </p>
          {points.length > 1 && (
            <div className="mt-auto h-14 w-full min-w-0 pt-2" role="img" aria-label={`${name} price history`}>
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={points} margin={{ top: 4, right: 3, bottom: 4, left: 3 }}>
                  <YAxis type="number" hide domain={indexSparklineDomain(points)} allowDataOverflow />
                  {previousClose != null && Number.isFinite(previousClose) && (
                    <ReferenceLine y={previousClose} ifOverflow="hidden" stroke="currentColor" strokeDasharray="2 3" className="text-muted-foreground/40" />
                  )}
                  <Line type="linear" dataKey="value" stroke={color} strokeWidth={1.5} dot={false} isAnimationActive={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}
        </>
      )}
    </div>
  );
}
