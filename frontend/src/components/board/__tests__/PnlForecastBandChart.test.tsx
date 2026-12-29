import { render } from "@testing-library/react";
import { vi } from "vitest";
import type { ReactNode } from "react";
import { PnlForecastBandChart } from "../PnlForecastBandChart";

type Formatter = (value: unknown, name: string, item: { payload: unknown }) => [string, string];
const seen: { formatter?: Formatter } = {};
vi.mock("recharts", () => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
  const Nil = () => null;
  return {
    ResponsiveContainer: Pass, ComposedChart: Pass, Area: Nil, Line: Nil, CartesianGrid: Nil, XAxis: Nil, YAxis: Nil,
    Tooltip: ({ formatter }: { formatter: Formatter }) => { seen.formatter = formatter; return null; },
  };
});

it("the range tooltip reads p10 to p90, not the band's width", () => {
  render(<PnlForecastBandChart band={[{ days_ahead: 1, pnl_p10_inr: -500, pnl_p50_inr: 100, pnl_p90_inr: 900 }]} />);
  const [text] = seen.formatter!(1400, "p10–p90 range", { payload: { p10: -500, p90: 900 } });
  expect(text).toContain("500");
  expect(text).toContain("900");
  expect(text).not.toContain("1,400");
});
