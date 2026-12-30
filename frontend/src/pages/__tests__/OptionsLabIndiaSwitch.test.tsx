import "@/tests/isolateAnalysisState";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { OptionsLab } from "../OptionsLab";
import { api } from "@/lib/api";

vi.mock("@/components/prediction/ReplayBanner", () => ({ ReplayBanner: () => null }));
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

it("prices India at the INR risk-free rate and labels the portfolio overlay INR, not the US 5% and USD", async () => {
  render(<OptionsLab />, { wrapper: MemoryRouter });
  fireEvent.change(screen.getByRole("combobox", { name: "Market" }), { target: { value: "india_equity" } });
  await waitFor(() =>
    expect(vi.mocked(api.analyzeOptionsPayoff).mock.lastCall?.[0]).toMatchObject({ risk_free_rate: 0.07, entry_spot: 24000 }),
  );
  const href = document.querySelector('a[href^="/portfolio?"]')!.getAttribute("href")!;
  const overlay = JSON.parse(new URLSearchParams(href.split("?")[1]).get("overlay")!);
  expect(overlay.rate).toBe(0.07);
  expect(overlay.legs.map((leg: { currency: string }) => leg.currency)).toEqual(["INR"]);
});

it("opens on India: INR rate, per-unit until the chain names the lot, never the US contract", async () => {
  render(<OptionsLab />, { wrapper: MemoryRouter });
  expect(screen.getByRole("combobox", { name: "Market" })).toHaveValue("india_equity");
  await waitFor(() =>
    expect(vi.mocked(api.analyzeOptionsPayoff).mock.lastCall?.[0]).toMatchObject({ entry_spot: 24000, multiplier: 1, risk_free_rate: 0.07 }),
  );
});
