import { usePolling } from "@/hooks/usePolling";
import { useOnServerRecovered } from "@/stores/connection";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { OctagonX, Plus, Radio, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  ApiError,
  api,
  autonomousDeleteErrorMessage,
  errorText,
  type AutonomousAgentInstance,
  type AutonomousStackHealth,
  type ClearAllAutonomousAgentsResponse,
  type LiveStatus,
  type UnownedPosition,
} from "@/lib/api";
import { useLatestRequest } from "@/hooks/useLatestRequest";
import { useLiveStatus, LIVE_STATUS_POLL_INTERVAL_MS } from "@/hooks/useLiveStatus";
import { AutonomousAgentCard } from "@/components/autonomous/AutonomousAgentCard";
import { haltDetail, ResumeHaltButton } from "@/components/common/ResumeHaltButton";
import { useConfirm } from "@/components/common/useConfirm";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";

const POLL_MS = 15_000;
const REFRESH_DEBOUNCE_MS = 300;

/** Where the closing orders of these agents go: an agent's own mandate mode decides, not OpenAlgo's toggle. */
function closingOrdersNotice(agents: AutonomousAgentInstance[]): string {
  const live = agents.filter((a) => a.constraints?.mode === "live").length;
  return live > 0
    ? `${live} LIVE agent(s): their closing orders reach your broker with real money.`
    : "Paper only: closing orders go to the OpenAlgo sandbox, no broker.";
}

