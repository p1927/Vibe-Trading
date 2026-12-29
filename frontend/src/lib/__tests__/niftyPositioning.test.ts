import { describe, expect, it } from "vitest";
import { BOOKS, changeSinceOpen, composition, intervalChange, intervalVolume, longShare, oiWall, straddleRange, strikesAround, type ParticipantDay, type PositioningStrike } from "../niftyPositioning";

const leg = (oi: number, close: number) =>
  ({ oi, close, oi_change: 0, volume: 0, trades: 0, price_change: 0, activity: null }) as const;
const strikes: PositioningStrike[] = [100, 200, 300, 400].map((strike) => ({
  strike,
  ce: leg(strike === 400 ? 9 : 1, 5),
  pe: leg(strike === 100 ? 7 : 1, 3),
}));

describe("nifty positioning", () => {
  it("centres the ladder on spot, highest strike first", () => {
    expect(strikesAround(strikes, 210, 1).map((s) => s.strike)).toEqual([300, 200, 100]);
  });
  it("finds the walls and the straddle move", () => {
    expect([oiWall(strikes, "ce"), oiWall(strikes, "pe")]).toEqual([400, 100]);
    expect(straddleRange(strikes, 290)).toBe(8);
  });
  it("measures intraday flow from the first recorded reading", () => {
    expect(changeSinceOpen([null, 10, null, 14, 7])).toEqual([null, 0, null, 4, -3]);
  });
  it("never bridges a missing reading between two slots", () => {
    expect(intervalChange([10, 14, null, 20, 17])).toEqual([null, 4, null, null, -3]);
    expect(intervalVolume([10, 14, 12, 20])).toEqual([null, 4, null, 8]);
  });
  it("splits a book between participants and compares it with the earlier average", () => {
    const legs = (n: number | null) => ({ fut_idx_long: n, fut_idx_short: n }) as ParticipantDay["oi"]["FII"];
    const day = (fii: number | null): ParticipantDay => ({
      date: "d",
      oi: { FII: legs(fii), DII: legs(10), Pro: legs(10), Client: legs(10) },
      volume: null,
    });
    const fut = BOOKS[0];
    expect(composition([day(10), day(null), day(30)], "oi", "FII", fut)).toEqual({ share: 50, change: 25, sessions: 1 });
    expect(composition([day(10), day(null)], "oi", "DII", fut).share).toBeNull();
    expect(composition([day(10)], "volume", "FII", fut).share).toBeNull();
  });
  it("leaves an unknown or empty book unknown", () => {
    expect(longShare(null, 4)).toBeNull();
    expect(longShare(0, 0)).toBeNull();
    expect(longShare(1, 3)).toBe(25);
  });
});
