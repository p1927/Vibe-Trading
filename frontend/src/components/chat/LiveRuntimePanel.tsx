import {
  createContext,
  forwardRef,
  memo,
  useCallback,
  useContext,
  useImperativeHandle,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Activity, Ban, CheckCircle2, Loader2, OctagonX } from "lucide-react";
import { toast } from "sonner";
import {
  api,
  type LiveAction,
  type LiveHaltRecord,
  type LiveHalted,
  type LiveStatus,
  type TradingConnectorsResponse,
} from "@/lib/api";
import { haltScopeStillActive, isGlobalLiveHalt, useLiveStatus } from "@/hooks/useLiveStatus";
import { AgentAvatar } from "@/components/chat/AgentAvatar";
import { haltDetail, ResumeHaltButton } from "@/components/common/ResumeHaltButton";
import { RunnerStatus, type ConnectorCheckSnapshot } from "@/components/chat/RunnerStatus";

function liveActionStyle(kind: string): { icon: typeof Activity; tone: string } {
  switch (kind) {
    case "order_submit_unconfirmed":
    case "order_cancel_unconfirmed":
    case "order_rejected":
    case "breach":
      return { icon: Ban, tone: "border-amber-500/40 bg-amber-500/5 text-amber-600 dark:text-amber-400" };
    case "halt_tripped":
      return { icon: OctagonX, tone: "border-destructive/40 bg-destructive/5 text-destructive" };
    case "mandate_committed":
    case "halt_cleared":
      return { icon: CheckCircle2, tone: "border-emerald-500/40 bg-emerald-500/5 text-emerald-600 dark:text-emerald-400" };
    default:
      return { icon: Activity, tone: "border-sky-500/40 bg-sky-500/5 text-sky-600 dark:text-sky-400" };
  }
}

export const LiveActionChip = memo(function LiveActionChip({ action }: { action: LiveAction }) {
  const { t } = useTranslation();
  const { icon: Icon, tone } = liveActionStyle(action.kind);
  const label = action.kind === "order_submit_unconfirmed"
    ? t("agent.submitUnconfirmed")
    : action.kind === "order_cancel_unconfirmed"
      ? t("agent.cancelUnconfirmed")
      : action.kind.replace(/_/g, " ");
  return (
    <div className="flex gap-3">
      <AgentAvatar />
      <div className="flex-1 min-w-0">
        <div className={["inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs", tone].join(" ")}>
          <Icon className="h-3 w-3 shrink-0" />
          <span className="shrink-0 font-medium uppercase tracking-wide text-[10px]">{t("agent.runtimeBadge")}</span>
          <span className="shrink-0 font-medium">{label}</span>
          {action.intent_normalized && (
            <span className="truncate text-foreground/80">· {action.intent_normalized}</span>
          )}
          {action.outcome && (
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">· {action.outcome}</span>
          )}
          {action.remote_tool && (
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">· {action.remote_tool}</span>
          )}
          {action.error && <span className="truncate text-destructive">· {action.error}</span>}
        </div>
      </div>
    </div>
  );
});

export interface LiveRuntimePanelHandle {
  resetSession(): void;
  handleMandateCommitted(): void;
  handleHalted(halted: LiveHalted): void;
  handleResumed(): void;
  handleLiveAction(action: LiveAction): void;
}

interface RuntimeContextValue {
  liveStatus: LiveStatus | null;
  liveStatusUnavailable: boolean;
  liveStatusError: string | null;
  connectors: TradingConnectorsResponse | null;
  connectorCheck: ConnectorCheckSnapshot | null;
  /** The OAuth live runtime is in play (selected remote-MCP profile, or a broker holds a token/runner/mandate). */
  showOAuthRuntime: boolean;
  liveActive: boolean;
  /** A global kill switch is in force (from `/live/status` or a live event) regardless of the selected connector. */
  liveIsHalted: boolean;
  /** Who/why/when, from the sentinel (`/live/status`) or the `live.halted` event. */
  haltRecord: LiveHaltRecord | null;
  halting: boolean;
  resuming: boolean;
  refreshLiveStatus: () => Promise<void>;
  haltLive: () => Promise<void>;
  resumeLive: () => Promise<void>;
}

