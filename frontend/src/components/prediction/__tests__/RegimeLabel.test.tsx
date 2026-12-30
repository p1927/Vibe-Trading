import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PredictionControls } from "../PredictionControls";

vi.mock("@/components/common/ExecutionModeBadge", () => ({ ExecutionModeBadge: () => null }));

describe("PredictionControls regime", () => {
  it("says it is the regime, so it does not read as the forecast", () => {
    render(
      <PredictionControls
        horizonDays={14}
        onHorizonChange={() => {}}
        pollMs={0}
        onPollChange={() => {}}
        refreshConstituents={false}
        onRefreshConstituentsChange={() => {}}
        onRun={() => {}}
        spot={24500}
        regime="bull"
      />,
    );
    expect(screen.getByText("bull regime")).toBeTruthy();
  });
});
