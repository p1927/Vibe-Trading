import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { PredictionControls } from "@/components/prediction/PredictionControls";
import { PredictionSummary } from "@/components/prediction/PredictionSummary";
import { CauseAttributionPanel } from "@/components/prediction/CauseAttributionPanel";
import { FactorImpactWorkbench } from "@/components/prediction/FactorImpactWorkbench";
import { FactorCompositionTable } from "@/components/prediction/FactorCompositionTable";
import { EquationCard } from "@/components/prediction/EquationCard";
import { TrackScoreboardPanel } from "@/components/prediction/TrackScoreboardPanel";
import { TrackScoreboardProgressPanel } from "@/components/prediction/TrackScoreboardProgressPanel";
import { pollTrackScoreboardJob } from "@/lib/trackScoreboardUtils";
import { BacktestEvaluationPanel } from "@/components/prediction/BacktestEvaluationPanel";
import { LedgerMissesPanel } from "@/components/prediction/LedgerMissesPanel";
import { FanDeltaPanel } from "@/components/prediction/FanDeltaPanel";
import { ExecutionBacktestPanel } from "@/components/prediction/ExecutionBacktestPanel";
import { PredictionMissAnalysisPanel } from "@/components/prediction/PredictionMissAnalysisPanel";
import { IndexFactorLedgerPanel } from "@/components/prediction/IndexFactorLedgerPanel";
import { ForecastHistorySection } from "@/components/prediction/ForecastHistorySection";
import { IndexFactorTimelineChart } from "@/components/charts/IndexFactorTimelineChart";
import { ForecastReplayPanel, ForecastTrackRecord } from "@/components/prediction/forecast-replay";
import { NiftyMarketContextChart } from "@/components/charts/NiftyMarketContextChart";
import { PredictionDecompositionChart } from "@/components/charts/PredictionDecompositionChart";
import { ScenarioTiles } from "@/components/prediction/ScenarioTiles";
import { ConstituentDrivers } from "@/components/prediction/ConstituentDrivers";
import { SectorBreadthPanel } from "@/components/prediction/SectorBreadthPanel";
import { PredictionLearningPanel } from "@/components/prediction/PredictionLearningPanel";
import { PredictionPipelinePanel } from "@/components/prediction/PredictionPipelinePanel";
import { PredictionRunningStrip } from "@/components/prediction/PredictionRunningStrip";
import { ReplayBanner } from "@/components/prediction/ReplayBanner";
import { DerivativesFactorsPanel } from "@/components/prediction/DerivativesFactorsPanel";
import { ForecastEngineSection } from "@/components/prediction/ForecastEngineSection";
import { PredictionScheduledJobsPanel } from "@/components/prediction/PredictionScheduledJobsPanel";
import { DataCapturePanel } from "@/components/prediction/DataCapturePanel";
import { NewsTriggerPanel } from "@/components/prediction/NewsTriggerPanel";
import { NewsImpactPanel } from "@/components/prediction/NewsImpactPanel";
import { PredictionVerificationPanel } from "@/components/prediction/PredictionVerificationPanel";
import { PredictionSectionHeader } from "@/components/prediction/PredictionSectionHeader";
import { TechnicalContextStrip } from "@/components/prediction/TechnicalContextStrip";
import { QuantReviewPanel } from "@/components/prediction/QuantReviewPanel";
import { ExternalPredictionsPanel } from "@/components/prediction/ExternalPredictionsPanel";
import { NewsScenarioCanvas } from "@/components/prediction/NewsScenarioCanvas";
import { useExternalPredictions } from "@/hooks/useExternalPredictions";
import { useIndexPrediction } from "@/hooks/useIndexPrediction";
import { useLatestRequest } from "@/hooks/useLatestRequest";
import { useIndexPredictionLive } from "@/hooks/useIndexPredictionLive";
import { cancelPredictionRunClient } from "@/hooks/usePredictionRunCoordinator";
import { usePredictionRunStore } from "@/stores/predictionRun";
import {
  api,
  type IndexBacktestReport,
  type IndexCounterfactualRow,
  type IndexMissAnalysisReport,
  type IndexFactorHistoryPoint,
  type IndexPredictionHistoryMeta,
  type IndexPredictionHistoryRow,
  type IndexSimulationResult,
  type IndexTrackScoreboardReport,
  type NewsScenarioDateRange,
  type TradePlanWidget,
} from "@/lib/api";
import { cn } from "@/lib/utils";
import { normalizePipelineAsOf, pipelineAsOfMatches } from "@/lib/pipelineSnapshot";
import { scenarioDocToWidget } from "@/lib/newsScenarioUtils";

const EmbeddedAgent = lazy(() =>
  import("@/pages/Agent").then((m) => ({ default: m.Agent })),
);

import { MACRO_DRIFT_FACTORS } from "@/lib/factorHistoryUtils";
import { statusCodeLabel } from "@/lib/statusCodeLabels";

/** Why a report read failed: the envelope's message, else the one inside an `{status: "error"}` report. */
function failureText(res: { message?: string; report?: object | null }, fallback: string): string {
  return statusCodeLabel(res.message || (res.report as { message?: string } | null | undefined)?.message || fallback);
}

const POLL_STORAGE_KEY = "vibe-prediction-poll-ms";
const DEFAULT_POLL_MS = 300_000;
const NEWS_SCENARIO_MODE = "news-scenarios";
const SCOREBOARD_MODE = "scoreboard";
const EXTERNAL_PREDICTIONS_MODE = "external-predictions";
const FORECAST_ENGINE_MODE = "forecast-engine";

