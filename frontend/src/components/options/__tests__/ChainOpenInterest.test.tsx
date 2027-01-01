import { fireEvent, render, screen, within } from "@testing-library/react";
import type { CapturedChainOI, NiftyIntradayData } from "@/lib/niftyIntraday";
import type { NiftyPositioningData } from "@/lib/niftyPositioning";
import { ChainOpenInterest } from "../positioning/ChainOpenInterest";

it("shows exact Indian-formatted recorded OI and keeps full-expiry closing figures separate", () => {
  const capture: CapturedChainOI = {
    as_of: "2027-01-01T15:35:51+05:30", strike_count: 41, low: 24250, high: 26250,
    total_ce_oi: 2354279, total_pe_oi: 2133889, pcr_oi: 2133889 / 2354279,
  };
  const live = {
    date: "2027-01-01", source: "indmoney", expiry: "2027-01-05",
    series: [{ chain_oi: capture }, { chain_oi: { ...capture, as_of: "2027-01-01T15:44:56+05:30", pcr_oi: 0.95 } }],
  } as NiftyIntradayData;
  const published = {
    chain_date: "2026-12-31",
    chain: { expiries: { "2027-01-05": { summary: { total_ce_oi: 2713971, total_pe_oi: 2078498, pcr_oi: 0.76585 } } } },
  } as NiftyPositioningData;
  render(<ChainOpenInterest live={live} published={published} />);
  const card = screen.getByRole("region", { name: "Open interest totals" });
  fireEvent.change(within(card).getByLabelText("Recorded OI time"), { target: { value: capture.as_of } });
  expect(within(card).getByText(/2027-01-01 · 15:35:51 IST/)).toBeVisible();
  expect(within(card).getByText("23,54,279")).toBeVisible();
  expect(within(card).getByText("21,33,889")).toBeVisible();
  expect(within(card).getByText("0.91")).toBeVisible();
  expect(within(card).getByText("27,13,971")).toBeVisible();
  expect(within(card).getByText(/Close of 2026-12-31/)).toBeVisible();
});
