import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, ChevronDown, ChevronUp, Loader2, Newspaper, RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import { NewsScenarioPathChart } from "@/components/charts/NewsScenarioPathChart";
import {
  api,
  type IndexNewsImpactReport,
  type IndexPredictionArtifact,
  type IndexPredictionNewsPipelineHealth,
  type NewsFactorScenarioTimelineResponse,
} from "@/lib/api";
import { formatIst } from "@/lib/istTime";
import { noForecastReasonLabel } from "@/lib/statusCodeLabels";
import { safeHttpUrl } from "@/lib/safeUrl";

interface Props {
  horizonDays: number;
  pollMs?: number;
  monitorEnabled?: boolean;
  shockCalibration?: IndexPredictionArtifact["news_shock_calibration"];
  /** When provided (even `null`), this panel renders from server-pushed data instead of
   * self-fetching — used by CommandCenter.tsx's SSE stream so news updates arrive without
   * a poll timer or refresh click. `undefined` (the default) keeps this panel's normal
   * self-fetching behavior unchanged for every other caller (e.g. Prediction.tsx). */
  externalReport?: IndexNewsImpactReport | null;
  /** Push-driven only: what to say while no report has arrived (nothing is known about the hub yet). */
  noReportText?: string;
  /** The index research doc's data_warnings; only the news ones (feed, calibration) are shown, beside the factor ranking. */
  dataWarnings?: string[];
}

function statusBadge(status?: string) {
  switch (status) {
    case "approved":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
          <ShieldCheck className="h-3 w-3" /> Verified
        </span>
      );
    case "partial":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
          <CheckCircle2 className="h-3 w-3" /> Partial
        </span>
      );
    case "rejected":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-red-500/15 px-2 py-0.5 text-[10px] font-medium text-red-700 dark:text-red-400">
          <ShieldAlert className="h-3 w-3" /> Rejected
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
          {status ?? "pending"}
        </span>
      );
  }
}

