import { useOnServerRecovered } from "@/stores/connection";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { ArrowLeft } from "lucide-react";
import { toast } from "sonner";
import { api, errorText, type AutonomousAgentInstance } from "@/lib/api";
import { AutonomousAgentHub } from "@/components/autonomous/AutonomousAgentHub";
import { AgentMemoryPanel } from "@/components/autonomous/AgentMemoryPanel";
import { AgentWarnings, agentStatusLabel } from "@/components/autonomous/AgentWarnings";
import { PlanApprovalBanner } from "@/components/autonomous/PlanApprovalBanner";
import { NextSimulationPrompt } from "@/components/autonomous/NextSimulationPrompt";
import { WatchersLiveProvider } from "@/components/research/WatchersPanel";
import { cn } from "@/lib/utils";
import { bootstrapFailureLabel } from "@/lib/bootstrapFailureLabel";

const EmbeddedAgent = lazy(() =>
  import("@/pages/Agent").then((m) => ({ default: m.Agent })),
);

const RUNTIME_POLL_MS = 15_000;
const RUNTIME_POLL_BOOTSTRAP_MS = 3_000;

export type AutonomousAgentLoadState = "idle" | "loading" | "ready" | "error";

function isObserveAgent(agent: AutonomousAgentInstance | null | undefined): boolean {
  return (agent?.mandate_config as { agent_mode?: string } | undefined)?.agent_mode === "observe";
}

function AgentRuntimeStrip({ agent }: { agent: AutonomousAgentInstance }) {
  const runtime = agent.runtime;
  if (!runtime) return null;

  const sched = runtime.scheduler_health ?? "unknown";
  const nautilusState = runtime.nautilus_state;
  const nautilusOn = runtime.nautilus_watch_enabled !== false;
  const lastDecision = runtime.last_decision as { decision?: string; confidence?: number } | null;
  const confidence = agent.thesis?.confidence ?? lastDecision?.confidence;
  const isBootstrapping =
    agent.streaming ||
    sched === "initializing" ||
    agent.bootstrap_status === "pending" ||
    agent.bootstrap_status === "running" ||
    agent.bootstrap_status === "awaiting_plan_approval" ||
    Boolean(agent.plan_approval_required) ||
    runtime?.bootstrap_status === "pending" ||
    runtime?.bootstrap_status === "running";
  const awaitingPlanApproval =
    agent.bootstrap_status === "awaiting_plan_approval" || Boolean(agent.plan_approval_required);
  const agentMode = (agent.mandate_config as { agent_mode?: string } | undefined)?.agent_mode;
  const bootstrapFailed =
    sched === "bootstrap_failed" ||
    agent.bootstrap_status === "failed" ||
    runtime?.bootstrap_status === "failed";
  const bootstrapError = agent.bootstrap_error || runtime?.bootstrap_error;
  const infraPaused = agent.status === "paused" && agent.pause_reason === "infra";
  const infraPending = agent.infra_pending?.[0];

  const nautilusLabel =
    !nautilusOn
      ? "off"
      : nautilusState === "node_on"
        ? "on"
        : nautilusState === "poll_ok"
          ? "poll"
          : nautilusState === "stale"
            ? "stale"
            : "expected";

  return (
    <div className="ml-auto flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
      {agent.status !== "running" && (
        <span className="font-medium text-amber-700 dark:text-amber-300">{agentStatusLabel(agent)}</span>
      )}
      {runtime.unconfirmed_orders ? (
        <span className="font-medium text-amber-700 dark:text-amber-300">{runtime.unconfirmed_orders} unconfirmed order(s)</span>
      ) : null}
      {runtime.held_not_booked ? (
        <span className="font-medium text-amber-700 dark:text-amber-300">{runtime.held_not_booked} leg(s) held, not booked yet</span>
      ) : null}
      {agent.trading_halted && (
        <span className="font-medium text-red-600" title={agent.trading_halt_reason || "no reason recorded"}>
          trading halted · {agent.trading_halt_reason || "no reason recorded"}
        </span>
      )}
      {agent.bootstrap_status === "plan_rejected" && <span className="font-medium text-red-600">plan rejected</span>}
      {bootstrapFailed && <span className="font-medium text-red-600">{bootstrapFailureLabel(bootstrapError)}</span>}
      {bootstrapFailed && bootstrapError && (
        <span className="max-w-xs truncate text-red-600/80" title={bootstrapError}>
          {bootstrapError}
        </span>
      )}
      {infraPaused && (
        <span
          className="max-w-xs truncate font-medium text-amber-700 dark:text-amber-300"
          title={infraPending || "Waiting for OpenAlgo / Nautilus — run trade status"}
        >
          waiting for infra{infraPending ? ` · ${infraPending}` : ""}
        </span>
      )}
      {isBootstrapping && !bootstrapFailed && !infraPaused && (
        <span className="font-medium text-primary">
          {awaitingPlanApproval ? "awaiting plan approval…" : "starting…"}
        </span>
      )}
      {agentMode === "observe" && !isBootstrapping && (
        <span className="rounded border border-sky-500/40 px-1.5 py-0.5 text-sky-700 dark:text-sky-300">
          observe
        </span>
      )}
      {lastDecision?.decision && (
        <span className="font-medium text-foreground/80">
          last {lastDecision.decision}
          {confidence != null ? ` · conf ${confidence}%` : ""}
        </span>
      )}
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
          nautilusState === "node_on" && "border-emerald-500/40 text-emerald-700",
          nautilusState === "poll_ok" && "border-emerald-500/40 text-emerald-700",
          nautilusState === "expected" && "text-muted-foreground",
          nautilusState === "stale" && "border-amber-500/40 text-amber-700",
        )}
      >
        nautilus {nautilusLabel}
      </span>
      {runtime.position_tracked && (
        <span className="rounded border border-primary/30 px-1.5 py-0.5 text-primary">position</span>
      )}
      {runtime.watch_configured && !runtime.position_tracked && (
        <span className="rounded border px-1.5 py-0.5 text-muted-foreground">watch ready</span>
      )}
      {runtime.watch_path && (
        <span
          className={cn(
            "rounded border px-1.5 py-0.5",
            runtime.nautilus_in_registry
              ? "border-emerald-500/40 text-emerald-700"
              : runtime.watch_path === "nautilus_scheduler_poll"
                ? "border-emerald-500/40 text-emerald-700"
                : "border-amber-500/40 text-amber-700",
          )}
          title={
            runtime.nautilus_in_registry
              ? "Detached Nautilus watch active for this agent"
              : runtime.watch_path === "nautilus_scheduler_poll"
                ? "Scheduler inline poll — Nautilus node not bound"
                : "Watch path degraded — check Nautilus / registry"
          }
        >
          {runtime.watch_path.replace(/_/g, " ")}
        </span>
      )}
    </div>
  );
}

