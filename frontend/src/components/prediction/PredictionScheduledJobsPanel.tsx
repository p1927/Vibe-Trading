import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { Play, RefreshCw, Square } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatIst } from "@/lib/istTime";
import {
  api,
  type IndexPredictionIndexQuoteHealth,
  type IndexPredictionJob,
  type IndexPredictionJobsResponse,
  type IndexPredictionNewsPipelineHealth,
} from "@/lib/api";
import { statusCodeLabel } from "@/lib/statusCodeLabels";

/** A cron line is a wall-clock time: say whose. A job with no timezone is read in UTC (scheduled_research.models). */
function cronZone(tz: string | null | undefined): string {
  return tz === "Asia/Kolkata" ? "IST" : (tz ?? "UTC");
}

function fmtNextRun(ms: number | undefined): string {
  return formatIst(ms);
}

function fmtAge(seconds: number | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return "—";
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86400)}d`;
}

function NewsPipelineHealthBanner({ pipeline }: { pipeline: IndexPredictionNewsPipelineHealth | undefined }) {
  if (!pipeline) return null;
  if (pipeline.error) {
    return (
      <p className="mb-3 text-[11px] text-amber-700 dark:text-amber-400">
        Hub news pipeline status unavailable: {pipeline.error}
      </p>
    );
  }
  const queued = pipeline.queued ?? 0;
  const paused = Boolean(pipeline.pipeline_paused);
  return (
    <div
      className={cn(
        "mb-3 rounded-lg border px-3 py-2 text-[11px]",
        paused
          ? "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300"
          : queued > 100
            ? "border-amber-500/20 bg-muted/40 text-muted-foreground"
            : "border-border bg-muted/20 text-muted-foreground",
      )}
    >
      <p className="font-medium text-foreground">Hub news staging</p>
      <p className="mt-0.5">
        {queued} queued
        {pipeline.oldest_pending_seconds != null ? ` · oldest ${fmtAge(pipeline.oldest_pending_seconds)}` : ""}
        {paused ? " · pipeline paused" : ""}
      </p>
      {paused && pipeline.pause_reason === "llm_wiki_unavailable" ? (
        <p className="mt-1 text-amber-700 dark:text-amber-400">
          {pipeline.user_message ||
            "LLM-Wiki is not running — start LLM Wiki.app and set LLM_WIKI_PROJECT_ID in .env."}
        </p>
      ) : paused && pipeline.pause_reason ? (
        <p className="mt-1 text-amber-700 dark:text-amber-400">{statusCodeLabel(pipeline.pause_reason)}</p>
      ) : null}
      {!paused && queued > 0 ? (
        <p className="mt-1">
          Staging backlog drains via the hub news entity job. A failed scheduler job stops daily compaction until
          resumed.
        </p>
      ) : null}
    </div>
  );
}

function IndexQuoteHealthBanner({ quote }: { quote: IndexPredictionIndexQuoteHealth | undefined }) {
  if (!quote || quote.healthy) return null;
  return (
    <p className="mb-3 text-[11px] text-amber-700 dark:text-amber-400">
      Live NIFTY index quote unavailable{quote.error ? `: ${quote.error}` : ""}
    </p>
  );
}

export function PredictionScheduledJobsPanel() {
  const { t } = useTranslation();
  const [jobs, setJobs] = useState<IndexPredictionJob[]>([]);
  const [env, setEnv] = useState<IndexPredictionJobsResponse["env"]>({});
  const [newsPipeline, setNewsPipeline] = useState<IndexPredictionNewsPipelineHealth>();
  const [indexQuote, setIndexQuote] = useState<IndexPredictionIndexQuoteHealth>();
  const [masterEnvOn, setMasterEnvOn] = useState(false);
  const [executorRunning, setExecutorRunning] = useState(false);
  const [statusLoaded, setStatusLoaded] = useState(false);
  // The response reported neither master-scheduler flag: unknown, which is not "DISABLED".
  const [statusUnknown, setStatusUnknown] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getIndexPredictionJobs();
      setJobs(res.jobs ?? []);
      setEnv(res.env ?? {});
      setNewsPipeline(res.news_pipeline);
      setIndexQuote(res.index_quote);
      const envOn = res.master_scheduler_env_enabled ?? res.env?.vibe_trading_enable_scheduler;
      setMasterEnvOn(Boolean(envOn));
      setExecutorRunning(Boolean(res.executor_is_running ?? res.master_scheduler_running));
      setStatusUnknown(envOn == null);
      setStatusLoaded(envOn != null);
    } catch (err) {
      setStatusUnknown(true);  // never read: "unknown", not an endless "checking…"
      setError(err instanceof Error ? err.message : "Failed to load scheduled jobs");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const trigger = async (job: IndexPredictionJob) => {
    const id = job.id;
    if (!id) return;
    setBusyId(id);
    setError(null);
    try {
      const res = await api.triggerIndexPredictionJob(id);
      await load();
      if (res.status === "error") setError(res.message || "Trigger failed"); // HTTP 200, nothing done (paused, not running)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Trigger failed");
    } finally {
      setBusyId(null);
    }
  };

  const cancelRun = async (job: IndexPredictionJob) => {
    const id = job.id;
    if (!id) return;
    setBusyId(id);
    setError(null);
    try {
      const res = await api.cancelIndexPredictionJob(id);
      await load();
      if (res.status === "error") setError(res.message || "Cancel failed"); // HTTP 200, nothing done (paused, not running)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Cancel failed");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="rounded-xl border bg-card p-4 shadow-sm">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
            Scheduled jobs (prediction pipeline)
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            Cron jobs that refresh factors, archive research, and retrain the model. Trigger a run or cancel one in
            progress — pause, resume, and schedule editing live on the{" "}
            <Link to="/scheduled?section=prediction" className="underline hover:no-underline">
              Scheduler tab
            </Link>
            .
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[10px] text-muted-foreground hover:bg-muted/50"
        >
          <RefreshCw className={cn("h-3 w-3", loading && "animate-spin")} />
          Refresh
        </button>
      </div>

      <div className="mb-3 flex flex-wrap gap-2 text-[10px]">
        <span
          className={cn(
            "rounded-full px-2 py-0.5",
            !statusLoaded
              ? "bg-muted text-muted-foreground"
              : masterEnvOn
                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                : "bg-muted text-muted-foreground",
          )}
        >
          Master scheduler:{" "}
          {!statusLoaded ? (statusUnknown ? "unknown" : "checking…") : masterEnvOn ? "ENABLED" : "DISABLED"} (VIBE_TRADING_ENABLE_SCHEDULER)
        </span>
        <span
          className={cn(
            "rounded-full px-2 py-0.5",
            !statusLoaded
              ? "bg-muted text-muted-foreground"
              : executorRunning
                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                : "bg-muted text-muted-foreground",
          )}
        >
          Executor:{" "}
          {!statusLoaded ? (statusUnknown ? "unknown" : "checking…") : executorRunning ? "RUNNING" : masterEnvOn ? "PAUSED" : "OFF"}
        </span>
        <span className="rounded-full bg-muted px-2 py-0.5 text-muted-foreground">
          {/* the env flag only registers jobs at startup: listed jobs are registered whatever it says now */}
          Index jobs:{" "}
          {!statusLoaded
            ? "unknown"
            : jobs.length && jobs.every((j) => j.paused)
              ? "registered, paused"
              : jobs.length || env?.index_research_enable_scheduler ? "registered" : "not registered"}
        </span>
        <span className="rounded-full bg-muted px-2 py-0.5 text-muted-foreground">
          Live monitor: {!statusLoaded ? "unknown" : env?.index_monitor_enable_scheduler ? "ON" : "OFF"}
        </span>
      </div>

      <NewsPipelineHealthBanner pipeline={newsPipeline} />
      <IndexQuoteHealthBanner quote={indexQuote} />

      {statusLoaded && !masterEnvOn ? (
        <p className="mb-3 text-[11px] text-amber-700 dark:text-amber-400">
          Master scheduler is disabled in env — jobs are listed but will not run until
          VIBE_TRADING_ENABLE_SCHEDULER=1 and the API is restarted.
        </p>
      ) : statusLoaded && masterEnvOn && !executorRunning ? (
        <p className="mb-3 text-[11px] text-amber-700 dark:text-amber-400">
          {t("scheduled.executorPaused")}{" "}
          <Link to="/scheduled" className="underline hover:no-underline">
            Resume it on the Scheduler tab
          </Link>
          .
        </p>
      ) : null}

      {error ? <p className="mb-2 text-[11px] text-red-600 dark:text-red-400">{error}</p> : null}

      {loading && !jobs.length ? (
        <p className="text-[11px] text-muted-foreground">Loading scheduled jobs…</p>
      ) : (
        <div className="space-y-2">
          {jobs.map((job) => {
            const paused = Boolean(job.paused);
            const running = job.status === "running";
            const failed = job.status === "failed";
            const staleRunning = Boolean(job.stale_running);
            const statusLabel = staleRunning ? "running (stale)" : job.status;
            return (
              <div
                key={job.id}
                className={cn(
                  "flex flex-col gap-2 rounded-lg border px-3 py-2 sm:flex-row sm:items-center sm:justify-between",
                  paused && "opacity-70",
                  (failed || staleRunning) && "border-red-500/30",
                )}
              >
                <div className="min-w-0 flex-1">
                  <p className="text-[12px] font-medium">{job.label || job.id}</p>
                  <p className="text-[10px] text-muted-foreground">{job.description}</p>
                  <p
                    className={cn(
                      "mt-0.5 font-mono text-[10px]",
                      failed || staleRunning ? "text-red-600 dark:text-red-400" : "text-muted-foreground",
                    )}
                  >
                    {job.schedule} {cronZone(job.timezone)} · {paused ? "no next run" : `next ${fmtNextRun(job.next_run_at)}`} · {statusLabel}
                    {paused ? (job.auto_paused_reason ? " — auto-paused (restart)" : " — paused") : ""}
                    {failed ? (paused ? " — resume it in the Scheduler to retry" : " — click Run now to retry") : ""}
                    {staleRunning ? " — stuck RUNNING; reload API or wait for stale recovery" : ""}
                  </p>
                  {job.last_error ? (
                    <p
                      className={cn(
                        "mt-1 text-[10px]",
                        job.last_error.includes("recovered on stack boot")
                          || job.last_error.includes("recovered on shutdown")
                          ? "text-amber-700 dark:text-amber-400"
                          : "text-red-600 dark:text-red-400",
                      )}
                    >
                      {job.last_error.includes("recovered on stack boot")
                        || job.last_error.includes("recovered on shutdown")
                        ? `Note: ${job.last_error}`
                        : `Last error: ${job.last_error}`}
                    </p>
                  ) : null}
                  {(job.consecutive_failures ?? 0) > 0 && !failed ? (
                    <p className="mt-0.5 text-[10px] text-amber-700 dark:text-amber-400">
                      Recent failures: {job.consecutive_failures}
                    </p>
                  ) : null}
                </div>
                {running ? (
                  <button
                    type="button"
                    disabled={busyId === job.id}
                    onClick={() => void cancelRun(job)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-500/40 px-2 py-1 text-[10px] text-amber-800 dark:text-amber-300"
                  >
                    <Square className="h-3 w-3" />
                    Cancel
                  </button>
                ) : paused ? (
                  <Link
                    to="/scheduled?section=prediction"
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-1 text-[10px] text-muted-foreground hover:bg-muted/50"
                  >
                    Resume in Scheduler
                  </Link>
                ) : (
                  <button
                    type="button"
                    disabled={busyId === job.id}
                    onClick={() => void trigger(job)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-emerald-500/40 px-2 py-1 text-[10px] text-emerald-700 dark:text-emerald-400"
                  >
                    <Play className="h-3 w-3" />
                    Run now
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
