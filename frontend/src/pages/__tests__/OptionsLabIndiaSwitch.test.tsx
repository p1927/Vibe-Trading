import "@/tests/isolateAnalysisState";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { OptionsLab } from "../OptionsLab";

vi.mock("@/lib/api", () => ({ api: { analyzeOptionsPayoff: vi.fn(() => new Promise(() => {})), getTradeExecutionMode: vi.fn(() => new Promise(() => {})) } }));
vi.mock("@/components/options/StrategyBuilder", () => ({ StrategyBuilder: () => null }));
vi.mock("@/components/options/OptionsChainTable", () => ({ OptionsChainTable: () => null }));
vi.mock("@/components/options/IndiaStrategyPanel", () => ({ IndiaStrategyPanel: () => null }));
vi.mock("@/components/options/IndiaPopOverlayPanel", () => ({ IndiaPopOverlayPanel: () => null }));
vi.mock("@/components/options/OptionsLedgerMissesPanel", () => ({ OptionsLedgerMissesPanel: () => null }));
vi.mock("@/components/options/VolatilitySurfaceGrid", () => ({ VolatilitySurfaceGrid: () => null }));
vi.mock("@/components/charts/OptionsScenarioMatrix", () => ({ OptionsScenarioMatrix: () => null }));
vi.mock("@/components/charts/OptionsPayoffChart", () => ({ OptionsPayoffChart: () => null }));
vi.mock("@/components/options/IndiaUnderlyingSelect", () => ({
  IndiaUnderlyingSelect: ({ onChange }: { onChange: (v: string) => void }) => (
    <button onClick={() => onChange("BANKNIFTY")}>pick BANKNIFTY</button>
  ),
}));

it("an underlying switch reaches the selector panel, which copies it only on mount", () => {
  render(<OptionsLab />, { wrapper: MemoryRouter });
  fireEvent.change(screen.getByRole("combobox", { name: "Market" }), { target: { value: "india_equity" } });
  expect(screen.getByDisplayValue("NIFTY")).toBeInTheDocument();
  fireEvent.click(screen.getByText("pick BANKNIFTY"));
  expect(screen.getByDisplayValue("BANKNIFTY")).toBeInTheDocument();
  expect(screen.queryByDisplayValue("NIFTY")).not.toBeInTheDocument();
});
