import { describe, expect, it } from "vitest";
import { triggerToWorkbenchState } from "@/lib/factorEventMapping";

describe("triggerToWorkbenchState", () => {
  it("leaves the slider at 0 when there is no calibrated shock (D64)", () => {
    expect(triggerToWorkbenchState({ id: "a", label: "RBI", suggested_shock_pct: null }).shockPct).toBe(0);
    expect(triggerToWorkbenchState({ id: "b", label: "x", suggested_shock_pct: 2.5 }).shockPct).toBe(2.5);
  });
});
