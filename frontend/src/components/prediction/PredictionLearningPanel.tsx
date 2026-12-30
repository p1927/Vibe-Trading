import type { IndexAccuracy, IndexPredictionArtifact, IndexPredictionHistoryRow } from "@/lib/api";
import { ledgerAccuracy } from "@/lib/ledgerAccuracy";

interface Props {
  artifact: IndexPredictionArtifact;
  history: IndexPredictionHistoryRow[];
  /** The history request failed: the ledger counts are unknown, not zero. */
  historyError?: string | null;
  /** The horizon `history` was read for. */
  horizonDays?: number;
}

export function PredictionLearningPanel({ artifact, history, historyError, horizonDays = 14 }: Props) {
  const accuracy = (artifact.accuracy || {}) as IndexAccuracy;
  const eq = artifact.prediction?.equation;
  const newsCal = artifact.news_shock_calibration;
  const overlay = artifact.event_overlay;
  // Unreported is not zero: a missing accuracy block renders a dash, never "0 settled forecasts".
  const sampleCount = accuracy.sample_count ?? null;
  // Live settled headline forecasts, one per issue day and horizon (the forecast-replay table's rows), for the direction
  // rate and the MAE alike; never the walk-forward backtest.
  const { hitRate, hitSpan, hitCalls, mae, maeSpan, upRate, zeroMae, evidence, notGraded } = ledgerAccuracy(accuracy);

  const totalForecasts = history.length;
  const matured = history.filter((r) => r.actual_return_pct != null).length;
  const newsFeatureStatus = newsCal?.news_event_features_status ?? "pending";
  const overlayStatus = newsCal?.news_event_overlay_status ?? "pending";
  const reconciledStories = newsCal?.reconciled_total ?? null;
  const activeTopics = overlay?.active_topics ?? [];

  return (
    <div className="rounded-xl border bg-card p-4 shadow-sm">
      <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
        Learning from history
      </p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="text-[11px]">
          <span className="text-muted-foreground">Settled headline forecasts (all horizons)</span>
          <p className="text-lg font-semibold tabular-nums">{sampleCount ?? "—"}</p>
          <p className="text-[10px] text-muted-foreground">
            {historyError && !totalForecasts ? `Ledger history failed to load: ${historyError}` : `${matured} of the latest ${totalForecasts} ${horizonDays}d forecasts in ledger matured`}
          </p>
        </div>
        <div className="text-[11px]">
          <span className="text-muted-foreground">Live direction hit rate ({hitSpan})</span>
          <p className="text-lg font-semibold tabular-nums">
            {hitRate != null ? `${Math.round(hitRate * 100)}%` : "—"}
          </p>
          {hitRate != null && hitCalls != null ? (
            <p className="text-[10px] text-muted-foreground">
              on {hitCalls} directional calls{upRate != null ? `; market rose in ${Math.round(upRate * 100)}% of them` : ""}
              {evidence ? `; ${evidence}` : ""}
            </p>
          ) : null}
          {notGraded ? <p className="text-[10px] text-amber-700 dark:text-amber-400">{notGraded}</p> : null}
        </div>
        <div className="text-[11px]">
          <span className="text-muted-foreground">Live MAE ({maeSpan})</span>
          <p className="text-lg font-semibold tabular-nums">
            {mae != null ? `${mae.toFixed(2)}%` : "—"}
          </p>
          {mae != null && zeroMae != null ? (
            <p className="text-[10px] text-muted-foreground">forecasting no move: {zeroMae.toFixed(2)}%</p>
          ) : null}
        </div>
        <div className="text-[11px]">
          <span className="text-muted-foreground">Macro model</span>
          <p className="text-lg font-semibold tabular-nums">
            {eq?.coefficients ? `${Object.keys(eq.coefficients).length} terms` : "—"}
          </p>
          <p className="text-[10px] text-muted-foreground">
            R² {eq?.r2_walk_forward != null ? eq.r2_walk_forward.toFixed(3) : "—"}
            {accuracy.retrained ? " · retrained" : ""}
          </p>
        </div>
      </div>

      <div className="mt-4 grid gap-3 border-t pt-3 sm:grid-cols-3">
        <div className="text-[11px]">
          <span className="text-muted-foreground">News Ridge block</span>
          <p className="font-medium capitalize tabular-nums">{newsFeatureStatus}</p>
        </div>
        <div className="text-[11px]">
          <span className="text-muted-foreground">Event overlay</span>
          <p className="font-medium capitalize tabular-nums">{overlayStatus}</p>
          {overlay?.return_pct != null && Math.abs(overlay.return_pct) > 0.001 ? (
            <p className="text-[10px] text-muted-foreground">
              Raw overlay, before the scenario blend: {overlay.return_pct > 0 ? "+" : ""}
              {overlay.return_pct.toFixed(2)}%
            </p>
          ) : null}
        </div>
        <div className="text-[11px]">
          <span className="text-muted-foreground">Reconciled news stories</span>
          <p className="font-medium tabular-nums">{reconciledStories ?? "—"}</p>
          {activeTopics.length ? (
            <p className="text-[10px] text-muted-foreground">
              Topics: {activeTopics.map((t) => t.topic).filter(Boolean).join(", ")}
            </p>
          ) : null}
        </div>
      </div>

      {sampleCount === 0 ? (
        <p className="mt-3 text-[11px] text-muted-foreground">
          Forecasts need to reach their horizon before direction accuracy populates. Nightly calibration
          reconciles ledger rows and news shock tables automatically.
        </p>
      ) : null}
      {totalForecasts > 0 ? (
        <div className="mt-3">
          <div className="h-1.5 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary/70"
              style={{ width: `${totalForecasts ? (matured / totalForecasts) * 100 : 0}%` }}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
