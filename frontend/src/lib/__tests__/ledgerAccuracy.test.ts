import { describe, expect, it } from "vitest";
import { ledgerAccuracy } from "../ledgerAccuracy";

describe("ledger accuracy spans", () => {
  it("names the window in days, and all settled when the window is empty", () => {
    expect(ledgerAccuracy({ mae_14d_pct: 3, mae_pct: 2, window_days: 14 })).toMatchObject({ mae: 3, maeSpan: "last 14 days" });
    expect(ledgerAccuracy({ mae_pct: 2, direction_hit_rate: 0.5 })).toMatchObject({
      mae: 2, maeSpan: "all settled", hitRate: 0.5, hitSpan: "all settled",
    });
  });
});
