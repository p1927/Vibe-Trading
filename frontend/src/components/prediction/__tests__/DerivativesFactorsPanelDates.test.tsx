import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DerivativesFactorsPanel } from "../DerivativesFactorsPanel";

vi.mock("@/lib/echarts", () => ({ initEChart: () => ({ setOption: vi.fn(), resize: vi.fn(), dispose: vi.fn() }) }));
vi.mock("@/lib/api", () => ({
  api: {
    getIndexDerivativesHistory: vi.fn(async () => ({
      series: [
        { date: "2026-11-20", fii_net_5d: -100, nifty_close: 24000 },
        { date: "2026-12-29", nifty_close: 25000 },
      ],
    })),
  },
}));

describe("DerivativesFactorsPanel", () => {
  it("dates each series by its own last reading, so a stopped flow feed shows", async () => {
    render(<DerivativesFactorsPanel />);
    await waitFor(() => expect(screen.getByTestId("derivatives-as-of").textContent).toContain("2026-11-20"));
    const text = screen.getByTestId("derivatives-as-of").textContent ?? "";
    expect(text).toContain("FII net (5d, ₹ Cr) 2026-11-20");
    expect(text).toContain("DII net (5d, ₹ Cr) no data");
    expect(text).toContain("Nifty 50 2026-12-29");
  });
});
