import { formatUsd } from "@/lib/formatters";
import i18n from '@/i18n';
import { RunnerBudgetControls } from "./RunnerBudgetControls";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  Power,
  PlugZap,
  ShieldCheck,
  Clock,
  Loader2,
  ChevronDown,
  CircleDot,
  CircleSlash,
  OctagonX,
  CheckCircle2,
} from "lucide-react";
import { toast } from "sonner";
import { formatIst } from "@/lib/istTime";
import { useConfirm } from "@/components/common/useConfirm";
import {
  api,
  type LiveStatus,
  type LiveBrokerStatus,
  type LiveBrokerAuthStatus,
  type LiveMandateLimits,
  type LiveAuthorizeResponse,
  type TradingConnectorsResponse,
  type TradingConnectorProfile,
} from "@/lib/api";

export interface ConnectorCheckSnapshot {
  status: string;
  error?: string;
  broker?: string;
  broker_display?: string;
  analyze_mode?: boolean;
  host?: string;
  switch_url?: string;
  warning?: string;
  token_sync_warning?: string;
}

interface Props {
  /** Shared `GET /live/status` snapshot (OAuth live runners). */
  status: LiveStatus | null;
  /** Selected trading connector profiles (`GET /trading/connectors`). */
  connectors?: TradingConnectorsResponse | null;
  /** Latest health check for the selected profile. */
  connectorCheck?: ConnectorCheckSnapshot | null;
  /** True when the live status endpoint is not wired on this backend (404/501) — hide OAuth section only. */
  unavailable?: boolean;
  /** Set when the last `/live/status` poll failed (not 404/501): `status` is then the last good snapshot, not current. */
  staleError?: string | null;
  /** When true, OAuth live runners reflect the global kill switch. */
  halted?: boolean;
  /** Forces the parent to re-poll immediately (e.g. after a runner start/stop). */
  onRefresh: () => void;
}

function formatRelative(value: string | number | null | undefined): string {
  if (value == null || value === "") return i18n.t("runnerStatus.never");
  const then = typeof value === "number"
    ? (value < 1_000_000_000_000 ? value * 1000 : value)
    : new Date(value).getTime();
  if (!Number.isFinite(then)) return i18n.t("runnerStatus.unknown");
  const deltaSec = Math.round((Date.now() - then) / 1000);
  if (deltaSec < 0) return i18n.t("runnerStatus.justNow");
  if (deltaSec < 60) return i18n.t("runnerStatus.secondsAgo", { n: deltaSec });
  if (deltaSec < 3600) return i18n.t("runnerStatus.minutesAgo", { n: Math.floor(deltaSec / 60) });
  if (deltaSec < 86_400) return i18n.t("runnerStatus.hoursAgo", { n: Math.floor(deltaSec / 3600) });
  return i18n.t("runnerStatus.daysAgo", { n: Math.floor(deltaSec / 86_400) });
}

function formatCountdown(iso: string | undefined): { label: string; expired: boolean; soon: boolean } {
  if (!iso) return { label: "—", expired: false, soon: false };
  const target = new Date(iso).getTime();
  if (!Number.isFinite(target)) return { label: i18n.t("runnerStatus.unknown"), expired: false, soon: false };
  const deltaSec = Math.round((target - Date.now()) / 1000);
  if (deltaSec <= 0) return { label: i18n.t("runnerStatus.expired"), expired: true, soon: false };
  const days = Math.floor(deltaSec / 86_400);
  const hours = Math.floor((deltaSec % 86_400) / 3600);
  const minutes = Math.floor((deltaSec % 3600) / 60);
  const soon = deltaSec < 86_400;
  if (days > 0) return { label: `${days}d ${hours}h`, expired: false, soon };
  if (hours > 0) return { label: `${hours}h ${minutes}m`, expired: false, soon };
  return { label: `${minutes}m`, expired: false, soon };
}

