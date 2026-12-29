import { describe, expect, it } from "vitest";
import { readDirectionConfidence } from "../directionConfidence";

describe("direction_confidence is P(up)", () => {
  it("reads a strong bearish call as strong, not as 20% confidence", () => {
    const r = readDirectionConfidence(0.2, "bearish");
    expect(r.value).toBeCloseTo(0.8);
    expect(r.modest).toBe(false);
  });

  it("keeps a near-even call modest either way, and an absent one blank", () => {
    expect(readDirectionConfidence(0.47, "bearish").modest).toBe(true);
    expect(readDirectionConfidence(0.53, "bullish")).toMatchObject({ value: 0.53, modest: true });
    expect(readDirectionConfidence(null, "bullish")).toMatchObject({ value: null, modest: false });
  });
});
