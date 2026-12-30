
import { userError } from "@/lib/presentation/errors";
import { toast } from "sonner";
import { downloadBlob } from "@/lib/download";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import { formatIstTime } from "@/lib/istTime";
import { formatNumber } from "@/lib/formatters";
import { CandlestickChart, Download, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { api } from "@/lib/api";
import {
  buildPayoffRequest,
  buildPresetLegs,
  DEFAULT_PARAMS,
  type IndiaOptionsSource,
  type OptionLeg,
  type PayoffAlternative,
  type OptionsLabParams,
  type OptionsPayoffRequest,
  type OptionsPayoffResponse,
} from "@/lib/options";
import { StrategyBuilder } from "@/components/options/StrategyBuilder";
import { PayoffComparisons } from "@/components/options/PayoffComparisons";
import { StrategyScenarioComparison } from "@/components/options/StrategyScenarioComparison";
import { GreeksCards } from "@/components/options/GreeksCards";
import { NiftyPositioning } from "@/components/options/NiftyPositioning";
import { OptionsChainTable } from "@/components/options/OptionsChainTable";
import { IndiaSelectorPanel } from "@/components/options/IndiaSelectorPanel";
import { IndiaPopOverlayPanel } from "@/components/options/IndiaPopOverlayPanel";
import { IndiaStrategyPanel } from "@/components/options/IndiaStrategyPanel";
import { IndiaUnderlyingSelect } from "@/components/options/IndiaUnderlyingSelect";
import { OptionsLedgerMissesPanel } from "@/components/options/OptionsLedgerMissesPanel";
import { OptionsPayoffChart } from "@/components/charts/OptionsPayoffChart";
import { OptionsScenarioMatrix } from "@/components/charts/OptionsScenarioMatrix";
import { formatCurrency, MARKETS, type MarketId } from "@/lib/marketConfig";
import { ScenarioInspector } from "@/components/options/ScenarioInspector";
import { TimePayoff } from "@/components/options/TimePayoff";
import { VolatilitySurfaceGrid } from "@/components/options/VolatilitySurfaceGrid";
import { ReplayBanner } from "@/components/prediction/ReplayBanner";
import { useAnalysisState } from "@/hooks/useAnalysisState";
import { buildOptionsAnalysisJson, buildOptionsScenarioCsv } from "@/lib/optionsExport";

const ANALYZE_DEBOUNCE_MS = 250;

function MetricCard({
  label,
  value,
  badge,
  badgeTone = "neutral",
  valueTone = "neutral",
}: {
  label: string;
  value: string;
  badge?: string;
  badgeTone?: "debit" | "credit" | "neutral";
  valueTone?: "positive" | "negative" | "neutral";
}) {
  const badgeCls =
    badgeTone === "debit"
      ? "bg-danger/10 text-danger"
      : badgeTone === "credit"
        ? "bg-success/10 text-success"
        : "bg-muted text-muted-foreground";
  const valueCls =
    valueTone === "positive" ? "text-success" : valueTone === "negative" ? "text-danger" : "";
  return (
    <div className="rounded-xl border border-border/60 bg-card p-4 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs text-muted-foreground">{label}</div>
        {badge && (
          <span className={cn("rounded px-1.5 py-0.5 text-[10px] font-medium", badgeCls)}>{badge}</span>
        )}
      </div>
      <div className={cn("mt-1 truncate text-sm font-semibold tabular-nums", valueCls)}>{value}</div>
    </div>
  );
}

const VIEWS = [
  { id: "lab", label: "Strategy lab" },
  { id: "positioning", label: "Nifty positioning" },
] as const;

export function OptionsLab() {
  const [searchParams, setSearchParams] = useSearchParams();
  const view = searchParams.get("view") === "positioning" ? "positioning" : "lab";
  return (
    <div className="flex w-full flex-col">
      <nav aria-label="Options views" className="flex gap-1 border-b border-border/60 px-6 pt-4">
        {VIEWS.map((v) => (
          <button
            key={v.id}
            type="button"
            aria-current={view === v.id ? "page" : undefined}
            onClick={() => setSearchParams(v.id === "lab" ? {} : { view: v.id })}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
              view === v.id ? "border-primary" : "border-transparent text-muted-foreground",
            )}
          >
            {v.label}
          </button>
        ))}
      </nav>
      {view === "positioning" ? <NiftyPositioning /> : <StrategyLab />}
    </div>
  );
}