function summarizeLimits(limits: LiveMandateLimits | undefined): string {
  if (!limits) return "";
  const parts: string[] = [];
  if (limits.max_order_notional_usd != null) parts.push(`≤${formatUsd(limits.max_order_notional_usd)}/order`);
  if (limits.max_trades_per_day != null) parts.push(`${limits.max_trades_per_day}/day`);
  if (limits.max_leverage != null) parts.push(limits.max_leverage <= 1 ? "no leverage" : `${limits.max_leverage}×`);
  return parts.join(" · ");
}

function fallbackAuthorizeInstruction(): string {
  return i18n.t("runnerStatus.fallbackInstruction");
}

function connectorDisplayName(
  profile: TradingConnectorProfile,
  check?: ConnectorCheckSnapshot | null,
): string {
  if (profile.connector === "openalgo") {
    if (check?.broker_display) return `OpenAlgo · ${check.broker_display}`;
    return "OpenAlgo";
  }
  return profile.connector;
}

function connectorSummaryName(
  profile: TradingConnectorProfile,
  check?: ConnectorCheckSnapshot | null,
): string {
  return connectorDisplayName(profile, check);
}

function SdkProfileRow({
  profile,
  check,
}: {
  profile: TradingConnectorProfile;
  check: ConnectorCheckSnapshot | null | undefined;
}) {
  const ready = check?.status === "ok";
  const envLabel = profile.environment === "paper"
    ? i18n.t("runnerStatus.paperMode")
    : i18n.t("runnerStatus.liveMode");

  return (
    <div className="grid gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs font-semibold text-foreground">{connectorDisplayName(profile, check)}</span>
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
          {profile.selected ? i18n.t("runnerStatus.selectedProfile") : profile.id}
        </span>
        <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
          {envLabel}
        </span>
        {ready ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 className="h-2.5 w-2.5" />
            {i18n.t("runnerStatus.sdkReady")}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
            <CircleSlash className="h-2.5 w-2.5" />
            {i18n.t("runnerStatus.sdkNotReady")}
          </span>
        )}
      </div>
      <p className="font-mono text-[10px] text-muted-foreground">{profile.id}</p>
      {profile.connector === "openalgo" ? (
        <div className="grid gap-1 text-[10px] text-muted-foreground">
          {check?.host ? (
            <p>
              {i18n.t("runnerStatus.openalgoHost")}: <span className="font-mono text-foreground">{check.host}</span>
            </p>
          ) : null}
          {check?.analyze_mode != null ? (
            <p>
              {i18n.t("runnerStatus.openalgoAnalyzeMode")}:{" "}
              <span className="text-foreground">
                {check.analyze_mode ? i18n.t("runnerStatus.openalgoAnalyzeOn") : i18n.t("runnerStatus.openalgoAnalyzeOff")}
              </span>
            </p>
          ) : null}
          {!check?.broker_display ? (
            <p>{i18n.t("runnerStatus.openalgoConfigureBroker")}</p>
          ) : null}
        </div>
      ) : null}
      {profile.notes ? <p className="text-[10px] leading-relaxed text-muted-foreground">{profile.notes}</p> : null}
      {check?.warning || check?.token_sync_warning ? (
        <p className="text-[10px] text-amber-700 dark:text-amber-300">
          {check.warning || check.token_sync_warning}
        </p>
      ) : null}
      {check?.error ? (
        <p className="text-[10px] text-amber-700 dark:text-amber-300">{check.error}</p>
      ) : null}
    </div>
  );
}

function isSdkBroker(auth: LiveBrokerAuthStatus): boolean {
  return auth.transport === "broker_sdk";
}

function isOAuthLiveBroker(auth: LiveBrokerAuthStatus): boolean {
  return auth.is_live_broker === true && !isSdkBroker(auth);
}

function isSdkConnectionReady(auth: LiveBrokerAuthStatus): boolean {
  return auth.connection_state === "connected" || auth.connection_state === "ready";
}

function isConnectorOperational(auth: LiveBrokerAuthStatus): boolean {
  if (auth.oauth_token_present) return true;
  if (isSdkBroker(auth)) return isSdkConnectionReady(auth);
  return false;
}

