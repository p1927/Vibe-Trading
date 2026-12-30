import "@/tests/isolateAnalysisState";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { OptionsLab } from "../OptionsLab";
import { api } from "@/lib/api";

// NIFTY's chain carries a lot size; the stock's does not.
const chain = (ticker: string) => ({
  ticker, underlying_ltp: 100, expiration: 0, expirations: [], calls: [], puts: [],
  ...(ticker === "NIFTY" ? { lot_size: 75 } : {}),
});
vi.mock("@/components/prediction/ReplayBanner", () => ({ ReplayBanner: () => null }));
vi.mock("@/lib/api", () => ({ api: {
  analyzeOptionsPayoff: vi.fn(() => new Promise(() => {})),
  getTradeExecutionMode: vi.fn(() => new Promise(() => {})),
  getOptionsChain: vi.fn(async (ticker: string) => ({ ok: true, data: chain(ticker) })),
} }));
vi.mock("@/components/options/StrategyBuilder", () => ({
  StrategyBuilder: ({ params }: { params: { multiplier: number } }) => <p data-testid="multiplier">{params.multiplier}</p>,
}));
vi.mock("@/components/options/IndiaStrategyPanel", () => ({ IndiaStrategyPanel: () => null }));
vi.mock("@/components/options/IndiaPopOverlayPanel", () => ({ IndiaPopOverlayPanel: () => null }));
vi.mock("@/components/options/IndiaSelectorPanel", () => ({ IndiaSelectorPanel: () => null }));
vi.mock("@/components/options/OptionsLedgerMissesPanel", () => ({ OptionsLedgerMissesPanel: () => null }));
vi.mock("@/components/options/VolatilitySurfaceGrid", () => ({ VolatilitySurfaceGrid: () => null }));
vi.mock("@/components/charts/OptionsScenarioMatrix", () => ({ OptionsScenarioMatrix: () => null }));
vi.mock("@/components/charts/OptionsPayoffChart", () => ({ OptionsPayoffChart: () => null }));
vi.mock("@/components/options/IndiaUnderlyingSelect", () => ({
  IndiaUnderlyingSelect: ({ onChange }: { onChange: (v: string) => void }) => (
    <button onClick={() => onChange("RELIANCE.NS")}>pick stock</button>
  ),
}));

const toNiftyChain = async () => {
  render(<OptionsLab />, { wrapper: MemoryRouter });
  fireEvent.change(screen.getByRole("combobox", { name: "Market" }), { target: { value: "india_equity" } });
  await waitFor(() => expect(screen.getByTestId("multiplier")).toHaveTextContent(/^75$/));
};

it("a stock picked after NIFTY whose chain has no lot size does not keep NIFTY's lot", async () => {
  await toNiftyChain();
  fireEvent.click(screen.getByText("pick stock"));
  await screen.findByText(/RELIANCE\.NS/);
  await waitFor(() => expect(screen.getByTestId("multiplier")).toHaveTextContent(/^1$/));
});

it("same when the stock is typed into the chain's ticker box", async () => {
  await toNiftyChain();
  const box = screen.getByRole("textbox", { name: /ticker/i });
  fireEvent.change(box, { target: { value: "RELIANCE.NS" } });
  fireEvent.submit(box.closest("form")!);
  await waitFor(() => expect(screen.getByTestId("multiplier")).toHaveTextContent(/^1$/));
});

it("India never prices with the US contract multiplier when the chain gives no lot", async () => {
  vi.mocked(api.getOptionsChain).mockRejectedValue(new Error("chain down"));
  render(<OptionsLab />, { wrapper: MemoryRouter });
  fireEvent.change(screen.getByRole("combobox", { name: "Market" }), { target: { value: "india_equity" } });
  await waitFor(() => expect(screen.getByTestId("multiplier")).toHaveTextContent(/^1$/));
});