function formatPts(n?: number | null) {
  if (n == null || Number.isNaN(n)) return "—";
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(0)} pts`;
}

/**
 * True when the engine explicitly declined to forecast, per Decision 14 of
 * 2026-09-06-news-impact-constant. Checked via `forecast_available === false` first (the
 * unambiguous signal) and falling back to "both figures are null on a non-empty blob" for
 * events stored before that field existed. Deliberately NOT `!predicted?.return_pct`: a
 * genuine 0.0% forecast is falsy and is a real prediction, not a silence.
 */
function noForecast(predicted?: {
  return_pct?: number | null;
  nifty_points?: number | null;
  forecast_available?: boolean;
} | null): boolean {
  if (!predicted || Object.keys(predicted).length === 0) return false;
  if (predicted.forecast_available === false) return true;
  return predicted.return_pct == null && predicted.nifty_points == null;
}

function consensusBadge(consensus?: {
  direction?: string;
  confidence?: number;
  ref_count?: number;
}) {
  if (!consensus?.direction) return null;
  const direction = consensus.direction;
  const tone =
    direction === "bullish"
      ? "text-emerald-700 dark:text-emerald-400 bg-emerald-500/10"
      : direction === "bearish"
        ? "text-red-700 dark:text-red-400 bg-red-500/10"
        : "text-muted-foreground bg-muted";
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium capitalize", tone)}>
      {direction}
      {consensus.confidence != null ? ` · ${Math.round(consensus.confidence * 100)}%` : ""}
      {consensus.ref_count ? ` · ${consensus.ref_count} refs` : ""}
    </span>
  );
}

export function NewsImpactPanel({
  horizonDays,
  pollMs = 0,
  monitorEnabled,
  shockCalibration,
  externalReport,
  dataWarnings,
  noReportText,
}: Props) {
  const pushDriven = externalReport !== undefined;
  const [report, setReport] = useState<IndexNewsImpactReport | null>(null);
  const [newsPipeline, setNewsPipeline] = useState<IndexPredictionNewsPipelineHealth | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pipelineError, setPipelineError] = useState<string | null>(null);
  const [showRejected, setShowRejected] = useState(false);
  const [expandedFactor, setExpandedFactor] = useState<string | null>(null);
  const [factorTimelines, setFactorTimelines] = useState<
    Record<string, { status: "loading" | "ok" | "error"; data?: NewsFactorScenarioTimelineResponse; message?: string }>
  >({});

  const horizonRef = useRef(horizonDays);
  horizonRef.current = horizonDays;

  const toggleFactorTimeline = useCallback(
    (factorId: string, shockPct?: number) => {
      if (expandedFactor === factorId) {
        setExpandedFactor(null);
        return;
      }
      setExpandedFactor(factorId);
      if (factorTimelines[factorId] && factorTimelines[factorId].status !== "error") return; // an error is retried
      const horizonAtRequest = horizonDays;
      setFactorTimelines((prev) => ({ ...prev, [factorId]: { status: "loading" } }));
      void api
        .getNewsFactorScenarioTimeline("NIFTY", factorId, shockPct, horizonDays)
        .then((res) => {
          if (horizonRef.current !== horizonAtRequest) return;
          if (res.status !== "ok") {
            setFactorTimelines((prev) => ({
              ...prev,
              [factorId]: { status: "error", message: res.message || "Timeline unavailable" },
            }));
            return;
          }
          setFactorTimelines((prev) => ({ ...prev, [factorId]: { status: "ok", data: res } }));
        })
        .catch((e) => {
          if (horizonRef.current !== horizonAtRequest) return;
          setFactorTimelines((prev) => ({
            ...prev,
            [factorId]: { status: "error", message: e instanceof Error ? e.message : "Failed to load timeline" },
          }));
        });
    },
    [expandedFactor, factorTimelines, horizonDays],
  );

  // A slow answer for an earlier horizon/filter must not replace the current one.
  const loadSeq = useRef(0);
  const load = useCallback(
    async (refresh = false) => {
      const mine = ++loadSeq.current;
      setLoading(true);
      setError(null);
      try {
        const res = await api.getIndexPredictionNewsImpact(
          "NIFTY",
          refresh,
          horizonDays,
          showRejected,
        );
        if (mine === loadSeq.current) setReport(res.report ?? null);
      } catch (e) {
        if (mine === loadSeq.current) setError(e instanceof Error ? e.message : "Failed to load news impact");
      } finally {
        if (mine === loadSeq.current) setLoading(false);
      }
    },
    [horizonDays, showRejected],
  );

  useEffect(() => {
    if (pushDriven) return;
    void load(false);
  }, [load, pushDriven]);

  // Push-driven mode: render whatever the SSE stream last sent, no fetch of our own.
  useEffect(() => {
    if (!pushDriven) return;
    setReport(externalReport ?? null);
  }, [pushDriven, externalReport]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await api.getIndexPredictionJobs();
        if (!cancelled) {
          setNewsPipeline(res.news_pipeline ?? null);
          setPipelineError(null);
        }
      } catch (e) {
        if (!cancelled) {
          setNewsPipeline(null);
          setPipelineError(e instanceof Error ? e.message : "request failed");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Per-factor timelines are computed for one horizon: a cached one is wrong for the next.
  useEffect(() => {
    setFactorTimelines({});
    setExpandedFactor(null);
  }, [horizonDays]);

  useEffect(() => {
    // Push-driven mode renders the SSE stream's report; a poll of our own would overwrite it (two writers).
    if (pushDriven || !monitorEnabled || !pollMs || pollMs < 30_000) return;
    const id = window.setInterval(() => void load(false), pollMs);
    return () => window.clearInterval(id);
  }, [load, monitorEnabled, pollMs, pushDriven]);

  const items = report?.items ?? [];
  const summary = report?.summary;
  const debate = report?.debate_summary;
  const rejectedCount = summary?.rejected_count ?? summary?.rejected_skipped ?? 0;
  const hubEmpty = report?.status === "hub_empty" || (!items.length && report?.status !== "ok");
  const pendingCount = (summary as { pending_count?: number } | undefined)?.pending_count ?? 0;
  const ingestPaused = Boolean(
    report?.ingest_blocked || report?.pipeline_paused || newsPipeline?.pipeline_paused,
  );
  const ingestBlockedMessage =
    report?.user_message ||
    newsPipeline?.user_message ||
    "LLM-Wiki is not running — start LLM Wiki.app and set LLM_WIKI_PROJECT_ID in .env before ingesting news.";

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <div className="flex items-center gap-2">
          <Newspaper className="h-4 w-4" />
          <span>
            {summary?.approved_count ?? "—"} verified · {summary?.partial_count ?? "—"} partial
            {rejectedCount > 0 && !showRejected ? ` · ${rejectedCount} rejected (hidden)` : ""}
            {summary?.source === "hub_events" ? " · hub events" : ""}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {/* pushed reports carry no rejected rows and this panel does not refetch them: no dead control */}
          {pushDriven ? null : (
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={showRejected}
                onChange={(e) => setShowRejected(e.target.checked)}
                className="h-3 w-3"
              />
              Show rejected
            </label>
          )}
          <button
            type="button"
            onClick={() => void load(true)}
            disabled={loading || ingestPaused}
            title={ingestPaused ? ingestBlockedMessage : undefined}
            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 hover:bg-muted/60 disabled:opacity-50"
          >
            {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
            Ingest new
          </button>
        </div>
      </div>

      {ingestPaused ? (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-300">
          <p className="font-medium text-foreground">News ingest paused</p>
          <p className="mt-0.5">{ingestBlockedMessage}</p>
        </div>
      ) : null}

      {report?.ingest_note ? <p className="text-[11px] text-muted-foreground">{report.ingest_note}</p> : null}

      {pipelineError && !ingestPaused ? (
        <p className="text-[11px] text-amber-700 dark:text-amber-400">
          News pipeline status unknown ({pipelineError}) — ingest may be paused.
        </p>
      ) : null}

      {debate?.view ? (
        <div className="rounded-lg border border-dashed bg-muted/20 px-3 py-2 text-[12px]">
          <span className="font-medium text-foreground">Agents: {debate.view}</span>
          {debate.excerpt ? (
            <p className="mt-1 text-muted-foreground line-clamp-2">{debate.excerpt}</p>
          ) : null}
        </div>
      ) : null}

      {shockCalibration?.topics && Object.keys(shockCalibration.topics).length ? (
        <div className="rounded-lg border bg-muted/10 px-3 py-2 text-[11px]">
          <p className="font-medium text-foreground">Calibrated topic shocks (reconciled ledger)</p>
          <p className="text-muted-foreground">
            {shockCalibration.reconciled_total ?? 0} matured stories · overlay{" "}
            {shockCalibration.news_event_overlay_status ?? "pending"}
          </p>
          <ul className="mt-2 space-y-1">
            {Object.entries(shockCalibration.topics)
              .filter(([, v]) => v.overlay_eligible)
              .slice(0, 6)
              .map(([topic, row]) => (
                <li key={topic} className="flex justify-between gap-2 tabular-nums">
                  <span className="capitalize">{topic.replace(/_/g, " ")}</span>
                  <span>
                    med err {row.median_calibration_error != null ? `${row.median_calibration_error.toFixed(2)}%` : "—"}
                    {" · "}n={row.sample_count}
                  </span>
                </li>
              ))}
          </ul>
        </div>
      ) : null}

      {dataWarnings
        ?.filter((w) => /^News (feed|calibration) /.test(w))
        .map((w) => (
          <p key={w} className="text-[11px] text-amber-700 dark:text-amber-400">
            {w}
          </p>
        ))}

      {summary?.staging_union_error ? (
        <p className="text-[11px] text-amber-700 dark:text-amber-400">
          Queued headlines could not be read — this list may be missing the newest ones.
        </p>
      ) : null}

      {report?.top_factors_error ? (
        // a failed ranking read is not "no factor is moving Nifty"
        <p className="text-[11px] text-red-600 dark:text-red-400">
          Factor ranking could not be computed (the news hub read failed) — factors are unknown, not absent.
        </p>
      ) : null}

      {report?.top_factors && report.top_factors.length ? (
        <div className="rounded-lg border bg-muted/10 px-3 py-2 text-[11px]">
          <p className="font-medium text-foreground">Top factors moving NIFTY</p>
          <p className="text-muted-foreground">
            Ranked across {report.top_factors_lookback_count ?? report.top_factors.length} recent verified
            headlines, deduplicated and weighted by source credibility
          </p>
          <ul className="mt-2 space-y-2">
            {report.top_factors.slice(0, 5).map((factor) => {
              const tone =
                factor.direction === "bullish"
                  ? "text-emerald-700 dark:text-emerald-400 bg-emerald-500/10"
                  : factor.direction === "bearish"
                    ? "text-red-700 dark:text-red-400 bg-red-500/10"
                    : "text-muted-foreground bg-muted";
              return (
                <li key={factor.factor_id} className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      {factor.description ?? factor.factor_id.replace(/_/g, " ")}
                    </span>
                    <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium capitalize", tone)}>
                      {factor.direction ?? "neutral"}
                    </span>
                  </div>
                  <p className="tabular-nums text-muted-foreground">
                    {formatPts(factor.net_weighted_nifty_points)} net · {factor.article_count ?? 0} article
                    {(factor.article_count ?? 0) === 1 ? "" : "s"}
                    {factor.calibration?.overlay_eligible ? ` · n=${factor.calibration.sample_count}` : ""}
                  </p>
                  {factor.articles?.length ? (
                    <ul className="ml-3 space-y-0.5 border-l pl-2 text-muted-foreground">
                      {factor.articles.map((article, idx) => (
                        <li key={article.canonical_story_id || `${factor.factor_id}-${idx}`} className="truncate">
                          {safeHttpUrl(article.url) ? (
                            <a
                              href={safeHttpUrl(article.url)}
                              target="_blank"
                              rel="noreferrer"
                              className="hover:text-foreground hover:underline"
                            >
                              {article.title}
                            </a>
                          ) : (
                            article.title
                          )}
                          {article.source ? ` — ${article.source}` : ""}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => toggleFactorTimeline(factor.factor_id, factor.calibration?.calibrated_shock_pct)}
                    className="inline-flex items-center gap-1 text-[10px] font-medium text-foreground/70 hover:text-foreground"
                  >
                    {expandedFactor === factor.factor_id ? (
                      <ChevronUp className="h-3 w-3" />
                    ) : (
                      <ChevronDown className="h-3 w-3" />
                    )}
                    {expandedFactor === factor.factor_id ? "Hide timeline" : "Show timeline"}
                  </button>
                  {expandedFactor === factor.factor_id ? (
                    <div className="rounded-md border bg-background/60 p-1">
                      {factorTimelines[factor.factor_id]?.status === "loading" ? (
                        <p className="flex items-center gap-1 px-2 py-3 text-muted-foreground">
                          <Loader2 className="h-3 w-3 animate-spin" /> Loading timeline…
                        </p>
                      ) : factorTimelines[factor.factor_id]?.status === "error" ? (
                        <p className="px-2 py-3 text-red-600 dark:text-red-400">
                          {factorTimelines[factor.factor_id]?.message}
                        </p>
                      ) : factorTimelines[factor.factor_id]?.data ? (
                        <NewsScenarioPathChart
                          baselinePath={factorTimelines[factor.factor_id]?.data?.baseline?.path}
                          outcomes={factorTimelines[factor.factor_id]?.data?.outcomes}
                          fanBand={factorTimelines[factor.factor_id]?.data?.fan_band}
                          compact
                          showLegend={false}
                          height={160}
                        />
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {report.top_factors.length > 5 ? (
            <div className="mt-3 border-t pt-2 opacity-60">
              <p className="text-muted-foreground">Lower-impact factors</p>
              <ul className="mt-1 space-y-1">
                {report.top_factors.slice(5, 10).map((factor) => (
                  <li key={factor.factor_id} className="flex items-center justify-between gap-2 tabular-nums">
                    <span className="truncate">{factor.description ?? factor.factor_id.replace(/_/g, " ")}</span>
                    <span className="shrink-0 text-muted-foreground">
                      {formatPts(factor.net_weighted_nifty_points)} · {factor.article_count ?? 0} article
                      {(factor.article_count ?? 0) === 1 ? "" : "s"}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      {error ? <p className="text-[11px] text-red-600 dark:text-red-400">{error}</p> : null}

      {/* a failed load says only its error: "nothing in the hub" is a claim about a read that never happened */}
      {pushDriven && !report && noReportText ? (
        <p role="status" className="rounded-xl border border-dashed bg-muted/20 px-4 py-6 text-center text-[12px] text-muted-foreground">
          {noReportText}
        </p>
      ) : null}

      {!items.length && !loading && !(error && !report) && !(pushDriven && !report) ? (
        <div className="rounded-xl border border-dashed bg-muted/20 px-4 py-6 text-center text-[12px] text-muted-foreground space-y-2">
          <p>
            {hubEmpty
              ? "No verified headlines in hub yet."
              : "No headlines match the current filters."}
          </p>
          <p>
            Run analysis with <span className="font-medium text-foreground">Refresh all 50 constituents</span>{" "}
            checked to ingest per-stock news, or click <span className="font-medium text-foreground">Ingest new</span>{" "}
            for index-level NIFTY news only.
          </p>
          {pendingCount > 0 ? (
            <p className="text-[11px]">
              {pendingCount} staging ref{pendingCount === 1 ? "" : "s"} queued — distillation may still be running.
            </p>
          ) : null}
          {pushDriven ? null : (
            <p className="text-[10px] opacity-80">
              Rejected clickbait stays in hub but is hidden unless you enable Show rejected.
            </p>
          )}
        </div>
      ) : null}

      <div className="grid gap-3">
        {items.map((item) => {
          const predicted = item.predicted ?? item.predicted_impact;
          const actual = item.actual ?? item.actual_impact;
          const verification = item.verification;
          const vStatus = verification?.status ?? item.verification_status;
          const facts = item.structured_summary?.facts ?? [];
          const eventMeta = item.event_meta ?? item.structured_summary?.event_meta;
          const consensus = item.consensus ?? eventMeta?.consensus;
          const eventTimeline = eventMeta?.timeline ?? [];
          const references = item.references ?? eventMeta?.references ?? [];
          const sources = item.sources ?? [];
          const attributionRows =
            sources.length > 0
              ? sources.map((s) => ({
                  key: `${s.vendor}-${s.url}`,
                  label: s.publisher || s.vendor,
                  url: s.url,
                }))
              : references.map((ref) => ({
                  key: ref.ref_id || ref.url || ref.raw_title,
                  label: ref.publisher || ref.vendor || "source",
                  url: ref.url,
                  subtitle: ref.raw_title,
                }));
          return (
            <article
              key={item.id ?? item.title}
              className="rounded-xl border bg-card p-4 shadow-sm"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1 basis-60 space-y-1">
                  <h4 className="text-[13px] font-semibold leading-snug">{item.title}</h4>
                  {item.raw_headline && item.raw_headline !== item.title ? (
                    <p className="text-[10px] text-muted-foreground line-through opacity-70">
                      Headline: {item.raw_headline}
                    </p>
                  ) : null}
                  <p className="text-[11px] text-muted-foreground">
                    {item.source}
                    {sources.length > 1 ? ` · ${sources.length} sources merged` : ""}
                    {item.published_at ? ` · ${formatIst(item.published_at)}` : ""}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {item.single_source ? (
                    <span
                      title="Backed by one article; counted at half weight"
                      className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                    >
                      Single source
                    </span>
                  ) : null}
                  {consensusBadge(consensus)}
                  {statusBadge(vStatus)}
                </div>
              </div>

              {item.content_summary ? (
                <p className="mt-2 text-[12px] leading-relaxed text-foreground/90">{item.content_summary}</p>
              ) : null}

              {facts.length ? (
                <ul className="mt-2 list-disc space-y-0.5 pl-4 text-[11px] text-muted-foreground">
                  {facts.slice(0, 3).map((f, i) => (
                    <li key={`${f}-${i}`}>{f}</li>
                  ))}
                </ul>
              ) : null}

              {attributionRows.length ? (
                <details className="mt-2 text-[10px] text-muted-foreground">
                  <summary className="cursor-pointer">
                    References ({attributionRows.length}
                    {sources.length > 1 ? " sources merged" : ""})
                  </summary>
                  <ul className="mt-1 space-y-0.5">
                    {attributionRows.map((row) => (
                      <li key={row.key}>
                        {row.label}
                        {"subtitle" in row && row.subtitle ? ` — ${row.subtitle.slice(0, 80)}` : ""}
                        {row.url ? ` · ${row.url.slice(0, 60)}` : ""}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}

              {eventTimeline.length ? (
                <details className="mt-2 text-[10px] text-muted-foreground">
                  <summary className="cursor-pointer">Event timeline ({eventTimeline.length})</summary>
                  <ul className="mt-1 space-y-1">
                    {eventTimeline.slice(-5).map((entry, idx) => (
                      <li key={`${entry.at}-${idx}`}>
                        <span className="font-medium capitalize text-foreground/80">
                          {entry.kind ?? "update"}
                        </span>
                        {entry.at ? ` · ${formatIst(entry.at)}` : ""}
                        {entry.summary ? ` — ${entry.summary.slice(0, 120)}` : ""}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}

              <div className="mt-3 flex flex-wrap gap-1.5">
                {(item.tags?.topics ?? []).map((topic) => (
                  <span
                    key={`topic-${topic}`}
                    className="rounded-md bg-blue-500/10 px-2 py-0.5 text-[10px] font-medium text-blue-700 dark:text-blue-300"
                  >
                    {topic}
                  </span>
                ))}
                {(item.tags?.themes ?? []).map((theme) => (
                  <span
                    key={`theme-${theme}`}
                    className="rounded-md bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300"
                  >
                    {theme}
                  </span>
                ))}
                {(item.tagged_factors ?? item.tags?.factors?.map((f) => ({ factor: f })) ?? []).map((t) => (
                  <span
                    key={t.factor}
                    className="rounded-md bg-muted px-2 py-0.5 text-[10px] font-medium"
                  >
                    {t.factor}
                  </span>
                ))}
              </div>

              {vStatus !== "rejected" ? (
                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  <div className="rounded-lg bg-muted/40 px-3 py-2">
                    <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Model predicted</p>
                    {!predicted || Object.keys(predicted).length === 0 ? (
                      <p className="text-[14px] font-semibold text-muted-foreground">Pending</p>
                    ) : noForecast(predicted) ? (
                      // Decision 14 of 2026-09-06-news-impact-constant: when the engine has
                      // no calibrated number for this story's bucket it emits an explicit
                      // null forecast with a reason instead of inventing one. Rendering that
                      // through formatPts produced a green em-dash under "Model predicted",
                      // indistinguishable from a zero or from a value still loading — which
                      // is the exact misreading the decision exists to prevent. The absence
                      // is the information, so say it in words and show the reason.
                      <>
                        <p className="text-[13px] font-semibold text-muted-foreground">No forecast</p>
                        <p className="text-[10px] text-muted-foreground">
                          {noForecastReasonLabel(predicted?.no_forecast_reason)}
                        </p>
                      </>
                    ) : (
                      <p
                        className={cn(
                          "text-[14px] font-semibold tabular-nums",
                          (predicted?.nifty_points ?? predicted?.return_pct ?? 0) < 0
                            ? "text-red-600 dark:text-red-400"
                            : "text-emerald-700 dark:text-emerald-400",
                        )}
                      >
                        {formatPts(predicted?.nifty_points)}
                        {predicted?.return_pct != null
                          ? ` (${predicted.return_pct > 0 ? "+" : ""}${predicted.return_pct.toFixed(2)}%)`
                          : ""}
                      </p>
                    )}
                    <p className="text-[10px] text-muted-foreground">
                      Horizon: {item.horizon_trading_days ?? horizonDays} sessions
                      {item.maturity_date ? ` → ${item.maturity_date}` : ""}
                    </p>
                  </div>
                  <div className="rounded-lg bg-muted/40 px-3 py-2">
                    <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Actual (at maturity)</p>
                    <p className="text-[14px] font-semibold tabular-nums text-muted-foreground">
                      {actual?.nifty_points != null ? formatPts(actual.nifty_points) : "Pending"}
                    </p>
                  </div>
                </div>
              ) : null}

              {(verification?.claims ?? []).length ? (
                <details className="mt-3 text-[11px]">
                  <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
                    Data verification ({verification?.claims?.length} claims)
                  </summary>
                  <ul className="mt-2 space-y-1">
                    {verification?.claims?.map((c, i) => (
                      <li key={`${c.factor}-${i}`} className="flex gap-2">
                        <span
                          className={cn(
                            "shrink-0 font-medium",
                            c.verdict === "supported" && "text-emerald-600",
                            c.verdict === "contradicted" && "text-red-600",
                          )}
                        >
                          {c.verdict}
                        </span>
                        <span className="text-muted-foreground">
                          {c.factor}: {c.evidence}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {verification?.approval_note ? (
                    <p className="mt-2 flex items-start gap-1 text-muted-foreground">
                      <ShieldAlert className="mt-0.5 h-3 w-3 shrink-0" />
                      {verification.approval_note}
                    </p>
                  ) : null}
                </details>
              ) : null}

              {item.confidence_note ? (
                <p className="mt-2 text-[10px] text-muted-foreground">{item.confidence_note}</p>
              ) : null}
            </article>
          );
        })}
      </div>
    </div>
  );
}
