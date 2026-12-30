import { useCallback, useEffect, useState } from "react";
import { ExecutionModeBadge } from "@/components/common/ExecutionModeBadge";
import { RefreshCw, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { api, orderOutcomeUnknown, type AdvisoryCandidate, type AdvisoryCandidatesResponse } from "@/lib/api";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { OrderLines } from "@/components/common/OrderLines";
import { orderModeNotice, useExecutionMode } from "@/hooks/useExecutionMode";
import { MiniPayoffChart } from "@/components/charts/MiniPayoffChart";
import { PnlForecastBandChart } from "@/components/board/PnlForecastBandChart";
import { AdvisoryCandidateDetailModal } from "@/components/board/AdvisoryCandidateDetailModal";
import { fmtExitPlan, fmtInr, fmtRatio, toneFor } from "@/lib/advisoryFormat";
import { useLatestRequest } from "@/hooks/useLatestRequest";
import { cn } from "@/lib/utils";
import { formatFractionPercent } from "@/lib/formatters";
import { formatIst } from "@/lib/istTime";

// Mirrors AgentBoard.tsx's poll cadence — candidate scoring reads local cached research +
// a single ledger parquet read, cheap enough to poll but no reason to hammer it faster than
// the agent board does.
const BOARD_POLL_MS = 60_000;

/** How old the figures on the cards are: never presented as live without a time. */
function researchStamp(c: AdvisoryCandidate): string {
  const at = c.as_of ? formatIst(c.as_of) : "at unknown time";
  return `Strategies researched ${at}${c.stale ? " (stale: prices and EV may have moved)" : ""}`;
}

function ConfidenceBanner({ ticker, data }: { ticker: string; data: AdvisoryCandidatesResponse[string] }) {
  const c = data.confidence;
  const research = data.candidates[0]; // one research doc per ticker: every row carries its stamp
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border bg-muted/10 px-3 py-2 text-xs text-muted-foreground">
      <span className="text-sm font-semibold text-foreground">{ticker}</span>
      <span>
        Direction <span className="font-medium text-foreground">{c.direction ?? "—"}</span>
      </span>
      <span>
        Confidence <span className="font-medium text-foreground">{formatFractionPercent(c.confidence)}</span>
      </span>
      {c.is_stale && (
        <span className="text-amber-600 dark:text-amber-400">{c.last_updated ? "stale prediction" : "no prediction yet"}</span>
      )}
      {research && (
        <span className={cn(research.stale && "font-medium text-amber-600 dark:text-amber-400")}>
          {researchStamp(research)}
        </span>
      )}
    </div>
  );
}

function CandidateCard({
  ticker,
  candidate,
  onApprove,
  onOpenDetail,
}: {
  ticker: string;
  candidate: AdvisoryCandidate;
  onApprove: (ticker: string, candidate: AdvisoryCandidate) => void;
  onOpenDetail: (ticker: string, candidate: AdvisoryCandidate) => void;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onOpenDetail(ticker, candidate)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") onOpenDetail(ticker, candidate);
      }}
      className={cn(
        "cursor-pointer rounded-lg border p-3 transition-colors hover:border-primary/60",
        (candidate.net_ev_inr ?? 0) > 0 ? "border-primary/40 bg-primary/5" : "border-border/60 bg-muted/20",
      )}
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="text-sm font-semibold">{candidate.name}</div>
        <span
          className={cn(
            "rounded px-1.5 py-0.5 text-[10px] font-medium",
            toneFor(candidate.net_ev_inr) === "up"
              ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
              : toneFor(candidate.net_ev_inr) === "down"
                ? "bg-red-500/10 text-red-600 dark:text-red-400"
                : "bg-muted text-muted-foreground",
          )}
        >
          {candidate.net_ev_inr == null ? "Net EV unknown" : candidate.net_ev_inr > 0 ? "Net EV positive" : "Net EV negative"}
        </span>
      </div>
      {(candidate.payoff_samples?.length ?? 0) > 1 && (
        <MiniPayoffChart samples={candidate.payoff_samples} height={80} />
      )}
      <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <div>
          Net EV <span className="font-medium text-foreground">{fmtInr(candidate.net_ev_inr)}</span>
        </div>
        <div>
          Max loss <span className="font-medium text-foreground">{fmtInr(candidate.unlimited_loss ? -Infinity : candidate.max_loss_inr)}</span>
        </div>
        <div>
          Score <span className="font-medium text-foreground">{candidate.base_score.toFixed(2)}</span>
        </div>
        <div>
          Risk/Reward <span className="font-medium text-foreground">{fmtRatio(candidate.risk_reward_ratio)}</span>
        </div>
      </div>
      {(candidate.trajectory_band?.length ?? 0) > 1 && (
        <div className="mt-2">
          <div className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground">
            Predicted trajectory
          </div>
          <PnlForecastBandChart band={candidate.trajectory_band} height={110} />
        </div>
      )}
      {candidate.exit_plan && (
        <div
          className="mt-2 text-xs text-muted-foreground"
          title={candidate.exit_plan.rationale}
        >
          Exit:{" "}
          <span className="font-medium text-foreground">
            {fmtExitPlan(candidate.exit_plan, "profit")}
          </span>
        </div>
      )}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onApprove(ticker, candidate);
        }}
        className="mt-2.5 w-full rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
      >
        Approve
      </button>
    </div>
  );
}

