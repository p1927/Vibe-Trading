import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import type { IndexPredictionArtifact } from "@/lib/api";
import { bandSourceLabel, naiveBaseline, PredictionSummary, rangeHeldLabel } from "../PredictionSummary";

// Shapes recorded from the real hub artifact (2026-10-12 run) and the predictor's D401/D410 additions.
const base = {
  spot: 22363.35,
  as_of: "2026-10-12T09:56:54+00:00",
  prediction: {
    expected_return_pct: 1.406,
    range: { low: 22483, high: 22872, confidence: 0.35 },
    quant: { expected_return_pct: 1.3444 },
  },
} as unknown as IndexPredictionArtifact;

const withPred = (extra: Record<string, unknown>) =>
  ({ ...base, prediction: { ...base.prediction, ...extra } }) as unknown as IndexPredictionArtifact;
const text = (a: IndexPredictionArtifact) => render(<PredictionSummary artifact={a} />).container.textContent ?? "";

describe("PredictionSummary band", () => {
  it("never shows the ridge R2 clamp (range.confidence) as the band", () => {
    const t = text(base);
    expect(t).not.toContain("35%");
    expect(t).toContain("Range band (± half-width)");
    expect(t).toContain("width not recorded");
  });

  it("shows the recorded half-width and calls 80% a target, not a promise", () => {
    const t = text(withPred({ range: { low: 21000, high: 23000, half_width_pct: 4.26, band_source: "walk_forward_oos" } }));
    expect(t).toContain("±4.26%");
    expect(t).toContain("80% target");
  });

  it("says how often the band held once there are enough matured forecasts", () => {
    expect(rangeHeldLabel({ range_held_rate: 0.63, range_sample_count: 30 })).toBe(" · held 63% of 30 past forecasts");
    expect(rangeHeldLabel({ range_held_rate: 1, range_sample_count: 9 })).toBe("");
    expect(rangeHeldLabel(undefined)).toBe("");
  });

  it("a prior width is called a prior, not a measurement", () => {
    expect(bandSourceLabel({ half_width_pct: 4.26, band_source: "prior" })).toContain("prior");
    expect(text(withPred({ range: { low: 1, high: 2, half_width_pct: 4.26, band_source: "prior" } }))).toContain("not measured");
  });
});

describe("a headline with no macro model behind it", () => {
  const blended = { reconciled_with_scenarios: true, raw_expected_return_pct: -2.79, scenario_anchor_return_pct: 0, expected_return_pct: -0.7 };

  it("says there is no model view and does not call the overlay figure a Ridge number", () => {
    const t = text(withPred({ ...blended, headline_basis: "no_model_edge" }));
    expect(t).toContain("No model view");
    expect(t).toContain("pulled 75% toward the hand-set scenario table");
    expect(t).not.toContain("25% Ridge model");
  });

  it("a model-backed or unlabelled headline keeps the old blend banner and no warning", () => {
    for (const basis of ["model", undefined]) {
      const t = text(withPred({ ...blended, headline_basis: basis }));
      expect(t).not.toContain("No model view");
      expect(t).toContain("25% Ridge model");
    }
  });
});

describe("variants the first fix did not think of", () => {
  it("a band source this page does not know is named, not reported as 'not recorded'", () => {
    expect(bandSourceLabel({ band_source: "walk_forward_oos_v2" })).toBe("band source: walk_forward_oos_v2");
  });

  it("a non-finite half-width is a dash, never ±NaN%", () => {
    const t = text(withPred({ range: { low: 1, high: 2, half_width_pct: Number.NaN, band_source: "prior" } }));
    expect(t).not.toContain("NaN");
    expect(t).toContain("Range band (± half-width)—");
  });

  it("an artifact that merged a debate but stored no debate block does not claim a blend or 'no figure'", () => {
    const t = text(withPred({ debate_merged: true }));
    expect(t).toContain("does not record its figures");
    expect(t).not.toContain("60% debate");
    expect(t).not.toContain("stated no return figure");
  });

  it("no merged debate, no missing inputs: none of the banners", () => {
    const t = text(base);
    expect(t).not.toContain("debate");
    expect(t).not.toContain("missing from this");
  });
});

