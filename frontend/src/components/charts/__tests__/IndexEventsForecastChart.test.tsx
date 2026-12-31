import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { IndexEventsForecastChart } from "../IndexEventsForecastChart";

const chart = vi.hoisted(() => ({
  setOption: vi.fn(),
  resize: vi.fn(),
  dispose: vi.fn(),
}));

vi.mock("@/lib/echarts", () => ({ initEChart: () => chart }));

afterEach(cleanup);

it("keeps the time axis readable and confines the forecast tooltip to the card", () => {
  render(<IndexEventsForecastChart spot={25300} expectedReturnPct={-0.2} horizonDays={7} />);

  expect(screen.getByRole("heading", { name: "7-day NIFTY forecast" })).toBeVisible();
  expect(chart.setOption).toHaveBeenCalledWith(expect.objectContaining({
    tooltip: expect.objectContaining({ confine: true }),
    xAxis: expect.objectContaining({
      boundaryGap: false,
      axisLabel: expect.objectContaining({ hideOverlap: true }),
      data: ["Today", "+1d", "+2d", "+3d", "+4d", "+5d", "+6d", "+7d"],
    }),
  }));
});
