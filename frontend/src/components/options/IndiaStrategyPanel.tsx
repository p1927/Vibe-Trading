import { useCallback, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { api } from "@/lib/api";
import type { IndiaOptionsResearchData, RankedOptionStrategy, SelectorCandidate } from "@/lib/options";
import { formatCurrency } from "@/lib/marketConfig";
import { formatNumber } from "@/lib/formatters";
import { formatIst } from "@/lib/istTime";
import { MODEL_ESTIMATE_NOTE } from "@/lib/modelEstimateNote";
import { useLatestRequest } from "@/hooks/useLatestRequest";
import { LegsTable } from "./LegsTable";

const DEFAULT_TICKER = "NIFTY";

function StrategyCard({ strategy }: { strategy: RankedOptionStrategy }) {
  const { t } = useTranslation();
  const legs = strategy.legs;
  // An unbounded side has no max: the ranker's figure there is only the payoff chart window's edge.
  const payoff = strategy.payoff as { unlimited_profit?: boolean; unlimited_loss?: boolean } | undefined;
  return (
    <div className="rounded-lg border border-border/60 bg-muted/20 p-3">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="text-sm font-semibold">
          {strategy.name ?? t("options.india.strategyFallbackName", { defaultValue: "Strategy" })}
        </div>
        {strategy.tier && (
          <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
            {strategy.tier}
          </span>
        )}
      </div>
      <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-muted-foreground sm:grid-cols-4">
        <div>
          {t("options.india.score", { defaultValue: "Score" })}{" "}
          <span className="font-medium text-foreground">{formatNumber(strategy.score, { maximumFractionDigits: 2 })}</span>
        </div>
        <div>
          {t("options.india.pop", { defaultValue: "PoP" })}{" "}
          <span className="font-medium text-foreground">
            {strategy.pop != null && Number.isFinite(strategy.pop) ? `${formatNumber(strategy.pop * 100, { maximumFractionDigits: 0 })}%` : "–"}
          </span>
          {strategy.iv_assumed ? (
            <span className="ml-1 text-amber-600 dark:text-amber-400">
              {t("options.india.ivAssumed", { defaultValue: "(IV assumed 18%: no IV in the data)" })}
            </span>
          ) : null}
          {strategy.carry_source === "assumed_rate_no_dividend" ? (
            <span className="ml-1 text-amber-600 dark:text-amber-400">
              {t("options.india.carryAssumed", { defaultValue: "(carry assumed 7%, no dividend)" })}
            </span>
          ) : null}
        </div>
        <div>
          {t("options.metrics.maxProfit")}{" "}
          <span className="font-medium text-foreground">
            {payoff?.unlimited_profit ? t("options.metrics.unlimited") : formatCurrency("india_equity", strategy.net_max_profit ?? null)}
          </span>
        </div>
        <div>
          {t("options.metrics.maxLoss")}{" "}
          <span className="font-medium text-foreground">
            {payoff?.unlimited_loss ? t("options.metrics.unlimited") : formatCurrency("india_equity", strategy.net_max_loss ?? null)}
          </span>
        </div>
        <div className="col-span-2">
          {t("options.metrics.breakevens")}{" "}
          <span className="font-medium text-foreground">
            {strategy.breakevens?.length
              ? strategy.breakevens.map((b) => formatNumber(b, { maximumFractionDigits: 0 })).join(", ")
              : t("options.metrics.none")}
          </span>
        </div>
      </div>
      <LegsTable legs={legs as SelectorCandidate["legs"]} />
    </div>
  );
}

/**
 * India-only auto-ranked strategy suggestions from `GET /options/research`
 * (`dataflows/options_research`'s candidate-generation + ranking pipeline).
 *
 * Deliberately its own panel rather than feeding StrategyBuilder/the payoff
 * chart: a ranked strategy is a different product from a user-built payoff
 * (auto-selected, possibly multi-leg, scored) — see the backend tool's docs.
 */
interface Props {
  /** Underlying picked from the page-level India picker — seeds the ticker
   * input as a convenience default. Does NOT auto-trigger a fetch: a real
   * run takes ~156s end to end, so switching the page-level underlying
   * shouldn't fire an expensive request the user didn't explicitly ask for. */
  underlying?: string;
}

export function IndiaStrategyPanel({ underlying }: Props) {
  const { t } = useTranslation();
  const [tickerInput, setTickerInput] = useState(underlying || DEFAULT_TICKER);
  const [data, setData] = useState<IndiaOptionsResearchData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const beginLoad = useLatestRequest();

  const load = useCallback(async (ticker: string) => {
    const current = beginLoad();
    setLoading(true);
    setError(null);
    setData(null); // the previous ticker's ranking is not current while this one is being scored
    try {
      const res = await api.getIndiaOptionsResearch(ticker);
      if (!current()) return;
      if (!res.ok || !res.data) {
        setError(res.error || t("options.india.requestFailed", { defaultValue: "Request failed" }));
        setData(null);
        return;
      }
      setData(res.data);
    } catch (e) {
      if (!current()) return;
      setError(
        e instanceof Error
          ? e.message
          : t("options.india.requestFailed", { defaultValue: "Request failed" }),
      );
      setData(null);
    } finally {
      if (current()) setLoading(false);
    }
  }, [t, beginLoad]);

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const ticker = tickerInput.trim().toUpperCase();
    if (!ticker) return;
    void load(ticker);
  };

  return (
    <section className="rounded-xl border border-border/60 bg-card p-4 shadow-sm">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-sm font-semibold">
            {t("options.india.title", { defaultValue: "India: Ranked Strategy Suggestions" })}
          </div>
          <div className="text-xs text-muted-foreground">
            {t("options.india.disclaimer", {
              defaultValue:
                "Auto-generated and scored — not a substitute for the manual payoff builder above.",
            })}
            {loading &&
              ` ${t("options.india.latencyNote", {
                defaultValue: "Fetching live data across several sources can take up to ~3 minutes.",
              })}`}
          </div>
        </div>
        <form onSubmit={onSubmit} className="flex items-center gap-2">
          <input
            type="text"
            value={tickerInput}
            onChange={(e) => setTickerInput(e.target.value)}
            placeholder={DEFAULT_TICKER}
            className="w-28 rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm uppercase outline-none focus:ring-2 focus:ring-primary/40"
          />
          <button
            type="submit"
            disabled={loading}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : t("options.india.load", { defaultValue: "Load" })}
          </button>
        </form>
      </div>

      <p className="mb-3 text-xs text-muted-foreground">{MODEL_ESTIMATE_NOTE}</p>

      {error && (
        <div className="mb-3 rounded border border-danger/30 bg-danger/5 p-3 text-sm text-danger">
          {error}
        </div>
      )}

      {data && !error && (
        <>
          <div className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span>
              {t("options.india.spot", { defaultValue: "Spot" })}{" "}
              <span className="font-medium text-foreground">
                {formatCurrency("india_equity", data.spot)}
              </span>
            </span>
            <span>
              {t("options.chain.atm")}{" "}
              <span className="font-medium text-foreground">
                {formatCurrency("india_equity", data.atm_strike)}
              </span>
            </span>
            <span>
              {t("options.india.pcr", { defaultValue: "PCR" })}{" "}
              <span className="font-medium text-foreground">{formatNumber(data.pcr, { maximumFractionDigits: 2 })}</span>
            </span>
            <span>
              {t("options.chain.expiration")}{" "}
              <span className="font-medium text-foreground">{data.expiry || "–"}</span>
            </span>
            {data.as_of ? (
              <span data-testid="india-strategy-as-of">
                {t("options.india.asOf", { defaultValue: "As of" })}{" "}
                <span className="font-medium text-foreground">{formatIst(data.as_of)}</span>
              </span>
            ) : null}
          </div>
          {data.warnings?.length ? (
            <ul className="mb-2 text-[11px] text-amber-600 dark:text-amber-400" data-testid="india-strategy-warnings">
              {data.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          ) : null}
          {data.ranked_strategies.length > 0 && (
            <p className="mb-2 text-[11px] text-muted-foreground">
              {t("options.india.chargesNote", {
                defaultValue: "Max profit and loss are after entry charges; exit charges are not included.",
              })}
            </p>
          )}
          {data.ranked_strategies.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t("options.india.noStrategies", { defaultValue: "No ranked strategies returned." })}
            </p>
          ) : (
            <div className={cn("grid gap-2", "sm:grid-cols-2 lg:grid-cols-3")}>
              {data.ranked_strategies.map((strategy, i) => (
                <StrategyCard key={i} strategy={strategy} />
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