interface PendingApproval {
  ticker: string;
  candidate: AdvisoryCandidate;
  widgetId: string;
  orders: Record<string, unknown>[];
}

export function AdvisoryBoard() {
  const [data, setData] = useState<AdvisoryCandidatesResponse>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [preparing, setPreparing] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingApproval | null>(null);
  const [executing, setExecuting] = useState(false);
  const [detailTarget, setDetailTarget] = useState<{ ticker: string; candidate: AdvisoryCandidate } | null>(
    null,
  );

  const begin = useLatestRequest();
  const load = useCallback(() => {
    const isCurrent = begin(); // a slow earlier poll must not overwrite the newer candidates
    setLoading(true);
    setError(null);
    api
      .getAdvisoryCandidates()
      .then((next) => {
        if (isCurrent()) setData(next);
      })
      .catch((err: unknown) => {
        if (!isCurrent()) return;
        // Candidates from before the failure are not live any more: never leave an Approve button
        // (a real order) on numbers that could not be re-read.
        setData({});
        setError(`Failed to load live candidates.${err instanceof Error ? ` ${err.message}` : ""}`);
      })
      .finally(() => {
        if (isCurrent()) setLoading(false);
      });
  }, [begin]);

  useEffect(() => {
    load();
    const timer = window.setInterval(load, BOARD_POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const beginPrepare = useLatestRequest();

  const handleApprove = useCallback(async (ticker: string, candidate: AdvisoryCandidate) => {
    setDetailTarget(null);
    setPreparing(candidate.name);
    const current = beginPrepare(); // two quick Approve clicks: only the last one may be confirmed
    try {
      const res = await api.prepareAdvisoryWidget({ ticker, strategyName: candidate.name });
      if (current()) setPending({ ticker, candidate, widgetId: res.widget_id, orders: res.orders });
    } catch (err) {
      if (current()) toast.error(err instanceof Error ? err.message : "Failed to prepare order");
    } finally {
      if (current()) setPreparing(null);
    }
  }, [beginPrepare]);

  const { mode: execMode } = useExecutionMode(pending);

  const handleConfirm = useCallback(async () => {
    if (!pending) return;
    if (!execMode) {
      toast.error(orderModeNotice(null));
      return;
    }
    setExecuting(true);
    try {
      const result = await api.executeTradeBasket({
        widget_id: pending.widgetId,
        orders: pending.orders,
        confirmed_mode: execMode.mode === "paper" ? "paper" : "live",
      });
      const mode = result.execution_mode === "paper" ? " (paper)" : "";
      if (result.status === "partial") {
        // Some legs are live, some refused: stays on screen until dismissed.
        toast.error(result.message || "Basket only partly placed. Do not resend; check positions.", { duration: Infinity, closeButton: true });
      } else {
        toast.success((result.message || "Basket order submitted") + mode);
      }
    } catch (err) {
      const unknown = orderOutcomeUnknown(err);
      if (unknown) {
        toast.error(unknown, { duration: Infinity, closeButton: true });
      } else {
        // A refusal names what to do (D721): it stays until closed.
        toast.error(err instanceof Error ? err.message : "Execution failed", { duration: Infinity, closeButton: true });
      }
    } finally {
      setExecuting(false);
      setPending(null);
    }
  }, [execMode, pending]);

  const tickers = Object.keys(data);

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6">
      <div className="flex items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-semibold">Advisory Board</h1>
            <ExecutionModeBadge />
          </div>
          <p className="text-sm text-muted-foreground">
            Live market prediction state and which option strategies would currently be
            profitable — approve to place an order. No agent involved.
          </p>
        </div>
        <button
          type="button"
          onClick={load}
          disabled={loading}
          title="Refresh now"
          aria-label="Refresh now"
          className="rounded-md border bg-background p-2 text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
        >
          <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} />
        </button>
      </div>

      {error ? (
        <div className="rounded-xl border border-red-500/40 bg-red-500/5 p-4 text-sm text-red-600 dark:text-red-400">
          {error}
        </div>
      ) : null}

      {loading && tickers.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border/60 bg-muted/10 p-6 text-center text-sm text-muted-foreground">
          Loading…
        </div>
      ) : tickers.length === 0 ? (
        // A failed read is not an empty board: the error above is the whole story.
        error ? null : (
        <div className="rounded-xl border border-dashed border-border/60 bg-muted/10 p-6 text-center text-sm text-muted-foreground">
          No advisory candidates were returned.
        </div>
        )
      ) : (
        tickers.map((ticker) => {
          const entry = data[ticker];
          return (
            <section key={ticker} className="space-y-2">
              <ConfidenceBanner ticker={ticker} data={entry} />
              {entry.candidates.length === 0 ? (
                <p className="px-1 text-sm text-muted-foreground">
                  No qualifying candidates right now.
                </p>
              ) : (
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {entry.candidates.map((candidate) => (
                    <CandidateCard
                      key={candidate.name}
                      ticker={ticker}
                      candidate={candidate}
                      onApprove={handleApprove}
                      onOpenDetail={(t, c) => setDetailTarget({ ticker: t, candidate: c })}
                    />
                  ))}
                </div>
              )}
            </section>
          );
        })
      )}

      {preparing ? (
        <div className="fixed bottom-4 right-4 flex items-center gap-2 rounded-md border bg-card px-3 py-2 text-xs text-muted-foreground shadow-sm">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Preparing {preparing}…
        </div>
      ) : null}

      {detailTarget ? (
        <AdvisoryCandidateDetailModal
          ticker={detailTarget.ticker}
          candidate={detailTarget.candidate}
          approving={preparing === detailTarget.candidate.name}
          onClose={() => setDetailTarget(null)}
          onApprove={() => handleApprove(detailTarget.ticker, detailTarget.candidate)}
        />
      ) : null}

      <ConfirmDialog
        open={pending != null}
        title="Place order"
        description={
          pending
            ? `Place ${pending.orders.length} leg(s) for ${pending.ticker} — ${pending.candidate.name}. ${orderModeNotice(execMode)}`
            : undefined
        }
        confirmLabel={executing ? "Submitting…" : "Approve & execute"}
        cancelLabel="Cancel"
        confirmDisabled={!execMode || !pending?.orders.length}
        onConfirm={handleConfirm}
        onCancel={() => setPending(null)}
      >
        {pending ? (
          <div className="text-xs text-muted-foreground">
            {/* the orders that will be sent, which may be newer than the card the figures come from */}
            <div className="mb-2">
              <OrderLines orders={pending.orders} />
            </div>
            {pending.candidate.stale && (
              <p className="mb-1 font-medium text-amber-600 dark:text-amber-400">{researchStamp(pending.candidate)}</p>
            )}
            Card figures: Net EV {fmtInr(pending.candidate.net_ev_inr)} · Max loss {fmtInr(pending.candidate.unlimited_loss ? -Infinity : pending.candidate.max_loss_inr)}
          </div>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}
