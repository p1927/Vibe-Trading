import { useEffect, useState } from "react";
import { ApiError, api, type TopConstituentRow } from "@/lib/api";
import { IndexCard, type IndexCardProps } from "./IndexCard";
import { dailyIndexCardData } from "./indexCardData";
import { fetchMarketBundle, subscribeMarketBundle, type MarketBundleData } from "./marketBundleCache";

interface SectorCardState extends IndexCardProps {
  key: string;
}

function fmtMarketCap(v: number): string {
  if (!Number.isFinite(v)) return "—";
  if (v >= 1e12) return `${(v / 1e12).toFixed(2)}T`;
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
}

/** Sector-index cards + top-constituents table for one market — the frontend consumer
 * `sector_indices()`/`top_constituents()` never had (see
 * .claude/backlog/items/2026-08-23-tradingview-sector-constituent-integration.md). Only the
 * `kind: "sector"` entries render as cards here — `kind: "headline"` entries are the same
 * indices `GlobalMarketsPanel`'s own card grid already shows above this panel, so repeating
 * them here would just duplicate that view. Top constituents 404s (`NotSourcedError`, CN/RU/US)
 * render as an honest "not sourced" note, never a crash or a silently-empty table — same
 * convention `EconomyPanel` uses for its own per-market gaps. */
export function SectorIndicesPanel({ country, label }: { country: string; label: string }) {
  const [sectorCards, setSectorCards] = useState<SectorCardState[]>([]);
  const [sectorsLoading, setSectorsLoading] = useState(true);
  const [sectorsError, setSectorsError] = useState<string | null>(null);

  const [constituents, setConstituents] = useState<TopConstituentRow[] | null>(null);
  const [constituentsLoading, setConstituentsLoading] = useState(true);
  const [constituentsNotSourced, setConstituentsNotSourced] = useState(false);
  const [constituentsError, setConstituentsError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSectorsLoading(true);
    setSectorsError(null);
    setSectorCards([]);

    // Shared with `GlobalMarketsPanel` — one bundle request covers both panels' index-history
    // needs for this market, cached/deduped so switching tabs doesn't double the requests.
    let current: MarketBundleData | undefined;
    const update = (data: MarketBundleData) => {
      if (cancelled || current === data) return;
      current = data;
      setSectorCards(
        data.sectors.map((entry) => {
          const summary = dailyIndexCardData(entry.rows);
          return {
            key: entry.name, name: entry.label, ...summary,
            badge: entry.saved || entry.rows.some((row) => row.stale) ? "Saved EOD" : "EOD",
            loading: Boolean(entry.refreshing && summary.price == null),
            error: summary.price == null ? entry.error ?? (entry.refreshing ? null : "No settled history") : null,
          };
        }),
      );
      setSectorsLoading(false);
      setSectorsError(null);
    };
    const unsubscribe = subscribeMarketBundle(country, update);
    fetchMarketBundle(country)
      .then(update)
      .catch((err) => {
        if (cancelled) return;
        setSectorsError(err instanceof Error ? err.message : String(err));
        setSectorsLoading(false);
      });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [country]);

  useEffect(() => {
    let cancelled = false;
    setConstituentsLoading(true);
    setConstituentsNotSourced(false);
    setConstituentsError(null);
    setConstituents(null);

    api
      .getMarketTopConstituents(country, 10)
      .then((res) => {
        if (cancelled) return;
        setConstituents(Array.isArray(res.data) ? res.data : []);
        setConstituentsLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        const notSourced = err instanceof ApiError && err.status === 404;
        setConstituentsNotSourced(notSourced);
        if (!notSourced) setConstituentsError(err instanceof Error ? err.message : String(err));
        setConstituentsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [country]);

  return (
    <div className="min-w-0 space-y-5 [container-type:inline-size]">
      <div>
        <p className="mb-2 text-[11px] text-muted-foreground">
          {label}'s sector indices, sourced live via TradingView.
        </p>
        {sectorsError ? (
          <p className="text-[11px] text-destructive">{sectorsError}</p>
        ) : sectorsLoading ? (
          <p className="text-[11px] text-muted-foreground">Loading…</p>
        ) : sectorCards.length === 0 ? (
          <p className="text-[11px] text-muted-foreground">No sector indices wired for this market yet.</p>
        ) : (
          <div className="grid min-w-0 gap-3 [@container_(min-width:21rem)]:grid-cols-2 [@container_(min-width:34rem)]:grid-cols-3 [@container_(min-width:46rem)]:grid-cols-4">
            {sectorCards.map((c) => (
              <IndexCard
                key={c.key}
                name={c.name}
                price={c.price}
                change={c.change}
                changePct={c.changePct}
                sparkline={c.sparkline}
                asOfDay={c.asOfDay}
                previousClose={c.previousClose}
                badge={c.badge}
                loading={c.loading}
                error={c.error}
              />
            ))}
          </div>
        )}
      </div>

      <div>
        <p className="mb-2 text-xs font-semibold">Top Constituents</p>
        {constituentsLoading ? (
          <p className="text-[11px] text-muted-foreground">Loading…</p>
        ) : constituentsNotSourced ? (
          <p className="text-[11px] text-muted-foreground" data-testid="constituents-not-sourced">
            Not sourced for this market — no live constituent-ranking query is registered here.
          </p>
        ) : constituentsError ? (
          <p className="text-[11px] text-destructive">{constituentsError}</p>
        ) : !constituents || constituents.length === 0 ? (
          <p className="text-[11px] text-muted-foreground">No constituents returned.</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b bg-muted/40 text-left text-[11px] text-muted-foreground">
                  <th className="px-2 py-1.5">#</th>
                  <th className="px-2 py-1.5">Symbol</th>
                  <th className="px-2 py-1.5">Sector</th>
                  <th className="px-2 py-1.5 text-right">Close</th>
                  <th className="px-2 py-1.5 text-right">Market Cap</th>
                </tr>
              </thead>
              <tbody>
                {constituents.map((row, i) => (
                  <tr key={row.symbol} className="border-b last:border-0">
                    <td className="px-2 py-1.5 text-muted-foreground">{i + 1}</td>
                    <td className="px-2 py-1.5 font-medium">{row.symbol}</td>
                    <td className="px-2 py-1.5 text-muted-foreground">{row.sector ?? "—"}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">
                      {typeof row.close === "number" ? row.close.toLocaleString("en-US", { maximumFractionDigits: 2 }) : "—"}
                    </td>
                    <td className="px-2 py-1.5 text-right tabular-nums">
                      {typeof row.market_cap_basic === "number" ? fmtMarketCap(row.market_cap_basic) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
