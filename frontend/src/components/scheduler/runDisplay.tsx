import type { TFunction } from "i18next";
import type { ScheduledRun } from "@/lib/api";
import { formatIst } from "@/lib/istTime";
import type { StatusTone } from "@/components/scheduler/StatusPill";

export const reviewInstruction = "When citing a saved financial revision, use facts:note_ID_rN.";

export function readBrief(prompt: string) {
  const text = prompt.trim();
  if (/^watch:note_[a-f0-9]{12}_r[1-9]\d*$/.test(text)) return { binding: text, question: "" };
  const binding = text.match(/^review:note_[a-f0-9]{12}_r[1-9]\d*(?=\s|$)/)?.[0];
  if (!binding) return { binding: "", question: prompt };
  const body = text.slice(binding.length);
  const suffix = "\n" + reviewInstruction;
  return { binding, question: (body.endsWith(suffix) ? body.slice(0, -suffix.length) : body).trim() };
}

/** What a person reads for a run's prompt: the saved-note binding is plumbing, not text. */
export function briefLabel(t: TFunction, prompt: string): string {
  const { binding, question } = readBrief(prompt);
  if (binding.startsWith("watch:")) return t("casebook.watchSetup");
  return question || t("casebook.review");
}

/** The one lifecycle-status -> pill mapping for a scheduled run (list view and Jobs view). */
export function runStatus(t: TFunction, run: ScheduledRun): { label: string; tone: StatusTone } {
  if (run.paused) return { label: t("automation.paused"), tone: "neutral" };
  if (run.execution_result && run.status === "completed") {
    switch (run.execution_result) {
      case "queued": return { label: t("automation.queued"), tone: "warning" };
      case "skipped": return { label: t("automation.skipped"), tone: "neutral" };
      case "completed": return { label: t("scheduled.statusCompleted"), tone: "success" };
      default: return { label: t("scheduled.statusFailed"), tone: "danger" };
    }
  }
  switch (run.status) {
    case "completed":
      return { label: t("scheduled.statusCompleted"), tone: "success" };
    case "failed":
      return { label: t("scheduled.statusFailed"), tone: "danger" };
    case "running":
      return { label: t("scheduled.statusRunning"), tone: "warning" };
    case "cancelled":
      return { label: t("scheduled.statusCancelled"), tone: "neutral" };
    case "expired":
      return { label: t("scheduled.statusExpired"), tone: "neutral" };
    default:
      return { label: t("scheduled.statusPending"), tone: "neutral" };
  }
}

// A handler summary's own `status` values that mean "the run finished, but not cleanly".
const DEGRADED = new Set(["degraded", "partial", "skipped"]);
const FAILED = new Set(["error", "failed"]);

/**
 * What the last run's `last_result_summary` says beyond "completed". A run can be recorded
 * completed while its handler reported `degraded`/`partial`/`skipped`; hiding that made a
 * half-working job read as healthy. Null when the summary is clean (or the job never ran).
 */
export function resultNote(run: ScheduledRun): { tone: StatusTone; text: string } | null {
  if (run.last_run_at == null) return null;
  const summary = run.last_result_summary;
  if (!summary) {
    return run.status === "completed"
      ? { tone: "neutral", text: "Completed, but no result summary was recorded." }
      : null;
  }
  const reported = typeof summary.status === "string" ? summary.status.toLowerCase() : "";
  const status = !reported && summary.skipped === true ? "skipped" : reported; // handlers that only set the flag
  const failed = summary.had_errors === true || FAILED.has(status);
  if (!failed && !DEGRADED.has(status)) return null;
  const detail = [summary.reason, summary.error, summary.message].find(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  const label = failed ? "errors" : status;
  return { tone: failed ? "danger" : "warning", text: `Last result: ${label}${detail ? ` — ${detail}` : ""}` };
}

/** Scheduled collection runs that never happened (`config._missed_runs`, scheduled_research/missed_runs.py). */
function missedRuns(run: ScheduledRun): { count: number; from: number; until: number } | null {
  const raw = run.config?._missed_runs as { count?: unknown; from?: unknown; until?: unknown } | undefined;
  return raw && typeof raw.count === "number" && typeof raw.from === "number" && typeof raw.until === "number"
    ? { count: raw.count, from: raw.from, until: raw.until }
    : null;
}

/** Status pills + the last-error / dispatch-blocked / result-summary lines shared by both run rows. */
export function RunNotes({ run, t, hideError = false }: { run: ScheduledRun; t: TFunction; hideError?: boolean }) {
  const note = resultNote(run);
  const missed = missedRuns(run);
  // News sources that fetched nothing run after run (`config._sources_stale`, ingest_source_streaks.py).
  const staleSources = Object.entries((run.config?._sources_stale ?? {}) as Record<string, number>);
  return (
    <>
      {!hideError && run.last_error && (
        <p className="break-words text-xs text-danger">{t("scheduled.lastError", { error: run.last_error })}</p>
      )}
      {missed && (
        <p className="break-words text-xs text-warning" data-testid={`missed-runs-${run.id}`}>
          {t("scheduled.missedRuns", {
            total: missed.count,
            from: formatIst(missed.from),
            until: formatIst(missed.until),
            defaultValue: "{{total}} scheduled run(s) did not happen between {{from}} and {{until}}",
          })}
        </p>
      )}
      {staleSources.length > 0 && (
        <p className="break-words text-xs text-warning" data-testid={`stale-sources-${run.id}`}>
          {t("scheduled.staleSources", {
            sources: staleSources.map(([name, runs]) => `${name} (${runs} runs)`).join(", "),
            defaultValue: "Nothing fetched for several runs from: {{sources}}",
          })}
        </p>
      )}
      {run.dispatch_blocked_reason && (
        <p className="break-words text-xs text-warning" data-testid={`dispatch-blocked-${run.id}`}>
          {t("scheduled.dispatchBlocked", {
            reason: run.dispatch_blocked_reason,
            defaultValue: "Will not dispatch on this process: {{reason}}",
          })}
        </p>
      )}
      {note && (
        <p
          className={`break-words text-xs ${note.tone === "danger" ? "text-danger" : note.tone === "warning" ? "text-warning" : "text-muted-foreground"}`}
          data-testid={`result-note-${run.id}`}
        >
          {note.text}
        </p>
      )}
    </>
  );
}
