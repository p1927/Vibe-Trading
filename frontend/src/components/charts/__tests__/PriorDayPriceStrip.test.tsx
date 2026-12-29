import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/echarts", () => ({ initEChart: () => ({ setOption() {}, resize() {}, dispose() {} }) }));
vi.mock("@/lib/chart-theme", () => ({ getChartTheme: () => ({}) }));
vi.mock("@/hooks/useDarkMode", () => ({ useDarkMode: () => ({ dark: false }) }));

import { PriorDayPriceStrip } from "../PriorDayPriceStrip";

describe("PriorDayPriceStrip", () => {
  it("names the recorded day as the prior session, not yesterday", () => {
    globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    const bar = { ts_ist: "2026-12-24T15:29:00+05:30", open: 1, high: 2, low: 1, close: 2 };
    render(<PriorDayPriceStrip day="2026-12-24" bars={[bar as never]} />);
    expect(screen.getByText("Prior session (2026-12-24) actual")).toBeTruthy();
    expect(screen.queryByText(/Yesterday/)).toBeNull();
  });
});
