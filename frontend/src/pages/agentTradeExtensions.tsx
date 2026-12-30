/**
 * Fork sidecar for the Agent page: autonomous-agent proposals, trade-plan widgets,
 * audit chips, the research/provenance side panel and trading-connector status.
 * `Agent.tsx` stays close to upstream and only calls `useAgentTradeExtensions`.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Activity } from "lucide-react";
import { toast } from "sonner";
import {
  errorText,
  api,
  type AgentAudit,
  type AgentDebateArtifact,
  type AutonomousAgentInstance,
  type AutonomousAgentProposal,
  type HubPlanArtifact,
  type ProvenanceSource,
  type TradePlanWidget,
  type TradingConnectorsResponse,
} from "@/lib/api";
import { useProvenanceStore } from "@/stores/provenance";
import {
  formatTradeWidgetContextBlock,
} from "@/lib/tradeWidgetContext";
import { AgentAvatar } from "@/components/chat/AgentAvatar";
import { TradePlanWidgetCard } from "@/components/chat/TradePlanWidgetCard";
import { AutonomousAgentProposalCard } from "@/components/autonomous/AutonomousAgentProposalCard";
import { OrchestratorWelcome } from "@/components/autonomous/OrchestratorWelcome";
import { AutonomousSessionEmptyState } from "@/components/autonomous/AutonomousSessionEmptyState";
import { ContextDrawer } from "@/components/research/ContextDrawer";
import type { ConnectorCheckSnapshot } from "@/components/chat/RunnerStatus";

export interface AgentProps {
  embedded?: boolean;
  backToAutonomous?: () => void;
  onAutonomousAgentCommitted?: (agentId: string, sessionId: string) => void;
  autonomousAgent?: AutonomousAgentInstance | null;
  autonomousAgentId?: string | null;
  autonomousAgentLoadState?: "idle" | "loading" | "ready" | "error";
  onAutonomousAgentRefresh?: () => void;
  newsScenarioMode?: boolean;
  onNewsScenarioWidget?: (widget: TradePlanWidget) => void;
  boundPipelineAsOf?: string;
  pipelineStale?: boolean;
}

export type TradeItem =
  | { kind: "agent_audit"; timestamp: number; audit: AgentAudit }
  | { kind: "trade_plan_widget"; timestamp: number; widget: TradePlanWidget }
  | { kind: "autonomous_proposal"; timestamp: number; proposal: AutonomousAgentProposal };

const WIDGET_CONTEXT_PATTERN = /^\[trade_widget_context\][\s\S]*?\[\/trade_widget_context\][^\n]*\n(?:The user adjusted[^\n]*\n)?\n?/;

/** Prepend the user's plan-leg adjustments to the message sent to the agent. */
export function withTradeWidgetContext(prompt: string): string {
  const block = formatTradeWidgetContextBlock();
  return block ? `${block}\n\n${prompt}` : prompt;
}

/** Hide the context block again when the recorded message is shown. */
export function stripTradeWidgetContext(content: string): string {
  if (!content.startsWith("[trade_widget_context]")) return content;
  const rest = content.replace(WIDGET_CONTEXT_PATTERN, "").trimStart();
  return `${rest}\n\n_(includes your trade plan leg adjustments)_`;
}

function proposalSessionId(proposal: AutonomousAgentProposal, fallback: string): string {
  return proposal.orchestrator_session_id || proposal.session_id || fallback;
}

function isLiveProposal(proposal: AutonomousAgentProposal | null | undefined): proposal is AutonomousAgentProposal {
  return Boolean(proposal?.proposal_id) && ["ready", "incomplete"].includes(proposal?.status ?? "");
}

