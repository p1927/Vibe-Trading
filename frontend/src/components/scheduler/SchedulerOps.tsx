import { useCallback, useEffect, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { JobsPanel } from "@/components/scheduler/JobsPanel";
import { api, type ScheduledRun, type SchedulerRegistryEntry } from "@/lib/api";
import { cn } from "@/lib/utils";
import { registrySourceError } from "@/lib/registrySources";

const SECTION_ORDER = [
  "prediction",
  "hub",
  "knowledge",
  "options",
  "trade_data",
  "autonomous_agent",
  "recording",
  "general",
] as const;

const SECTION_LABEL_KEYS = {
  prediction: "scheduled.section_prediction",
  hub: "scheduled.section_hub",
  knowledge: "scheduled.section_knowledge",
  options: "scheduled.section_options",
  trade_data: "scheduled.section_trade_data",
  autonomous_agent: "scheduled.section_autonomous_agent",
  recording: "scheduled.section_recording",
  general: "scheduled.section_general",
  // openalgo's five scheduler instances (Mechanism C) — see
  // openalgo/services/scheduler_registry_service.py's VALID_SOURCES.
  flow: "scheduled.section_flow",
  historify: "scheduled.section_historify",
  strategy: "scheduled.section_strategy",
  chartink: "scheduled.section_chartink",
  python_strategy: "scheduled.section_python_strategy",
} as const;

// Recorder sections are dynamic (one per stock_simulator market:
// "recorder:us", "recorder:eu", ...), not a fixed set like Mechanism A's —
// derive a display label instead of hardcoding one per market.
function sectionLabel(t: TFunction, section: string): string {
  if (section in SECTION_LABEL_KEYS) return t(SECTION_LABEL_KEYS[section as keyof typeof SECTION_LABEL_KEYS]);
  if (section.startsWith("recorder:")) {
    return t("scheduled.sectionRecorder", { market: section.slice("recorder:".length).toUpperCase() });
  }
  return section;
}

interface SchedulerOpsProps {
  /** The page's job list; each new list (the page's poll) re-reads the executor status and registry. */
  runs: ScheduledRun[];
  refresh: () => Promise<unknown>;
  /** True on the Jobs panel; the executor banner and read failures show on every panel. */
  showJobs: boolean;
  formatNextRun: (run: ScheduledRun) => string;
  /** The executor was resumed or stopped here. */
  onExecutorChange?: () => void;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Fork operations surface of /scheduled: executor resume/pause, cross-service registry and the Jobs view. */
export function SchedulerOps({ runs, refresh, showJobs, formatNextRun, onExecutorChange }: SchedulerOpsProps) {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const activeSection = params.get("section") || "all";
  const [registryEntries, setRegistryEntries] = useState<SchedulerRegistryEntry[]>([]);
  // The registry and the executor status are secondary reads: their failure must not break the job list, but
  // it must be visible (an unreachable registry reads as "no extra jobs").
  const [registryError, setRegistryError] = useState<string | null>(null);
  const [executor, setExecutor] = useState<{ enabled: boolean; running: boolean } | null>(null);
  const [executorError, setExecutorError] = useState<string | null>(null);
  const [executorBusy, setExecutorBusy] = useState(false);
  const [executorConfirm, setExecutorConfirm] = useState<"resume" | "pause" | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [bulkResumeBusy, setBulkResumeBusy] = useState(false);
  // At most one live-log tail is mounted at a time, so only one SSE connection is ever open.
  const [expandedLogKey, setExpandedLogKey] = useState<string | null>(null);

  const readSecondary = useCallback(async (signal?: AbortSignal) => {
    await Promise.all([
      Promise.resolve()
        .then(() => api.listSchedulerRegistry(signal))
        .then(
          (value) => { if (!signal?.aborted) { setRegistryEntries(value?.entries ?? []); setRegistryError(registrySourceError(value)); } },
          (error: unknown) => { if (!signal?.aborted) { setRegistryEntries([]); setRegistryError(reason(error)); } },
        ),
      Promise.resolve()
        .then(() => api.getSchedulerStatus(signal))
        .then(
          (value) => { if (!signal?.aborted) { setExecutor(value ?? null); setExecutorError(null); } },
          (error: unknown) => { if (!signal?.aborted) { setExecutor(null); setExecutorError(reason(error)); } },
        ),
    ]);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void readSecondary(controller.signal);
    return () => controller.abort();
  }, [readSecondary, runs]);

  // The executor always boots paused (D98): a human resumes it, and resuming starts every overdue job.
  // Resume and Pause both ask through the one ConfirmDialog (no window.confirm).
  const changeExecutor = async (action: "resume" | "pause") => {
    setExecutorConfirm(null);
    setExecutorBusy(true);
    try {
      await (action === "resume" ? api.resumeScheduler() : api.pauseScheduler());
      onExecutorChange?.();
      await readSecondary();
      await refresh();
    } catch (error) {
      setExecutorError(reason(error));
    } finally {
      setExecutorBusy(false);
    }
  };

  async function act(id: string, call: () => Promise<unknown>) {
    setBusyId(id);
    setActionError(null);
    try {
      await call();
      await refresh();
    } catch (error) {
      setActionError(reason(error));
    } finally {
      setBusyId(null);
    }
  }

  // openalgo: `entry.section` is the scheduler source and the raw job id is entry.id minus "C:<source>:";
  // stock_simulator takes the full composite id.
  const rawId = (entry: SchedulerRegistryEntry) => entry.id.slice(`C:${entry.section}:`.length);
  const toggleRegistry = (entry: SchedulerRegistryEntry) =>
    act(entry.id, () => {
      if (entry.source === "stock_simulator") {
        return entry.enabled ? api.pauseStockSimSchedulerEntry(entry.id) : api.resumeStockSimSchedulerEntry(entry.id);
      }
      return entry.enabled
        ? api.pauseSchedulerRegistryEntry(entry.section, rawId(entry))
        : api.resumeSchedulerRegistryEntry(entry.section, rawId(entry));
    });
  const triggerRegistry = (entry: SchedulerRegistryEntry) =>
    act(entry.id, () =>
      entry.source === "stock_simulator"
        ? api.triggerStockSimSchedulerEntry(entry.id)
        : api.triggerSchedulerRegistryEntry(entry.section, rawId(entry)),
    );

  // Promise.allSettled: one failing job must not block the rest of the auto-paused jobs from resuming.
  async function resumeAllAutoPaused() {
    const targets = runs.filter((run) => run.paused && run.auto_paused_reason);
    if (targets.length === 0) return;
    setBulkResumeBusy(true);
    setActionError(null);
    try {
      const results = await Promise.allSettled(targets.map((run) => api.resumeScheduledRun(run.id)));
      const failed = results.filter((result) => result.status === "rejected").length;
      if (failed > 0) {
        setActionError(t("scheduled.resumeAllPartialFailure", { resumed: targets.length - failed, total: targets.length, failed }));
      }
      await refresh();
    } finally {
      setBulkResumeBusy(false);
    }
  }

  const sectionCounts = new Map<string, number>();
  for (const item of [...runs, ...registryEntries]) {
    const section = item.section ?? "general"; // rows written before sections existed
    sectionCounts.set(section, (sectionCounts.get(section) ?? 0) + 1);
  }
  const sections = [...sectionCounts.keys()];
  const fixed = SECTION_ORDER as readonly string[];
  const visibleSections = [
    ...fixed.filter((section) => sectionCounts.has(section)),
    ...sections.filter((section) => section.startsWith("recorder:")).sort(),
    // openalgo's scheduler sources are dynamic too: anything else.
    ...sections.filter((section) => !fixed.includes(section) && !section.startsWith("recorder:")).sort(),
  ];
  const total = runs.length + registryEntries.length;
  const inSection = (item: { section?: string }) => activeSection === "all" || item.section === activeSection;

  function selectSection(section: string) {
    const next = new URLSearchParams(params);
    next.set("view", "jobs");
    if (section === "all") next.delete("section");
    else next.set("section", section);
    setParams(next, { replace: true });
  }

  const tabs = [["all", t("scheduled.allCount", { total })], ...visibleSections.map((section) => [section, `${sectionLabel(t, section)} (${sectionCounts.get(section)})`])];

  return (
    <>
      <ConfirmDialog
        open={executorConfirm !== null}
        blockWhenServerLost={executorConfirm === "resume"}
        title={executorConfirm === "resume" ? t("scheduled.executorResume") : t("scheduled.executorPause")}
        description={executorConfirm === "resume" ? t("scheduled.executorResumeConfirm") : t("scheduled.executorPauseConfirm")}
        confirmLabel={executorConfirm === "resume" ? t("scheduled.executorResume") : t("scheduled.executorPause")}
        cancelLabel={t("common.cancel", { defaultValue: "Cancel" })}
        tone={executorConfirm === "resume" ? "primary" : "destructive"}
        onConfirm={() => (executorConfirm ? changeExecutor(executorConfirm) : undefined)}
        onCancel={() => setExecutorConfirm(null)}
      />
      {executorError ? (
        <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
          {t("scheduled.executorStatusError", { error: executorError })}
        </p>
      ) : executor && (!executor.enabled || !executor.running) ? (
        <p role="status" data-testid="executor-banner" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
          {executor.enabled ? t("scheduled.executorPaused") : t("scheduled.executorDisabled")}
          {executor.enabled && (
            <button type="button" data-testid="executor-resume" disabled={executorBusy} onClick={() => setExecutorConfirm("resume")}
              className="ms-2 rounded border border-warning/40 px-2 py-0.5 font-medium hover:bg-warning/10 disabled:opacity-50">
              {t("scheduled.executorResume")}
            </button>
          )}
        </p>
      ) : executor ? (
        <p className="text-end text-xs text-muted-foreground">
          <button type="button" data-testid="executor-pause" disabled={executorBusy} onClick={() => setExecutorConfirm("pause")}
            className="rounded border px-2 py-0.5 hover:bg-muted/50 disabled:opacity-50">
            {t("scheduled.executorPause")}
          </button>
        </p>
      ) : null}
      {registryError && (
        <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
          {t("scheduled.registryError", { error: registryError })}
        </p>
      )}
      {showJobs && (
        <div className="space-y-4">
          {total > 0 && (
            <div className="flex flex-wrap gap-1.5" role="tablist" aria-label={t("scheduled.filterBySection")}>
              {tabs.map(([section, label]) => (
                <button key={section} type="button" role="tab" aria-selected={activeSection === section} onClick={() => selectSection(section)}
                  className={cn("rounded-full border px-3 py-1 text-xs transition",
                    activeSection === section ? "border-primary bg-primary/10 text-primary" : "text-muted-foreground hover:bg-muted")}>
                  {label}
                </button>
              ))}
            </div>
          )}
          <JobsPanel
            runs={runs.filter(inSection)}
            registryEntries={registryEntries.filter(inSection)}
            busyId={busyId}
            bulkResumeBusy={bulkResumeBusy}
            actionError={actionError}
            expandedLogKey={expandedLogKey}
            setExpandedLogKey={setExpandedLogKey}
            onTogglePause={(run) => void act(run.id, () => (run.paused ? api.resumeScheduledRun(run.id) : api.pauseScheduledRun(run.id)))}
            onToggleRegistryPause={(entry) => void toggleRegistry(entry)}
            onTriggerRegistry={(entry) => void triggerRegistry(entry)}
            onCancelRun={(run) => void act(run.id, () => api.cancelScheduledRun(run.id))}
            onTriggerRun={(run) => void act(run.id, () => api.triggerScheduledRun(run.id))}
            onResumeAllAutoPaused={() => void resumeAllAutoPaused()}
            streamUrlFor={(run) => () => api.scheduledRunStreamUrl(run.id)}
            formatNextRun={formatNextRun}
          />
        </div>
      )}
    </>
  );
}