const RuntimeContext = createContext<RuntimeContextValue | null>(null);

interface Props {
  sessionId: string | null;
  hasLiveItems: boolean;
  connectors?: TradingConnectorsResponse | null;
  connectorCheck?: ConnectorCheckSnapshot | null;
  /** Refreshed on the same tick as `/live/status` (the Agent page's connector list). */
  alongside?: () => Promise<unknown>;
  children: ReactNode;
}

export const LiveRuntimePanel = memo(forwardRef<LiveRuntimePanelHandle, Props>(
  function LiveRuntimePanel({
    sessionId,
    hasLiveItems,
    connectors = null,
    connectorCheck = null,
    alongside,
    children,
  }, ref) {
    const { t } = useTranslation();
    const [hasCommittedMandate, setHasCommittedMandate] = useState(false);
    const [liveHalted, setLiveHalted] = useState<LiveHalted | null>(null);
    const [halting, setHalting] = useState(false);
    const [resuming, setResuming] = useState(false);
    const {
      liveStatus,
      unavailable: liveStatusUnavailable,
      error: liveStatusError,
      refresh: refreshLiveStatus,
    } = useLiveStatus({
      alongside,
      onSnapshot: (next) => setLiveHalted((current) => (
        current && !haltScopeStillActive(current, next) ? null : current
      )),
    });

    useImperativeHandle(ref, () => ({
      resetSession() {
        setHasCommittedMandate(false);
        setLiveHalted(null);
        void refreshLiveStatus();
      },
      handleMandateCommitted() {
        setHasCommittedMandate(true);
        void refreshLiveStatus();
      },
      handleHalted(halted: LiveHalted) {
        setLiveHalted(halted);
        void refreshLiveStatus();
      },
      handleResumed() {
        setLiveHalted(null);
        void refreshLiveStatus();
      },
      handleLiveAction(action: LiveAction) {
        if (action.kind === "mandate_committed") setHasCommittedMandate(true);
        if (action.kind === "halt_tripped") {
          setLiveHalted({ broker: action.broker, reason: action.intent_normalized });
        }
        if (action.kind === "halt_cleared") setLiveHalted(null);
        if (["mandate_committed", "halt_tripped", "halt_cleared"].includes(action.kind)) {
          void refreshLiveStatus();
        }
      },
    }), [refreshLiveStatus]);

    const haltLive = useCallback(async () => {
      if (halting) return;
      setHalting(true);
      try {
        await api.haltLive(sessionId ?? undefined);
        setLiveHalted((current) => current ?? {
          broker: null,
          by: "frontend",
          tripped_at: new Date().toISOString(),
        });
        void refreshLiveStatus();
        toast.success(t("agent.connectorHalted"));
      } catch (error) {
        toast.error(error instanceof Error ? error.message : t("agent.failedToHaltConnector"));
      } finally {
        setHalting(false);
      }
    }, [halting, sessionId, t, refreshLiveStatus]);

    const resumeLive = useCallback(async () => {
      if (resuming) return;
      setResuming(true);
      try {
        await api.resumeLive(sessionId ?? undefined, undefined, liveStatus?.halt?.tripped_at ?? undefined);
        setLiveHalted(null);
        void refreshLiveStatus();
        toast.success(t("agent.connectorResumed"));
      } catch (error) {
        toast.error(error instanceof Error ? error.message : t("agent.failedToResumeConnector"));
        void refreshLiveStatus(); // a newer trip is shown before it can be cleared
      } finally {
        setResuming(false);
      }
    }, [resuming, sessionId, t, refreshLiveStatus, liveStatus]);

    const oauthRuntimeEngaged = liveStatus != null && liveStatus.brokers.some((broker) => (
      broker.auth.oauth_token_present || broker.runner?.alive || broker.mandate != null
    ));
    const showOAuthRuntime =
      connectors?.profiles.find((profile) => profile.selected)?.transport === "remote_mcp" || oauthRuntimeEngaged;
    const liveStatusActive =
      liveStatus != null && showOAuthRuntime && (liveStatus.global_halted || oauthRuntimeEngaged);
    const liveActive =
      hasLiveItems ||
      hasCommittedMandate ||
      liveHalted != null ||
      liveStatusActive;
    const liveIsHalted =
      isGlobalLiveHalt(liveHalted) || (liveStatus?.global_halted ?? false);
    const haltRecord: LiveHaltRecord | null = !liveIsHalted
      ? null
      : (liveStatus?.global_halted ? liveStatus.halt ?? null : null) ?? (liveHalted
        ? { by: liveHalted.by ?? null, reason: liveHalted.reason ?? null, tripped_at: liveHalted.tripped_at ?? null }
        : null);

    const value = useMemo<RuntimeContextValue>(() => ({
      liveStatus,
      liveStatusUnavailable,
      liveStatusError,
      connectors,
      connectorCheck,
      showOAuthRuntime,
      liveActive,
      liveIsHalted,
      haltRecord,
      halting,
      resuming,
      refreshLiveStatus,
      haltLive,
      resumeLive,
    }), [
      connectorCheck,
      connectors,
      haltLive,
      halting,
      haltRecord,
      liveActive,
      liveIsHalted,
      showOAuthRuntime,
      liveStatus,
      liveStatusUnavailable,
      liveStatusError,
      refreshLiveStatus,
      resumeLive,
      resuming,
    ]);

    return (
      <RuntimeContext.Provider value={value}>
        {children}
      </RuntimeContext.Provider>
    );
  },
));