export function upsertAutonomousProposalItems(
  items: TradeItem[],
  proposal: AutonomousAgentProposal,
  sessionId: string,
): TradeItem[] {
  if (!isLiveProposal(proposal)) return items;
  const orchSid = proposalSessionId(proposal, sessionId);
  const marked = items.map((item): TradeItem => (
    item.kind === "autonomous_proposal" &&
    proposalSessionId(item.proposal, sessionId) === orchSid &&
    item.proposal.proposal_id !== proposal.proposal_id &&
    !item.proposal.committed_agent_id
      ? { ...item, proposal: { ...item.proposal, superseded: true } }
      : item
  ));
  const index = marked.findIndex(
    (item) => item.kind === "autonomous_proposal" && item.proposal.proposal_id === proposal.proposal_id,
  );
  if (index < 0) return [...marked, { kind: "autonomous_proposal", timestamp: Date.now(), proposal }];
  const next = [...marked];
  const existing = next[index];
  if (existing.kind === "autonomous_proposal") {
    next[index] = { ...existing, proposal: { ...proposal, superseded: proposal.superseded ?? false } };
  }
  return next;
}

function isObserveAgent(agent: AutonomousAgentInstance | null | undefined): boolean {
  return (agent?.mandate_config as { agent_mode?: string } | undefined)?.agent_mode === "observe";
}

function widgetApprovalState(
  widget: TradePlanWidget,
  agent: AutonomousAgentInstance | null | undefined,
): "pending" | "approved" | "informational" | "watcher" | "superseded" {
  if (!agent || isObserveAgent(agent)) return "informational";
  if (widget.meta?.revision_source === "watcher" || agent.plan_revision_source === "watcher") {
    return "watcher";
  }
  const awaiting =
    agent.bootstrap_status === "awaiting_plan_approval" || Boolean(agent.plan_approval_required);
  if (awaiting && agent.active_trade_plan_widget_id && widget.widget_id === agent.active_trade_plan_widget_id) {
    return "pending";
  }
  if (agent.approved_trade_plan_widget_id && widget.widget_id === agent.approved_trade_plan_widget_id) {
    return "approved";
  }
  if (!awaiting) return "informational";
  // Another widget is the one awaiting approval: the server refuses to approve this one.
  return agent.active_trade_plan_widget_id ? "superseded" : "pending";
}

function AgentAuditChip({ audit }: { audit: AgentAudit }) {
  const kind = audit.kind?.replace(/_/g, " ") || "audit";
  return (
    <div className="flex gap-3">
      <AgentAvatar />
      <div className="flex-1 min-w-0">
        <div className="inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-lg border border-violet-500/40 bg-violet-500/5 px-2.5 py-1 text-xs text-violet-700 dark:text-violet-300">
          <Activity className="h-3 w-3 shrink-0" />
          <span className="shrink-0 font-medium uppercase tracking-wide text-[10px]">Agent</span>
          <span className="shrink-0 font-medium">{kind}</span>
          {audit.outcome && (
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">· {audit.outcome}</span>
          )}
        </div>
      </div>
    </div>
  );
}

interface Options {
  props: AgentProps;
  sessionId: string | null;
  urlSessionId: string | null;
  urlAgentId: string | null;
  scrollToBottom: () => void;
}