export function Autonomous() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const sessionId = searchParams.get("session");
  const agentId = searchParams.get("agent");
  const isOrchestrator = agentId === "orchestrator" || searchParams.get("create") === "1";
  const view = searchParams.get("view") === "memory" ? "memory" : "chat";
  const setView = useCallback(
    (next: "chat" | "memory") => {
      setSearchParams((prev) => {
        const params = new URLSearchParams(prev);
        if (next === "chat") params.delete("view");
        else params.set("view", next);
        return params;
      });
    },
    [setSearchParams],
  );
  const [agent, setAgent] = useState<AutonomousAgentInstance | null>(null);
  const [agentLoadState, setAgentLoadState] = useState<AutonomousAgentLoadState>("idle");
  const [agentLoadError, setAgentLoadError] = useState<string | null>(null);
  const agentLoadGenRef = useRef(0);

  const loadAgent = useCallback(async () => {
    if (!agentId || agentId === "orchestrator") {
      setAgent(null);
      setAgentLoadState("idle");
      return;
    }
    const gen = agentLoadGenRef.current + 1;
    agentLoadGenRef.current = gen;
    setAgentLoadState((prev) => (prev === "ready" ? prev : "loading"));
    try {
      const a = await api.getAutonomousAgent(agentId);
      if (agentLoadGenRef.current !== gen) return;
      setAgent(a);
      setAgentLoadState("ready");
      setAgentLoadError(null);
    } catch (err) {
      if (agentLoadGenRef.current !== gen) return;
      setAgent(null);
      setAgentLoadState("error");
      setAgentLoadError(errorText(err, "request failed"));
    }
  }, [agentId]);

  const isBootstrappingAgent =
    Boolean(agent?.streaming) ||
    agent?.bootstrap_status === "pending" ||
    agent?.bootstrap_status === "running" ||
    agent?.bootstrap_status === "awaiting_plan_approval" ||
    Boolean(agent?.plan_approval_required) ||
    agent?.runtime?.bootstrap_status === "pending" ||
    agent?.runtime?.bootstrap_status === "running" ||
    agent?.runtime?.scheduler_health === "initializing";

  const isBootstrappingAgentRef = useRef(isBootstrappingAgent);
  isBootstrappingAgentRef.current = isBootstrappingAgent;

  // One effect per agent id: a second one that bumped the generation after the first fetch started
  // threw that answer away, and the page sat loading until the next poll.
  useEffect(() => {
    agentLoadGenRef.current += 1;
    // Never show the previous agent's header, strip or prompts under the newly opened one.
    setAgent(null);
    setAgentLoadError(null);
    if (!agentId || agentId === "orchestrator") {
      setAgentLoadState("idle");
      return;
    }
    setAgentLoadState("loading");
    void loadAgent();
    let timer: number;
    let stopped = false; // a fetch in flight at cleanup must not re-arm this agent's poll
    const scheduleNext = () => {
      const pollMs = isBootstrappingAgentRef.current ? RUNTIME_POLL_BOOTSTRAP_MS : RUNTIME_POLL_MS;
      timer = window.setTimeout(async () => {
        await loadAgent();
        if (!stopped) scheduleNext();
      }, pollMs);
    };
    scheduleNext();
    const onRefresh = () => {
      void loadAgent();
    };
    window.addEventListener("autonomous-agents-refresh", onRefresh);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.removeEventListener("autonomous-agents-refresh", onRefresh);
    };
  }, [agentId, loadAgent]);

  useOnServerRecovered(() => void loadAgent());

  const draftPending = useRef(false);
  const openDraft = useCallback(async () => {
    if (draftPending.current) return;
    draftPending.current = true;
    try {
      const draft = await api.createDraftAutonomousAgent();
      setSearchParams({
        agent: draft.agent_id,
        session: draft.session_id,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to create draft");
    } finally {
      draftPending.current = false;
    }
  }, [setSearchParams]);

  const goBack = useCallback(() => {
    navigate("/autonomous");
  }, [navigate]);

  // After promotion, vibe_session_id === orchestrator session id; only agent param changes.
  const onAgentCommitted = useCallback(
    (newAgentId: string, newSessionId: string) => {
      setSearchParams({
        agent: newAgentId,
        session: newSessionId,
      });
    },
    [setSearchParams],
  );

  const isDraftView =
    agentId === "orchestrator" || agent?.status === "draft";

  if (sessionId && (agentId || isOrchestrator)) {
    const title = isDraftView ? agent?.name || "Create agent" : agent?.name || "Autonomous agent";
    const sharesWatchersWithDrawer =
      agent?.bootstrap_status === "plan_rejected" && !isDraftView && !isObserveAgent(agent);
    const agentDetail = (
      <>
        {agent && !isDraftView && !isObserveAgent(agent) && (
          <PlanApprovalBanner agent={agent} />
        )}
        {agent && !isDraftView && (
          <NextSimulationPrompt
            agent={agent}
            onStarted={onAgentCommitted}
            onRefresh={() => void loadAgent()}
          />
        )}
        <div className="min-h-0 flex-1">
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                Loading agent chat…
              </div>
            }
          >
            <EmbeddedAgent
              embedded
              backToAutonomous={goBack}
              onAutonomousAgentCommitted={onAgentCommitted}
              autonomousAgent={agent}
              autonomousAgentId={agentId}
              autonomousAgentLoadState={agentLoadState}
              onAutonomousAgentRefresh={() => void loadAgent()}
            />
          </Suspense>
        </div>
      </>
    );

    return (
      <div className="flex h-[calc(100vh-0px)] flex-col">
        <header className="flex shrink-0 items-center gap-3 border-b border-border/60 bg-background/95 px-4 py-2">
          <button
            type="button"
            onClick={goBack}
            className="inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to agents
          </button>
          <span className="text-sm font-medium text-foreground">{title}</span>
          {!isDraftView && agentId && (
            <div className="flex shrink-0 gap-1">
              <button
                type="button"
                onClick={() => setView("chat")}
                className={cn(
                  "rounded-lg border px-2 py-1 text-xs font-medium",
                  view === "chat"
                    ? "border-primary/60 bg-primary/5 text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Chat
              </button>
              <button
                type="button"
                onClick={() => setView("memory")}
                className={cn(
                  "rounded-lg border px-2 py-1 text-xs font-medium",
                  view === "memory"
                    ? "border-primary/60 bg-primary/5 text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Memory
              </button>
            </div>
          )}
          {agentLoadError && (
            <span
              role="alert"
              data-testid="agent-load-error"
              className="ml-auto max-w-md truncate text-xs font-medium text-red-600"
              title={agentLoadError}
            >
              Could not load agent: {agentLoadError}
            </span>
          )}
          {agent && !isDraftView && view === "chat" && <AgentRuntimeStrip agent={agent} />}
        </header>
        {agent && !isDraftView && (
          <div className="shrink-0 px-4 pb-1">
            <AgentWarnings agent={agent} />
          </div>
        )}
        {view === "memory" && agentId ? (
          <div className="min-h-0 flex-1">
            <AgentMemoryPanel agentId={agentId} />
          </div>
        ) : sharesWatchersWithDrawer && agent ? (
          <WatchersLiveProvider agentId={agent.id}>{agentDetail}</WatchersLiveProvider>
        ) : (
          agentDetail
        )}
      </div>
    );
  }

  return <AutonomousAgentHub onCreateAgent={() => void openDraft()} />;
}