export function LiveRuntimeStatus() {
  const { t } = useTranslation();
  const runtime = useContext(RuntimeContext);
  if (!runtime) return null;
  if (runtime.liveStatusError && !runtime.connectors?.profiles.some((profile) => profile.selected)
    && (runtime.liveActive || runtime.liveStatus)) {
    return <div role="status" className="flex items-center gap-2 text-xs text-warning">
      {t("runtime.statusUnavailable")}
      <button type="button" className="underline" onClick={runtime.refreshLiveStatus}>{t("runtime.retry")}</button>
    </div>;
  }
  return (
    <RunnerStatus
      status={runtime.liveStatus}
      connectors={runtime.connectors}
      connectorCheck={runtime.connectorCheck}
      unavailable={runtime.liveStatusUnavailable}
      staleError={runtime.liveStatusError}
      halted={runtime.showOAuthRuntime && runtime.liveIsHalted}
      onRefresh={runtime.refreshLiveStatus}
    />
  );
}

/**
 * Halt / Resume. A halt (kill switch, risk engine, daily loss, manual) is only ever lifted by a human:
 * Resume asks for a second, explicit confirmation that shows who/why/when it was tripped. Nothing in the
 * UI clears a halt on its own (D306: this is the one path).
 */
export function LiveRuntimeControl() {
  const { t } = useTranslation();
  const runtime = useContext(RuntimeContext);
  if (!runtime) return null;
  // A failed status read with no selected connector cannot prove there is nothing to halt: keep the button.
  const unreadable = runtime.liveStatusError != null && !runtime.connectors?.profiles.some((profile) => profile.selected);
  if (!(runtime.liveIsHalted || (runtime.liveActive && (runtime.showOAuthRuntime || unreadable)))) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2">
      {runtime.liveIsHalted ? (
        <>
          <span
            role="alert"
            className="inline-flex items-center gap-1.5 rounded-lg bg-destructive/10 px-2.5 py-1 text-xs font-medium text-destructive"
          >
            <OctagonX className="h-3 w-3" />
            {t("agent.connectorHalted")}
          </span>
          <span className="text-[11px] text-muted-foreground" data-testid="halt-detail">
            {haltDetail(runtime.haltRecord, t as never)}
          </span>
          <ResumeHaltButton resuming={runtime.resuming} onConfirm={() => runtime.resumeLive()} />
        </>
      ) : (
        <button
          type="button"
          onClick={runtime.haltLive}
          disabled={runtime.halting}
          className="inline-flex items-center gap-1.5 rounded-lg border border-destructive/40 bg-destructive/5 px-2.5 py-1 text-xs font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-40"
          title={t("agent.haltConnectorTitle")}
        >
          {runtime.halting
            ? <Loader2 className="h-3 w-3 animate-spin" />
            : <OctagonX className="h-3 w-3" />}
          {t("agent.haltConnector")}
        </button>
      )}
    </div>
  );
}
