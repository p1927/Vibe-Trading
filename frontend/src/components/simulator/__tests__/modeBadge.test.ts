import { describe, expect, it } from "vitest";
import { modeBadge } from "../SimulatorLiveIndexPanel";

describe("modeBadge", () => {
  it("labels a replay quote even without a replay toggle", () => {
    expect(modeBadge(false, "simulator", null, null)).toEqual({ label: "REPLAY", live: false });
  });
  it("does not say live before any price source is known", () => {
    expect(modeBadge(false, undefined, null, null)).toEqual({ label: "SOURCE UNKNOWN", live: false });
    expect(modeBadge(false, "openalgo", true, null).live).toBe(true);
  });
});