/** The page opens on the product's market. */
const INITIAL_MARKET: MarketId = "india_equity";

/** What a market fixes before any chain loads. 100 is the US contract; India's lot comes from the chain, and until
 * it does, figures are per unit. */
function marketParams(market: MarketId, params: OptionsLabParams): OptionsLabParams {
  const multiplier = market === "us" ? DEFAULT_PARAMS.multiplier : 1;
  return { ...params, multiplier, risk_free_rate_pct: MARKETS[market].riskFreeRatePct };
}

function StrategyLab() {
  const { t, i18n } = useTranslation();

  const [draft, setDraft] = useAnalysisState("options", {
    label: null as string | null,
    alternatives: null as PayoffAlternative[] | null,
    params: marketParams(INITIAL_MARKET, { ...DEFAULT_PARAMS, entry_spot: MARKETS[INITIAL_MARKET].defaultSpotGuess }),
    legs: buildPresetLegs("long_call", MARKETS[INITIAL_MARKET].defaultSpotGuess) ?? [],
    activePresetId: "long_call" as string | null,
    result: null as OptionsPayoffResponse | null,
    resultRequest: null as OptionsPayoffRequest | null,
    updatedAt: "",
    // Page-level market/source: governs the live chain browser and the India panels.
    market: INITIAL_MARKET as MarketId,
    source: "stock_simulator" as IndiaOptionsSource,
    underlying: "NIFTY",
    /** Ticker whose chain supplied `params.multiplier`; null when it is not a chain's lot. */
    lotTicker: null as string | null,
  });
  const { params, legs, activePresetId, result, resultRequest, updatedAt, market, source, underlying } = draft;
  const label = draft.label ?? t("options.comparison.current");
  const alternatives = draft.alternatives ?? [];
  const setParams = (params: OptionsLabParams) => setDraft((d) => ({ ...d, params }));
  const setSource = (source: IndiaOptionsSource) => setDraft((d) => ({ ...d, source }));
  // Another ticker's lot never carries over: 1 (per unit) until this one's chain says its lot.
  const dropLot = <D extends { params: OptionsLabParams; lotTicker: string | null }>(d: D): D =>
    d.lotTicker ? { ...d, lotTicker: null, params: { ...d.params, multiplier: 1 } } : d;
  const setUnderlying = (underlying: string) => setDraft((d) => ({ ...dropLot(d), underlying }));
  const [retry, setRetry] = useState(0);
  const [timeOpen, setTimeOpen] = useState(false);
  const [chainOpen, setChainOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const req = useMemo(() => {
    const primary = buildPayoffRequest(legs, params, market === "india_equity" ? underlying : undefined);
    return primary ? { ...primary, label, alternatives } : null;
  }, [legs, params, market, underlying, label, alternatives]);
  const signature = req ? JSON.stringify(req) : null;
  const currentSignature = useRef(signature);
  currentSignature.current = signature;
  const fresh = signature !== null && signature === JSON.stringify(resultRequest);
  const analysisStatus = !req ? t("analysis.invalid") : loading ? t("analysis.updating") : error ? t("analysis.failed") : fresh ? t("analysis.updated") : t("analysis.editing");
  const comparisonCurves = useMemo(
    () => result?.alternatives?.flatMap((alternative) =>
      alternative.status === "ok" && alternative.expiry_curve
        ? [{ label: alternative.label, curve: alternative.expiry_curve }]
        : [],
    ) ?? [],
    [result?.alternatives],
  );

  useEffect(() => {
    const gen = ++generation.current;
    const controller = new AbortController();
    setError(null);
    if (!req || (fresh && retry === 0)) { setLoading(false); return; }
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const res = await api.analyzeOptionsPayoff(req, controller.signal);
        if (generation.current === gen && currentSignature.current === signature) {
          setDraft((d) => ({ ...d, result: res, resultRequest: req, updatedAt: new Date().toISOString() }));
        }
      } catch (e) {
        if (!controller.signal.aborted && generation.current === gen) setError(userError(e, t("options.errorGeneric")));
      } finally {
        if (generation.current === gen) setLoading(false);
      }
    }, ANALYZE_DEBOUNCE_MS);
    return () => { clearTimeout(timer); generation.current += 1; controller.abort(); };
    // A completed result must not dispatch its own calculation again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, retry]);

  const applyPreset = (presetId: string) => {
    const presetLegs = buildPresetLegs(presetId, params.entry_spot);
    if (!presetLegs) return;
    setDraft((d) => ({ ...d, activePresetId: presetId, legs: presetLegs }));
  };

  const applySpot = useCallback((spot: number) => {
    if (!Number.isFinite(spot) || spot <= 0) return;
    setDraft((d) => ({
      ...d,
      params: { ...d.params, entry_spot: spot },
      // Rebuild the active preset's strikes around the new spot; hand-edited legs are never replaced.
      legs: (d.activePresetId && buildPresetLegs(d.activePresetId, spot)) || d.legs,
    }));
  }, [setDraft]);

  // Snap entry_spot/strikes and the multiplier to a market-appropriate scale on switch; the chain's
  // onChainMeta then refines both to the real spot and lot size.
  const setMarket = (market: MarketId) => {
    setDraft((d) => ({ ...d, market, lotTicker: null, params: marketParams(market, d.params) }));
    applySpot(MARKETS[market].defaultSpotGuess);
  };

  // US/Yahoo carries neither field, and not every India source carries lot_size.
  const handleChainMeta = useCallback(
    ({ ticker, spot, lotSize }: { ticker: string; spot?: number; lotSize?: number }) => {
      if (spot !== undefined) applySpot(spot);
      setDraft((d) => {
        if (lotSize !== undefined) return { ...d, lotTicker: ticker, params: { ...d.params, multiplier: lotSize } };
        return d.lotTicker === ticker ? d : dropLot(d);
      });
    },
    [applySpot, setDraft],
  );

  const handleLegsChange = (next: OptionLeg[]) => {
    setDraft((d) => ({ ...d, activePresetId: null, legs: next }));
  };

  const exportSnapshot = (format: "json" | "csv") => {
    if (!result || !resultRequest) return;
    try {
      const json = format === "json";
      const content = json ? buildOptionsAnalysisJson(resultRequest, result) : buildOptionsScenarioCsv(result, resultRequest);
      const blob = new Blob([content], { type: json ? "application/json;charset=utf-8" : "text/csv;charset=utf-8" });
      downloadBlob(blob, json ? "options-analysis.json" : "options-scenarios.csv");
    } catch {
      toast.error(t("projects.exportError"));
    }
  };

  const summary = result?.summary ?? null;
  const dash = "–";

  const breakevensText = summary
    ? summary.breakevens.length > 0
      ? summary.breakevens.map((be) => formatCurrency(market, be)).join(", ")
      : t("options.metrics.none")
    : dash;

  const maxProfitText = summary
    ? summary.profit_unbounded
      ? t("options.metrics.unlimited")
      : summary.max_profit !== null
        ? formatCurrency(market, summary.max_profit)
        : t("options.metrics.none")
    : dash;

  const maxLossText = summary
    ? summary.loss_unbounded
      ? t("options.metrics.unlimited")
      : summary.max_loss !== null
        ? formatCurrency(market, summary.max_loss)
        : t("options.metrics.none")
    : dash;

  return (
    <div className="flex w-full flex-col gap-4 p-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-3">
            <CandlestickChart className="h-6 w-6 text-primary" />
            <h1 className="text-2xl font-bold">{t("options.title")}</h1>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">{t("options.subtitle")}</p>
        </div>

        {/* Market/source selector — drives the live chain browser and the PoP overlay. The ranked-strategies
            and selector panels read the simulator's chain whatever is picked here. */}
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={market}
            onChange={(e) => setMarket(e.target.value as MarketId)}
            aria-label={t("options.chain.market", { defaultValue: "Market" })}
            className="rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm outline-none focus:ring-2 focus:ring-primary/40"
          >
            <option value="us">{t("options.chain.marketUs", { defaultValue: "US" })}</option>
            <option value="india_equity">
              {t("options.chain.marketIndia", { defaultValue: "India" })}
            </option>
          </select>
          {market === "india_equity" && (
            <select
              value={source}
              onChange={(e) => setSource(e.target.value as IndiaOptionsSource)}
              aria-label={t("options.chain.source", { defaultValue: "Data source" })}
              className="rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm outline-none focus:ring-2 focus:ring-primary/40"
            >
              <option value="stock_simulator">
                {t("options.chain.sourceStockSimulator", { defaultValue: "Stock Simulator" })}
              </option>
              <option value="indmoney">
                {t("options.chain.sourceIndmoney", { defaultValue: "Live (INDmoney)" })}
              </option>
              <option value="openalgo">
                {t("options.chain.sourceOpenalgo", { defaultValue: "Live (OpenAlgo)" })}
              </option>
            </select>
          )}
          {market === "india_equity" && (
            <IndiaUnderlyingSelect source={source} value={underlying} onChange={setUnderlying} />
          )}
        </div>
      </div>

      {/* The India chain, ranked strategies and overlay below read the simulator: say when it is replaying. */}
      {market === "india_equity" && <ReplayBanner />}

      {/* Builder + results */}
      <div role="status" aria-live="polite" className="rounded-lg border bg-card px-3 py-2 text-sm">
        {analysisStatus}
        {result && !fresh && <span className="ms-2 text-warning">{t("analysis.previousResult")}</span>}
        {updatedAt && <span className="ms-2 text-xs text-muted-foreground">{t("analysis.lastComputed", { time: formatIstTime(updatedAt) })}</span>}
      </div>
      <div className="grid gap-4 xl:grid-cols-[minmax(26rem,2fr)_minmax(0,3fr)]">
        <div className="min-w-0">
          <StrategyBuilder
            legs={legs}
            params={params}
            market={market}
            activePresetId={activePresetId}
            onApplyPreset={applyPreset}
            onLegsChange={handleLegsChange}
            onParamsChange={setParams}
          />
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          {req&&<a className="text-sm underline" href={"/portfolio?"+new URLSearchParams({overlay:JSON.stringify({spot:req.entry_spot,days:req.expiry_days,multiplier:req.multiplier,volatility:params.volatility_pct/100,rate:params.risk_free_rate_pct/100,legs:req.legs.map(l=>({kind:l.option_type,strike:l.strike,contracts:l.qty,currency:MARKETS[market].currencyCode}))})})}>{t("casebook.joint")} ↗</a>}
          {result && resultRequest && !fresh && (
            <section aria-label={t("analysis.previousResult")} className="rounded-lg border bg-muted/30 p-3 text-sm">
              <p className="font-medium">
                {t("options.builder.entrySpot")} <bdi>{resultRequest.entry_spot.toLocaleString(i18n.language, { maximumSignificantDigits: 15 })}</bdi>
                {" · "}{t("options.builder.expiryDays")} {resultRequest.expiry_days}
                {resultRequest.multiplier != null && <> · {t("options.builder.multiplier")} {resultRequest.multiplier}</>}
                {!!resultRequest.underlying_qty && <> · {t("options.builder.underlyingQty")} {resultRequest.underlying_qty}</>}
              </p>
              <ul className="mt-1 text-muted-foreground">
                {resultRequest.legs.map((leg, i) => (
                  <li key={i}>
                    {t(`options.builder.${leg.option_type}`)} · {t("options.builder.qty")} <bdi>{leg.qty.toLocaleString(i18n.language, { signDisplay: "always", maximumSignificantDigits: 15 })}</bdi>
                    {" · "}{t("options.builder.strike")} <bdi>{leg.strike.toLocaleString(i18n.language, { maximumSignificantDigits: 15 })}</bdi>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {/* Key-metrics strip */}
          <div className={cn("grid grid-cols-2 gap-3 2xl:grid-cols-4", (loading || !fresh) && "opacity-60")}>
            <MetricCard
              label={t("options.metrics.entryCost")}
              value={summary ? formatCurrency(market, summary.entry_cost) : dash}
              badge={summary ? t(`options.metrics.${summary.entry_side}`) : undefined}
              badgeTone={
                summary ? (summary.entry_side === "flat" ? "neutral" : summary.entry_side) : "neutral"
              }
            />
            <MetricCard label={t("options.metrics.breakevens")} value={breakevensText} />
            <MetricCard
              label={t("options.metrics.maxProfit")}
              value={maxProfitText}
              valueTone={summary && !summary.profit_unbounded && (summary.max_profit ?? 0) > 0 ? "positive" : "neutral"}
            />
            <MetricCard
              label={t("options.metrics.maxLoss")}
              value={maxLossText}
              valueTone={summary && !summary.loss_unbounded && (summary.max_loss ?? 0) < 0 ? "negative" : "neutral"}
            />
          </div>

          {/* Backend error banner */}
          {error && (
            <div role="alert" className="flex items-center justify-between rounded border border-danger/30 bg-danger/5 p-3 text-sm text-danger">{error}<button onClick={() => setRetry((n) => n + 1)}>{t("runtime.retry")}</button></div>
          )}

          {/* Payoff diagram */}
          <section className="rounded-xl border border-border/60 bg-card p-4 shadow-sm">
            <div className="mb-2 flex items-center justify-between">
              <div className="text-sm font-semibold">{t("options.payoff.title")}</div>
              <div className="flex items-center gap-2">
                {result && resultRequest && (
                  <>
                    <button type="button" onClick={() => exportSnapshot("json")} className="flex items-center gap-1 rounded-md border px-2 py-1 text-xs text-muted-foreground hover:text-foreground">
                      <Download className="h-3.5 w-3.5" />{t("options.exportJson")}
                    </button>
                    <button type="button" onClick={() => exportSnapshot("csv")} className="flex items-center gap-1 rounded-md border px-2 py-1 text-xs text-muted-foreground hover:text-foreground">
                      <Download className="h-3.5 w-3.5" />{t("options.exportCsv")}
                    </button>
                  </>
                )}
                {loading && (
                  <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    {t("options.builder.analyzing")}
                  </span>
                )}
              </div>
            </div>
            {/* Nothing computed yet because it is running or failed: not the "no data, build one" empty state. */}
            <div hidden={!result && (loading || !!error)}>
              <OptionsPayoffChart
                curve={result?.expiry_curve ?? { spot: [], pnl: [] }}
                entrySpot={resultRequest?.entry_spot ?? params.entry_spot}
                breakevens={summary?.breakevens ?? []}
                comparisonCurves={comparisonCurves}
              />
            </div>
          </section>
        </div>
      </div>

      {!!result?.expiry_scenarios?.length && (
        <section className="overflow-x-auto rounded-xl border border-border/60 bg-card p-4 shadow-sm">
          <h2 className="mb-2 text-sm font-semibold">{t("options.expiryScenarios.title")}</h2>
          <table className="w-full text-sm tabular-nums">
            <thead><tr className="text-start text-muted-foreground">
              <th className="p-2 text-start">{t("options.expiryScenarios.spot")}</th>
              <th className="p-2 text-end">{t("options.expiryScenarios.pnl")}</th>
              <th className="p-2 text-end">{t("options.expiryScenarios.return")}</th>
            </tr></thead>
            <tbody>{result.expiry_scenarios.map((row, index) => (
              <tr key={index} className="border-t border-border/40">
                <td className="p-2">{formatNumber(row.spot)}</td>
                <td className="p-2 text-end">{formatNumber(row.pnl, { maximumFractionDigits: 2 })}</td>
                <td className="p-2 text-end">{row.return_percent == null ? "—" : `${row.return_percent.toFixed(2)}%`}</td>
              </tr>
            ))}</tbody>
          </table>
        </section>
      )}

      <PayoffComparisons
        label={label} alternatives={alternatives} legs={legs} comparisons={result?.comparisons}
        onChange={(label, alternatives) => setDraft((d) => ({ ...d, label, alternatives }))}
      />
      {result && resultRequest && <StrategyScenarioComparison request={resultRequest} payoff={result} />}

      {/* Portfolio Greeks */}
      {result && <GreeksCards greeks={result.greeks} />}

      {/* Spot x IV scenario matrix */}
      <section className="rounded-xl border border-border/60 bg-card p-4 shadow-sm">
        <div className="mb-2 text-sm font-semibold">{t("options.scenario.title")}</div>
        {result?.scenario_grid && <ScenarioInspector grid={result.scenario_grid} />}
        <div hidden={!result && (loading || !!error)}>
          <OptionsScenarioMatrix
            grid={result?.scenario_grid ?? { iv_values: [], spot: [], pnl: [] }}
          />
        </div>
        {result && result.limitations.length > 0 && (
          <ul className="mt-2 list-disc ps-5 text-xs text-muted-foreground">
            {result.limitations.map((lim, i) => (
              <li key={i}>{lim}</li>
            ))}
          </ul>
        )}
      </section>

      <details className="rounded-xl border bg-card p-4" onToggle={e => setTimeOpen(e.currentTarget.open)}>
        <summary className="cursor-pointer font-semibold">{t("options.timePayoff")}</summary>
        {timeOpen && resultRequest && fresh && <TimePayoff key={signature} request={resultRequest} />}
        {timeOpen && !fresh && <p role="status" className="text-sm text-muted-foreground">
          {analysisStatus}
        </p>}
      </details>

      {/* Observed and interpolated volatility surface */}
      <VolatilitySurfaceGrid />

      {/* Live options chain: market/source come from the page-level selector. India opens it at once so the
          builder gets the real spot and lot size; US stays on demand. */}
      <details className="rounded-xl border bg-card p-4" open={market !== "us" || chainOpen} onToggle={(e) => setChainOpen(e.currentTarget.open)}>
        <summary className="cursor-pointer text-sm font-semibold">{t("options.chain.title", { market: t(MARKETS[market].labelKey as never) })}</summary>
        <p className="my-2 text-xs text-muted-foreground">{t("analysis.chainOnDemand")}</p>
        {(chainOpen || market !== "us") && (
          <OptionsChainTable
            referenceSpot={params.entry_spot}
            market={market}
            source={source}
            underlying={market === "india_equity" ? underlying : undefined}
            onChainMeta={handleChainMeta}
          />
        )}
      </details>

      {/* Keyed by selection: a switch reseeds the ticker and drops the previous underlying's results (and Approve). */}
      {market === "india_equity" && <IndiaStrategyPanel key={`strategy:${underlying}`} underlying={underlying} />}
      {market === "india_equity" && <IndiaPopOverlayPanel key={`pop:${underlying}:${source}`} underlying={underlying} source={source} />}
      {market === "india_equity" && <IndiaSelectorPanel key={`selector:${underlying}`} underlying={underlying} />}
      {market === "india_equity" && <OptionsLedgerMissesPanel underlying={underlying} />}

      <p className="pb-2 text-xs text-muted-foreground">{t("options.disclaimer")}</p>
    </div>
  );
}