/** The switch cancels nothing: what could still fill is named, for the person to cancel in OpenAlgo. */
function RestingEntries() {
  const [state, setState] = useState<Awaited<ReturnType<typeof api.getRestingEntries>> | "failed" | null>(null);

  useEffect(() => {
    const load = () => api.getRestingEntries().then(setState, () => setState("failed"));
    void load();
    const timer = window.setInterval(() => void load(), LIVE_STATUS_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, []);

  if (state === null) return null;
  const orders = state === "failed" ? null : state.orders;
  if (orders?.length === 0) return null;
  return (
    <div className="basis-full" data-testid="resting-entries">
      {orders
        ? "Resting entry orders are not cancelled by the kill switch and can still fill:"
        : "Resting orders could not be read: check OpenAlgo's order book for entry orders that can still fill."}
      {orders && (
        <ul className="ml-4 list-disc">
          {orders.map((o) => (
            <li key={o.orderid}>
              {o.action} {o.quantity} {o.symbol} {o.pricetype} {o.price} (order {o.orderid})
            </li>
          ))}
        </ul>
      )}
      {state !== "failed" && (
        <a className="underline" href={state.order_book_url} target="_blank" rel="noreferrer">
          {orders ? "Cancel them in OpenAlgo's order book" : "Open OpenAlgo's order book"}
        </a>
      )}
    </div>
  );
}

function GlobalHaltBanner({ halt, onResumed }: { halt: LiveStatus["halt"]; onResumed: () => void }) {
  const { t } = useTranslation();
  const [resuming, setResuming] = useState(false);

  const handleResume = async () => {
    if (resuming) return;
    setResuming(true);
    try {
      await api.resumeLive(undefined, undefined, halt?.tripped_at ?? undefined);
      toast.success("Kill switch cleared");
      onResumed();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to clear the kill switch");
      onResumed(); // a newer trip is shown before it can be cleared
    } finally {
      setResuming(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
      <OctagonX className="h-3.5 w-3.5 shrink-0" />
      <span className="font-medium">Global kill switch on</span>
      <span className="text-destructive/80">
        No agent places a new order, paper or live, until it is cleared. Exits still run.
      </span>
      <span className="text-[11px] text-destructive/80" data-testid="halt-detail">
        {haltDetail(halt ?? null, t as never)}
      </span>
      <span className="ml-auto flex flex-wrap items-center gap-2">
        <ResumeHaltButton resuming={resuming} label="Clear kill switch" onConfirm={handleResume} />
      </span>
      <RestingEntries />
    </div>
  );
}

export function StackHealthStrip({ health }: { health: AutonomousStackHealth | undefined }) {
  if (!health) return null;
  const sched = health.scheduler_health ?? "unknown";
  const nautilusOn = health.nautilus_watch_enabled !== false;
  const nautilusState = health.nautilus_state;
  const nautilusLabel =
    !nautilusOn
      ? "off"
      : nautilusState === "node_on"
        ? "running"
        : nautilusState === "poll_ok"
          ? "poll"
          : nautilusState === "stale"
            ? "stale"
            : "expected";

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
      <span className="font-medium text-foreground/80">Trader vs infra</span>
      <span
        className={cn(
          "rounded border px-1.5 py-0.5",
          sched === "ok" && "border-emerald-500/40 text-emerald-700",
          sched === "initializing" && "border-primary/40 text-primary",
          sched === "bootstrap_failed" && "border-red-500/40 text-red-700",
          sched === "stale" && "border-amber-500/40 text-amber-700",
        )}
      >
        scheduler {sched}
      </span>
      <span
        className={cn(
          "rounded border px-1.5 py-0.5",
          !nautilusOn && "text-muted-foreground",
          (nautilusState === "node_on" || nautilusState === "poll_ok") &&
            "border-emerald-500/40 text-emerald-700",
          nautilusState === "expected" && "text-muted-foreground",
          nautilusState === "stale" && "border-amber-500/40 text-amber-700",
        )}
      >
        nautilus {nautilusLabel}
      </span>
      {health.nautilus_bound_agent_id && (
        <span className="text-muted-foreground">bound {health.nautilus_bound_agent_id}</span>
      )}
      {health.market_open != null && (
        <span>market {health.market_open ? "open" : "closed"}</span>
      )}
      {health.paper_session_enabled && <span>paper session active</span>}
      <span
        className={cn(
          "rounded border px-1.5 py-0.5",
          health.agent_trading_enabled
            ? "border-emerald-500/40 text-emerald-700"
            : health.agent_trading_enabled === null
              ? "border-amber-500/40 text-amber-700"
              : "text-muted-foreground",
        )}
      >
        trading {health.agent_trading_enabled === null ? "halt state unknown" : health.agent_trading_enabled ? "on" : "off"}
      </span>
      {health.can_trade !== true && health.cannot_trade_reason && (
        <span
          className={cn(
            "rounded border px-1.5 py-0.5",
            health.can_trade === false
              ? "border-red-500/40 text-red-700"
              : "border-amber-500/40 text-amber-700",
          )}
        >
          cannot trade:{" "}
          {health.cannot_trade_reason === "broker_session_dead"
            ? "broker session dead — log in to the broker in the OpenAlgo UI; INDmoney needs its daily token pasted"
            : health.cannot_trade_reason === "openalgo_unreachable"
              ? "OpenAlgo is not responding — check the stack (trade release status); this is not a token problem"
              : health.cannot_trade_reason}
        </span>
      )}
      {health.phone_alerts?.ok === false && (
        <span role="alert" className="rounded border border-red-500/40 px-1.5 py-0.5 text-red-700">
          phone alerts are NOT reaching you: {health.phone_alerts.problem}
          {health.phone_alerts.unsent ? ` (${health.phone_alerts.unsent} waiting)` : ""}
        </span>
      )}
      {health.phone_alerts?.ok === null && (
        <span className="rounded border border-amber-500/40 px-1.5 py-0.5 text-amber-700">
          phone alerts: cannot be checked
        </span>
      )}
    </div>
  );
}

export interface ClearAllReport {
  clean: boolean;
  removed: number;
  /** One line per thing that did not go cleanly; empty when `clean`. */
  problems: string[];
  /** Still open on the broker book, owned by no agent: reported, never closed by clear-all. */
  unowned: string[];
}

function positionLabel(p: UnownedPosition): string {
  const qty = p.quantity ?? p.netqty;
  return `${p.symbol ?? p.tradingsymbol ?? "unknown symbol"}${p.exchange ? ` (${p.exchange})` : ""}${
    qty != null ? ` x ${qty}` : ""
  }${p.product ? ` ${p.product}` : ""}`;
}

/** Turn the clear-all response into what the operator must see. `status: "ok"` is the only clean
 * answer; a "partial" status, a per-agent flatten that did not finish, a stop/delete error, a
 * Nautilus error, an unreadable book or any leftover position is each spelled out. */
export function summarizeClearAll(result: ClearAllAutonomousAgentsResponse): ClearAllReport {
  const problems: string[] = [];
  for (const e of result.errors ?? []) problems.push(`${e.agent_id} ${e.phase}: ${e.error}`);
  for (const [agentId, f] of Object.entries(result.flatten ?? {})) {
    if (f && f.status && f.status !== "ok") {
      problems.push(
        `${agentId} flatten ${f.status}${f.error ? `: ${f.error}` : ""}${
          f.remaining_positions ? ` (${f.remaining_positions} position(s) remain)` : ""
        }`,
      );
    }
  }
  if (result.remaining_count > 0) problems.push(`${result.remaining_count} agent(s) were not deleted`);
  if (result.nautilus?.error) problems.push(`Nautilus watch: ${String(result.nautilus.error)}`);
  if (result.book_error) {
    problems.push(`Broker position book unreadable (${result.book_error}) - open positions are UNKNOWN, not flat`);
  }
  const unowned = (result.unowned_positions ?? []).map(positionLabel);
  if (result.status !== "ok" && problems.length === 0) problems.push(`status ${result.status}`);
  return {
    clean: result.status === "ok" && problems.length === 0 && unowned.length === 0,
    removed: result.deleted?.length ?? 0,
    problems,
    unowned,
  };
}

function ClearAllReportPanel({ report, onDismiss }: { report: ClearAllReport; onDismiss: () => void }) {
  if (report.clean) return null;
  return (
    <div
      role="alert"
      data-testid="clear-all-report"
      className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">
          Clear all removed {report.removed} agent(s) but did not finish cleanly
        </span>
        <button type="button" onClick={onDismiss} className="rounded border border-amber-500/40 px-2 py-0.5">
          Dismiss
        </button>
      </div>
      {report.problems.length > 0 && (
        <ul className="list-disc pl-4">
          {report.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {report.unowned.length > 0 && (
        <div>
          <p className="font-medium">
            {report.unowned.length} position(s) still open on the broker, owned by no agent. Clear all does
            not close them - close them yourself in OpenAlgo:
          </p>
          <ul className="list-disc pl-4" data-testid="clear-all-unowned">
            {report.unowned.map((p, i) => (
              <li key={`${p}-${i}`}>{p}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

interface Props {
  onCreateAgent: () => void;
}

export function AutonomousAgentHub({ onCreateAgent }: Props) {
  const navigate = useNavigate();
  const [agents, setAgents] = useState<AutonomousAgentInstance[]>([]);
  const [stackHealth, setStackHealth] = useState<AutonomousStackHealth | undefined>();
  const [loading, setLoading] = useState(true);
  const [clearing, setClearing] = useState(false);
  const [halting, setHalting] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  // The one poller of GET /live/status (D306), with its latest-wins and stale-error handling.
  const { liveStatus, error: liveStatusError, refresh: refreshLiveStatus } = useLiveStatus();
  const [clearReport, setClearReport] = useState<ClearAllReport | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const begin = useLatestRequest();
  const load = useCallback(async () => {
    const isCurrent = begin(); // a slow earlier poll must not bring back a paused/deleted card
    try {
      const res = await api.listAutonomousAgents();
      if (!isCurrent()) return;
      const rows = Array.isArray(res.agents) ? res.agents : [];
      rows.sort((a, b) => {
        if (a.status === "draft" && b.status !== "draft") return -1;
        if (b.status === "draft" && a.status !== "draft") return 1;
        return 0;
      });
      setAgents(rows);
      setStackHealth(res.stack_health);
      setLoadError(null);
    } catch (err) {
      if (!isCurrent()) return;
      console.warn("Failed to load autonomous agents", err);
      setLoadError(err instanceof Error ? err.message : "Failed to load agents.");
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [begin]);

  useEffect(() => {
    let debounceTimer: number | undefined;
    const onRefresh = () => {
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => void load(), REFRESH_DEBOUNCE_MS);
    };
    window.addEventListener("autonomous-agents-refresh", onRefresh);
    return () => {
      window.clearTimeout(debounceTimer);
      window.removeEventListener("autonomous-agents-refresh", onRefresh);
    };
  }, [load]);

  usePolling(load, POLL_MS);
  useOnServerRecovered(() => void load());

  const openAgent = (agent: AutonomousAgentInstance) => {
    const session = agent.vibe_session_id;
    if (!session) {
      toast.error("Agent has no bound session");
      return;
    }
    navigate(`/autonomous?agent=${encodeURIComponent(agent.id)}&session=${encodeURIComponent(session)}`);
  };

  // A second click while an agent's pause/resume is still being sent must not send it again.
  const sending = useRef(new Set<string>());
  const once = async (id: string, send: () => Promise<void>) => {
    if (sending.current.has(id)) return;
    sending.current.add(id);
    try {
      await send();
    } finally {
      sending.current.delete(id);
    }
  };

  const handlePause = async (id: string) => {
    try {
      const result = await api.pauseAutonomousAgent(id);
      if (result.notice) toast.info(result.notice);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Pause failed");
      await load(); // the write may have been applied
    }
  };

  const handleResume = async (id: string, seenHalt?: string) => {
    try {
      const result = await api.resumeAutonomousAgent(id, seenHalt);
      if (result.halt_cleared) toast.success(`Trading halt lifted (was: ${result.halt_cleared})`);
      if (result.warning) toast.warning(result.warning, { duration: Infinity, closeButton: true });
      await load();
    } catch (err) {
      const halt = err instanceof ApiError && err.status === 409 ? (err.detail as { halt_reason?: string })?.halt_reason : undefined;
      if (halt) {
        // Halted since this screen loaded: show it, and lift it only if the operator says so.
        await load();
        const lift = await confirm({ title: "Trading is halted", description: `${halt}. Lift this halt and resume?`, confirmLabel: "Lift and resume", tone: "destructive", blockWhenServerLost: true });
        if (lift) await handleResume(id, halt);
        return;
      }
      toast.error(err instanceof Error ? err.message : "Resume failed");
      await load();
    }
  };

  const handleStop = async (agent: AutonomousAgentInstance) => {
    const ok = await confirm({
      title: "Stop agent for good?",
      description: `“${agent.name}” places no new order and cannot be resumed; its history is kept. Stop does NOT close positions: anything it holds stays open, with its stop-loss exits still watched. Unfilled entry orders are withdrawn or cancelled. To close what it holds, use “Close positions”.`,
      confirmLabel: "Stop agent",
      tone: "destructive",
      blockWhenServerLost: true,
    });
    if (!ok) return;
    await once(agent.id, async () => {
      try {
        const result = await api.stopAutonomousAgent(agent.id);
        if (result.notice) toast.info(result.notice);
        await load();
      } catch (err) {
        toast.error(errorText(err, "Stop failed"));
        await load(); // the write may have been applied
      }
    });
  };

  const confirmFlattenDelete = async (agent: AutonomousAgentInstance, title: string, confirmLabel: string, description: string) =>
    (await confirm({ title, description: `${description} ${closingOrdersNotice([agent])}`, confirmLabel, tone: "destructive", blockWhenServerLost: true })) &&
    (await confirm({
      title: "Flatten positions?",
      description: "This will flatten agent-scoped positions before delete. Continue?",
      confirmLabel: "Flatten and delete",
      tone: "destructive",
      blockWhenServerLost: true,
    }));

  const handleDelete = async (agent: AutonomousAgentInstance) => {
    const isDraft = agent.status === "draft";
    const deleteConfirmed = await confirm({
      title: isDraft ? "Delete draft" : "Delete agent",
      description: isDraft
        ? "Delete this draft? Chat and proposal will be removed."
        : "Delete this autonomous agent?",
      confirmLabel: "Delete",
      tone: "destructive",
      blockWhenServerLost: true,
    });
    if (!deleteConfirmed) return;
    try {
      await api.deleteAutonomousAgent(agent.id);
      await load();
      toast.success(isDraft ? "Draft deleted" : "Agent deleted");
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.status === 503)) {
        const detail = (err.detail ?? {}) as Record<string, unknown>;
        const needsFlatten =
          err.status === 409
            ? detail.error === "open_positions" || detail.error === "flatten_incomplete"
            : detail.error === "position_lookup_failed";
        if (needsFlatten) {
          const count = Number(detail.count);
          const held = count > 0 ? `${count} open position(s)` : "open positions";
          const flattenPrompt =
            detail.error === "flatten_incomplete"
              ? `${held} still open after flattening. Try delete and flatten again?`
              : detail.error === "position_lookup_failed"
                ? `${err.message}\n\nDelete and flatten anyway?`
                : `This agent has ${held}. Delete and flatten them?`;
          if (await confirmFlattenDelete(agent, "Delete and flatten", "Delete and flatten", flattenPrompt)) {
            try {
              await api.deleteAutonomousAgent(agent.id, { flattenPositions: true });
              await load();
              toast.success("Agent deleted and positions flattened");
            } catch (flattenErr) {
              toast.error(autonomousDeleteErrorMessage(flattenErr));
              await load();
            }
          }
          return;
        }
      }
      toast.error(autonomousDeleteErrorMessage(err));
      await load();
    }
  };

  const handleClearAll = async () => {
    const count = agents.length;
    const hasInfra =
      stackHealth?.paper_session_enabled ||
      stackHealth?.nautilus_bound_agent_id ||
      (stackHealth?.nautilus_state && stackHealth.nautilus_state !== "expected");
    if (count === 0 && !hasInfra) {
      toast.message("Nothing to clear");
      return;
    }
    const prompt =
      count > 0
        ? `Clear all ${count} autonomous agent(s)? This will flatten open positions, stop Nautilus watch, and remove all agents and bridge artifacts. ${closingOrdersNotice(agents)}`
        : "Clear autonomous infrastructure (Nautilus watch, paper session, bridge artifacts)?";
    if (!(await confirm({ title: "Clear all agents", description: prompt, confirmLabel: "Clear all", tone: "destructive", blockWhenServerLost: true }))) return;

    setClearing(true);
    try {
      const result = await api.clearAllAutonomousAgents();
      await load();
      const report = summarizeClearAll(result);
      setClearReport(report);
      if (report.clean) {
        toast.success(
          report.removed > 0
            ? `Cleared ${report.removed} agent(s) and stopped Nautilus watch`
            : "Autonomous infrastructure cleared",
        );
      } else {
        toast.warning(`Cleared ${report.removed} agent(s) with problems - see the report below`);
      }
    } catch (err) {
      toast.error(errorText(err, "Clear all failed"));
      await load();
    } finally {
      setClearing(false);
    }
  };

  // The same global kill switch as the chat panel's Halt (D306); the banner below shows it and lifts it.
  // The risk-reducing part of a delete or clear-all on its own, so it is offered while the server is lost, like Halt
  // (D932). Success is said only for a reply that read the book back flat.
  const handleClosePositions = async (agent?: AutonomousAgentInstance) => {
    const who = agent ? `“${agent.name}”` : "every agent";
    const ok = await confirm({
      title: agent ? "Close positions?" : "Close all positions?",
      description: `Pauses ${who} and sends orders that close what it holds. Nothing is deleted. If the server is not answering, this may not reach it, or may run later and close what is held then: check OpenAlgo. ${closingOrdersNotice(agent ? [agent] : agents)}`,
      confirmLabel: agent ? "Close positions" : "Close all positions",
      tone: "destructive",
    });
    if (!ok) return;
    await once(agent ? `close:${agent.id}` : "close:all", async () => {
      try {
        const result = await api.closeAgentPositions(agent?.id);
        const problems = Object.entries(result.agents)
          .filter(([, r]) => r.status !== "ok")
          .map(([id, r]) => `${id}: ${r.error ?? (r.remaining_positions == null ? "positions UNKNOWN, not flat" : `${r.remaining_positions} position(s) remain`)}`);
        if (result.book_error) problems.push(`Broker position book unreadable (${result.book_error}) - open positions are UNKNOWN`);
        const unowned = (result.unowned_positions ?? []).map(positionLabel);
        if (unowned.length) problems.push(`Owned by no agent, not closed - close in OpenAlgo: ${unowned.join(", ")}`);
        if (result.status === "ok" && !problems.length) toast.success("Agent positions are closed");
        else toast.warning(`Not all positions are closed. ${problems.join("; ")}`, { duration: Infinity, closeButton: true });
      } catch (err) {
        toast.error(errorText(err, "Close positions failed"), { duration: Infinity, closeButton: true });
      }
      await load();
    });
  };

  const handleHaltAll = async () => {
    const ok = await confirm({
      title: "Halt all agents?",
      description:
        "Turns on the global kill switch: no agent places a new order, paper or live, until you clear it. Exits and loss checks still run, and no agent or position is removed. A running OAuth live runner also cancels its resting orders, and closes positions if its mandate says so.",
      confirmLabel: "Halt all",
      tone: "destructive",
    });
    if (!ok) return;
    setHalting(true);
    try {
      await api.haltLive(undefined, undefined, "Halt all agents (Autonomous page)");
      toast.success("All agents halted");
      await refreshLiveStatus();
    } catch (err) {
      toast.error(errorText(err, "Halt failed - agents may still place orders"));
    } finally {
      setHalting(false);
    }
  };

  const canClearAll =
    agents.length > 0 ||
    stackHealth?.paper_session_enabled ||
    Boolean(stackHealth?.nautilus_bound_agent_id) ||
    (stackHealth?.nautilus_state != null && stackHealth.nautilus_state !== "expected");

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-6">
      {confirmDialog}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Autonomous</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Persistent trading agents — Nautilus watches, Vibe decides, OpenAlgo executes.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* A halted snapshot that can no longer be read may be stale: keep the button. */}
          {(!liveStatus?.global_halted || liveStatusError) && (
            <button
              type="button"
              onClick={() => void handleHaltAll()}
              disabled={halting}
              className="inline-flex items-center gap-1.5 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-1.5 text-xs font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-40"
            >
              <OctagonX className="h-3.5 w-3.5" />
              {halting ? "Halting…" : "Halt all agents"}
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleClosePositions()}
            disabled={!agents.some((a) => a.status !== "draft") && !loadError}
            className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors hover:bg-muted disabled:opacity-40"
          >
            Close all positions
          </button>
          <button
            type="button"
            onClick={() => void handleClearAll()}
            disabled={loading || clearing || !canClearAll}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors",
              canClearAll
                ? "border-red-500/40 text-red-700 hover:bg-red-500/10"
                : "border-border text-muted-foreground",
              (loading || clearing) && "opacity-60",
            )}
          >
            <Trash2 className="h-3.5 w-3.5" />
            {clearing ? "Clearing…" : "Clear all agents"}
          </button>
        </div>
      </div>

      {liveStatus?.global_halted && (
        <GlobalHaltBanner halt={liveStatus.halt} onResumed={() => void refreshLiveStatus()} />
      )}

      {liveStatusError && (
        <div
          role="alert"
          data-testid="live-status-error"
          className="rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        >
          Kill switch halt state unknown ({liveStatusError}) - do not assume trading is not halted.
        </div>
      )}

      {clearReport && <ClearAllReportPanel report={clearReport} onDismiss={() => setClearReport(null)} />}

      {/* A failed poll leaves the last snapshot: not shown as current beside the load error. */}
      <StackHealthStrip health={loadError ? undefined : stackHealth} />

      {/* cards from before a failed poll: greyed, so no dot or badge on them reads as now */}
      <div className={cn("grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3", loadError && agents.length > 0 && "[&>:not(:first-child)]:grayscale")}>
        <button
          type="button"
          onClick={onCreateAgent}
          className="flex min-h-[140px] flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-primary/40 bg-primary/5 p-4 text-center transition-colors hover:border-primary hover:bg-primary/10"
        >
          <Plus className="h-8 w-8 text-primary" />
          <span className="text-sm font-medium text-foreground">Create agent</span>
          <span className="text-xs text-muted-foreground">Describe what you want in chat</span>
        </button>

        {loading && (
          <div className="col-span-full text-sm text-muted-foreground">Loading agents…</div>
        )}

        {!loading && loadError && (
          <div className="col-span-full flex flex-col items-start gap-2 rounded-xl border border-red-500/40 bg-red-500/5 p-4 text-sm">
            <span className="text-red-600 dark:text-red-400">
              {loadError}
              {agents.length > 0 ? " The cards below are the last ones received, not current." : null}
            </span>
            <button
              type="button"
              onClick={() => void load()}
              className="rounded-lg border px-3 py-1.5 text-xs font-medium"
            >
              Retry
            </button>
          </div>
        )}

        {!loading && !loadError && agents.length === 0 && (
          <div className="col-span-full flex items-center gap-2 rounded-xl border bg-muted/20 p-4 text-sm text-muted-foreground">
            <Radio className="h-4 w-4" />
            No agents yet — click Create agent to get started.
          </div>
        )}

        {agents.map((agent) => (
          <AutonomousAgentCard
            key={agent.id}
            agent={agent}
            onOpen={() => openAgent(agent)}
            onPause={agent.status === "running" ? () => once(agent.id, () => handlePause(agent.id)) : undefined}
            onResume={
              agent.status === "paused" || agent.trading_halted
                ? () =>
                    once(agent.id, () =>
                      handleResume(agent.id, agent.trading_halted ? (agent.trading_halt_reason ?? "halted") : undefined),
                    )
                : undefined
            }
            onStop={() => void handleStop(agent)}
            onDelete={() => void handleDelete(agent)}
            onClosePositions={() => void handleClosePositions(agent)}
          />
        ))}
      </div>
    </div>
  );
}
