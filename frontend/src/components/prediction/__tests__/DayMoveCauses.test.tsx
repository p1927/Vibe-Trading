import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DayMoveCauses } from "../DayMoveCauses";

describe("DayMoveCauses", () => {
  it("labels the heuristic ordering value as a ranking score, not a probability", () => {
    render(<DayMoveCauses causalHypotheses={[{ title: "FII selling", confidence: 0.55 }]} />);
    expect(screen.getByText("Ranking score 0.55")).toBeInTheDocument();
    expect(screen.queryByText(/%/)).toBeNull();
  });
});
