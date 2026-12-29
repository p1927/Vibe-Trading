import { describe, expect, it } from "vitest";
import { ApiError, orderOutcomeUnknown } from "@/lib/api";
import { formatLegLine } from "@/lib/tradePlanLegs";

describe("orderOutcomeUnknown", () => {
  it("is set only when the basket may be live", () => {
    expect(orderOutcomeUnknown(new ApiError("timeout", 0))).toContain("unknown");
    expect(orderOutcomeUnknown(new ApiError("Order outcome unknown, check the order book: x", 502))).toContain("check the order book");
    expect(orderOutcomeUnknown(new ApiError("OpenAlgo request failed: refused", 502))).toBeNull();
    expect(orderOutcomeUnknown(new Error("boom"))).toBeNull();
  });

  it("never states an unknown premium as zero", () => {
    expect(formatLegLine({ symbol: "X", price: 0 } as never)).not.toContain("₹");
    expect(formatLegLine({ symbol: "X", price: 12 } as never)).toContain("₹12");
  });
});