export function Prediction() {
  const [searchParams, setSearchParams] = useSearchParams();
  const predictionMode =
    searchParams.get("mode") === NEWS_SCENARIO_MODE
      ? NEWS_SCENARIO_MODE
      : searchParams.get("mode") === SCOREBOARD_MODE
        ? SCOREBOARD_MODE
        : searchParams.get("mode") === EXTERNAL_PREDICTIONS_MODE
          ? EXTERNAL_PREDICTIONS_MODE
          : searchParams.get("mode") === FORECAST_ENGINE_MODE
            ? FORECAST_ENGINE_MODE
            : "analysis";
  const [newsSessionError, setNewsSessionError] = useState<string | null>(null);
  const [boundPipelineAsOf, setBoundPipelineAsOf] = useState<string | null>(null);
  const [newsScenarioWidget, setNewsScenarioWidget] = useState<TradePlanWidget | null>(null);
  const [newsSessionDateRange, setNewsSessionDateRange] = useState<NewsScenarioDateRange | null>(null);
  const [newsSelectedOutcomeId, setNewsSelectedOutcomeId] = useState<string | null>(null);
  const [recentScenarios, setRecentScenarios] = useState<Array<Record<string, unknown>>>([]);
  const newsSessionBootstrappingRef = useRef(false);
  const [newsSessionFailed, setNewsSessionFailed] = useState(false);
  const [newsSessionAttempt, setNewsSessionAttempt] = useState(0);

  const [horizonDays, setHorizonDays] = useState(14);
  const [pollMs, setPollMs] = useState(() => {
    try {
      const raw = localStorage.getItem(POLL_STORAGE_KEY);
      const ms = raw != null ? Number(raw) : NaN;
      return Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_POLL_MS; // a corrupt stored value must not switch live refresh off
    } catch {
      return DEFAULT_POLL_MS;
    }
  });
  const [dailyHistory, setDailyHistory] = useState<IndexPredictionHistoryRow[]>([]);
  const [intradayHistory, setIntradayHistory] = useState<IndexPredictionHistoryRow[]>([]);
  const [historyMeta, setHistoryMeta] = useState<IndexPredictionHistoryMeta | undefined>();
  const [factorHistory, setFactorHistory] = useState<IndexFactorHistoryPoint[]>([]);
  const [factorCoverageNotes, setFactorCoverageNotes] = useState<string[]>([]);
  const [backtest, setBacktest] = useState<IndexBacktestReport | null>(null);
  const [backtestLoading, setBacktestLoading] = useState(false);
  const [missAnalysis, setMissAnalysis] = useState<IndexMissAnalysisReport | null>(null);
  const [counterfactual, setCounterfactual] = useState<IndexCounterfactualRow[] | null>(null);
  const [missAnalysisLoading, setMissAnalysisLoading] = useState(false);
  const [missHighlightDate, setMissHighlightDate] = useState<string | null>(null);
  const [simulation, setSimulation] = useState<IndexSimulationResult | null>(null);
  const [refreshConstituents, setRefreshConstituents] = useState(false);
  const [backtestError, setBacktestError] = useState<string | null>(null);
  const [includeBottomUpBacktest, setIncludeBottomUpBacktest] = useState(false);
  const [trackScoreboard, setTrackScoreboard] = useState<IndexTrackScoreboardReport | null>(null);
  const [trackScoreboardLoading, setTrackScoreboardLoading] = useState(false);
  const [trackScoreboardRecomputing, setTrackScoreboardRecomputing] = useState(false);
  const [trackScoreboardStartedAt, setTrackScoreboardStartedAt] = useState<number | null>(null);
  const [trackScoreboardPanelOpen, setTrackScoreboardPanelOpen] = useState(true);
  const [trackScoreboardError, setTrackScoreboardError] = useState<string | null>(null);
  const [missAnalysisError, setMissAnalysisError] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [factorHistoryError, setFactorHistoryError] = useState<string | null>(null);
  const [derivativesSeriesCount, setDerivativesSeriesCount] = useState(0);
  const [derivativesError, setDerivativesError] = useState<string | null>(null);
  const prevReturnRef = useRef<number | null>(null);
  const [flashReturn, setFlashReturn] = useState(false);

  const {
    artifact,
    loading,
    running,
    runJobId,
    reattached,
    streamReconnecting,
    error,
    runAnalysis,
    reload,
    applyArtifact,
    pipelineLogs,
    pipelinePanelOpen,
    factorCatalog,
    catalogLoading,
    setPipelinePanelOpen,
  } = useIndexPrediction("NIFTY", horizonDays);

  const externalPredictionsEnabled = predictionMode === EXTERNAL_PREDICTIONS_MODE;
  const {
    snapshot: externalSnapshot,
    loading: externalLoading,
    refreshing: externalRefreshing,
    refreshLogs: externalRefreshLogs,
    runJobId: externalRunJobId,
    reattached: externalReattached,
    refreshPhase: externalRefreshPhase,
    error: externalError,
    refresh: refreshExternalPredictions,
    load: reloadExternalPredictions,
  } = useExternalPredictions(horizonDays, externalPredictionsEnabled);

  const handleExternalDiscover = useCallback(async () => {
    const res = await api.discoverExternalPredictionSources("NIFTY", 12);
    await reloadExternalPredictions();
    return res.candidates ?? [];
  }, [reloadExternalPredictions]);

  const handleExternalAddSource = useCallback(
    async (candidate: Record<string, unknown>) => {
      const domains = candidate.domains
        ? (candidate.domains as string[])
        : candidate.domain
          ? [String(candidate.domain)]
          : undefined;
      const entry_urls = candidate.entry_urls
        ? (candidate.entry_urls as string[])
        : undefined;
      await api.addExternalPredictionSource(
        {
          id: candidate.id ? String(candidate.id) : undefined,
          display_name: String(candidate.display_name ?? candidate.domain ?? "Source"),
          domains,
          entry_urls,
          kind: candidate.kind ? String(candidate.kind) : undefined,
        },
        "NIFTY",
      );
      await reloadExternalPredictions();
    },
    [reloadExternalPredictions],
  );

  const handleExternalApprovePath = useCallback(
    async (sourceId: string) => {
      const res = await api.approveExternalPredictionPath(sourceId, "NIFTY", horizonDays);
      await reloadExternalPredictions();
      if (res.status !== "ok") throw new Error(res.message || res.status); // HTTP 200, nothing approved
    },
    [horizonDays, reloadExternalPredictions],
  );

  const handleExternalRemoveSource = useCallback(
    async (sourceId: string) => {
      const res = await api.removeExternalPredictionSource(sourceId, "NIFTY");
      await reloadExternalPredictions();
      if (res.status !== "ok") throw new Error(res.message || res.status); // HTTP 200, nothing removed
    },
    [reloadExternalPredictions],
  );

  const hasArtifact = Boolean(artifact);
  const pipelineStale =
    predictionMode === NEWS_SCENARIO_MODE &&
    hasArtifact &&
    boundPipelineAsOf != null &&
    artifact?.as_of != null &&
    !pipelineAsOfMatches(boundPipelineAsOf, artifact.as_of);

  const embeddedNewsItemCount =
    ((
      (artifact as Record<string, unknown> | null | undefined)?.news_impact as
        | { items?: unknown[] }
        | undefined
    )?.items?.length ?? 0);

  useEffect(() => {
    if (predictionMode !== NEWS_SCENARIO_MODE || pipelineStale) return;
    void api.listRecentNewsScenarios("NIFTY", 8).then((res) => {
      setRecentScenarios((res.scenarios ?? []) as Array<Record<string, unknown>>);
    }).catch((e) => {
      setRecentScenarios([]);
      setNewsSessionError(e instanceof Error ? `Recent scenarios failed: ${e.message}` : "Recent scenarios failed");
    });
  }, [predictionMode, pipelineStale, newsScenarioWidget?.scenario_id]);

  const handleLoadRecentScenario = useCallback(async (scenarioId: string) => {
    try {
      const res = await api.getNewsScenario(scenarioId, "NIFTY");
      if (res.scenario) {
        setNewsScenarioWidget(scenarioDocToWidget(res.scenario as Record<string, unknown>));
      }
    } catch (e) {
      setNewsSessionError(e instanceof Error ? `Could not load that scenario: ${e.message}` : "Could not load that scenario");
    }
  }, []);

  const handleNewsScenarioWidget = useCallback((widget: TradePlanWidget) => {
    setNewsScenarioWidget(widget);
    if (widget.selected_outcome_id) {
      setNewsSelectedOutcomeId(widget.selected_outcome_id);
    }
    if (widget.date_range?.start && widget.date_range?.end) {
      setNewsSessionDateRange(widget.date_range);
    }
  }, []);

  const restartNewsSession = useCallback(() => {
    setNewsScenarioWidget(null);
    setBoundPipelineAsOf(null);
    setNewsSessionDateRange(null);
    setNewsSelectedOutcomeId(null);
    setNewsSessionError(null);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("session");
        return next;
      },
      { replace: true },
    );
  }, [setSearchParams]);

  const handleNewsDateRangeChange = useCallback(
    async (range: NewsScenarioDateRange) => {
      setNewsSessionDateRange(range);
      const sid = searchParams.get("session");
      if (!sid || pipelineStale) return;
      try {
        await api.patchNewsScenarioSession(sid, { date_range: range });
      } catch (e) {
        setNewsSessionError(e instanceof Error ? `Date range not saved: ${e.message}` : "Date range not saved");
      }
    },
    [pipelineStale, searchParams],
  );

  const handleNewsOutcomeSelect = useCallback(
    async (outcomeId: string) => {
      setNewsSelectedOutcomeId(outcomeId);
      setNewsScenarioWidget((w) => (w ? { ...w, selected_outcome_id: outcomeId } : w));
      const sid = searchParams.get("session");
      if (!sid || pipelineStale) return;
      try {
        await api.patchNewsScenarioSession(sid, { selected_outcome_id: outcomeId });
      } catch (e) {
        setNewsSessionError(e instanceof Error ? `Outcome selection not saved: ${e.message}` : "Outcome selection not saved");
      }
    },
    [pipelineStale, searchParams],
  );

  const setPredictionMode = useCallback(
    (
      mode:
        | "analysis"
        | typeof NEWS_SCENARIO_MODE
        | typeof SCOREBOARD_MODE
        | typeof EXTERNAL_PREDICTIONS_MODE
        | typeof FORECAST_ENGINE_MODE,
    ) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (mode === NEWS_SCENARIO_MODE) {
            next.set("mode", NEWS_SCENARIO_MODE);
          } else if (mode === SCOREBOARD_MODE) {
            next.set("mode", SCOREBOARD_MODE);
            next.delete("session");
          } else if (mode === EXTERNAL_PREDICTIONS_MODE) {
            next.set("mode", EXTERNAL_PREDICTIONS_MODE);
            next.delete("session");
          } else if (mode === FORECAST_ENGINE_MODE) {
            next.set("mode", FORECAST_ENGINE_MODE);
            next.delete("session");
          } else {
            next.delete("mode");
            next.delete("session");
          }
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const urlNewsSessionId = searchParams.get("session");

  useEffect(() => {
    if (predictionMode !== NEWS_SCENARIO_MODE || !artifact?.as_of) return;
    if (pipelineStale) return;
    if (newsSessionBootstrappingRef.current) return;

    const pipelineAsOf = artifact.as_of;
    if (!pipelineAsOf) return;

    const bootstrap = async () => {
      newsSessionBootstrappingRef.current = true;
      setNewsSessionError(null);
      setNewsSessionFailed(false);
      try {
        const res = await api.createNewsScenarioSession({
          ticker: "NIFTY",
          pipeline_as_of: pipelineAsOf,
          horizon_days: horizonDays,
          session_id: pipelineStale ? undefined : urlNewsSessionId || undefined,
        });
        setBoundPipelineAsOf(normalizePipelineAsOf(res.pipeline_as_of || pipelineAsOf));
        if (res.session_id && res.session_id !== urlNewsSessionId) {
          setSearchParams(
            (prev) => {
              const next = new URLSearchParams(prev);
              next.set("mode", NEWS_SCENARIO_MODE);
              next.set("session", res.session_id);
              return next;
            },
            { replace: true },
          );
        }
      } catch (e) {
        setNewsSessionFailed(true);
        setNewsSessionError(e instanceof Error ? `Advisor session failed: ${e.message}` : "Advisor session failed");
      } finally {
        newsSessionBootstrappingRef.current = false;
      }
    };

    void bootstrap();
  }, [predictionMode, artifact?.as_of, horizonDays, urlNewsSessionId, setSearchParams, pipelineStale, newsSessionAttempt]);

  // Every loader below is keyed on the horizon: a slow answer for the previous horizon must not
  // overwrite the current one (a 14d backtest shown under a 30d header), nor stay up while or if the new one fails.
  useEffect(() => {
    setDailyHistory([]);
    setIntradayHistory([]);
    setHistoryMeta(undefined);
    setBacktest(null);
    setMissAnalysis(null);
    setCounterfactual(null);
    setTrackScoreboard(null);
  }, [horizonDays]);
  const beginHistory = useLatestRequest();
  const loadHistory = useCallback(async () => {
    const isCurrent = beginHistory();
    setHistoryError(null);
    try {
      const res = await api.getIndexPredictionHistory("NIFTY", 90, horizonDays);
      if (!isCurrent()) return;
      setDailyHistory(res.daily ?? []);
      setIntradayHistory(res.intraday ?? []);
      setHistoryMeta(res.meta);
    } catch (e) {
      if (isCurrent()) setHistoryError(e instanceof Error ? e.message : "History load failed");
    }
  }, [beginHistory, horizonDays]);

  const loadFactorHistory = useCallback(async () => {
    setFactorHistoryError(null);
    try {
      const res = await api.getIndexFactorHistory("NIFTY", 365, [
        ...MACRO_DRIFT_FACTORS,
        "dii_net_5d",
        "nifty_pcr",
        "fii_idx_opt_put_call_short_ratio",
      ]);
      if (res.series) setFactorHistory(res.series);
      setFactorCoverageNotes(res.coverage_notes ?? []);
    } catch (e) {
      setFactorHistoryError(e instanceof Error ? e.message : "Factor history load failed");
    }
  }, []);

  const beginBacktest = useLatestRequest();
  const loadBacktest = useCallback(
    async (refresh = false, includeBottomUp = includeBottomUpBacktest) => {
      const isCurrent = beginBacktest();
      setBacktestLoading(true);
      setBacktestError(null);
      try {
        const res = await api.getIndexPredictionBacktest(
          "NIFTY",
          refresh,
          365,
          horizonDays,
          includeBottomUp,
        );
        if (!isCurrent()) return;
        // `{status: "error", report: {status: "error"}}` is a failure, not a report to draw
        if (res.report && res.status !== "error") setBacktest(res.report);
        else if (res.status === "ok") {
          setBacktestError("Backtest refresh returned no report — try again or check API logs.");
        } else {
          setBacktestError(failureText(res, "Backtest unavailable"));
        }
      } catch (e) {
        if (isCurrent()) setBacktestError(e instanceof Error ? e.message : "Backtest request failed");
      } finally {
        if (isCurrent()) setBacktestLoading(false);
      }
    },
    [beginBacktest, horizonDays, includeBottomUpBacktest],
  );

  useEffect(() => {
    void loadBacktest(false);
  }, [loadBacktest]);

  const beginScoreboard = useLatestRequest();
  const loadTrackScoreboardCached = useCallback(async () => {
    const isCurrent = beginScoreboard();
    // This supersedes a recompute poll of the previous horizon, which would no longer clear its own flags.
    setTrackScoreboardLoading(false);
    setTrackScoreboardRecomputing(false);
    setTrackScoreboardError(null);
    try {
      const cachedRes = await api.getIndexTrackScoreboard("NIFTY", 730, horizonDays);
      if (!isCurrent()) return;
      if (cachedRes.report) setTrackScoreboard(cachedRes.report);
      else if (cachedRes.status !== "ok") setTrackScoreboardError(statusCodeLabel(cachedRes.message || "Track scoreboard unavailable"));
    } catch (e) {
      if (isCurrent()) setTrackScoreboardError(e instanceof Error ? e.message : "Track scoreboard request failed");
    }
  }, [beginScoreboard, horizonDays]);

  const loadTrackScoreboard = useCallback(
    async (forceRefresh = false) => {
      // One generation for both scoreboard loaders: a horizon change / cached reload / unmount supersedes a running poll.
      const isCurrent = beginScoreboard();
      setTrackScoreboardLoading(true);
      setTrackScoreboardStartedAt(Date.now());
      setTrackScoreboardPanelOpen(true);
      setTrackScoreboardError(null);

      try {
        let needsFullRun = forceRefresh;

        if (!forceRefresh) {
          const cachedRes = await api.getIndexTrackScoreboard("NIFTY", 730, horizonDays);
          if (!isCurrent()) return;
          const cached = cachedRes.report;
          if (cached && (cached.eval_count ?? 0) > 0) {
            setTrackScoreboard(cached);
            needsFullRun = Boolean(cached.needs_refresh);
            if (!needsFullRun) return;
          } else {
            needsFullRun = true;
          }
        }

        if (needsFullRun) {
          // The recompute is a background job (single-flight on the server): start it, then poll the cached GET
          // (bounded: a stuck job ends in a visible error, see pollTrackScoreboardJob).
          setTrackScoreboardRecomputing(true);
          await api.refreshIndexTrackScoreboard("NIFTY", 730, horizonDays);
          await pollTrackScoreboardJob(() => api.getIndexTrackScoreboard("NIFTY", 730, horizonDays), {
            isCurrent,
            onReport: setTrackScoreboard,
          });
        }
      } catch (e) {
        if (isCurrent()) setTrackScoreboardError(e instanceof Error ? e.message : "Track scoreboard request failed");
      } finally {
        if (isCurrent()) {
          setTrackScoreboardLoading(false);
          setTrackScoreboardRecomputing(false);
        }
      }
    },
    [beginScoreboard, horizonDays],
  );

  // Leaving the page ends any running scoreboard poll.
  useEffect(() => () => void beginScoreboard(), [beginScoreboard]);

  useEffect(() => {
    if (predictionMode !== SCOREBOARD_MODE) return;
    setTrackScoreboardPanelOpen(true);
    void loadTrackScoreboardCached();
  }, [predictionMode, horizonDays, loadTrackScoreboardCached]);

  const beginMiss = useLatestRequest();
  const loadMissAnalysis = useCallback(
    async (refresh = false) => {
      const isCurrent = beginMiss();
      setMissAnalysisLoading(true);
      setMissAnalysisError(null);
      try {
        const [res, cfRes] = await Promise.all([
          api.getIndexPredictionMissAnalysis("NIFTY", refresh, 365, horizonDays),
          api.getIndexPredictionCounterfactual("NIFTY", refresh, 365, horizonDays),
        ]);
        if (!isCurrent()) return;
        const missReport = res.status !== "error" ? res.report : undefined;
        if (missReport) setMissAnalysis(missReport);
        else if (res.status === "ok") {
          setMissAnalysisError("Miss analysis refresh returned no report — try again or check API logs.");
        } else {
          setMissAnalysisError(failureText(res, "Miss analysis unavailable"));
        }
        const cfRows = cfRes.report?.misses ?? cfRes.report?.rows ?? null;
        setCounterfactual(cfRows);
        // the miss report alone must not read as a complete answer when its counterfactual leg failed
        if (missReport && cfRows === null && cfRes.status !== "ok") {
          setMissAnalysisError(`Counterfactual unavailable: ${failureText(cfRes, cfRes.status)}`);
        }
      } catch (e) {
        if (isCurrent()) setMissAnalysisError(e instanceof Error ? e.message : "Miss analysis request failed");
      } finally {
        if (isCurrent()) setMissAnalysisLoading(false);
      }
    },
    [beginMiss, horizonDays],
  );

  useEffect(() => {
    void loadMissAnalysis(false);
  }, [loadMissAnalysis]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory, artifact?.as_of]);

  useEffect(() => {
    void loadFactorHistory();
  }, [loadFactorHistory, artifact?.as_of]);

  const handleLiveUpdate = useCallback(
    (next: typeof artifact) => {
      if (!next) return;
      applyArtifact(next);
      const ret = next.prediction?.expected_return_pct;
      if (ret != null && prevReturnRef.current != null && ret !== prevReturnRef.current) {
        setFlashReturn(true);
        window.setTimeout(() => setFlashReturn(false), 1200);
      }
      if (ret != null) prevReturnRef.current = ret;
      void loadHistory();
    },
    [applyArtifact, loadHistory],
  );

  const { lastReason, countdownSec, materialNewsCount, refreshing, pausedForAnalysis } = useIndexPredictionLive({
    ticker: "NIFTY",
    horizonDays,
    pollMs,
    enabled: pollMs > 0,
    pauseWhileRunning: running,
    onUpdate: handleLiveUpdate,
  });

  useEffect(() => {
    try {
      localStorage.setItem(POLL_STORAGE_KEY, String(pollMs));
    } catch {
      /* ignore */
    }
  }, [pollMs]);

  const handleRun = () => {
    setSimulation(null);
    void runAnalysis(horizonDays, refreshConstituents).then(() => {
      const state = usePredictionRunStore.getState();
      if (state.runError || state.running) return;
      void loadHistory();
      void reload();
      void loadBacktest(false);
      void loadMissAnalysis(false);
      void loadFactorHistory();
    });
  };

  const handleCancelRun = useCallback(() => {
    const jobId = usePredictionRunStore.getState().runJobId;
    cancelPredictionRunClient("NIFTY");
    if (jobId) {
      void api.cancelIndexPredictionRun(jobId).catch((e) => {
        // The screen already says cancelled; the server run may still be going.
        toast.error(`Cancel did not reach the server: ${e instanceof Error ? e.message : "request failed"}`);
      });
    }
  }, []);

  const handleRecomputeDiagnostics = useCallback(() => {
    void loadBacktest(true);
    void loadMissAnalysis(true);
  }, [loadBacktest, loadMissAnalysis]);

  const handleScoreboardGoToAnalysis = useCallback(() => {
    setPredictionMode("analysis");
  }, []);

  const handleDerivativesLoadState = useCallback((count: number, err: string | null) => {
    setDerivativesSeriesCount(count);
    setDerivativesError(err);
  }, []);

  const regimeLabel = (() => {
    const r = artifact?.regime;
    if (!r) return "";
    const raw = r.label ?? r.regime ?? "";
    return typeof raw === "string" ? raw : "";
  })();

  // Everything drawn from the stored artifact is for ITS horizon, which need not be the one selected on the page.
  const artifactHorizon = artifact?.horizon?.days ?? horizonDays;

  const forecastTarget = (() => {
    const spot = artifact?.spot;
    const ret = simulation?.expected_return_pct ?? artifact?.prediction?.expected_return_pct;
    if (spot == null || ret == null) return null;
    return spot * (1 + ret / 100);
  })();

  return (
    <div className="mx-auto flex w-full max-w-[90rem] flex-col gap-4 p-4 pb-10 lg:flex-row lg:items-start lg:gap-5 md:p-6">
      <div className="flex min-w-0 flex-1 flex-col gap-4">
        <PredictionRunningStrip
          running={running && predictionMode !== EXTERNAL_PREDICTIONS_MODE}
          runJobId={runJobId}
          pipelineLogs={pipelineLogs}
          predictionMode={predictionMode}
          onGoToAnalysis={() => setPredictionMode("analysis")}
        />
        <ReplayBanner showSettledForecast />
        <div className="flex flex-wrap items-center gap-1 whitespace-nowrap rounded-xl border border-border/60 bg-card/40 p-1">
          <button
            type="button"
            onClick={() => setPredictionMode("analysis")}
            className={cn(
              "rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors",
              predictionMode === "analysis"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            Analysis
          </button>
          <button
            type="button"
            disabled={!hasArtifact}
            title={!hasArtifact ? "Run Analysis first to freeze a pipeline snapshot" : undefined}
            onClick={() => setPredictionMode(NEWS_SCENARIO_MODE)}
            className={cn(
              "rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40",
              predictionMode === NEWS_SCENARIO_MODE
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            News Predictions
          </button>
          <button
            type="button"
            onClick={() => setPredictionMode(SCOREBOARD_MODE)}
            className={cn(
              "rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors",
              predictionMode === SCOREBOARD_MODE
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            Track Scoreboard
          </button>
          <button
            type="button"
            onClick={() => setPredictionMode(EXTERNAL_PREDICTIONS_MODE)}
            className={cn(
              "rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors",
              predictionMode === EXTERNAL_PREDICTIONS_MODE
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            Miscellaneous
          </button>
          <button
            type="button"
            onClick={() => setPredictionMode(FORECAST_ENGINE_MODE)}
            className={cn(
              "rounded-lg px-2 py-1.5 text-xs font-semibold transition-colors",
              predictionMode === FORECAST_ENGINE_MODE
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            Forecast Engine
          </button>
        </div>

        {predictionMode === EXTERNAL_PREDICTIONS_MODE ? (
          <ExternalPredictionsPanel
            snapshot={externalSnapshot}
            loading={externalLoading}
            refreshing={externalRefreshing}
            refreshPhase={externalRefreshPhase}
            refreshLogs={externalRefreshLogs}
            runJobId={externalRunJobId}
            reattached={externalReattached}
            error={externalError}
            horizonDays={horizonDays}
            onHorizonChange={setHorizonDays}
            onRefresh={refreshExternalPredictions}
            onDiscover={handleExternalDiscover}
            onAddSource={handleExternalAddSource}
            onRemoveSource={handleExternalRemoveSource}
            onApprovePath={handleExternalApprovePath}
          />
        ) : predictionMode === FORECAST_ENGINE_MODE ? (
          <section className="space-y-3">
            <PredictionSectionHeader
              title="Forecast engine (TimesFM 3.0)"
              subtitle="Standalone dataset-recipe + swappable pretrained forecaster (docs/add/forecast_engine.md) — its own probability output, not yet blended into the core Ridge model."
              modelRole="context"
            />
            <ForecastEngineSection ticker="NIFTY" />
          </section>
        ) : predictionMode === SCOREBOARD_MODE ? (
          <>
            {error && running === false ? (
              <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-800 dark:text-amber-300">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                {error}
              </div>
            ) : null}
            <TrackScoreboardPanel
              report={trackScoreboard}
              loading={trackScoreboardLoading}
              recomputing={trackScoreboardRecomputing}
              error={trackScoreboardError}
              horizonDays={horizonDays}
              onHorizonChange={setHorizonDays}
              onRefresh={() => void loadTrackScoreboard(true)}
              onGoToAnalysis={handleScoreboardGoToAnalysis}
              pipelineRunning={running}
              progressPanelOpen={trackScoreboardPanelOpen}
              onToggleProgressPanel={() => setTrackScoreboardPanelOpen((v) => !v)}
            />
          </>
        ) : predictionMode === NEWS_SCENARIO_MODE ? (
          <>
            {pipelineStale ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-800 dark:text-amber-300">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  Analysis refreshed ({artifact?.as_of?.slice(0, 16)}). Restart the advisor session to
                  bind the latest pipeline snapshot.
                </div>
                <button
                  type="button"
                  onClick={restartNewsSession}
                  className="shrink-0 rounded-md bg-amber-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-amber-700"
                >
                  Restart session
                </button>
              </div>
            ) : null}
            {newsSessionError ? (
              <div className="flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-[12px] text-red-700 dark:text-red-300">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span className="min-w-0 flex-1 break-words">{newsSessionError}</span>
                {newsSessionFailed ? (
                  <button
                    type="button"
                    onClick={() => setNewsSessionAttempt((n) => n + 1)}
                    className="shrink-0 rounded-md border border-red-500/40 px-2.5 py-1 text-[11px] font-semibold"
                  >
                    Retry
                  </button>
                ) : null}
              </div>
            ) : null}
            <section className="space-y-3">
              <PredictionSectionHeader
                title="Live top factors"
                subtitle="What's actually moving Nifty right now, ranked across recent verified headlines — not frozen to this session's Analysis snapshot."
                modelRole="display"
              />
              <NewsImpactPanel
                horizonDays={horizonDays}
                pollMs={pollMs}
                monitorEnabled={pollMs > 0}
                shockCalibration={artifact?.news_shock_calibration}
                dataWarnings={artifact?.data_warnings}
              />
            </section>
            <div className="grid min-h-[calc(100vh-12rem)] grid-cols-1 gap-4 lg:grid-cols-2">
              <div className="flex min-h-[420px] flex-col overflow-hidden rounded-xl border border-border/60 bg-background">
                <div className="border-b border-border/60 px-3 py-2 text-[11px] font-medium text-muted-foreground">
                  News scenario advisor
                </div>
                <div className="min-h-0 flex-1">
                  <Suspense
                    fallback={
                      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                        Loading advisor…
                      </div>
                    }
                  >
                    <EmbeddedAgent
                      embedded
                      newsScenarioMode
                      boundPipelineAsOf={boundPipelineAsOf ?? artifact?.as_of ?? undefined}
                      pipelineStale={pipelineStale}
                      onNewsScenarioWidget={handleNewsScenarioWidget}
                    />
                  </Suspense>
                </div>
              </div>
              <NewsScenarioCanvas
                widget={newsScenarioWidget}
                disabled={pipelineStale}
                dateRange={newsSessionDateRange}
                selectedOutcomeId={newsSelectedOutcomeId}
                embeddedNewsItemCount={embeddedNewsItemCount}
                recentScenarios={recentScenarios}
                onDateRangeChange={handleNewsDateRangeChange}
                onOutcomeSelect={handleNewsOutcomeSelect}
                onLoadScenario={handleLoadRecentScenario}
              />
            </div>
          </>
        ) : (
          <>
        <PredictionControls
          horizonDays={horizonDays}
          onHorizonChange={setHorizonDays}
          pollMs={pollMs}
          onPollChange={setPollMs}
          refreshConstituents={refreshConstituents}
          onRefreshConstituentsChange={setRefreshConstituents}
          onRun={handleRun}
          onCancel={handleCancelRun}
          running={running}
          runJobId={runJobId}
          lastUpdated={artifact?.as_of}
          spot={artifact?.spot}
          spotError={artifact?.spot_error ?? null}
          regime={regimeLabel}
          pipelinePanelOpen={pipelinePanelOpen}
          onTogglePipelinePanel={() => setPipelinePanelOpen(!pipelinePanelOpen)}
        />

        <NewsTriggerPanel
          materialNewsCount={materialNewsCount}
          lastReason={refreshing ? "refreshing" : lastReason}
          countdownSec={countdownSec}
          pollMs={pollMs}
          monitorEnabled={pollMs > 0}
          pausedForAnalysis={pausedForAnalysis}
        />

        {error ? (
          <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-800 dark:text-amber-300">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            {error}
          </div>
        ) : null}

        {artifact?.plan_status === "incomplete" ? (
          <div className="flex items-center gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-[12px] font-medium text-red-800 dark:text-red-300">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            Prediction incomplete — no forecast could be produced for this run. See the
            warnings below for what's missing.
          </div>
        ) : null}

        {artifact?.stage_errors?.length ? (
          <ul className="space-y-1 text-[11px] text-red-700 dark:text-red-400">
            {artifact.stage_errors.map((e, i) => (
              <li key={`${e}-${i}`}>• Pipeline: {e}</li>
            ))}
          </ul>
        ) : null}

        {artifact?.data_warnings?.length ? (
          <ul className="space-y-1 text-[11px] text-amber-700 dark:text-amber-400">
            {artifact.data_warnings.map((w, i) => (
              <li key={`${w}-${i}`}>• {w}</li>
            ))}
          </ul>
        ) : null}

        {loading && !artifact ? (
          <div className="flex h-40 items-center justify-center text-muted-foreground">Loading prediction…</div>
        ) : null}

        {artifact ? (
          <>
            <PredictionVerificationPanel
              artifact={artifact}
              external={{
                horizonDays,
                factorHistoryCount: factorHistory.length,
                factorHistoryError,
                dailyHistoryCount: dailyHistory.length,
                historyError,
                derivativesSeriesCount,
                derivativesError,
                backtest,
                backtestError,
              }}
            />

            <section className="space-y-4">
              <PredictionSectionHeader
                title="Forecast output"
                subtitle="Headline target and historical replay — what the model predicted vs what Nifty did."
                modelRole="display"
              />
              <PredictionSummary artifact={artifact} flashReturn={flashReturn} horizonDays={horizonDays} />
              <CauseAttributionPanel artifact={artifact} />

              <TechnicalContextStrip
                interpretation={
                  (artifact.prediction as { interpretation?: Record<string, unknown> } | undefined)
                    ?.interpretation as Parameters<typeof TechnicalContextStrip>[0]["interpretation"]
                }
                horizonDays={artifactHorizon}
              />

              <div className="space-y-3">
                <PredictionSectionHeader
                  title="Where Nifty is heading"
                  subtitle={`Pick any day with a recorded forecast and compare each source's ${horizonDays}d path and band to actual Nifty (green).`}
                />
                <ForecastReplayPanel
                  horizon={horizonDays}
                  defaultSources={["headline", "fan"]}
                  liveOverlay={
                    // no forecast (plan incomplete, no return) draws no overlay: a missing return is never a 0% forecast
                    artifact?.spot != null && Number.isFinite(artifact.prediction?.expected_return_pct)
                      ? {
                          asOf: artifact.as_of,
                          horizonDays: artifact.horizon?.days,
                          spot: artifact.spot,
                          expectedReturnPct: artifact.prediction!.expected_return_pct as number,
                          rangeLow: artifact.prediction?.range?.low,
                          rangeHigh: artifact.prediction?.range?.high,
                          simulatedReturnPct: simulation?.expected_return_pct,
                        }
                      : undefined
                  }
                />
              </div>
            </section>

            <section className="space-y-3">
              <PredictionSectionHeader
                title="What moves the forecast"
                subtitle="Factor workbench: pick a driver, read its history and linked news, shock it (or pick a news/event), see the Nifty path + cascade; forecast chart above updates when anchor is today."
                modelRole="feeds"
              />
              <FactorImpactWorkbench
                artifact={artifact}
                horizonDays={artifactHorizon}
                onSimulationChange={setSimulation}
                factorHistory={factorHistory}
              />
            </section>

            <section className="space-y-3">
              <PredictionSectionHeader
                title="Scenario outcomes"
                subtitle="Most likely left → least likely right. Probability-weighted ranges anchor the headline when the model diverges."
                modelRole="feeds"
              />
              <ScenarioTiles
                scenarios={artifact.scenarios as Parameters<typeof ScenarioTiles>[0]["scenarios"]}
                horizonDays={artifactHorizon}
                reconciled={Boolean(artifact.prediction?.reconciled_with_scenarios)}
              />
            </section>

            <section className="space-y-3">
              <PredictionSectionHeader
                title="Constituent drivers"
                subtitle="Expand any stock to see drivers, upcoming events, and sentiment history (archived daily)."
                modelRole="feeds"
              />
              {(artifact.constituent_signals?.length ?? 0) < 40 ? (
                <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-800 dark:text-amber-300">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>
                    Only {artifact.constituent_signals?.length ?? 0} of 50 constituents loaded. Check{" "}
                    <strong>Refresh all 50 constituents</strong> in the controls above, then Run analysis.
                  </span>
                </div>
              ) : null}
              <ConstituentDrivers signals={artifact.constituent_signals} />
            </section>

            <section className="space-y-3">
              <PredictionSectionHeader
                title="Macro factor levels"
                subtitle="Current readings and each factor's contribution to the macro overlay."
                modelRole={artifact.prediction?.headline_basis === "no_model_edge" ? "context" : "feeds"}
              />
              <FactorCompositionTable
                globalFactors={artifact.global_factors}
                contributors={artifact.factor_explanation?.contributors}
                sensitivity={artifact.factor_sensitivity as Parameters<typeof FactorCompositionTable>[0]["sensitivity"]}
                noModelEdge={artifact.prediction?.headline_basis === "no_model_edge"}
              />
            </section>

            <section className="space-y-3">
              <PredictionSectionHeader
                title="Derivatives &amp; institutional flows"
                subtitle="PCR, FII/DII nets, and FII futures vs Nifty 50 (right axis) — see if flows led index moves."
                modelRole="context"
              />
              <DerivativesFactorsPanel days={365} onLoadState={handleDerivativesLoadState} />
            </section>

            <section className="space-y-3">
              <PredictionSectionHeader
                title="Macro factor drift (12 months)"
                subtitle="How key inputs moved vs Nifty 50 (% change from period start) — bold line is the index."
                modelRole="context"
              />
              <IndexFactorTimelineChart
                series={factorHistory}
                factors={[...MACRO_DRIFT_FACTORS].filter((f) => f !== "nifty_close")}
                height={260}
                coverageNotes={factorCoverageNotes}
                error={factorHistoryError}
              />
              {factorHistoryError && factorHistory.length ? (
                <p className="text-[11px] text-red-600 dark:text-red-400">{factorHistoryError}</p>
              ) : null}
            </section>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <section className="space-y-3">
                <PredictionSectionHeader title="Sector breadth" subtitle="Sentiment dispersion across Nifty sectors." modelRole="context" />
                <SectorBreadthPanel breadth={artifact.sector_breadth} />
              </section>
              <section className="space-y-3">
                <PredictionSectionHeader title="Market context" subtitle="Nifty level vs macro factor history." modelRole="context" />
                <NiftyMarketContextChart
                  series={factorHistory}
                  forecastTarget={forecastTarget}
                  height={240}
                  error={factorHistoryError}
                />
              </section>
            </div>

            <section className="space-y-3">
              <PredictionSectionHeader title="Forecast equation" subtitle="Bottom-up constituents + macro ridge overlay." modelRole="display" />
              <EquationCard
                prediction={artifact.prediction}
                spot={artifact.spot}
                horizonDays={artifactHorizon}
                signals={artifact.constituent_signals}
              />
            </section>

            <section id="news-impact" className="space-y-3">
              <PredictionSectionHeader
                title="News → Nifty impact"
                subtitle="Summarized headlines verified against factor data — predicted vs actual Nifty points; rejected clickbait hidden."
                modelRole="display"
              />
              <NewsImpactPanel
                horizonDays={horizonDays}
                pollMs={pollMs}
                monitorEnabled={pollMs > 0}
                shockCalibration={artifact.news_shock_calibration}
                dataWarnings={artifact.data_warnings}
              />
            </section>

            <section className="space-y-3">
              <PredictionSectionHeader
                title="Forecast track record"
                subtitle="Past predictions vs realised Nifty moves."
                modelRole="verify"
              />
              <ForecastTrackRecord horizon={horizonDays} />
              <ForecastHistorySection
                daily={dailyHistory}
                intraday={intradayHistory}
                meta={historyMeta}
                horizonDays={horizonDays}
                onOpenCounterfactual={() => {
                  document.getElementById("prediction-miss-analysis")?.scrollIntoView({ behavior: "smooth" });
                }}
              />
              <IndexFactorLedgerPanel
                daily={dailyHistory}
                intraday={intradayHistory}
                horizonDays={horizonDays}
                error={historyError}
              />
              {historyError && (dailyHistory.length || intradayHistory.length) ? (
                <p className="text-[11px] text-red-600 dark:text-red-400">{historyError}</p>
              ) : null}
              <PredictionDecompositionChart rows={dailyHistory} error={historyError} />
            </section>

            <section className="space-y-3">
              <div className="flex flex-wrap items-end justify-between gap-2">
                <PredictionSectionHeader
                  title="Walk-forward backtest"
                  subtitle="Out-of-sample MAE and direction hit rate — validates the model, not the live headline."
                  modelRole="verify"
                />
                <button
                  type="button"
                  onClick={handleRecomputeDiagnostics}
                  disabled={backtestLoading || missAnalysisLoading || running}
                  className="inline-flex h-8 items-center rounded-lg border bg-background px-3 text-[11px] font-medium text-muted-foreground hover:bg-muted disabled:opacity-50"
                >
                  {backtestLoading || missAnalysisLoading ? "Recomputing…" : "Recompute diagnostics"}
                </button>
              </div>
              <BacktestEvaluationPanel
                report={backtest}
                loading={backtestLoading}
                error={backtestError}
                includeBottomUp={includeBottomUpBacktest}
                onIncludeBottomUpChange={(next) => {
                  setIncludeBottomUpBacktest(next);
                  void loadBacktest(true, next);
                }}
                onRefresh={() => void loadBacktest(true)}
                onMissSelect={(date) => {
                  setMissHighlightDate(date);
                  document.getElementById("prediction-miss-analysis")?.scrollIntoView({ behavior: "smooth" });
                }}
              />
            </section>

            <section id="prediction-miss-analysis" className="space-y-3">
              <PredictionSectionHeader
                title="Why predictions miss"
                subtitle="T0 vs maturity factor drift, headlines, and categorized learning notes for every wrong direction call."
                modelRole="verify"
              />
              <PredictionMissAnalysisPanel
                report={missAnalysis}
                counterfactual={counterfactual}
                loading={missAnalysisLoading}
                error={missAnalysisError}
                highlightDate={missHighlightDate}
                onRefresh={() => void loadMissAnalysis(true)}
              />
              <PredictionSectionHeader
                title="Live ledger misses"
                subtitle="The reconciled wrong calls of the live ledger: how much each missed by, why, and which were an unmodeled event (surprise)."
                modelRole="verify"
              />
              <LedgerMissesPanel />
              <PredictionSectionHeader
                title="Forecast fan"
                subtitle="How the newest fan's call changes from one horizon to the next, and its error on the points that matured."
                modelRole="verify"
              />
              <FanDeltaPanel />
              <PredictionSectionHeader
                title="Execution backtest"
                subtitle="The track's calls traded as NIFTY futures, with charges, on a hold-out."
                modelRole="verify"
              />
              <ExecutionBacktestPanel />
            </section>

            <section className="space-y-3">
              <PredictionSectionHeader
                title="Quant review"
                subtitle="Rule-based second opinion from playbooks + live TA — labeled separately from the Ridge headline."
                modelRole="verify"
              />
              <QuantReviewPanel ticker="NIFTY" horizonDays={horizonDays} />
            </section>

            <PredictionLearningPanel artifact={artifact} history={dailyHistory} historyError={historyError} horizonDays={horizonDays} />
          </>
        ) : null}

        {/* operations, below the forecast: on a phone they buried it */}
        {!running ? <PredictionScheduledJobsPanel /> : null}
        <DataCapturePanel />
          </>
        )}
      </div>

      {predictionMode === "analysis" || running ? (
      <PredictionPipelinePanel
        open={running && predictionMode !== "analysis" ? true : pipelinePanelOpen}
        running={running}
        reattached={reattached}
        streamReconnecting={streamReconnecting}
        runJobId={runJobId}
        logs={pipelineLogs}
        artifact={artifact}
        factorCatalog={factorCatalog}
        catalogLoading={catalogLoading}
      />
      ) : predictionMode === SCOREBOARD_MODE ? (
      <TrackScoreboardProgressPanel
        open={trackScoreboardPanelOpen}
        loading={trackScoreboardLoading}
        recomputing={trackScoreboardRecomputing}
        startedAt={trackScoreboardStartedAt}
        report={trackScoreboard}
        horizonDays={horizonDays}
        error={trackScoreboardError}
      />
      ) : null}
    </div>
  );
}
