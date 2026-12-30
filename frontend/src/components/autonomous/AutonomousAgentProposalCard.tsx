import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Check, Loader2, Radio, ShieldCheck, X } from "lucide-react";
import { toast } from "sonner";
import {
  api,
  type AgentIntentSnapshot,
  type AutonomousAgentConstraints,
  type AutonomousAgentProposal,
  type AutonomousStackHealth,
} from "@/lib/api";
import { AgentAvatar } from "@/components/chat/AgentAvatar";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { cn } from "@/lib/utils";
import { formatNumber } from "@/lib/formatters";

interface Props {
  proposal: AutonomousAgentProposal;
  committed?: { agent_id?: string; name?: string } | null;
  onAdjust: (message: string) => void;
  onCommitted?: (agentId: string, sessionId: string) => void;
  onDismiss?: () => void;
}

function formatMs(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms)) return "—";
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min`;
  const hr = Math.round((min / 60) * 10) / 10;
  return `${hr} hr`;
}

function isProposalExpired(proposal: AutonomousAgentProposal): boolean {
  const expires = proposal.expires_at_ms;
  return Boolean(expires && Date.now() > expires);
}

function proposalIntent(proposal: AutonomousAgentProposal): AgentIntentSnapshot | undefined {
  return proposal.mandate_config?.intent;
}

function formatInstrumentsFromIntent(
  intent: AgentIntentSnapshot | undefined,
  proposal: AutonomousAgentProposal,
): string {
  if (intent?.instruments?.length) {
    const labels: Record<string, string> = {
      equity: "Equity",
      options: "Options",
      futures: "Futures",
      index: "Index watch",
    };
    return intent.instruments.map((x) => labels[x] ?? x).join(" · ");
  }
  // While the instrument is still being asked for, the config carries the backend's default, not a choice.
  const asked = proposal.missing_fields?.some((f) => f === "allowed_instruments" || f === "instruments");
  const raw = asked ? undefined : (proposal.mandate_config?.allowed_instruments as string[] | undefined);
  if (raw?.length) {
    return raw.map((x) => x.charAt(0).toUpperCase() + x.slice(1)).join(" · ");
  }
  return "not set";
}

function formatWatchCondition(cond: NonNullable<AgentIntentSnapshot["watch_conditions"]>[number]): string {
  if (cond.label) return cond.label;
  const sym = (cond.symbol || "NIFTY").toUpperCase();
  const params = cond.params || {};
  if (cond.kind === "schedule") {
    const everyMin = params.every_min;
    return typeof everyMin === "number" ? `Poll every ${everyMin} min` : "Scheduled poll";
  }
  if (cond.kind === "price_level") {
    const parts: string[] = [];
    if (params.above != null) parts.push(`above ${params.above}`);
    if (params.below != null) parts.push(`below ${params.below}`);
    return parts.length ? `${sym} ${parts.join(" & ")}` : `${sym} price level`;
  }
  if (cond.kind === "price_move") {
    if (params.points != null) return `${sym} moves ${params.points} points`;
    if (params.pct != null) return `${sym} moves ${params.pct}%`;
    return `${sym} price move`;
  }
  if (cond.kind === "vix") {
    if (params.above != null) return `VIX above ${params.above}`;
    if (params.below != null) return `VIX below ${params.below}`;
    return "VIX level";
  }
  return cond.kind || "condition";
}

/** The limits the person stated beyond budget and loss: shown before confirming, each is enforced on the agent. */
function statedLimits(constraints: AutonomousAgentConstraints, termsShown: boolean): [string, string][] {
  const rows: [string, string][] = [];
  const { max_lots: lots, max_open_positions: positions, trailing_stop_inr: trail } = constraints;
  const { max_hold_minutes: hold, max_losses: losses } = constraints;
  if (lots) rows.push(["Max lots", String(lots)]);
  if (positions && positions > 1) rows.push(["Max open positions", String(positions)]);
  if (trail && !termsShown) rows.push(["Trailing stop", `₹${trail.toLocaleString("en-IN")} below the best P&L`]);
  if (hold) rows.push(["Max holding time", hold % 1440 === 0 ? `${hold / 1440} day(s)` : `${hold} min`]);
  if (losses) {
    const kind = constraints.max_losses_consecutive ? "losses in a row" : "losses";
    rows.push(["Stops entering after", `${losses} ${kind}${constraints.max_losses_per_day ? " in a day" : " in total"}`]);
  }
  if (constraints.entry_from) rows.push(["Entries only", `${constraints.entry_from} to ${constraints.entry_until}`]);
  return rows;
}

export function formatMoney(amount: number | null | undefined, market: "IN" | "US" | undefined): string {
  // A limit the proposal does not carry is unknown, never "0": a zero budget/max-loss reads as a real cap.
  if (amount == null || !Number.isFinite(amount)) return "not set";
  if (market === "US") {
    return `$${formatNumber(amount, { maximumFractionDigits: 0 })}`;
  }
  return `₹${formatNumber(amount)}`;
}

function ProposalInfraStrip({
  market,
  health,
}: {
  market?: "IN" | "US";
  backend?: string;
  health?: AutonomousStackHealth;
}) {
  if (!health && !market) return null;

  const nautilusOn = health?.nautilus_watch_enabled !== false;
  const nautilusAlive = health?.nautilus_process_alive;
  const sched = health?.scheduler_health ?? "unknown";

  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
      <span className="font-medium text-muted-foreground">Infra</span>
      <span
        className={cn(
          "rounded border px-1.5 py-0.5",
          health?.paper_session_enabled
            ? "border-emerald-500/40 text-emerald-700"
            : "border-amber-500/40 text-amber-700",
        )}
      >
        OpenAlgo {health?.paper_session_enabled ? "ready" : "check"}
      </span>
      <span
        className={cn(
          "rounded border px-1.5 py-0.5",
          !nautilusOn && "text-muted-foreground",
          nautilusOn && nautilusAlive && "border-emerald-500/40 text-emerald-700",
          nautilusOn && !nautilusAlive && "border-amber-500/40 text-amber-700",
        )}
      >
        Nautilus {nautilusOn ? (nautilusAlive ? "running" : "start watch") : "off"}
      </span>
      <span
        className={cn(
          "rounded border px-1.5 py-0.5",
          sched === "ok" && "border-emerald-500/40 text-emerald-700",
          sched === "stale" && "border-amber-500/40 text-amber-700",
        )}
      >
        scheduler {sched}
      </span>
    </div>
  );
}

export const AutonomousAgentProposalCard = memo(function AutonomousAgentProposalCard({
  proposal,
  committed,
  onAdjust,
  onCommitted,
  onDismiss,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [adjusting, setAdjusting] = useState(false);
  const [adjustText, setAdjustText] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);

  const intent = useMemo(() => proposalIntent(proposal), [proposal]);
  const expired = isProposalExpired(proposal);
  const [, redraw] = useState(0);
  const expiresAt = proposal.expires_at_ms;
  useEffect(() => {
    if (!expiresAt || expiresAt < Date.now()) return;
    const timer = window.setTimeout(() => redraw((n) => n + 1), expiresAt - Date.now() + 1);
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  const superseded = Boolean(proposal.superseded);
  const market = proposal.execution_market;
  const routingErrors = proposal.routing_errors ?? [];
  const missingFields = proposal.missing_fields ?? [];
  const hasRoutingErrors = routingErrors.length > 0;
  const hasMissingFields = missingFields.length > 0;
  const notReady = proposal.status !== "ready";
  const blocked = expired || superseded || hasRoutingErrors || hasMissingFields || notReady;

  const observeMode =
    intent?.engagement === "observe" ||
    proposal.mandate_config?.agent_mode === "observe";

  const watchConditions = useMemo(
    () =>
      (intent?.watch_conditions ?? []).filter(
        // a stated stop or target closes the position: it is listed under "What the system will do", not as an alert
        (cond) => cond.kind && cond.kind !== "schedule" && !(proposal.enforced_terms?.length && cond.params?.role),
      ),
    [intent?.watch_conditions, proposal.enforced_terms],
  );

  const handleCommit = useCallback(async () => {
    if (busy || blocked) return;
    setBusy(true);
    try {
      const result = await api.commitAutonomousAgent({
        proposal_id: proposal.proposal_id,
        consent_ack: true,
        session_id: proposal.session_id ?? proposal.orchestrator_session_id,
      });
      if (result.infra_paused) {
        toast.warning(
          `Agent "${result.agent.name}" created — waiting for infra (${result.agent.infra_pending?.[0] ?? "check stack"})`,
        );
      } else {
        toast.success(`Agent "${result.agent.name}" is now running`);
      }
      if (result.paper_session_warnings?.length) {
        for (const warning of result.paper_session_warnings) {
          toast.warning(warning);
        }
      }
      window.dispatchEvent(new Event("autonomous-agents-refresh"));
      onCommitted?.(result.agent.id, result.vibe_session_id);
      setBusy(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to create agent");
      setBusy(false);
    }
  }, [blocked, busy, onCommitted, proposal.orchestrator_session_id, proposal.proposal_id, proposal.session_id]);

  if (committed) {
    return (
      <div className="flex gap-3">
        <AgentAvatar />
        <span className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-600 dark:text-emerald-400">
          <ShieldCheck className="h-3 w-3" />
          Autonomous agent active{committed.name ? ` · ${committed.name}` : ""}
        </span>
      </div>
    );
  }

  const constraints = proposal.constraints || {};
  const schedules = proposal.schedules || {};
  const watchMs = intent?.schedules?.watch_ms ?? schedules.watch_ms;
  const researchMs = intent?.schedules?.research_ms ?? schedules.research_ms;
  const clarifyingPrompt = proposal.clarifying_prompt;

  return (
    <div className="flex gap-3">
      <AgentAvatar />
      <div
        className={cn(
          "flex-1 min-w-0 space-y-3 rounded-2xl border border-primary/20 bg-background/95 p-4 shadow-sm",
          superseded && "opacity-60",
        )}
      >
        <div className="flex items-start gap-2">
          <Radio className="h-4 w-4 shrink-0 text-primary" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-foreground">Create autonomous agent</p>
            <p className="text-xs text-muted-foreground">{proposal.name}</p>
            {observeMode ? (
              <p className="mt-1 inline-flex rounded-md border border-sky-500/40 bg-sky-500/5 px-2 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                Observe only — watch & report, no trading
              </p>
            ) : null}
            {expired ? (
              <p className="mt-1 text-xs font-medium text-amber-700 dark:text-amber-300">
                Proposal expired — re-propose or dismiss.
              </p>
            ) : null}
            {superseded ? (
              <p className="mt-1 text-xs font-medium text-muted-foreground">
                Superseded — use the latest proposal card above.
              </p>
            ) : null}
          </div>
        </div>

        <ProposalInfraStrip
          market={market}
          backend={proposal.execution_backend}
          health={proposal.stack_health}
        />

        {hasMissingFields ? (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200">
            <p className="font-medium">Missing details — confirm is disabled until resolved:</p>
            {clarifyingPrompt ? (
              <p className="mt-1 text-amber-900/90 dark:text-amber-100">{clarifyingPrompt}</p>
            ) : null}
            <ul className="mt-1 list-disc pl-4">
              {missingFields.map((field) => (
                <li key={field}>{field}</li>
              ))}
            </ul>
          </div>
        ) : null}

        {hasRoutingErrors ? (
          <div className="rounded-lg border border-red-500/40 bg-red-500/5 px-3 py-2 text-[11px] text-red-700 dark:text-red-300">
            <p className="font-medium">Routing error — cannot start agent until fixed:</p>
            <ul className="mt-1 list-disc pl-4">
              {routingErrors.map((err) => (
                <li key={err}>{err}</li>
              ))}
            </ul>
          </div>
        ) : null}

        <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11px]">
          <div className="col-span-2">
            <dt className="text-muted-foreground">Symbols</dt>
            <dd className="font-medium">{(intent?.symbols ?? proposal.symbols ?? []).join(", ") || "—"}</dd>
          </div>
          <div className="col-span-2">
            <dt className="text-muted-foreground">Mandate</dt>
            <dd className="font-medium text-foreground">{proposal.mandate || "—"}</dd>
          </div>
          <div className="col-span-2">
            <dt className="text-muted-foreground">Instruments</dt>
            <dd className="font-medium">{formatInstrumentsFromIntent(intent, proposal)}</dd>
          </div>
          {!observeMode ? (
            <>
              <div>
                <dt className="text-muted-foreground">{market === "US" ? "Budget (USD est.)" : "Budget"}</dt>
                <dd className="font-mono">{formatMoney(constraints.budget_inr, market)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{market === "US" ? "Daily loss cap (USD est.)" : "Daily loss cap"}</dt>
                <dd className="font-mono">{formatMoney(constraints.max_daily_loss_inr, market)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Confidence</dt>
                <dd>{constraints.confidence_threshold ?? 75}% to act</dd>
              </div>
              {statedLimits(constraints, Boolean(proposal.enforced_terms?.length)).map(([label, value]) => (
                <div key={label}>
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
              <div>
                <dt className="text-muted-foreground">Mode</dt>
                <dd>{constraints.mode || "paper"}</dd>
              </div>
            </>
          ) : null}
          <div>
            <dt className="text-muted-foreground">Watch cadence</dt>
            <dd>every {formatMs(watchMs)}</dd>
          </div>
          {!observeMode ? (
            <div>
              <dt className="text-muted-foreground">Research</dt>
              <dd>every {formatMs(researchMs)}</dd>
            </div>
          ) : null}
          {watchConditions.length > 0 ? (
            <div className="col-span-2">
              <dt className="text-muted-foreground">Alert conditions</dt>
              <dd className="font-medium">
                <ul className="mt-0.5 list-disc pl-4">
                  {watchConditions.map((cond, idx) => (
                    <li key={`${cond.kind}-${idx}`}>{formatWatchCondition(cond)}</li>
                  ))}
                </ul>
              </dd>
            </div>
          ) : observeMode ? (
            <div className="col-span-2">
              <dt className="text-muted-foreground">Alert conditions</dt>
              <dd className="text-muted-foreground">Polling only — no price alerts unless you add them</dd>
            </div>
          ) : null}
          {market && !observeMode ? (
            <div className="col-span-2">
              <dt className="text-muted-foreground">Execution</dt>
              <dd>
                {market === "US"
                  ? "US · Nautilus watch + OpenAlgo (Alpaca plugin)"
                  : "India · Nautilus watch + OpenAlgo"}
              </dd>
            </div>
          ) : null}
        </dl>

        {proposal.enforced_terms?.length ? (
          <div className="rounded-lg border px-3 py-2 text-[11px]">
            <p className="font-medium">What the system will do</p>
            <dl className="mt-1 space-y-1">
              {proposal.enforced_terms.map(([label, text]) => (
                <div key={label + text}>
                  <dt className="inline text-muted-foreground">{label}: </dt>
                  <dd className="inline font-medium">{text}</dd>
                </div>
              ))}
            </dl>
          </div>
        ) : null}

        {expired || superseded ? (
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() =>
                onAdjust(
                  superseded
                    ? "Please re-propose with the latest settings."
                    : "Please refresh this proposal with the same settings.",
                )
              }
              className="rounded-lg border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted/50"
            >
              Re-propose
            </button>
            {onDismiss ? (
              <button
                type="button"
                onClick={onDismiss}
                className="rounded-lg border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
              >
                Dismiss
              </button>
            ) : null}
          </div>
        ) : adjusting ? (
          <div className="grid gap-2">
            <input
              type="text"
              value={adjustText}
              autoFocus
              onChange={(e) => setAdjustText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && adjustText.trim()) {
                  onAdjust(adjustText.trim());
                  setAdjusting(false);
                  setAdjustText("");
                } else if (e.key === "Escape") setAdjusting(false);
              }}
              placeholder="Describe what to change…"
              className="w-full rounded-lg border bg-background px-3 py-1.5 text-xs outline-none focus:ring-2 focus:ring-primary/30"
            />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setAdjusting(false)} className="text-xs text-muted-foreground">
                <X className="inline h-3 w-3" /> Cancel
              </button>
              <button
                type="button"
                disabled={!adjustText.trim()}
                onClick={() => {
                  onAdjust(adjustText.trim());
                  setAdjusting(false);
                  setAdjustText("");
                }}
                className="text-xs text-primary"
              >
                Send adjustment
              </button>
            </div>
          </div>
        ) : (
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setAdjusting(true)}
              disabled={busy}
              className="rounded-lg border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground disabled:opacity-40"
            >
              Adjust
            </button>
            <button
              type="button"
              onClick={() => setConfirmOpen(true)}
              disabled={busy || blocked}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-40"
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
              {busy ? "Creating…" : observeMode ? "Confirm & start watch agent" : "Confirm & start agent"}
            </button>
          </div>
        )}
      </div>

      <ConfirmDialog
        blockWhenServerLost
        open={confirmOpen && !blocked}
        title={observeMode ? "Start observe agent?" : "Start autonomous agent?"}
        description={
          observeMode
            ? "This agent will watch markets and post reports on a schedule. It will not place trades unless you explicitly ask."
            : "This agent will run on a schedule, watch markets, and paper-trade when confident."
        }
        confirmLabel="Start agent"
        cancelLabel="Cancel"
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => {
          setConfirmOpen(false);
          void handleCommit();
        }}
      />
    </div>
  );
});