function sdkDiagnosticMessage(auth: LiveBrokerAuthStatus): string {
  switch (auth.error_code) {
    case "credentials_missing":
    case "credentials_partial":
      return i18n.t("runnerStatus.sdkCredentialsRequired");
    case "credentials_conflict":
      return i18n.t("runtime.diagnosticCredentialsConflict");
    case "sdk_missing":
      return i18n.t("runtime.diagnosticSdkMissing");
    case "authentication_failed":
      return i18n.t("runtime.diagnosticAuthenticationFailed");
    case "network_unreachable":
      return i18n.t("runtime.diagnosticNetworkUnreachable");
    default:
      return auth.error?.trim() || i18n.t("runnerStatus.sdkConnectionError");
  }
}

function BrokerRow({
  broker,
  halted,
  onRefresh,
}: {
  broker: LiveBrokerStatus;
  halted: boolean;
  onRefresh: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [authorizeHint, setAuthorizeHint] = useState<LiveAuthorizeResponse | null>(null);
  const [authorizeFailed, setAuthorizeFailed] = useState(false);
  const auth = broker.auth;
  const brokerKey = auth.broker;
  const oauthAuthorized = auth.oauth_token_present;
  const sdkReady = isSdkBroker(auth) && isSdkConnectionReady(auth);
  // "ready" means credentials are there and nothing has been checked: it is not a connection.
  const sdkConnected = isSdkBroker(auth) && auth.connection_state === "connected";
  const operational = isConnectorOperational(auth);
  const showOAuthOnRamp = isOAuthLiveBroker(auth) && !oauthAuthorized;
  const runnerAlive = broker.runner?.alive ?? false;
  const mandate = broker.mandate ?? null;
  const countdown = formatCountdown(mandate?.expires_at);
  const authorizeInstruction = authorizeHint?.instruction
    ?? (authorizeFailed ? fallbackAuthorizeInstruction() : i18n.t("runnerStatus.loadingInstructions"));
  const authorizeNote = i18n.t("runnerStatus.authorizeNote");

  useEffect(() => {
    let cancelled = false;
    setAuthorizeHint(null);
    setAuthorizeFailed(false);
    if (!showOAuthOnRamp || !brokerKey) return () => { cancelled = true; };

    api.authorizeLive(brokerKey)
      .then((response) => {
        if (!cancelled) setAuthorizeHint(response);
      })
      .catch(() => {
        if (!cancelled) setAuthorizeFailed(true);
      });

    return () => { cancelled = true; };
  }, [brokerKey, showOAuthOnRamp]);

  const [confirm, confirmDialog] = useConfirm();
  const togglingRef = useRef(false);

  const toggleRunner = useCallback(async () => {
    // A ref, not `busy`: two clicks in one tick both see busy === false. Stopping only reduces risk; starting
    // lets the runner act under the mandate, so it asks first.
    if (togglingRef.current) return;
    togglingRef.current = true;
    setBusy(true);
    try {
      if (!runnerAlive) {
        const ok = await confirm({
          title: i18n.t("runnerStatus.startRunnerTitle"),
          description: summarizeLimits(mandate?.limits) || undefined,
          confirmLabel: i18n.t("runnerStatus.startRunner"),
          blockWhenServerLost: true,
          cancelLabel: i18n.t("mandate.cancel"),
          tone: "destructive",
        });
        if (!ok) return;
      }
      if (runnerAlive) {
        const res = await api.stopLiveRunner(brokerKey);
        // `stopped: false` stopped nothing: a heartbeat can still show a runner this API does not hold.
        if (res.stopped === false) {
          toast.warning(i18n.t("runnerStatus.nothingStopped", { broker: brokerKey, defaultValue: "Nothing was stopped: this API holds no runner for {{broker}}. If it still shows Running, use Halt." }), { duration: Infinity, closeButton: true });
        } else {
          toast.success(i18n.t("runnerStatus.runnerStoppedFor", { broker: brokerKey }));
        }
      } else {
        const res = await api.startLiveRunner(brokerKey);
        if (res.already_running) toast.info(i18n.t("runnerStatus.alreadyRunning", { broker: brokerKey, defaultValue: "The runner for {{broker}} was already running." }));
        else toast.success(i18n.t("runnerStatus.runnerStartedFor", { broker: brokerKey }));
      }
      onRefresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : i18n.t("runnerStatus.runnerControlFailed"));
      onRefresh(); // the runner may have started or stopped anyway
    } finally {
      togglingRef.current = false;
      setBusy(false);
    }
  }, [brokerKey, confirm, mandate?.limits, runnerAlive, onRefresh]);

  return (
    <div className="grid gap-2 rounded-lg border bg-muted/20 p-2.5">
      {confirmDialog}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-xs font-semibold capitalize text-foreground">{brokerKey}</span>
          {oauthAuthorized ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
              <ShieldCheck className="h-2.5 w-2.5" />
              {i18n.t("runnerStatus.authorized")}
            </span>
          ) : sdkConnected ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
              <CircleDot className="h-2.5 w-2.5" />
              {i18n.t("runnerStatus.sdkConnected")}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              <CircleSlash className="h-2.5 w-2.5" />
              {i18n.t(sdkReady ? "runtime.readyToVerify" : "runnerStatus.notConnected")}
            </span>
          )}
        </div>
      </div>

      {/* OAuth on-ramp for mandate live brokers only — SDK key brokers use file/env credentials. */}
      {showOAuthOnRamp ? (
        <div className="grid gap-1.5 rounded-md border border-dashed border-primary/30 bg-primary/5 p-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-primary">
            <PlugZap className="h-3 w-3 shrink-0" />
            {i18n.t("runnerStatus.connectProfile")}
          </div>
          <p className="text-[10px] leading-relaxed text-muted-foreground">
            {authorizeInstruction}
          </p>
          {authorizeNote && (
            <p className="text-[10px] leading-relaxed text-muted-foreground">
              {authorizeNote}
            </p>
          )}
        </div>
      ) : isSdkBroker(auth) && !operational ? (
        <div className="grid gap-1.5 rounded-md border border-dashed border-border/60 bg-muted/30 p-2">
          <p className="text-[10px] leading-relaxed text-muted-foreground">
            {sdkDiagnosticMessage(auth)}
          </p>
        </div>
      ) : operational ? (
        <>
          {sdkReady && auth.readonly === true ? (
            <p className="text-[10px] leading-relaxed text-muted-foreground">
              {i18n.t("runnerStatus.sdkReadOnlyNote")}
            </p>
          ) : null}
          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-md border bg-background/60 p-2">
              <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                <CircleDot className={["h-2.5 w-2.5", runnerAlive ? "text-emerald-500" : "text-muted-foreground"].join(" ")} />
                {i18n.t("runnerStatus.runner")}
              </div>
              <div className={["mt-0.5 text-xs font-semibold", runnerAlive ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground"].join(" ")}>
                {runnerAlive ? i18n.t("runnerStatus.runnerRunning") : i18n.t("runnerStatus.runnerStopped")}
              </div>
            </div>
            <div className="rounded-md border bg-background/60 p-2">
              <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                <Activity className="h-2.5 w-2.5" />
                {i18n.t("runnerStatus.lastTick")}
              </div>
              <div className="mt-0.5 text-xs font-medium text-foreground">
                {formatRelative(broker.runner?.last_tick)}
              </div>
            </div>
          </div>

          {mandate ? (
            <div className="rounded-md border bg-background/60 p-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  <ShieldCheck className="h-2.5 w-2.5" />
                  {i18n.t("runnerStatus.activeMandate")}
                </div>
                {mandate.expires_at && (
                  <span
                    className={[
                      "inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium",
                      countdown.expired
                        ? "bg-destructive/10 text-destructive"
                        : countdown.soon
                          ? "bg-amber-500/10 text-amber-600 dark:text-amber-400"
                          : "bg-muted text-muted-foreground",
                    ].join(" ")}
                    title={i18n.t("runnerStatus.expiresAt", { time: formatIst(mandate.expires_at) })}
                  >
                    <Clock className="h-2.5 w-2.5" />
                    {countdown.expired ? i18n.t("runnerStatus.expired") : i18n.t("runnerStatus.expiresIn", { time: countdown.label })}
                  </span>
                )}
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-foreground">
                {summarizeLimits(mandate.limits) || i18n.t("runnerStatus.limitsUnavailable")}
              </div>
            </div>
          ) : (
            <div className="rounded-md border border-dashed bg-background/40 p-2 text-[10px] text-muted-foreground">
              {i18n.t("runnerStatus.noActiveMandate")}
            </div>
          )}

          <div className="flex items-center justify-between gap-2">
            {halted ? (
              <span className="inline-flex items-center gap-1 text-[10px] font-medium text-destructive">
                <OctagonX className="h-3 w-3" />
                {i18n.t("runnerStatus.oauthHalted")}
              </span>
            ) : (
              <span className="text-[10px] text-muted-foreground">
                {runnerAlive ? i18n.t("runnerStatus.runtimeActive") : i18n.t("runnerStatus.idle")}
              </span>
            )}
            <button
              type="button"
              onClick={toggleRunner}
              disabled={busy || (!runnerAlive && (halted || !mandate || countdown.expired || !!broker.decision_budget?.error))}
              className={[
                "inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors disabled:opacity-40",
                runnerAlive
                  ? "border-destructive/40 text-destructive hover:bg-destructive/10"
                  : "border-primary/40 text-primary hover:bg-primary/10",
              ].join(" ")}
              title={runnerAlive ? i18n.t("runnerStatus.stopRunnerTitle") : i18n.t("runnerStatus.startRunnerTitle")}
            >
              {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Power className="h-3 w-3" />}
              {runnerAlive ? i18n.t("runnerStatus.stopRunner") : i18n.t("runnerStatus.startRunner")}
            </button>
          </div>
        </>
      ) : null}
      {isOAuthLiveBroker(auth) && <RunnerBudgetControls broker={brokerKey} budget={broker.decision_budget} running={runnerAlive} onRefresh={onRefresh} />}
    </div>
  );
}