export function useAgentTradeExtensions({ props, sessionId, urlSessionId, urlAgentId, scrollToBottom }: Options) {
  const {
    embedded,
    autonomousAgent,
    autonomousAgentId,
    autonomousAgentLoadState = "idle",
    newsScenarioMode = false,
    pipelineStale = false,
  } = props;

  const [items, setItems] = useState<TradeItem[]>([]);
  const [committedAutonomous, setCommittedAutonomous] = useState<Record<string, { agent_id?: string; name?: string }>>({});
  const [missingProposal, setMissingProposal] = useState(false);
  const [connectors, setConnectors] = useState<TradingConnectorsResponse | null>(null);
  const [connectorCheck, setConnectorCheck] = useState<ConnectorCheckSnapshot | null>(null);

  /* Trade-stack research side panel (hub plan + TradingAgents debate) */
  const [researchTicker, setResearchTicker] = useState<string | null>(null);
  const [researchAssetType, setResearchAssetType] = useState("options");
  const [planArtifact, setPlanArtifact] = useState<HubPlanArtifact | null>(null);
  const [debateArtifact, setDebateArtifact] = useState<AgentDebateArtifact | null>(null);
  const [debateRunning, setDebateRunning] = useState(false);
  const [debateError, setDebateError] = useState<string | null>(null);

  const isDraftCreateView = urlAgentId === "orchestrator" || autonomousAgent?.status === "draft";
  const isEmbeddedAutonomousView = Boolean(
    embedded && urlAgentId && urlAgentId !== "orchestrator" && autonomousAgent?.status !== "draft",
  );

  // SSE handlers outlive renders: they read the newest values through this ref.
  const latest = useRef({ props, urlAgentId, isDraftCreateView });
  latest.current = { props, urlAgentId, isDraftCreateView };
  const currentSessionRef = useRef<string | null>(null);
  currentSessionRef.current = urlSessionId || sessionId;

  const reset = useCallback(() => {
    setItems([]);
    setMissingProposal(false);
    useProvenanceStore.getState().reset();
  }, []);

  const hydrateProposal = useCallback(async (
    sid: string,
    opts: { retryMs?: number; markMissingIfAbsent?: boolean } = {},
  ): Promise<void> => {
    const apply = (proposal: AutonomousAgentProposal | null | undefined): boolean => {
      if (!isLiveProposal(proposal) || currentSessionRef.current !== sid) return false;
      setMissingProposal(false);
      setItems((current) => upsertAutonomousProposalItems(current, proposal, sid));
      scrollToBottom();
      return true;
    };
    try {
      if (apply((await api.getLatestAutonomousProposal(sid)).proposal)) return;
      if (opts.retryMs) {
        await new Promise((resolve) => setTimeout(resolve, opts.retryMs));
        if (apply((await api.getLatestAutonomousProposal(sid)).proposal)) return;
      }
    } catch {
      /* persisted proposal hydrate is best-effort */
    }
    if (opts.markMissingIfAbsent && currentSessionRef.current === sid) {
      setItems((current) => {
        setMissingProposal(!current.some((item) => (
          item.kind === "autonomous_proposal" &&
          !item.proposal.committed_agent_id &&
          !item.proposal.superseded
        )));
        return current;
      });
    }
  }, [scrollToBottom]);

  const shouldHydrate = Boolean(
    embedded && urlAgentId && (
      urlAgentId === "orchestrator" ||
      autonomousAgent?.status === "draft" ||
      // Draft record still loading after refresh — URL session id matches the persisted proposal.
      autonomousAgentLoadState === "loading"
    ),
  );
  useEffect(() => {
    const sid = urlSessionId || sessionId;
    if (shouldHydrate && sid) void hydrateProposal(sid);
  }, [shouldHydrate, sessionId, urlSessionId, hydrateProposal]);

  // A plan waiting for approval is shown even when its widget event was missed.
  useEffect(() => {
    if (!isEmbeddedAutonomousView || !autonomousAgent || isObserveAgent(autonomousAgent)) return;
    const widgetId = autonomousAgent.active_trade_plan_widget_id;
    const awaiting =
      autonomousAgent.bootstrap_status === "awaiting_plan_approval" ||
      Boolean(autonomousAgent.plan_approval_required);
    if (!widgetId || !awaiting) return;
    let cancelled = false;
    void api
      .getTradeWidget(widgetId)
      .then((widget) => {
        if (cancelled || !widget?.widget_id) return;
        setItems((current) => (
          current.some((item) => item.kind === "trade_plan_widget" && item.widget.widget_id === widget.widget_id)
            ? current
            : [
                ...current.filter((item) => !(item.kind === "trade_plan_widget" && item.widget.underlying === widget.underlying)),
                { kind: "trade_plan_widget", timestamp: Date.now(), widget: { ...widget, meta: { ...widget.meta, superseded: false } } },
              ]
        ));
      })
      .catch(() => null);
    return () => {
      cancelled = true;
    };
  }, [
    isEmbeddedAutonomousView,
    autonomousAgent?.active_trade_plan_widget_id,
    autonomousAgent?.bootstrap_status,
    autonomousAgent?.plan_approval_required,
    sessionId,
  ]);

  // Stop showing orchestrator proposal cards after promotion to an active agent.
  useEffect(() => {
    if (!urlAgentId || urlAgentId === "orchestrator") return;
    if (autonomousAgent?.status === "draft" || autonomousAgentLoadState === "loading") return;
    setItems((current) => current.filter((item) => (
      item.kind !== "autonomous_proposal" || committedAutonomous[item.proposal.proposal_id] != null
    )));
  }, [urlAgentId, autonomousAgent?.status, autonomousAgentLoadState, committedAutonomous]);

  const handleDebateUpdate = useCallback(
    (debate: AgentDebateArtifact | null, running: boolean, error?: string | null) => {
      setDebateArtifact(debate);
      setDebateRunning(running);
      setDebateError(error ?? null);
    },
    [],
  );

  useEffect(() => {
    if (!debateRunning || !researchTicker) return;
    let cancelled = false; // a response for the previous ticker must not overwrite the current one
    let failures = 0;
    const poll = async () => {
      try {
        const res = await api.getAgentDebate(researchTicker);
        if (cancelled) return;
        failures = 0;
        if (res.debate) {
          setDebateArtifact(res.debate);
          setDebateRunning(false);
          setDebateError(null);
        } else if (!res.running && res.status !== "running") {
          setDebateRunning(Boolean(res.running));
        }
      } catch (error) {
        if (cancelled) return;
        // Transient errors are retried, but not forever and not silently.
        failures += 1;
        if (failures >= 5) {
          setDebateRunning(false);
          setDebateError(`Debate status unavailable: ${error instanceof Error ? error.message : "request failed"}`);
        }
      }
    };
    const id = window.setInterval(poll, 8000);
    void poll();
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [debateRunning, researchTicker]);

  const refreshConnectors = useCallback(async () => {
    try {
      const payload = await api.getTradingConnectors();
      setConnectors(payload);
      const selected = payload.profiles.find((profile) => profile.selected);
      if (!selected) {
        setConnectorCheck(null);
        return payload;
      }
      const check = await api.checkTradingConnector(selected.id);
      const text = (value: unknown) => (typeof value === "string" ? value : undefined);
      setConnectorCheck({
        status: check.status,
        error: text(check.error),
        broker: text(check.broker),
        broker_display: text(check.broker_display),
        analyze_mode: typeof check.analyze_mode === "boolean" ? check.analyze_mode : undefined,
        host: text(check.host),
        switch_url: text(check.switch_url),
        warning: text(check.warning),
        token_sync_warning: text(check.token_sync_warning),
      });
      return payload;
    } catch (error) {
      console.warn("Failed to load trading connectors", error);
      // The last good check is not current: drop its "ready" rather than keep it green.
      setConnectorCheck((last) => last && { status: "unknown", error: errorText(error, "request failed") });
      return null;
    }
  }, []);

  /** Handlers for the fork's session events, merged into the page's SSE map. */
  const sseHandlers = useCallback((
    sid: string,
    { touch, refreshSession }: { touch: () => void; refreshSession: (sid: string) => Promise<void> },
  ) => {
    const refreshAgents = () => {
      touch();
      window.dispatchEvent(new Event("autonomous-agents-refresh"));
    };
    return {
      "autonomous_agent.proposal": (d: Record<string, unknown>) => {
        touch();
        const proposal = d as unknown as AutonomousAgentProposal;
        if (!isLiveProposal(proposal)) return;
        setMissingProposal(false);
        setItems((current) => upsertAutonomousProposalItems(current, proposal, sid));
        scrollToBottom();
      },

      "autonomous_agent.committed": (d: Record<string, unknown>) => {
        touch();
        const payload = d as { agent_id?: string; vibe_session_id?: string };
        if (!payload.agent_id || !payload.vibe_session_id) return;
        window.dispatchEvent(new Event("autonomous-agents-refresh"));
        void refreshSession(sid);
        latest.current.props.onAutonomousAgentCommitted?.(payload.agent_id, payload.vibe_session_id);
      },

      "autonomous_agent.intent_updated": (d: Record<string, unknown>) => {
        touch();
        const summary = String((d as { summary?: string }).summary || "").replace(/\*\*/g, "");
        if (summary) toast.message(summary);
      },

      "session.promoted": (d: Record<string, unknown>) => {
        touch();
        const payload = d as { agent_id?: string; session_id?: string };
        if (!payload.agent_id || !payload.session_id) return;
        void refreshSession(sid);
        latest.current.props.onAutonomousAgentCommitted?.(payload.agent_id, payload.session_id);
      },

      "autonomous_agent.plan_ready": refreshAgents,
      "autonomous_agent.plan_approved": refreshAgents,

      "trade_plan.widget": (d: Record<string, unknown>) => {
        touch();
        const widget = d as unknown as TradePlanWidget;
        if (!widget.widget_id || widget.type !== "trade_plan.widget") return;
        const { props: now, urlAgentId: agentId } = latest.current;
        if (widget.widget_kind === "news_event_scenario") now.onNewsScenarioWidget?.(widget);
        setResearchTicker(widget.underlying);
        setResearchAssetType(
          widget.asset_type === "stock" ? "stock" : widget.asset_type === "index" ? "index" : "options",
        );
        const autonomousSession = Boolean(now.embedded && agentId && agentId !== "orchestrator");
        setItems((current) => {
          if (current.some((item) => item.kind === "trade_plan_widget" && item.widget.widget_id === widget.widget_id)) {
            return current;
          }
          if (!autonomousSession) {
            return [...current, { kind: "trade_plan_widget", timestamp: Date.now(), widget }];
          }
          // An agent session shows only the newest plan per underlying.
          return [
            ...current.filter((item) => !(item.kind === "trade_plan_widget" && item.widget.underlying === widget.underlying)),
            {
              kind: "trade_plan_widget",
              timestamp: Date.now(),
              widget: {
                ...widget,
                meta: {
                  ...widget.meta,
                  superseded: false,
                  revision_source: widget.meta?.revision_source ||
                    (now.autonomousAgent?.plan_revision_source === "watcher" ? "watcher" : undefined),
                },
              },
            },
          ];
        });
        scrollToBottom();
      },

      "plan.stale": (d: Record<string, unknown>) => {
        touch();
        const ticker = String(d.ticker || "");
        const status = String(d.status || "stale");
        const reasons = Array.isArray(d.reasons) ? (d.reasons as string[]) : [];
        if (ticker) setResearchTicker(ticker);
        toast.warning(`Plan for ${ticker} may be outdated (${status}: ${reasons.join(", ") || "market moved"})`);
        setPlanArtifact((prev) => {
          if (!prev || (prev.ticker || prev.underlying || "").toUpperCase() !== ticker.toUpperCase()) return prev;
          return { ...prev, staleness: { status, reasons, suggested_action: String(d.suggested_action || "refresh") } };
        });
      },

      "research.artifact": (d: Record<string, unknown>) => {
        touch();
        const ticker = String(d.ticker || "");
        const artifact = d.artifact as HubPlanArtifact | undefined;
        if (ticker) setResearchTicker(ticker);
        if (d.asset_type) setResearchAssetType(String(d.asset_type));
        if (artifact) setPlanArtifact(artifact);
      },

      "research.debate": (d: Record<string, unknown>) => {
        touch();
        const ticker = String(d.ticker || "");
        if (ticker) setResearchTicker(ticker);
        const status = String(d.status || "");
        if (status === "started" || status === "running") {
          setDebateRunning(true);
          setDebateError(null);
        } else if (status === "error") {
          setDebateRunning(false);
          setDebateError(String(d.message || "Agent debate failed"));
        } else if (status === "ready" && d.debate) {
          setDebateRunning(false);
          setDebateError(null);
          setDebateArtifact(d.debate as AgentDebateArtifact);
        }
      },

      "provenance.source": (d: Record<string, unknown>) => {
        touch();
        const source = d.source as ProvenanceSource | undefined;
        if (!source?.ref_id) return;
        const store = useProvenanceStore.getState();
        const wasEmpty = store.sources.length === 0;
        store.upsertSource(source);
        if (wasEmpty) {
          store.setDrawerOpen(true);
          store.setActiveSection("sources");
        }
      },

      "agent.action": (d: Record<string, unknown>) => {
        touch();
        const audit = d as unknown as AgentAudit;
        if (!audit.kind) return;
        setItems((current) => [...current, { kind: "agent_audit", timestamp: Date.now(), audit }]);
        scrollToBottom();
      },
    };
  }, [scrollToBottom]);

  /** A finished turn in the create view must have produced a proposal card. */
  const onTurnCompleted = useCallback((sid: string) => {
    if (latest.current.isDraftCreateView) {
      void hydrateProposal(sid, { retryMs: 2000, markMissingIfAbsent: true });
    }
  }, [hydrateProposal]);

  const itemKey = (item: TradeItem): string => (
    item.kind === "autonomous_proposal"
      ? `ap_${item.proposal.proposal_id}`
      : item.kind === "trade_plan_widget"
        ? `tw_${item.widget.widget_id}`
        : `aa_${item.audit.audit_id || item.timestamp}`
  );

  const renderItem = (item: TradeItem, onAdjust: (prompt: string) => void): ReactNode => {
    if (item.kind === "agent_audit") return <AgentAuditChip audit={item.audit} />;
    if (item.kind === "trade_plan_widget") {
      return (
        <TradePlanWidgetCard
          widget={item.widget}
          autonomousMode={isEmbeddedAutonomousView}
          approvalState={widgetApprovalState(item.widget, autonomousAgent)}
          agentId={autonomousAgentId ?? urlAgentId ?? undefined}
          onPlanApprovalChange={props.onAutonomousAgentRefresh}
        />
      );
    }
    const { proposal } = item;
    return (
      <AutonomousAgentProposalCard
        proposal={proposal}
        committed={committedAutonomous[proposal.proposal_id] ?? null}
        onAdjust={onAdjust}
        onDismiss={() => setItems((current) => current.filter(
          (other) => !(other.kind === "autonomous_proposal" && other.proposal.proposal_id === proposal.proposal_id),
        ))}
        onCommitted={(agentId, committedSessionId) => {
          setCommittedAutonomous((prev) => ({ ...prev, [proposal.proposal_id]: { agent_id: agentId, name: proposal.name } }));
          props.onAutonomousAgentCommitted?.(agentId, committedSessionId);
        }}
      />
    );
  };

  /** Autonomous views replace the generic welcome screen. */
  const emptyState = (onExample: (prompt: string) => void): ReactNode => (
    isDraftCreateView ? (
      <OrchestratorWelcome onExample={onExample} />
    ) : (
      <AutonomousSessionEmptyState
        agent={autonomousAgent}
        agentId={autonomousAgentId ?? urlAgentId}
        loadState={autonomousAgentLoadState}
      />
    )
  );

  const missingProposalNotice = (ask: (prompt: string) => void): ReactNode => (
    isDraftCreateView && missingProposal ? (
      <div className="rounded-xl border border-warning/40 bg-warning/5 px-4 py-3 text-xs">
        <p className="font-medium">No proposal card yet</p>
        <p className="mt-1 text-muted-foreground">
          The orchestrator must call <span className="font-mono">propose_autonomous_agent</span> to create the
          confirmation card. Prose alone does not render a card.
        </p>
        <button
          type="button"
          onClick={() => {
            setMissingProposal(false);
            ask("Please call propose_autonomous_agent with the settings we discussed.");
          }}
          className="mt-2 rounded-lg border border-warning/30 px-2.5 py-1 text-[11px] font-medium hover:bg-warning/10"
        >
          Ask to create the card
        </button>
      </div>
    ) : null
  );

  const drawer = (
    <ContextDrawer
      sessionId={sessionId}
      agentId={isEmbeddedAutonomousView ? (autonomousAgentId ?? urlAgentId ?? undefined) : undefined}
      ticker={newsScenarioMode ? null : researchTicker}
      assetType={researchAssetType}
      planArtifact={newsScenarioMode ? null : planArtifact}
      debateArtifact={newsScenarioMode ? null : debateArtifact}
      debateRunning={newsScenarioMode ? false : debateRunning}
      debateError={newsScenarioMode ? null : debateError}
      onDebateUpdate={handleDebateUpdate}
    />
  );

  return {
    items,
    reset,
    sseHandlers,
    onTurnCompleted,
    itemKey,
    renderItem,
    emptyState,
    missingProposalNotice,
    drawer,
    autonomousView: isDraftCreateView || isEmbeddedAutonomousView,
    connectors,
    connectorCheck,
    refreshConnectors,
    blockedReason: !newsScenarioMode
      ? null
      : pipelineStale
        ? "Restart the advisor session to use the refreshed Analysis snapshot."
        : !urlSessionId
          ? "No advisor session yet. A message sent now would go to an ordinary chat."
          : null,
  };
}
