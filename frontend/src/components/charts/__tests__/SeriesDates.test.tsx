import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { IndexFactorTimelineChart } from "../IndexFactorTimelineChart";
import { NiftyMarketContextChart } from "../NiftyMarketContextChart";

vi.mock("@/lib/echarts", () => ({ initEChart: () => ({ setOption: vi.fn(), resize: vi.fn(), dispose: vi.fn() }) }));
vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });

const series = [
  { date: "2026-11-20", oil_brent: 70, usd_inr: 83, nifty_close: 24000 },
  { date: "2026-12-29", usd_inr: 84, nifty_close: 25000 },
];

describe("macro drift and market context charts", () => {
  it("date each series by its own last reading", () => {
    render(
      <>
        <IndexFactorTimelineChart series={series} factors={["oil_brent", "usd_inr", "sp500"]} />
        <NiftyMarketContextChart series={series} />
      </>,
    );
    expect(screen.getByTestId("drift-as-of").textContent).toBe(
      "Latest reading: Brent 2026-11-20 · USD/INR 2026-12-29 · S&P 500 no data",
    );
    expect(screen.getByTestId("market-context-as-of").textContent).toBe("Latest close: 2026-12-29");
  });
});
