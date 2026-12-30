import { describe, expect, it } from "vitest";
import type { IndexPredictionArtifact } from "@/lib/api";
import { runPredictionUiAudit } from "../predictionVerification";

const status = (artifact: Partial<IndexPredictionArtifact>, id: string, external = {}) =>
  runPredictionUiAudit(artifact as IndexPredictionArtifact, external).rows.find((r) => r.id === id)!.status;

describe("runPredictionUiAudit partial data", () => {
  it("warns, not errors, on a block that is only partly there", () => {
    expect(status({ scenarios: [{}] as never }, "scenarios")).toBe("warn");
    expect(status({}, "forecast-history", { dailyHistoryCount: 1 })).toBe("warn");
    expect(status({}, "derivatives", { derivativesSeriesCount: 5 })).toBe("warn");
    expect(status({}, "factor-timeline", { factorHistoryCount: 5 })).toBe("warn");
    // market closed: the spot is the last real close, which is not a failure
    expect(status({ spot: 24500, spot_source: "last_close:2026-12-30" }, "spot-live")).toBe("warn");
  });

  it("still errors when the thing itself is missing or failed", () => {
    expect(status({ spot: 24500, spot_source: "openalgo", spot_error: "no quote" }, "spot-live")).toBe("error");
    expect(status({}, "spot-live")).toBe("error");
    expect(status({}, "summary")).toBe("error");
    expect(status({}, "factor-playground")).toBe("error");
  });
});
