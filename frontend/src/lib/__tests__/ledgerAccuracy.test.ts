import { describe, expect, it } from "vitest";
import { ledgerAccuracy } from "../ledgerAccuracy";

describe("ledger accuracy spans", () => {
  it("names the window in days, and all settled when the window is empty", () => {
    expect(ledgerAccuracy({ mae_14d_pct: 3, mae_pct: 2, window_days: 14 })).toMatchObject({ mae: 3, maeSpan: "last 14 days" });
    expect(ledgerAccuracy({ mae_pct: 2, direction_hit_rate: 0.5 })).toMatchObject({
      mae: 2, maeSpan: "all settled", hitRate: 0.5, hitSpan: "all settled",
    });
  });

  it("takes each baseline from the same span as the number beside it", () => {
    const a = { mae_14d_pct: 3, direction_hit_rate: 0.5, outcome_up_rate: 0.2, outcome_up_rate_14d: 0.9, mae_zero_pct: 1, mae_zero_14d_pct: 4 };
    expect(ledgerAccuracy(a)).toMatchObject({ upRate: 0.2, zeroMae: 4 });
  });
});
