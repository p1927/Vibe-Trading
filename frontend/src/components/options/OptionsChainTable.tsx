import { StrikeLadder } from "./StrikeLadder";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { api } from "@/lib/api";
import { useAnalysisState } from "@/hooks/useAnalysisState";
import {
  bidAskSpreadPct,
  expirationLabel,
  nearestStrikeIndex,
  type IndiaOptionsSource,
  type OptionsChainData,
  type OptionsContractRow,
} from "@/lib/options";
import { formatCurrency, MARKETS, type MarketId } from "@/lib/marketConfig";
import { formatNumber } from "@/lib/formatters";
import { formatIst, formatIstDate } from "@/lib/istTime";

const DEFAULT_TICKER = "AAPL";

/** The name the source picker uses, never the wire code. */
function useSourceName(): (code: string) => string {
  const { t } = useTranslation();
  return (code) => ({
    stock_simulator: t("options.chain.sourceStockSimulator", { defaultValue: "Stock Simulator" }),
    indmoney: t("options.chain.sourceIndmoney", { defaultValue: "Live (INDmoney)" }),
    openalgo: t("options.chain.sourceOpenalgo", { defaultValue: "Live (OpenAlgo)" }),
    yahoo: "Yahoo Finance",
  })[code] ?? code;
}

function fmt(market: MarketId, v: number | null, maxDigits = 2): string {
  return formatCurrency(market, v, { maximumFractionDigits: maxDigits });
}

function fmtIv(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "–";
  return `${(v * 100).toFixed(1)}%`;
}

function fmtSpread(bid: number | null, ask: number | null): string {
  const pct = bidAskSpreadPct(bid, ask);
  return pct === null ? "–" : `${pct.toFixed(2)}%`;
}

interface WingTableProps {
  title: string;
  rows: OptionsContractRow[];
  atmStrike: number | null;
  market: MarketId;
  showAll?: boolean;
}

