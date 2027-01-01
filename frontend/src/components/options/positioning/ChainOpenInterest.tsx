import { useState } from "react";
import type { CapturedChainOI, NiftyIntradayData } from "@/lib/niftyIntraday";
import type { NiftyPositioningData, PositioningExpiry } from "@/lib/niftyPositioning";
import { CARD, DASH, SELECT, ratio } from "./format";

const indian = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 });
const clock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

type Totals = Pick<PositioningExpiry["summary"], "total_ce_oi" | "total_pe_oi" | "pcr_oi">;

function TotalsRow({ totals }: { totals: Totals }) {
  const metrics = [
    { label: "Call OI", value: totals.total_ce_oi == null ? DASH : indian.format(totals.total_ce_oi) },
    { label: "Put OI", value: totals.total_pe_oi == null ? DASH : indian.format(totals.total_pe_oi) },
    { label: "OI PCR", value: ratio(totals.pcr_oi) },
  ];
  return (
    <dl className="mt-2 grid grid-cols-3 gap-2">
      {metrics.map(({ label, value }) => (
        <div key={label}>
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="text-lg font-semibold tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function ChainOpenInterest({ live, published }: {
  live: NiftyIntradayData | null; published: NiftyPositioningData | null;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const captures = (live?.series ?? []).flatMap((point) => point.chain_oi ? [point.chain_oi] : []);
  const selectedCapture = captures.find((item) => item.as_of === selected);
  const capture: CapturedChainOI | undefined = selectedCapture ?? captures[captures.length - 1];
  const expiries = Object.keys(published?.chain?.expiries ?? {}).sort();
  const [selectedExpiry, setSelectedExpiry] = useState("");
  const expiry = expiries.includes(selectedExpiry) ? selectedExpiry :
    live?.expiry && expiries.includes(live.expiry) ? live.expiry : expiries[0];
  const close = expiry ? published?.chain?.expiries[expiry]?.summary : undefined;

  return (
    <section className={CARD} aria-labelledby="nifty-oi-totals">
      <h2 id="nifty-oi-totals" className="text-sm font-semibold">Open interest totals</h2>
      <div className="mt-3 grid gap-4 md:grid-cols-2">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-medium">Recorded strikes</h3>
            {capture && (
              <select aria-label="Recorded OI time" className={SELECT} value={selectedCapture?.as_of ?? ""}
                onChange={(event) => setSelected(event.target.value || null)}>
                <option value="">Latest reading</option>
                {[...captures].reverse().map(({ as_of }) => (
                  <option key={as_of} value={as_of}>{clock.format(new Date(as_of))} IST</option>
                ))}
              </select>
            )}
          </div>
          {capture ? (
            <>
              <p className="mt-1 text-xs text-muted-foreground">
                {live?.date} · {clock.format(new Date(capture.as_of))} IST · Expiry {live?.expiry ?? DASH} · {live?.source ?? DASH}
              </p>
              <TotalsRow totals={capture} />
              <p className="mt-1 text-xs text-muted-foreground">
                {capture.strike_count} strikes, {indian.format(capture.low)}–{indian.format(capture.high)}. Counts are contracts within this capture.
              </p>
            </>
          ) : <p className="mt-2 text-xs text-muted-foreground">Recorded OI totals are unavailable in this response.</p>}
        </div>
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-medium">NSE published expiry totals</h3>
            {close && (
              <select aria-label="Published OI expiry" className={SELECT} value={expiry}
                onChange={(event) => setSelectedExpiry(event.target.value)}>
                {expiries.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
            )}
          </div>
          {close ? (
            <>
              <p className="mt-1 text-xs text-muted-foreground">Close of {published?.chain_date ?? DASH} · Expiry {expiry}</p>
              <TotalsRow totals={close} />
              <p className="mt-1 text-xs text-muted-foreground">Counts are contracts across the published expiry.</p>
            </>
          ) : <p className="mt-2 text-xs text-muted-foreground">No NSE closing report available.</p>}
        </div>
      </div>
    </section>
  );
}
