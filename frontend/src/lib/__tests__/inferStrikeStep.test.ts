import { describe, expect, it } from "vitest";
import { inferStrikeStep } from "@/lib/tradePlanLegs";

describe("inferStrikeStep", () => {
  it("is the listed step for an index, not the width of the plan's spread", () => {
    const legs = [{ strike: 24050 }, { strike: 24350 }] as never;
    expect(inferStrikeStep("NIFTY", legs)).toBe(50);
    expect(inferStrikeStep("RELIANCE", legs)).toBe(300);
  });
});
