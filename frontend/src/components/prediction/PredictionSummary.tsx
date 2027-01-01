import { isReplayRun } from "@/lib/predictionArtifactUtils";
import { cn } from "@/lib/utils";
import type { IndexPredictionArtifact } from "@/lib/api";
import { tradeUiDeepLink } from "@/lib/trade-ui";
import { readDirectionConfidence } from "@/lib/directionConfidence";
import { evidenceText, ledgerAccuracy } from "@/lib/ledgerAccuracy";
import { bottomUpHasInputs } from "@/lib/bottomUp";
import { NewsInfluence } from "./NewsInfluence";
import { formatIst } from "@/lib/istTime";
import { formatNumber, formatSignedPercent } from "@/lib/formatters";


function viewTone(view: string | null | undefined): string {
  const v = (view || "").toLowerCase();
  if (v.includes("bull")) return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400";
  if (v.includes("bear")) return "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-400";
  return "border-muted bg-muted/40 text-muted-foreground";
}

/** The band's provenance as the server recorded it (D401); an incomplete run or an old artifact has none. */
export function bandSourceLabel(range: { half_width_pct?: number; band_source?: string } | null | undefined): string {
  if (range?.band_source === "walk_forward_oos") return "80% target, set from past forecast errors";
  if (range?.band_source === "prior") return "prior width, not measured (under 20 OOS evaluations)";
  if (range?.band_source) return `band source: ${range.band_source}`; // a source this page does not know is named, not hidden
  return "width not recorded for this run";
}

/** How often this band held over matured live forecasts; says nothing under 10, too few to mean anything. */
export function rangeHeldLabel(
  accuracy: { range_held_rate?: number | null; range_sample_count?: number; range_independent_count?: number | null } | null | undefined,
): string {
  const n = accuracy?.range_sample_count ?? 0;
  const rate = accuracy?.range_held_rate;
  const windows = accuracy?.range_independent_count;
  const separate = windows == null ? "" : ` (${windows} separate window${windows === 1 ? "" : "s"})`;
  return n >= 10 && rate != null ? ` · held ${Math.round(rate * 100)}% of ${n} past forecasts${separate}` : "";
}

/** What always calling the commoner side scores on the same rows, and whether the rate beats it. */
export function naiveBaseline(rate: number | null | undefined, upRate: number | null | undefined): string {
  if (rate == null || upRate == null) return "";
  const side = upRate >= 0.5 ? "up" : "down";
  const naive = Math.max(upRate, 1 - upRate);
  return ` (always saying ${side}: ${Math.round(naive * 100)}%${Math.round(rate * 100) <= Math.round(naive * 100) ? ", no better" : ""})`;
}

interface CardProps {
  label: string;
  value: string;
  sub?: string;
  tone?: string;
  flash?: boolean;
}

function StatCard({ label, value, sub, tone, flash }: CardProps) {
  return (
    <div
      className={cn(
        "rounded-xl border p-4 shadow-sm transition-colors duration-500",
        tone,
        flash && "ring-2 ring-primary/40",
      )}
    >
      <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
      {sub ? <p className="mt-0.5 text-[11px] opacity-80">{sub}</p> : null}
    </div>
  );
}

interface Props {
  artifact: IndexPredictionArtifact;
  flashReturn?: boolean;
  horizonDays?: number;
}

