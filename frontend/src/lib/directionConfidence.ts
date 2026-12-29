/**
 * `direction_confidence` is P(Nifty rises), not confidence in whatever view is shown: a 0.2 is an 80% bearish call.
 * `value` is the chance of the view shown (P(up) itself for a neutral view); `modest` is how far either way it leans.
 */
export function readDirectionConfidence(
  pUp: number | null | undefined,
  view: string,
): { value: number | null; modest: boolean; meaning: string } {
  const p = pUp == null ? NaN : Number(pUp);
  if (!Number.isFinite(p)) return { value: null, modest: false, meaning: "Calibrated to walk-forward OOS" };
  const modest = Math.max(p, 1 - p) < 0.55;
  if (view.includes("bear")) return { value: 1 - p, modest, meaning: "Chance Nifty falls (bearish) · calibrated to OOS" };
  if (view.includes("bull")) return { value: p, modest, meaning: "Chance Nifty rises (bullish) · calibrated to OOS" };
  return { value: p, modest, meaning: "Chance Nifty rises (view neutral) · calibrated to OOS" };
}