function WingTable({ title, rows, atmStrike, market, showAll }: WingTableProps) {
  const { t } = useTranslation();
  const sorted = useMemo(() => {
    const nearby = !showAll && atmStrike !== null
      ? [...rows].sort((a, b) => Math.abs(a.strike - atmStrike) - Math.abs(b.strike - atmStrike)).slice(0, 15)
      : rows;
    return [...nearby].sort((a, b) => a.strike - b.strike);
  }, [rows, atmStrike, showAll]);

  const headers = [
    t("options.chain.strike"),
    t("options.chain.last"),
    t("options.chain.bid"),
    t("options.chain.ask"),
    t("options.chain.spread"),
    t("options.chain.volume"),
    t("options.chain.openInterest"),
    t("options.chain.iv"),
    t("options.chain.itm"),
  ];

  return (
    <div>
      <div className="mb-1.5 text-xs font-semibold text-muted-foreground">{title}</div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-xs text-muted-foreground">
              {headers.map((h, i) => (
                <th
                  key={h}
                  className={cn(
                    "border-b border-border/60 pb-1.5 pe-3 font-medium whitespace-nowrap",
                    i === 0 ? "text-start" : "text-end",
                  )}
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sorted.map((row) => {
              const isAtm = atmStrike !== null && row.strike === atmStrike;
              return (
                <tr
                  key={row.contract_symbol}
                  className={cn(
                    "border-b border-border/30 transition-colors",
                    isAtm ? "bg-primary/10" : "hover:bg-muted/40",
                  )}
                >
                  <td className="py-1.5 pe-3 text-start font-medium tabular-nums whitespace-nowrap">
                    {row.strike.toLocaleString(MARKETS[market].locale, { maximumFractionDigits: 2 })}
                    {isAtm && (
                      <span className="ms-1.5 rounded bg-primary/15 px-1 py-0.5 text-[10px] font-medium text-primary">
                        {t("options.chain.atm")}
                      </span>
                    )}
                  </td>
                  <td className="py-1.5 pe-3 text-end tabular-nums">
                    {row.stale && <span className="me-1 text-[10px] font-medium text-warning" title={t("options.chain.staleTitle", { defaultValue: "An old price with no recent trade, not a current quote" })}>{t("options.chain.stale", { defaultValue: "old price" })}</span>}
                    {fmt(market, row.last_price)}
                  </td>
                  <td className="py-1.5 pe-3 text-end tabular-nums">{fmt(market, row.bid)}</td>
                  <td className="py-1.5 pe-3 text-end tabular-nums">{fmt(market, row.ask)}</td>
                  <td className="py-1.5 pe-3 text-end tabular-nums text-muted-foreground">
                    {row.bid != null && row.ask != null && row.bid > row.ask ? <span className="text-warning">{t("options.chain.crossed")}</span> : fmtSpread(row.bid, row.ask)}
                  </td>
                  <td className="py-1.5 pe-3 text-end tabular-nums">{formatNumber(row.volume, { maximumFractionDigits: 0 })}</td>
                  <td className="py-1.5 pe-3 text-end tabular-nums">{formatNumber(row.open_interest, { maximumFractionDigits: 0 })}</td>
                  <td className="py-1.5 pe-3 text-end tabular-nums">{fmtIv(row.implied_volatility)}</td>
                  <td className="py-1.5 text-end">
                    {row.in_the_money && (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        {t("options.chain.itm")}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function SkeletonRows() {
  return (
    <div className="space-y-1.5 py-2">
      {[1, 2, 3, 4, 5, 6].map((i) => (
        <div key={i} className="h-6 rounded bg-muted/50 animate-pulse" />
      ))}
    </div>
  );
}

interface Props {
  /** Entry spot from the builder: last-resort ATM anchor for chains that carry no spot of their own. */
  referenceSpot?: number;
  /** Market/source are controlled from the page-level selector (OptionsLab). */
  market?: MarketId;
  source?: IndiaOptionsSource;
  /** Underlying picked from the page-level India picker; ignored for `market === "us"`. */
  underlying?: string;
  /** Fired once a chain successfully loads, with whatever the source
   * carries, so the page can align the payoff builder's entry_spot/strikes
   * and contract multiplier to the actual market. Either field may be absent. */
  onChainMeta?: (meta: { ticker: string; spot?: number; lotSize?: number }) => void;
}

export function OptionsChainTable({ referenceSpot, market = "us", source, underlying, onChainMeta }: Props = {}) {
  const { t, i18n } = useTranslation();
  const defaultTicker = market === "us" ? DEFAULT_TICKER : underlying || MARKETS[market].defaultTicker;
  // One draft per page selection: switching market/underlying never shows the previous market's chain.
  const draftKey = market === "us" ? "options-chain" : `options-chain:${market}:${source ?? ""}:${defaultTicker}`;
  const [draft, setDraft] = useAnalysisState(draftKey, { tickerInput: defaultTicker, data: null as OptionsChainData | null, fetchedAt: "", showAll: false });
  const { tickerInput, data, fetchedAt, showAll } = draft;
  const setTickerInput = (tickerInput: string) => setDraft((d) => ({ ...d, tickerInput }));
  const setData = (data: OptionsChainData | null) => setDraft((d) => ({ ...d, data, fetchedAt: data ? new Date().toISOString() : "" }));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Which source answered (a recorded/replayed chain and a live one look identical otherwise).
  const [answeredBy, setAnsweredBy] = useState<string | null>(null);
  const sourceName = useSourceName();
  const generation = useRef(0);
  const lastRequest = useRef<{ ticker: string; expiration?: number }>({ ticker: defaultTicker });

  const load = useCallback(async (ticker: string, expiration?: number) => {
    const gen = ++generation.current;
    lastRequest.current = { ticker, expiration };
    setLoading(true);
    setError(null);
    try {
      const res = market === "us"
        ? await api.getOptionsChain(ticker, expiration)
        : await api.getOptionsChain(ticker, expiration, undefined, { market, source });
      if (generation.current !== gen) return;
      if (!res.ok || !res.data) {
        setError(res.error || t("options.chain.errorTitle"));
        setData(null);
        return;
      }
      setData(res.data);
      setAnsweredBy(res.source || null);
      const ltp = res.data.underlying_ltp;
      const lotSize = res.data.lot_size;
      const meta: { ticker: string; spot?: number; lotSize?: number } = { ticker };
      if (ltp != null && Number.isFinite(ltp) && ltp > 0) meta.spot = ltp;
      if (lotSize != null && Number.isFinite(lotSize) && lotSize > 0) meta.lotSize = lotSize;
      onChainMeta?.(meta); // a chain without a lot size is news too: the page must drop another ticker's lot
    } catch (e) {
      if (generation.current !== gen) return;
      setError(e instanceof Error ? e.message : t("options.chain.errorTitle"));
      setData(null);
    } finally {
      if (generation.current === gen) setLoading(false);
    }
  }, [t, market, source, onChainMeta, setDraft]);

  // Own the initial request for each page selection. A US chain restored from the tab draft is refreshed by its
  // load button; an India selection is re-read so the builder gets this underlying's spot and lot size.
  useEffect(() => {
    setAnsweredBy(null);
    if (market !== "us" || !data) void load(tickerInput.trim().toUpperCase() || defaultTicker);
    return () => { generation.current += 1; };
    // Translation changes must not invalidate an in-flight refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [market, source, underlying]);

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const ticker = tickerInput.trim().toUpperCase();
    if (!ticker) return;
    void load(ticker, ticker === data?.ticker ? data?.expiration : undefined);
  };

  let atmStrike = data?.atm_strike != null && Number.isFinite(data.atm_strike)
    && data.atm_strike > 0 ? data.atm_strike : null;
  // Sources may send no ATM strike: the chain's own LTP first, else where its call ITM flags flip,
  // and only then the builder's entry spot (a placeholder for a chain that says neither).
  if (atmStrike === null && data) {
    const itm = data.calls.filter((r) => r.in_the_money === true).map((r) => r.strike);
    const otm = data.calls.filter((r) => r.in_the_money === false).map((r) => r.strike);
    const flip = itm.length && otm.length ? (Math.max(...itm) + Math.min(...otm)) / 2 : undefined;
    const spot = [data.underlying_ltp, flip, referenceSpot].find(
      (v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0,
    );
    const index = spot === undefined ? -1 : nearestStrikeIndex(data.calls, spot);
    if (index >= 0) atmStrike = data.calls[index].strike;
  }

  return (
    <section className="rounded-xl border border-border/60 bg-card p-4 shadow-sm">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm font-semibold">
          {t("options.chain.title", { market: t(MARKETS[market].labelKey as never) })}
        </div>
        <form onSubmit={onSubmit} className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={tickerInput}
            onChange={(e) => setTickerInput(e.target.value)}
            placeholder={MARKETS[market].defaultTicker}
            aria-label={t("options.chain.ticker")}
            className="w-24 rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm uppercase outline-none focus:ring-2 focus:ring-primary/40"
          />
          <select
            value={data?.expiration ?? ""}
            onChange={(e) => {
              const exp = e.target.value === "" ? undefined : Number(e.target.value);
              if (data) void load(data.ticker, exp);
            }}
            disabled={!data || loading || data.ticker !== tickerInput.trim().toUpperCase()}
            aria-label={t("options.chain.expiration")}
            className="rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm outline-none focus:ring-2 focus:ring-primary/40 disabled:opacity-50"
          >
            {(data?.expirations ?? []).map((exp) => (
              <option key={exp} value={exp}>
                {market === "us" ? expirationLabel(exp, i18n.language) : formatIstDate(exp * 1000)}
              </option>
            ))}
          </select>
          <button
            type="submit"
            disabled={loading}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {t("options.chain.load")}
          </button>
        </form>
      </div>

      {data && answeredBy && !loading ? (
        <p className="mb-2 text-[10px] text-muted-foreground" data-testid="options-chain-source">
          Source: {sourceName(answeredBy)}
          {data.underlying_ltp != null ? ` · underlying ${formatNumber(data.underlying_ltp, { maximumFractionDigits: 2 })}` : ""}
        </p>
      ) : null}
      {data && <div className="mb-3 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
        <span>{t("analysis.chainQuote", { ticker: data.ticker, price: fmt(market, data.underlying_price ?? data.underlying_ltp ?? null) })}</span>
        <span>{t("analysis.lastFetched", { time: fetchedAt ? formatIst(fetchedAt) : "–" })}</span>
        {atmStrike !== null && <button type="button" className="text-primary underline" onClick={() => setDraft((d) => ({ ...d, showAll: !d.showAll }))}>{t(showAll ? "analysis.nearAtm" : "analysis.allStrikes")}</button>}
      </div>}

      {data?.stale && (
        <p role="alert" className="mb-3 rounded border border-warning/40 bg-warning/5 p-2 text-xs text-warning">
          {data.stale_reason}
        </p>
      )}

      {error && (
        <div className="mb-3 flex items-center justify-between gap-3 rounded border border-danger/30 bg-danger/5 p-3 text-sm text-danger">
          <span>
            <b>{t("options.chain.errorTitle")}.</b> {error}
          </span>
          <button
            type="button"
            onClick={() => void load(lastRequest.current.ticker, lastRequest.current.expiration)}
            className="shrink-0 rounded border border-danger/40 px-2.5 py-1 text-xs font-medium transition-colors hover:bg-danger/10"
          >
            {t("options.chain.retry")}
          </button>
        </div>
      )}

      {loading ? (
        <div aria-label={t("options.chain.loading")}>
          <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {t("options.chain.loading")}
          </div>
          <SkeletonRows />
        </div>
      ) : data ? (
        data.calls.length === 0 && data.puts.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("options.chain.noData")}</p>
        ) : (
          <div className="flex flex-col gap-5">
            <StrikeLadder key={data.ticker + ":" + data.expiration} data={data} showAll={showAll}/>
            {data.calls.length > 0 && (
              <WingTable title={t("options.chain.calls")} rows={data.calls} atmStrike={atmStrike} market={market} showAll={showAll} />
            )}
            {data.puts.length > 0 && (
              <WingTable title={t("options.chain.puts")} rows={data.puts} atmStrike={atmStrike} market={market} showAll={showAll} />
            )}
          </div>
        )
      ) : !error ? (
        <p className="text-sm text-muted-foreground">{t("options.chain.noData")}</p>
      ) : null}
    </section>
  );
}
