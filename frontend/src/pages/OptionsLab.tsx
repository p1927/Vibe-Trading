import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import { CandlestickChart, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { api } from "@/lib/api";
import {
  buildPayoffRequest,
  buildPresetLegs,
  DEFAULT_PARAMS,
  type IndiaOptionsSource,
  type OptionLeg,
  type OptionsLabParams,
  type OptionsPayoffRequest,
  type OptionsPayoffResponse,
} from "@/lib/options";
import { StrategyBuilder } from "@/components/options/StrategyBuilder";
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

const ANALYZE_DEBOUNCE_MS = 500;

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

function StrategyLab() {
  const { t } = useTranslation();

  // Page-level market/source — governs both the live chain browser and the
  // India ranked-strategies panel below, so there's one place to switch the
  // whole page toward India instead of a control buried in a sub-panel.
  const [market, setMarket] = useState<MarketId>("us");
  const [source, setSource] = useState<IndiaOptionsSource>("stock_simulator");
  const [underlying, setUnderlying] = useState("NIFTY");

  const [params, setParams] = useState<OptionsLabParams>(DEFAULT_PARAMS);
  const [legs, setLegs] = useState<OptionLeg[]>(
    () => buildPresetLegs("long_call", DEFAULT_PARAMS.entry_spot) ?? [],
  );
  const [activePresetId, setActivePresetId] = useState<string | null>("long_call");
  // Ref so the market-switch effect and the live-spot callback can each
  // rebuild legs against the currently-active preset without depending on
  // (and re-running on every keystroke change of) `activePresetId`.
  const activePresetIdRef = useRef(activePresetId);
  activePresetIdRef.current = activePresetId;
  const [result, setResult] = useState<OptionsPayoffResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);

  const analyze = useCallback(
    async (req: OptionsPayoffRequest) => {
      const gen = ++generation.current;
      setLoading(true);
      setError(null);
      try {
        const res = await api.analyzeOptionsPayoff(req);
        if (generation.current === gen) setResult(res);
      } catch (e) {
        if (generation.current === gen) {
          setError(e instanceof Error ? e.message : t("options.errorGeneric"));
        }
      } finally {
        if (generation.current === gen) setLoading(false);
      }
    },
    [t],
  );

  useEffect(() => {
    const req = buildPayoffRequest(legs, params);
    if (!req) return;
    const timer = setTimeout(() => void analyze(req), ANALYZE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [legs, params, analyze]);

  const applyPreset = (presetId: string) => {
    const presetLegs = buildPresetLegs(presetId, params.entry_spot);
    if (!presetLegs) return;
    setActivePresetId(presetId);
    setLegs(presetLegs);
  };

  const applySpot = useCallback((spot: number) => {
    if (!Number.isFinite(spot) || spot <= 0) return;
    setParams((prev) => ({ ...prev, entry_spot: spot }));
    const presetLegs = buildPresetLegs(activePresetIdRef.current ?? "long_call", spot);
    if (presetLegs) setLegs(presetLegs);
  }, []);

  // Snap entry_spot/strikes and the contract multiplier to a market-
  // appropriate scale immediately on switch — OptionsChainTable's
  // onChainMeta callback (below) then refines both to the real spot/lot
  // size once its chain loads.
  useEffect(() => {
    applySpot(MARKETS[market].defaultSpotGuess);
    setParams((prev) => ({ ...prev, multiplier: DEFAULT_PARAMS.multiplier }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [market]);

  // Fired by OptionsChainTable once a chain loads — aligns entry_spot/
  // strikes to the real underlying spot and the multiplier to the real
  // exchange lot size (India only; US/Yahoo carries neither field, and not
  // every India source carries lot_size yet — see OptionsChainTable).
  const handleChainMeta = useCallback(
    (meta: { spot?: number; lotSize?: number }) => {
      if (meta.spot !== undefined) applySpot(meta.spot);
      if (meta.lotSize !== undefined) {
        setParams((prev) => ({ ...prev, multiplier: meta.lotSize as number }));
      }
    },
    [applySpot],
  );

  const handleLegsChange = (next: OptionLeg[]) => {
    setActivePresetId(null);
    setLegs(next);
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

        {/* Market/source selector — drives the live chain browser and the
            India ranked-strategies panel further down the page. */}
        <div className="flex items-center gap-2">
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

      {/* Builder + results */}
      <div className="grid gap-4 xl:grid-cols-3">
        <div className="xl:col-span-1">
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

        <div className="flex flex-col gap-4 xl:col-span-2">
          {/* Key-metrics strip */}
          <div className={cn("grid grid-cols-2 gap-3 lg:grid-cols-4", loading && "opacity-60")}>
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
            <div className="rounded border border-danger/30 bg-danger/5 p-3 text-sm text-danger">{error}</div>
          )}

          {/* Payoff diagram */}
          <section className="rounded-xl border border-border/60 bg-card p-4 shadow-sm">
            <div className="mb-2 flex items-center justify-between">
              <div className="text-sm font-semibold">{t("options.payoff.title")}</div>
              {loading && (
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {t("options.builder.analyzing")}
                </span>
              )}
            </div>
            <OptionsPayoffChart
              curve={result?.expiry_curve ?? { spot: [], pnl: [] }}
              entrySpot={params.entry_spot}
              breakevens={summary?.breakevens ?? []}
            />
          </section>
        </div>
      </div>

      {/* Portfolio Greeks */}
      {result && <GreeksCards greeks={result.greeks} />}

      {/* Spot x IV scenario matrix */}
      <section className="rounded-xl border border-border/60 bg-card p-4 shadow-sm">
        <div className="mb-2 text-sm font-semibold">{t("options.scenario.title")}</div>
        <OptionsScenarioMatrix
          grid={result?.scenario_grid ?? { iv_values: [], spot: [], pnl: [] }}
        />
        {result && result.limitations.length > 0 && (
          <ul className="mt-2 list-disc ps-5 text-xs text-muted-foreground">
            {result.limitations.map((lim, i) => (
              <li key={i}>{lim}</li>
            ))}
          </ul>
        )}
      </section>

      {/* Live options chain — market/source come from the page-level selector */}
      <OptionsChainTable
        referenceSpot={params.entry_spot}
        market={market}
        source={source}
        underlying={market === "india_equity" ? underlying : undefined}
        onChainMeta={handleChainMeta}
      />

      {market === "india_equity" && <IndiaStrategyPanel underlying={underlying} />}

      {market === "india_equity" && (
        <IndiaPopOverlayPanel underlying={underlying} source={source} />
      )}

      {market === "india_equity" && <IndiaSelectorPanel underlying={underlying} />}
      {market === "india_equity" && <OptionsLedgerMissesPanel underlying={underlying} />}

      <p className="pb-2 text-xs text-muted-foreground">{t("options.disclaimer")}</p>
    </div>
  );
}