export function PredictionSummary({ artifact, flashReturn, horizonDays = 14 }: Props) {
  const pred = artifact.prediction || {};
  const range = pred.range || {};
  // The number belongs to the horizon the stored run was made for, which need not be the one the page asked for.
  const targetDays = artifact.horizon?.days ?? horizonDays;
  const accuracy = artifact.accuracy || {};
  const regime = artifact.regime || {};
  const view = String(pred.view || "neutral");
  const halfWidth = range.half_width_pct;
  const directionConf = pred.direction_confidence;
  const modelDirectionScore = pred.direction_model_score ?? pred.direction_confidence_raw;
  const ledger = ledgerAccuracy(accuracy);
  const walkForwardHit = accuracy.direction_hit_rate_walk_forward;
  const hitRate = walkForwardHit ?? ledger.hitRate;
  const sampleCount = accuracy.sample_count ?? 0;
  const evalCount = pred.direction_eval_count ?? accuracy.eval_count;
  const spot = artifact.spot;
  const expected = pred.expected_return_pct;
  const directionView = String(pred.direction_view || pred.view || "neutral");
  const direction = readDirectionConfidence(directionConf, directionView);
  const lowDirectionConf = direction.modest;
  const directionReturnConflict =
    expected != null &&
    Number.isFinite(expected) &&
    ((directionView.includes("bull") && expected < -0.15) ||
      (directionView.includes("bear") && expected > 0.15));
  const targetLevel =
    spot != null && expected != null && Number.isFinite(spot) && Number.isFinite(expected)
      ? spot * (1 + expected / 100)
      : null;

  // The rate is walk-forward when there is one; the MAE is always the live ledger's, and says so. A ledger rate
  // says its own span: it can differ from the matured count's (all time) beside it.
  const ledgerLine =
    sampleCount > 0
      ? `Live ledger · ${sampleCount} matured forecasts (all horizons) · MAE ${ledger.mae != null ? `${ledger.mae.toFixed(2)}%` : "—"} (${ledger.maeSpan}${ledger.zeroMae != null ? `; forecasting no move: ${ledger.zeroMae.toFixed(2)}%` : ""})${walkForwardHit == null && ledger.hitRate != null ? ` · hit rate (${ledger.hitSpan}${ledger.hitCalls != null ? `, on ${ledger.hitCalls} directional calls` : ""}${ledger.upRate != null ? `; market rose in ${Math.round(ledger.upRate * 100)}% of them` : ""}${ledger.evidence ? `; ${ledger.evidence}` : ""})` : ""}${ledger.notGraded ? ` · ${ledger.notGraded}` : ""}`
      : null;
  const walkForwardLine =
    walkForwardHit != null && evalCount != null && Number(evalCount) > 0
      ? `Walk-forward OOS (macro model only, not the full headline) · ${evalCount} eval rows${naiveBaseline(walkForwardHit, accuracy.outcome_up_rate_walk_forward)}${accuracy.walk_forward_independent_calls != null ? `; ${evidenceText(accuracy.walk_forward_independent_calls, accuracy.walk_forward_direction_ci_low, accuracy.walk_forward_direction_ci_high)}` : ""}`
      : null;
  // The headline's own replayed score, only for the horizon it was measured at; says what it could not replay.
  const headlineWf = accuracy.headline_walk_forward;
  const headlineWfLine =
    headlineWf?.direction_hit_rate != null && headlineWf.horizon_days === targetDays
      ? `Headline walk-forward: ${Math.round(headlineWf.direction_hit_rate * 100)}% of ${headlineWf.direction_calls} directional calls${naiveBaseline(headlineWf.direction_hit_rate, headlineWf.up_rate)}${headlineWf.independent_calls != null ? `; ${evidenceText(headlineWf.independent_calls, headlineWf.direction_ci_low, headlineWf.direction_ci_high)}` : ""}${headlineWf.hybrid_eval_count != null ? ` (stock-by-stock part on ${headlineWf.hybrid_eval_count} of ${headlineWf.eval_count} days)` : ""}; agent debate and overnight gap not scored`
      : null;
  const accuracySub =
    [headlineWfLine, walkForwardLine, ledgerLine].filter(Boolean).join(" · ") || "Forecasts need horizon to mature; calibration runs nightly";

  // Only worth a line when label-only headlines are in the pool: then the one hit rate mixes two kinds of number.
  const byBasis = accuracy.by_headline_basis ?? {};
  const basisSplit = byBasis.no_model_edge
    ? Object.entries(byBasis)
        .map(([basis, m]) => {
          const name = basis === "no_model_edge" ? "no model view" : basis;
          const hit = m.direction_hit_rate != null ? `${Math.round(m.direction_hit_rate * 100)}% hit` : "hit —";
          const miss = m.mae_pct != null ? `MAE ${m.mae_pct.toFixed(2)}%` : "MAE —";
          const calls = m.direction_sample_count != null ? ` on ${m.direction_sample_count} directional calls` : "";
          return `${name}: ${hit}${calls}, ${miss} (${m.sample_count})`;
        })
        .join(" · ")
    : null;

  const regimeSub = [
    regime.india_vix != null ? `VIX ${regime.india_vix.toFixed(2)}` : null,
    regime.trend_20d ? `20d ${regime.trend_20d}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const momentumCov = pred.momentum_coverage;
  const lowMomentum =
    momentumCov != null &&
    momentumCov.total != null &&
    momentumCov.total > 0 &&
    momentumCov.coverage_pct != null && // an unreported coverage is unknown, not 0%
    momentumCov.coverage_pct < 50;

  const signals = artifact.constituent_signals;
  const hasBottomUp = bottomUpHasInputs(signals);
  const withSentiment = signals?.length ? signals.filter((s) => s.sentiment_score != null).length : null;

  const constituentsAgeDays = artifact.constituents_as_of
    ? (Date.now() - new Date(artifact.constituents_as_of).getTime()) / (24 * 60 * 60 * 1000)
    : null;
  const constituentsStale = constituentsAgeDays != null && constituentsAgeDays > 3;
  // 3 calendar days, as for constituents: a Friday run is still current on Monday.
  const forecastAgeDays = artifact.as_of ? (Date.now() - new Date(artifact.as_of).getTime()) / (24 * 60 * 60 * 1000) : null;
  const forecastStale = !isReplayRun(artifact) && forecastAgeDays != null && forecastAgeDays > 3;

  return (
    <div className="space-y-2">
      {artifact.spot_error ? (
        <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-[11px] text-red-800 dark:text-red-300">
          Live Nifty spot unavailable — {artifact.spot_error}. Re-login INDmoney in{" "}
          <a
            href={tradeUiDeepLink("openalgo")}
            target="_blank"
            rel="noreferrer"
            className="font-medium underline underline-offset-2"
          >
            OpenAlgo
          </a>{" "}
          then run analysis again.
        </div>
      ) : null}
      {artifact.newer_run_failed ? (
        <div
          role="alert"
          data-testid="newer-run-failed"
          className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-[11px] text-red-800 dark:text-red-300"
        >
          The run at {formatIst(artifact.newer_run_failed.at)} failed:{" "}
          {artifact.newer_run_failed.error.replace(/^no_live_spot:\s*/, "no live price (the INDmoney token usually expired): ")}
          . Showing the forecast from {artifact.as_of ? formatIst(artifact.as_of) : "an earlier run"}.
        </div>
      ) : null}
      {artifact.warnings?.length ? (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200">
          <p className="font-semibold">Run completed with warnings:</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            {artifact.warnings.map((warning, idx) => (
              <li key={idx}>{warning}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {artifact.as_of ? (
        <p className="text-[10px] text-muted-foreground">
          Pipeline snapshot {formatIst(artifact.as_of)}
          {forecastStale ? (
            <span className="font-semibold text-amber-700 dark:text-amber-400" data-testid="stale-forecast">
              {` (${Math.floor(forecastAgeDays!)}d old: its spot and target are not current, run analysis)`}
            </span>
          ) : null}
          {artifact.spot_source ? ` · spot source: ${artifact.spot_source}` : ""}
          {artifact.constituents_as_of ? (
            <span className={constituentsStale ? "text-amber-700 dark:text-amber-400" : undefined}>
              {" · constituents as of "}
              {formatIst(artifact.constituents_as_of)}
              {constituentsStale
                ? ` (${Math.floor(constituentsAgeDays!)}d old — refresh for current signals)`
                : ""}
            </span>
          ) : null}
        </p>
      ) : null}
      {pred.headline_basis === "no_model_edge" ? (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200" data-testid="no-model-edge">
          No model view: the macro model has no out-of-sample edge over a zero forecast, so this headline is not a model
          forecast. The macro factors and the flow-regime rule are context only. It is the constituent roll-up plus the news and scenario overlays
          {pred.reconciled_with_scenarios && pred.raw_expected_return_pct != null && pred.scenario_anchor_return_pct != null
            ? `, pulled 75% toward the hand-set scenario table (before ${formatSignedPercent(pred.raw_expected_return_pct)}, anchor ${formatSignedPercent(pred.scenario_anchor_return_pct)}, final ${formatSignedPercent(pred.expected_return_pct)})`
            : ""}
          . Read it as a scenario view, not a prediction.
        </div>
      ) : null}
      {pred.headline_basis !== "no_model_edge" &&
      pred.reconciled_with_scenarios &&
      pred.raw_expected_return_pct != null &&
      pred.scenario_anchor_return_pct != null ? (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200">
          Headline blended with event scenarios (25% Ridge model · 75% scenario anchor). Ridge raw{" "}
          {formatSignedPercent(pred.raw_expected_return_pct)} → anchor {formatSignedPercent(pred.scenario_anchor_return_pct)} → final{" "}
          {formatSignedPercent(pred.expected_return_pct)}. Macro attribution reflects the reconciled headline.
        </div>
      ) : null}
      {pred.debate_merged && pred.debate?.expected_return_pct != null ? (
        <div className="rounded-lg border border-violet-500/30 bg-violet-500/10 px-3 py-2 text-[11px] text-violet-950 dark:text-violet-200" data-testid="debate-blend">
          Headline includes agent debate blend (60% debate · 40% quant). The debate{" "}
          {pred.provenance?.debate_as_of ? `of ${String(pred.provenance.debate_as_of).slice(0, 10)} ` : ""}stated{" "}
          {formatSignedPercent(pred.debate.expected_return_pct)}
          {pred.debate.view ? ` (view ${pred.debate.view})` : ""}. Quant-only return was{" "}
          {formatSignedPercent(pred.quant?.expected_return_pct)}; displayed {formatSignedPercent(pred.expected_return_pct)}. Equation
          card shows quant macro coefficients.
        </div>
      ) : pred.debate_merged && !pred.debate ? (
        <div className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground" data-testid="debate-unrecorded">
          An agent debate was merged into this headline; this artifact does not record its figures (run analysis again to see them).
        </div>
      ) : pred.debate_merged ? (
        <div className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground" data-testid="debate-no-figure">
          An agent debate was read{pred.provenance?.debate_as_of ? ` (${String(pred.provenance.debate_as_of).slice(0, 10)})` : ""}
          {pred.debate?.view ? `, view ${pred.debate.view}` : ""}, but it stated no return figure: the headline return is the quant value
          {pred.provenance?.direction === "debate" ? " (its confidence blends into the direction)" : ""}.
        </div>
      ) : null}
      {pred.model_missing_features?.length ? (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200" data-testid="missing-features">
          {pred.model_missing_features.length} model input{pred.model_missing_features.length === 1 ? " was" : "s were"} missing from this
          snapshot and read at the training mean (no effect from them):{" "}
          {pred.model_missing_features.join(", ")}.
        </div>
      ) : null}
      {pred.model_out_of_distribution?.length ? (
        <div className="rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[11px] text-red-800 dark:text-red-300" data-testid="out-of-range-features">
          {pred.model_out_of_distribution.length} model input{pred.model_out_of_distribution.length === 1 ? " is" : "s are"} far outside
          anything the model was trained on (a wrong unit or a broken feed): the macro figure is an extrapolation.{" "}
          {pred.model_out_of_distribution.map((o) => `${o.feature} (${o.z} standard deviations)`).join(", ")}.
        </div>
      ) : null}
      {lowMomentum ? (
        <div className="rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[11px] text-red-800 dark:text-red-300">
          Bottom-up momentum missing for {(momentumCov?.total ?? 0) - (momentumCov?.with_momentum ?? 0)}/{momentumCov?.total ?? 0}{" "}
          constituents
          {withSentiment === 0
            ? " and none has sentiment: the bottom-up block has no inputs."
            : ` — forecast leans on sentiment only${withSentiment != null ? ` (${withSentiment} of ${signals!.length} have it)` : ""}.`}{" "}
          Run full analysis to refresh price momentum.
        </div>
      ) : null}
      {pred.sign_conflict ? (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200">
          Macro Ridge and scenario anchor disagree on direction — forecast held neutral with reduced confidence.
        </div>
      ) : null}
      {pred.data_quality_warning?.message ? (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200">
          {pred.data_quality_warning.message}
          {pred.data_quality_warning.min_pct != null
            ? ` (${pred.data_quality_warning.min_pct}% vs ${pred.data_quality_warning.threshold_pct ?? 90}% gate).`
            : "."}
          {pred.data_quality_warning.macro_trust_multiplier != null
            ? ` Macro Ridge weight ×${pred.data_quality_warning.macro_trust_multiplier}.`
            : null}
        </div>
      ) : null}
      {pred.flow_coverage && !pred.data_quality_warning?.message ? (
        <div
          className={
            pred.flow_coverage.passes_gate
              ? "rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground"
              : "rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200"
          }
        >
          FII/DII/PCR flow coverage{" "}
          {pred.flow_coverage.min_pct != null ? `${pred.flow_coverage.min_pct}%` : "—"}
          {pred.flow_coverage.passes_gate ? " — gate pass (full macro trust)." : " — below gate."}
        </div>
      ) : null}
      {pred.cause_stress_index != null &&
      Number(pred.cause_stress_index) >= 60 &&
      (pred.cause_stress_label === "elevated" || pred.cause_stress_label === "event_driven") ? (
        <div className="rounded-lg border border-orange-500/35 bg-orange-500/10 px-3 py-2 text-[11px] text-orange-950 dark:text-orange-200">
          Cause stress elevated ({Math.round(Number(pred.cause_stress_index))}/100
          {pred.cause_stress_label ? ` · ${String(pred.cause_stress_label).replace(/_/g, " ")}` : ""}). News/vol
          regime may invalidate a stale forecast — run full analysis or check Track Scoreboard before acting.
        </div>
      ) : null}
      {targetDays !== horizonDays ? (
        <div className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200">
          The stored forecast is for {targetDays} days, not the {horizonDays} days requested. Run full analysis for a{" "}
          {horizonDays}-day forecast.
        </div>
      ) : null}
      {directionReturnConflict && !pred.sign_conflict ? (
        <div data-testid="direction-return-conflict" className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200">
          The direction call ({directionView}) and the expected return ({formatSignedPercent(expected)}) point opposite
          ways: treat this forecast with caution.
        </div>
      ) : null}

      {lowDirectionConf && !pred.sign_conflict ? (
        <div className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200">
          Calibrated direction confidence is modest (
          {direction.value != null ? `${Math.round(direction.value * 100)}%` : "—"}) — raw model score{" "}
          {modelDirectionScore != null ? `${Math.round(Number(modelDirectionScore) * 100)}%` : "—"} is capped to
          {walkForwardHit != null ? `walk-forward OOS hit rate of the macro model (${Math.round(Number(walkForwardHit) * 100)}%)` : "the calibrated hit rate"}, or lower when the headline's own walk-forward supports less.
        </div>
      ) : null}
      {/* Columns follow this column's width, not the viewport: the activity panel narrows it. */}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(11rem,100%),1fr))] gap-3">
        <StatCard
        label={`${targetDays}d target (Nifty)`}
        value={formatNumber(targetLevel, { maximumFractionDigits: 0 })}
        sub={`${formatSignedPercent(expected)} from spot ${formatNumber(spot, { maximumFractionDigits: 0 })}`}
        tone={viewTone(view)}
        flash={flashReturn}
      />
      <StatCard
        label="Expected range"
        value={`${formatNumber(range.low, { maximumFractionDigits: 0 })} – ${formatNumber(range.high, { maximumFractionDigits: 0 })}`}
        sub={`Index points at horizon · ${bandSourceLabel(range)}${range.band_source === "walk_forward_oos" ? rangeHeldLabel(accuracy) : ""}`}
      />
      <StatCard
        label="Model direction score"
        value={
          modelDirectionScore != null && Number.isFinite(Number(modelDirectionScore))
            ? `${Math.round(Number(modelDirectionScore) * 100)}%`
            : "—"
        }
        sub="Raw chance Nifty rises, before OOS calibration"
      />
      <StatCard
        label="Direction confidence"
        value={direction.value != null ? `${Math.round(direction.value * 100)}%` : "—"}
        sub={direction.meaning}
      />
      <StatCard
        label="Range band (± half-width)"
        value={halfWidth != null && Number.isFinite(Number(halfWidth)) ? `±${Number(halfWidth).toFixed(2)}%` : "—"}
        sub={
          pred.bottom_up_return_pct != null || pred.macro_delta_pct != null
            ? `Bottom-up ${hasBottomUp ? formatSignedPercent(pred.bottom_up_return_pct) : "no inputs"} · Macro + overlays ${formatSignedPercent(pred.macro_delta_pct)}`
            : undefined
        }
      />
      <StatCard
        label={walkForwardHit != null ? "Direction accuracy (OOS)" : "Direction accuracy (live ledger)"}
        value={hitRate != null && Number.isFinite(Number(hitRate)) ? `${Math.round(Number(hitRate) * 100)}%` : "—"}
        sub={basisSplit ? `${accuracySub} · Ledger by basis: ${basisSplit}` : accuracySub}
      />
      <StatCard
        label="Regime"
        value={String(regime.label || regime.regime || "—").replace(/_/g, " ")}
        sub={regimeSub || undefined}
        tone={viewTone(String(regime.label || ""))}
        />
      </div>
      <NewsInfluence lines={artifact.news_influence} />
    </div>
  );
}