describe("PredictionSummary model inputs and debate", () => {
  it("lists the inputs the snapshot lacked (D410)", () => {
    const off = text(withPred({ model_out_of_distribution: [{ feature: "nifty_supertrend", z: -785 }] }));
    expect(off).toContain("nifty_supertrend (-785 standard deviations)");
    const t = text(withPred({ model_missing_features: ["nifty_dividend_yield", "hyg"] }));
    expect(t).toContain("2 model inputs were missing");
    expect(t).toContain("nifty_dividend_yield, hyg");
    expect(text(withPred({ model_missing_features: [] }))).not.toContain("missing from this");
  });

  it("claims the 60/40 blend only when the debate stated a return, and shows its date and figure", () => {
    const t = text(withPred({ debate_merged: true, debate: { expected_return_pct: 7.9, view: "bearish" }, provenance: { debate_as_of: "2026-07-23T21:48:47Z" } }));
    expect(t).toContain("60% debate");
    expect(t).toContain("of 2026-07-23");
    expect(t).toContain("+7.90%");
  });

  it("a debate with no stated figure does not claim a blend", () => {
    const t = text(withPred({ debate_merged: true, debate: { expected_return_pct: null, view: "bearish" }, provenance: { direction: "quant" } }));
    expect(t).not.toContain("60% debate");
    expect(t).toContain("stated no return figure");
  });
});

describe("a stored forecast for another horizon", () => {
  it("is labelled with its own horizon and says so", () => {
    const t = text({ ...base, horizon: { days: 7 } } as IndexPredictionArtifact);
    expect(t).toContain("7d target (Nifty)");
    expect(t).toContain("stored forecast is for 7 days, not the 14 days requested");
    expect(text({ ...base, horizon: { days: 14 } } as IndexPredictionArtifact)).not.toContain("stored forecast is for");
  });
});

describe("accuracy split by headline basis", () => {
  const withBasis = (by_headline_basis: object) =>
    ({ ...base, accuracy: { sample_count: 3, by_headline_basis } }) as unknown as IndexPredictionArtifact;

  it("shows both pools once label-only headlines have settled", () => {
    const t = text(withBasis({
      model: { sample_count: 2, direction_hit_rate: 0.5, mae_pct: 1.2 },
      no_model_edge: { sample_count: 1, direction_hit_rate: null, mae_pct: 2 },
    }));
    expect(t).toContain("model: 50% hit, MAE 1.20% (2)");
    expect(t).toContain("no model view: hit —, MAE 2.00% (1)");
    expect(text(withBasis({ model: { sample_count: 3 } }))).not.toContain("Ledger by basis");
  });
});

describe("an old stored forecast", () => {
  it("says its spot and target are not current", () => {
    expect(text(base)).toContain("d old: its spot and target are not current"); // as_of 2026-10-12 is long past
    expect(text({ ...base, as_of: new Date().toISOString() } as IndexPredictionArtifact)).not.toContain("not current");
  });
});

describe("PredictionSummary walk-forward hit rate", () => {
  it("says it scores the macro model only, not the headline", () => {
    const t = text({ ...base, accuracy: { direction_hit_rate_walk_forward: 0.55, eval_count: 120 } } as IndexPredictionArtifact);
    expect(t).toContain("macro model only");
  });
});

describe("PredictionSummary headline walk-forward", () => {
  const artifact = (horizon_days: number) =>
    ({
      ...base,
      horizon: { days: 14 },
      accuracy: {
        headline_walk_forward: { direction_hit_rate: 0.5, direction_calls: 80, eval_count: 90, hybrid_eval_count: 12, horizon_days },
      },
    }) as unknown as IndexPredictionArtifact;

  it("shows the headline's score with what it covers", () => {
    const t = text(artifact(14));
    expect(t).toContain("Headline walk-forward: 50% of 80 directional calls");
    expect(t).toContain("stock-by-stock part on 12 of 90 days");
    expect(t).toContain("overnight gap not scored");
  });

  it("is not shown beside a forecast of another horizon", () => {
    expect(text(artifact(5))).not.toContain("Headline walk-forward");
  });
});

describe("the direction rate beside its naive baseline", () => {
  it("names what always calling the commoner side scores, and says when the model is no better", () => {
    expect(naiveBaseline(0.62, 0.46)).toBe(" (always saying down: 54%)");
    expect(naiveBaseline(0.48, 0.48)).toBe(" (always saying down: 52%, no better)");
    expect(naiveBaseline(0.55, 0.55)).toBe(" (always saying up: 55%, no better)");
    expect(naiveBaseline(0.55, null)).toBe("");
  });
});
