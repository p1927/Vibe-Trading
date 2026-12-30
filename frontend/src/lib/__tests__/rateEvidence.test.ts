import { describe, expect, it } from "vitest";
import { evidenceText, ledgerAccuracy, oneSideRate } from "@/lib/ledgerAccuracy";

describe("what stands behind a direction rate", () => {
  it("states the separate windows, their range and when it could be chance", () => {
    expect(evidenceText(4, 0.3, 0.95)).toBe("4 separate windows, 95% range 30%–95%, could be chance");
    expect(evidenceText(40, 0.55, 0.8)).toBe("40 separate windows, 95% range 55%–80%");
    expect(evidenceText(null, null, null)).toBe("");
  });
  it("shows the one-side baseline, and a dash when unknown", () => {
    expect(oneSideRate(0.4)).toBe("60%");
    expect(oneSideRate(null)).toBe("—");
  });
  it("takes the evidence of the span it shows and names what is not graded", () => {
    const a = ledgerAccuracy({
      direction_hit_rate_14d: 1,
      direction_independent_count: 9,
      direction_independent_count_14d: 1,
      overdue_ungraded_count: 2,
    });
    expect(a.evidence).toBe("1 separate window");
    expect(a.notGraded).toContain("2 past their date");
  });
});