/**
 * A `/live/status` broker is worth a row when it is authorized, configured, or its SDK
 * connection reports connected/ready. Unconfigured connectors (e.g. an Alpaca profile
 * with no credentials) stay hidden so the panel doesn't list every built-in broker.
 * From upstream eecb86e1 (Longbridge connector runtime card); the fork's selected-profile
 * row (444f2e59) is layered on top of this list rather than replacing it.
 */
export function isVisibleRuntimeConnector(broker: LiveBrokerStatus): boolean {
  const auth = broker.auth;
  if (auth.oauth_token_present || auth.configured === true) return true;
  return auth.connection_state === "connected" || auth.connection_state === "ready";
}

export const RunnerStatus = memo(function RunnerStatus({
  status,
  connectors,
  connectorCheck,
  unavailable,
  staleError,
  halted,
  onRefresh,
}: Props) {
  const [open, setOpen] = useState(false);
  const [, setVisibilityRefresh] = useState(0);

  const selectedProfile = connectors?.profiles.find((p) => p.selected) ?? null;
  const sdkReady = connectorCheck?.status === "ok";
  const brokers = status?.brokers ?? [];
  // `unavailable` hides the `/live/status` rows only; the selected SDK profile row stays.
  const visibleBrokers = unavailable
    ? []
    : brokers.filter((b) => (
      selectedProfile?.transport === "remote_mcp"
      || isVisibleRuntimeConnector(b)
      || b.runner?.alive
      || b.mandate != null
    ));
  const sdkBrokers = visibleBrokers.filter((b) => isSdkBroker(b.auth));
  const oauthBrokers = visibleBrokers.filter((b) => !isSdkBroker(b.auth));
  const connectedCount = visibleBrokers.filter((b) => b.auth.connection_state === "connected").length;
  // A cached OAuth token file says the broker was authorized once, not that it answers now.
  const authorizedCount = visibleBrokers.filter((b) => b.auth.oauth_token_present).length;
  const anyRunning = visibleBrokers.some((b) => b.runner?.alive);

  useEffect(() => {
    const refreshOnTabRestore = () => {
      if (document.visibilityState !== "visible") return;
      setVisibilityRefresh(Date.now());
      onRefresh();
    };
    document.addEventListener("visibilitychange", refreshOnTabRestore);
    return () => document.removeEventListener("visibilitychange", refreshOnTabRestore);
  }, [onRefresh]);

  if (!selectedProfile && visibleBrokers.length === 0) return null;

  const isOAuthHalted = (halted ?? status?.global_halted) && visibleBrokers.length > 0;
  const summaryName = selectedProfile ? connectorSummaryName(selectedProfile, connectorCheck) : "";
  const summary = sdkReady && selectedProfile
    ? (selectedProfile.connector === "openalgo" && connectorCheck?.broker_display
      ? i18n.t("runnerStatus.sdkConnectedBrokerSummary", { broker: connectorCheck.broker_display })
      : i18n.t("runnerStatus.sdkConnectedSummary", { name: summaryName }))
    : connectedCount > 0
      ? i18n.t("runnerStatus.connected", { count: connectedCount })
      : authorizedCount > 0
        ? i18n.t("runnerStatus.authorizedCount", { count: authorizedCount })
        : selectedProfile
          ? i18n.t("runnerStatus.pickConnector")
        : i18n.t("runnerStatus.noConnector");

  return (
    <div className="grid gap-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex max-w-full items-center gap-1.5 justify-self-start rounded-lg bg-primary/10 px-2.5 py-1 text-left text-xs font-medium text-primary transition-colors hover:bg-primary/15"
        aria-label={i18n.t("runnerStatus.connectorRuntime")}
        aria-expanded={open}
      >
        <Activity className="h-3 w-3 shrink-0" />
        <span className="shrink-0">{i18n.t("runnerStatus.connectorRuntime")}</span>
        <span className="truncate text-muted-foreground">{summary}</span>
        {anyRunning && !isOAuthHalted && (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
            <CircleDot className="h-2.5 w-2.5" />
            {i18n.t("runnerStatus.running")}
          </span>
        )}
        {sdkReady && (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 className="h-2.5 w-2.5" />
            {i18n.t("runnerStatus.sdkReady")}
          </span>
        )}
        {staleError && (
          <span
            className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400"
            title={staleError}
            data-testid="runner-status-stale"
          >
            {i18n.t("runnerStatus.stale", { defaultValue: "status not refreshing" })}
          </span>
        )}
        {isOAuthHalted && (
          <span className="inline-flex items-center gap-1 rounded-full bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
            <OctagonX className="h-2.5 w-2.5" />
            {i18n.t("runnerStatus.oauthHaltedShort")}
          </span>
        )}
        <ChevronDown className={["h-3 w-3 shrink-0 transition-transform", open ? "rotate-180" : ""].join(" ")} aria-hidden="true" />
      </button>

      {open && (
        <div
          role="region"
          aria-label={i18n.t("runnerStatus.configuredProfiles")}
          className="grid max-h-[min(70vh,36rem)] gap-2 overflow-y-auto rounded-xl border border-primary/20 bg-background/95 p-3 shadow-sm"
        >
          {selectedProfile ? (
            <SdkProfileRow profile={selectedProfile} check={connectorCheck} />
          ) : null}
          {sdkBrokers.map((broker) => (
            <BrokerRow
              key={broker.auth.broker}
              broker={broker}
              halted={isOAuthHalted || broker.halted}
              onRefresh={onRefresh}
            />
          ))}
          {oauthBrokers.length > 0 ? (
            <>
              {selectedProfile ? (
                <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  {i18n.t("runnerStatus.oauthLiveSection")}
                </div>
              ) : null}
              {oauthBrokers.map((broker) => (
                <BrokerRow
                  key={broker.auth.broker}
                  broker={broker}
                  halted={isOAuthHalted || broker.halted}
                  onRefresh={onRefresh}
                />
              ))}
            </>
          ) : null}
        </div>
      )}
    </div>
  );
});
