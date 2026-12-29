import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: { ...actual.api, getKnowledgeFactor: vi.fn(), getIndexPredictionJobs: vi.fn(), getIndexPlaygroundContext: vi.fn(), simulateIndexPrediction: vi.fn() },
  };
});
vi.mock("@/components/prediction/FactorImpactInteractiveChart", () => ({ FactorImpactInteractiveChart: () => null }));

import { api, type IndexPredictionArtifact } from "@/lib/api";
import { CauseAttributionPanel } from "../CauseAttributionPanel";
import { ConstituentDrivers } from "../ConstituentDrivers";
import { FactorImpactWorkbench } from "../FactorImpactWorkbench";
import { FactorPedagogyLink } from "../FactorPedagogyLink";
import { NewsImpactPanel } from "../NewsImpactPanel";
import { PredictionSummary } from "../PredictionSummary";

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const art = (x: object) => x as unknown as IndexPredictionArtifact;

describe("prediction panel seams", () => {
  it("drops a factor explanation that answers after the factor changed", async () => {
    let answer: (v: unknown) => void = () => {};
    mocked.getKnowledgeFactor.mockReturnValue(new Promise((r) => (answer = r)));
    const { rerender } = render(<FactorPedagogyLink factorKey="oil_brent" label="Brent" />);
    fireEvent.click(screen.getByRole("button"));
    rerender(<FactorPedagogyLink factorKey="usd_inr" label="USD/INR" />);
    await act(async () => answer({ found: true, pedagogy: { summary: "About crude oil" } }));
    fireEvent.click(screen.getByRole("button"));
    expect(screen.queryByText("About crude oil")).toBeNull();
  });

  it("shocks the factor a headline names even when the model did not rank it", async () => {
    mocked.getIndexPlaygroundContext.mockResolvedValue({
      context: { headlines: [{ id: "h1", title: "Rupee slides", primary_factor: "usd_inr_momentum_5d", suggested_shock_pct: 2 }], events: [] },
    });
    mocked.simulateIndexPrediction.mockResolvedValue({ status: "ok", simulation: { expected_return_pct: 1 } });
    const { container } = render(
      <FactorImpactWorkbench artifact={art({ spot: 25000, as_of: "seam", factor_explanation: { contributors: [{ factor: "oil_brent" }] } })} horizonDays={14} />,
    );
    fireEvent.click(await screen.findByText("Rupee slides"));
    expect(container.querySelector("select")!.value).toBe("usd_inr_momentum_5d");
    await vi.waitFor(() => expect(mocked.simulateIndexPrediction).toHaveBeenCalledWith(expect.objectContaining({ primary_factor: "usd_inr_momentum_5d" })));
  });

  it("offers no show-rejected control on pushed news, which it could not honour", () => {
    mocked.getIndexPredictionJobs.mockResolvedValue({});
    render(<NewsImpactPanel horizonDays={14} externalReport={null} />);
    expect(screen.queryByText("Show rejected", { selector: "label" })).toBeNull();
  });

  it("does not call a high confidence modest when direction and return disagree", () => {
    render(<PredictionSummary artifact={art({ spot: 25000, prediction: { direction_view: "bullish", direction_confidence: 0.85, expected_return_pct: -1 } })} />);
    expect(screen.getByTestId("direction-return-conflict")).toBeInTheDocument();
    expect(screen.queryByText(/confidence is modest/)).toBeNull();
  });

  it("describes channel attribution as the model contributions it is", () => {
    render(<CauseAttributionPanel artifact={art({ prediction: { channel_attribution: { energy_pct: 0.2 } } })} />);
    expect(screen.queryByText(/forecast lab/)).toBeNull();
  });

  it("keeps a page of rows when a rerun returns fewer constituents", () => {
    const signals = (n: number) => Array.from({ length: n }, (_, i) => ({ symbol: `S${i}` }));
    const { rerender } = render(<ConstituentDrivers signals={signals(50)} />);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    rerender(<ConstituentDrivers signals={signals(10)} />);
    expect(screen.getByText("S0")).toBeInTheDocument();
  });
});
