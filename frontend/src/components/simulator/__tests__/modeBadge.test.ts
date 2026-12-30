import { describe, expect, it } from "vitest";
import { modeBadge } from "../SimulatorLiveIndexPanel";

describe("modeBadge", () => {
  it("does not say live before any price source is known", () => {
    expect(modeBadge(false, undefined, null, null)).toEqual({ label: "SOURCE UNKNOWN", live: false });
    expect(modeBadge(false, "openalgo", true, null).live).toBe(true);
  });
});
