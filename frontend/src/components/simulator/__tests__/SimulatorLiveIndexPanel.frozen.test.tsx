import "@testing-library/jest-dom/vitest";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { SimulatorLiveIndexPanel } from "../SimulatorLiveIndexPanel";

const apiMock = vi.hoisted(() => ({
  getHubMarketDataTicks: vi.fn(),
  getHubMarketDataSpot: vi.fn(),
  getHubIndexHistoryDays: vi.fn(),
  getHubIndexHistoryBars: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ api: apiMock }));
vi.mock("@/lib/lightweightChartOptions", () => ({
  fitLightweightChart: () => {},
  createLightweightChart: () => ({
    addSeries: () => ({ setData: () => {} }),
    applyOptions: () => {},
    timeScale: () => ({ fitContent: () => {} }),
    remove: () => {},
  }),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("drops the BROKER · LIVE badge when the price can no longer be re-read", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  apiMock.getHubMarketDataTicks.mockResolvedValue({ status: "ok", ticks: [] });
  apiMock.getHubMarketDataSpot
    .mockResolvedValueOnce({ status: "ok", session_open: true, spot: { ltp: 24500, prev_close: 24400, source: "openalgo" } })
    .mockResolvedValue({ status: "error", session_open: true, error: "broker session expired" });
  render(<SimulatorLiveIndexPanel symbol="NIFTY" />);
  await waitFor(() => expect(screen.getByTestId("live-spot-mode")).toHaveTextContent("BROKER · LIVE"));
  await vi.advanceTimersByTimeAsync(6000);
  await waitFor(() => expect(screen.getByTestId("live-spot-mode")).toHaveTextContent("NOT UPDATING"));
  expect(screen.getByTestId("live-spot-unavailable")).toHaveTextContent("broker session expired - the price shown is old.");
});
