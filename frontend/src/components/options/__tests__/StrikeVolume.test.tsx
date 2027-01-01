import { fireEvent, render, screen } from "@testing-library/react";
import type { IntradayFlow } from "@/lib/niftyPositioning";
import { StrikeVolume, strikeVolumeProfile } from "../positioning/StrikeVolume";

const flow: IntradayFlow = {
  date: "2026-12-31", expiry: "2027-01-05", bucket_minutes: 5, recorded: 4,
  source: "indmoney", times: ["09:15", "09:20", "09:25", "09:30"], strikes: [24000],
  ce: [[null, null, null, null]], pe: [[null, null, null, null]],
  ce_volume: [[100, 115, null, 140]], pe_volume: [[50, 50, 63, 58]],
};

it("uses recorded increments and never fills absent buckets or counter resets with zero", () => {
  const result = strikeVolumeProfile(flow, 24000, 15);
  expect(result.times).toEqual(["09:20", "09:25", "09:30"]);
  expect(result.rows).toEqual([{ strike: 24000, call: { sum: 15, slots: 1 }, put: { sum: 13, slots: 2 } }]);
});

it("keeps a known zero and uses historical candle volumes without differencing", () => {
  const historical = { ...flow, volume_kind: "candles" as const, ce_volume: [[0, null, 0, 0]] };
  expect(strikeVolumeProfile(historical, 24000, 0).rows[0].call).toEqual({ sum: 0, slots: 3 });
});

it("renders coverage and updates the selected time window", () => {
  render(<StrikeVolume flow={flow} spot={24000} />);
  expect(screen.getByRole("heading", { name: "Traded volume by strike" })).toBeVisible();
  expect(screen.getByTitle("Calls: 1 of 3 slots recorded")).toHaveTextContent("15(1/3)");
  fireEvent.change(screen.getByLabelText("Volume window"), { target: { value: "0" } });
  expect(screen.getByTitle("Calls: 1 of 4 slots recorded")).toHaveTextContent("15(1/4)");
});
