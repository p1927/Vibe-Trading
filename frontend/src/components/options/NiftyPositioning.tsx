import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  ACTIVITY_LABEL,
  BOOKS,
  PARTICIPANTS,
  changeSinceOpen,
  composition,
  intervalChange,
  intervalVolume,
  longShare,
  net,
  strikesAround,
  type IntradayFlow,
  type Measure,
  type NiftyPositioningData,
  type ParticipantDay,
  type PositioningExpiry,
  type PositioningLeg,
} from "@/lib/niftyPositioning";
import { isToday, type NiftyIntradayData } from "@/lib/niftyIntraday";
import { useNiftyIntraday } from "@/hooks/useNiftyIntraday";
import { LiveHeader, Today } from "./positioning/Today";
import { Sessions } from "./positioning/Sessions";
import { StrikeVolume } from "./positioning/StrikeVolume";
import { ChainOpenInterest } from "./positioning/ChainOpenInterest";
import { CALL, CARD, DASH, PUT, SELECT, change, count, level, ratio, signed } from "./positioning/format";

/** One side of a ladder row: the bar is open interest, the figures say how it moved today. */
function Side({ leg, max, side }: { leg: PositioningLeg | null; max: number; side: "ce" | "pe" }) {
  const call = side === "ce";
  const width = leg?.oi ? `${(leg.oi / max) * 100}%` : "0";
  return (
    <div
      className={cn("relative flex min-w-0 items-center justify-between gap-1 py-0.5", call && "flex-row-reverse")}
      title={
        leg
          ? `${call ? "Call" : "Put"}: close ${leg.close ?? DASH}, volume ${count(leg.volume)}, trades ${count(leg.trades)}`
          : undefined
      }
    >
      {/* Open interest bar behind the figures, growing out from the strike. */}
      <span
        aria-hidden="true"
        className={cn("absolute inset-y-0 rounded-sm opacity-25", call ? "right-0" : "left-0")}
        style={{ width, background: call ? CALL : PUT }}
      />
      <span className="relative w-14 text-center tabular-nums">{count(leg?.oi)}</span>
      <span className={cn("relative w-14 text-center tabular-nums", change(leg?.oi_change))}>
        {signed(leg?.oi_change)}
      </span>
      <span className="relative hidden w-14 text-center tabular-nums lg:inline">{count(leg?.volume)}</span>
      <span className="relative hidden w-24 text-center text-muted-foreground md:inline">
        {leg?.activity ? ACTIVITY_LABEL[leg.activity] : DASH}
      </span>
    </div>
  );
}

/** The end-of-day ladder with open interest, volume and price taken from the latest reading of the open
 *  market. The writing/buying label stays the last close's: it needs a day's price and OI change. */
export function liveExpiry(eod: PositioningExpiry | undefined, live: NiftyIntradayData): PositioningExpiry {
  const closed = new Map(eod?.strikes.map((s) => [s.strike, s]));
  const oi = live.series[live.series.length - 1]?.chain_oi;
  const leg = (strike: number, side: "ce" | "pe", now: NiftyIntradayData["ladder"][number]["ce"]) =>
    now && { ...now, trades: null, price_change: null, activity: closed.get(strike)?.[side]?.activity ?? null };
  return {
    lot_size: eod?.lot_size ?? null,
    summary: {
      spot_price: live.spot,
      max_pain_strike: null,
      pcr_oi: oi?.pcr_oi ?? null,
      pcr_volume: null,
      total_ce_oi: oi?.total_ce_oi ?? null,
      total_pe_oi: oi?.total_pe_oi ?? null,
    },
    strikes: live.ladder.map((s) => ({ strike: s.strike, ce: leg(s.strike, "ce", s.ce), pe: leg(s.strike, "pe", s.pe) })),
  };
}

function Ladder({ data, live }: { data: NiftyPositioningData; live: NiftyIntradayData | null }) {
  const now = isToday(live) && live!.ladder.length ? live : null;
  const expiries = [...new Set([...(now?.expiry ? [now.expiry] : []), ...Object.keys(data.chain?.expiries ?? {})])].sort();
  const [picked, setPicked] = useState("");
  const [each, setEach] = useState(10);
  const expiry = expiries.includes(picked) ? picked : expiries[0];
  const eod = expiry ? data.chain?.expiries[expiry] : undefined;
  const isLive = !!now && now.expiry === expiry;
  const chain = isLive ? liveExpiry(eod, now!) : eod;
  if (!chain) {
    return <section className={CARD}>NSE has not published a strike report for the recent sessions.</section>;
  }
  const { summary, strikes } = chain;
  const rows = strikesAround(strikes, summary.spot_price, each);
  const max = Math.max(1, ...rows.flatMap((r) => [r.ce?.oi ?? 0, r.pe?.oi ?? 0]));
  const atm = strikesAround(strikes, summary.spot_price, 0)[0]?.strike;

  return (
    <section className={CARD}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Where calls and puts sit, by strike</h2>
        <div className="flex flex-wrap gap-2">
          <select aria-label="Expiry" className={SELECT} value={expiry} onChange={(e) => setPicked(e.target.value)}>
            {expiries.map((e) => (
              <option key={e} value={e}>
                Expiry {e}
              </option>
            ))}
          </select>
          <select aria-label="Strikes shown" className={SELECT} value={each} onChange={(e) => setEach(Number(e.target.value))}>
            {[6, 10, 20].map((n) => (
              <option key={n} value={n}>
                {n} each side
              </option>
            ))}
          </select>
        </div>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        {isLive
          ? `Open interest and volume from the latest reading; change is since NSE's close on ${now!.previous_date ?? DASH}. The activity label is the last close's.`
          : `NSE end of day, ${data.chain_date}: open interest, its change that day, volume and the likely activity. Put/call ratio by volume ${ratio(summary.pcr_volume)}.`}{" "}
        Activity is inferred from price and OI change; NSE does not publish who opened a trade. Figures are contracts.
      </p>
      <div className="mt-3 space-y-1 text-xs">
        <div className="grid grid-cols-[minmax(0,1fr)_4rem_minmax(0,1fr)] gap-2 font-medium text-muted-foreground">
          <span className="text-end">Calls</span>
          <span className="text-center">Strike</span>
          <span>Puts</span>
        </div>
        {rows.map((r) => (
          <div key={r.strike} className="grid grid-cols-[minmax(0,1fr)_4rem_minmax(0,1fr)] items-center gap-2">
            <Side leg={r.ce} max={max} side="ce" />
            <span
              className={cn("rounded text-center font-semibold tabular-nums", r.strike === atm && "bg-primary/10")}
            >
              {r.strike}
            </span>
            <Side leg={r.pe} max={max} side="pe" />
          </div>
        ))}
      </div>
    </section>
  );
}

function Futures({ data }: { data: NiftyPositioningData }) {
  if (!data.chain?.futures.length) return null;
  return (
    <section className={cn(CARD, "overflow-x-auto")}>
      <h2 className="text-sm font-semibold">Nifty futures, {data.chain_date}</h2>
      <table className="mt-2 w-full text-sm tabular-nums">
        <thead className="text-xs text-muted-foreground">
          <tr>
            {["Expiry", "Close", "Price change", "Open interest", "OI change", "Volume", "Trades", "Build-up"].map((h) => (
              <th key={h} className="pb-1 pe-3 text-start font-medium whitespace-nowrap">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.chain.futures.map((f) => (
            <tr key={f.expiry} className="border-t border-border/40">
              <td className="py-1 pe-3">{f.expiry}</td>
              <td className="pe-3">{level(f.close)}</td>
              <td className={cn("pe-3", change(f.price_change))}>{signed(f.price_change)}</td>
              <td className="pe-3">{count(f.oi)}</td>
              <td className={cn("pe-3", change(f.oi_change))}>{signed(f.oi_change)}</td>
              <td className="pe-3">{count(f.volume)}</td>
              <td className="pe-3">{count(f.trades)}</td>
              <td>{f.activity ? ACTIVITY_LABEL[f.activity] : DASH}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

const FLOWS = {
  since: { label: "OI change since first reading", of: changeSinceOpen, oi: true },
  interval: { label: "OI change per slot", of: intervalChange, oi: true },
  volume: { label: "Traded volume per slot", of: intervalVolume, oi: false },
} as const;

/** Strike by time: how open interest moved, and how much traded, between recorded readings. */
export function Intraday({ flow: chainFlow, candleFlow, spot }: {
  flow: IntradayFlow; candleFlow?: IntradayFlow; spot: number | null;
}) {
  const [side, setSide] = useState<"ce" | "pe">("ce");
  const [mode, setMode] = useState<keyof typeof FLOWS>("since");
  const flow = mode === "volume" && candleFlow ? candleFlow : chainFlow;
  const candlesOnly = chainFlow.volume_kind === "candles";
  const near = new Set(
    strikesAround(
      flow.strikes.map((strike) => ({ strike, ce: null, pe: null })),
      spot,
      10,
    ).map((s) => s.strike),
  );
  const historicalVolume = flow.volume_kind === "candles";
  const view = FLOWS[historicalVolume ? "volume" : mode];
  const source = view.oi ? flow[side] : flow[`${side}_volume`];
  const rows = flow.strikes
    .map((strike, i) => ({ strike, moved: historicalVolume ? source[i] : view.of(source[i]) }))
    .filter((r) => near.has(r.strike))
    .reverse();
  const max = Math.max(1, ...rows.flatMap((r) => r.moved.map((v) => Math.abs(v ?? 0))));
  const show = view.oi ? signed : count;
  return (
    <section className={cn(CARD, "overflow-x-auto")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{historicalVolume ? "Historical volume heatmap" : "Intraday volume and open interest heatmap"}, {flow.date}</h2>
        <div className="flex flex-wrap gap-2">
          {!candlesOnly && <select aria-label="Flow measure" className={SELECT} value={mode} onChange={(e) => setMode(e.target.value as keyof typeof FLOWS)}>
            {Object.entries(FLOWS).map(([id, f]) => (
              <option key={id} value={id}>
                {f.label}
              </option>
            ))}
          </select>}
          <select aria-label="Option side" className={SELECT} value={side} onChange={(e) => setSide(e.target.value as "ce" | "pe")}>
            <option value="ce">Calls</option>
            <option value="pe">Puts</option>
          </select>
        </div>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        Expiry {flow.expiry}.{" "}
        {historicalVolume ? "Archive window" : "Captured window"}: {flow.times[0]}–{flow.times[flow.times.length - 1]} IST.{" "}
        {flow.recorded} of {flow.times.length} {flow.bucket_minutes}-minute slots in this window have readings.{" "}
        {!historicalVolume && "Times outside this window are not shown. "}
        {historicalVolume ? "Traded volume from INDmoney candles. " : `Figures are contracts, from the ${flow.source} feed. `}
        {candlesOnly && "Intraday open interest is unavailable. "}
        {view.oi ? "Green added, red removed." : "Darker traded more; the data does not say who bought or sold first."}{" "}
        Grey means {view.oi ? "no change" : "nothing traded"}; blank means there is no reading to compare.
      </p>
      <table className="mt-3 border-separate border-spacing-px text-[10px] tabular-nums">
        <thead className="text-muted-foreground">
          <tr>
            <th className="pe-2 text-end font-medium">Strike</th>
            {flow.times.map((t) => (
              <th key={t} className="font-normal [writing-mode:vertical-rl]">
                {t}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.strike}>
              <th scope="row" className="pe-2 text-end font-semibold">
                {r.strike}
              </th>
              {r.moved.map((v, i) => (
                <td key={flow.times[i]} className="relative h-4 min-w-3" title={`${r.strike} ${flow.times[i]}: ${show(v)}`}>
                  {v !== null && (
                    // A measured zero and a small move must never look like a missing reading.
                    <span
                      aria-hidden="true"
                      className={cn(
                        "absolute inset-0",
                        v === 0 ? "bg-muted" : !view.oi ? "bg-primary" : v > 0 ? "bg-success" : "bg-danger",
                      )}
                      style={{ opacity: v === 0 ? 1 : 0.2 + (0.8 * Math.abs(v)) / max }}
                    />
                  )}
                  <span className="sr-only">{show(v)}</span>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

const MEASURES: { id: Measure; label: string }[] = [
  { id: "volume", label: "Share of traded volume" },
  { id: "oi", label: "Share of open positions" },
];

/** Who makes up the market: each participant's slice of volume and open interest in each book. */
function Composition({ days }: { days: ParticipantDay[] }) {
  const latest = days[days.length - 1];
  if (!latest) return null;
  return (
    <section className={cn(CARD, "overflow-x-auto")}>
      <h2 className="text-sm font-semibold">Market composition, {latest.date}</h2>
      <p className="mt-1 text-xs text-muted-foreground">
        Each participant's long plus short contracts as a share of all four, across all index derivatives. The small
        figure is the change in percentage points against the average of up to {days.length - 1} earlier sessions.
        {!latest.volume && " NSE has not published the volume report for this session."}
      </p>
      {MEASURES.map((m) => (
        <table key={m.id} className="mt-3 w-full text-sm tabular-nums">
          <caption className="text-start text-xs font-medium text-muted-foreground">{m.label}</caption>
          <thead className="text-xs text-muted-foreground">
            <tr>
              <th className="w-1/4 pb-1 pe-3 text-start font-medium">Participant</th>
              {BOOKS.map((b) => (
                <th key={b.id} className="w-1/4 pb-1 pe-3 text-end font-medium">
                  {b.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {PARTICIPANTS.map((who) => (
              <tr key={who} className="border-t border-border/40">
                <th scope="row" className="py-1 pe-3 text-start font-semibold">
                  {who}
                </th>
                {BOOKS.map((b) => {
                  const c = composition(days, m.id, who, b);
                  // Rounded first, so a move too small to show reads 0.0, not -0.0.
                  const moved = c.change === null ? null : Math.round(c.change * 10) / 10 || 0;
                  return (
                    <td key={b.id} className="pe-3 text-end" title={`Average of ${c.sessions} earlier sessions`}>
                      {c.share === null ? DASH : `${c.share.toFixed(1)}%`}{" "}
                      <span className={cn("text-xs", change(moved))}>
                        {moved === null ? "" : `${moved > 0 ? "+" : ""}${moved.toFixed(1)}`}
                      </span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      ))}
    </section>
  );
}

function Participants({ days }: { days: ParticipantDay[] }) {
  const [mode, setMode] = useState<"oi" | "volume">("oi");
  const latest = days[days.length - 1];
  const previous = days[days.length - 2];
  if (!latest) {
    return <section className={CARD}>NSE has not published participant reports for the recent sessions.</section>;
  }
  const table = latest[mode];
  return (
    <section className={cn(CARD, "overflow-x-auto")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Who holds what, {latest.date}</h2>
        <select aria-label="Measure" className={SELECT} value={mode} onChange={(e) => setMode(e.target.value as "oi" | "volume")}>
          <option value="oi">Open positions</option>
          <option value="volume">Traded volume</option>
        </select>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        Contracts across all index derivatives, not Nifty alone. Long is bought, short is sold (written). NSE has no
        market-maker category: Pro (brokers' own accounts) is the nearest, and includes prop trading.
      </p>
      {!table ? (
        <p className="mt-3 text-sm">NSE has not published the volume report for this session.</p>
      ) : (
        <table className="mt-3 w-full text-sm tabular-nums">
          <thead className="text-xs text-muted-foreground">
            <tr>
              <th className="pb-1 pe-3 text-start font-medium">Participant</th>
              <th className="pb-1 pe-3 text-start font-medium">Book</th>
              {["Long", "Short", "Net", "Long share", ...(mode === "oi" ? ["Net change"] : [])].map((h) => (
                <th key={h} className="pb-1 pe-3 text-end font-medium whitespace-nowrap">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {PARTICIPANTS.flatMap((who) =>
              BOOKS.map((book) => {
                const long = table[who][book.long];
                const short = table[who][book.short];
                const now = net(long, short);
                const before = previous ? net(previous.oi[who][book.long], previous.oi[who][book.short]) : null;
                const moved = now === null || before === null ? null : now - before;
                const share = longShare(long, short);
                return (
                  <tr key={`${who}-${book.id}`} className={cn(book.id === "fut" && "border-t border-border/60")}>
                    <th scope="row" className="py-1 pe-3 text-start font-semibold">
                      {book.id === "fut" ? who : <span className="sr-only">{who}</span>}
                    </th>
                    <td className="pe-3 text-muted-foreground">{book.label}</td>
                    <td className="pe-3 text-end">{count(long)}</td>
                    <td className="pe-3 text-end">{count(short)}</td>
                    <td className={cn("pe-3 text-end", change(now))}>{signed(now)}</td>
                    <td className="pe-3 text-end">{share === null ? DASH : `${share.toFixed(0)}%`}</td>
                    {mode === "oi" && <td className={cn("pe-3 text-end", change(moved))}>{signed(moved)}</td>}
                  </tr>
                );
              }),
            )}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function NiftyPositioning() {
  const [data, setData] = useState<NiftyPositioningData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [day, setDay] = useState("");
  const [sessions, setSessions] = useState(20);
  const intraday = useNiftyIntraday(day);
  const seqRef = useRef(0);

  // The end-of-day reports: slow, published once after the close, so never polled.
  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setError(null);
    try {
      const res = await api.getHubNiftyPositioning({ day: day || undefined, sessions });
      if (res.status !== "ok" || !res.data) throw new Error(res.error || "Positioning data is unavailable");
      if (seq === seqRef.current) setData(res.data);
    } catch (e) {
      if (seq === seqRef.current) setError(e instanceof Error ? e.message : "Positioning data is unavailable");
    }
  }, [day, sessions]);

  useEffect(() => {
    setData(null);
  }, [day]);

  useEffect(() => {
    void load();
  }, [load]);

  const live = intraday.data;
  const last = data && [...data.participants].reverse().find((d) => d.levels);

  return (
    <div className="flex w-full flex-col gap-4 p-4 sm:p-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Nifty positioning</h1>
          <div className="mt-1">
            <LiveHeader data={live} error={intraday.error} />
          </div>
        </div>
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          As of
          <input type="date" className={SELECT} value={day} onChange={(e) => setDay(e.target.value)} />
        </label>
      </div>
      <ChainOpenInterest key={live?.date ?? day} live={live} published={data} />
      <Today data={live} failed={!!intraday.error} close={last?.levels ? { date: last.date, levels: last.levels } : null} />
      {live?.grid ? (
        <>
          <StrikeVolume flow={live.volume_grid ?? live.grid} spot={live.spot} />
          <Intraday flow={live.grid} candleFlow={live.volume_grid} spot={live.spot} />
        </>
      ) : live && (
        <section className={CARD}>
          <h2 className="text-sm font-semibold">Traded volume by strike</h2>
          <p className="mt-1 text-xs text-muted-foreground">No intraday strike readings for {live.date}. Choose a recorded session with the As of date picker.</p>
        </section>
      )}
      {!data && !error && (
        <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Reading NSE reports. The first load can take a few minutes.
        </div>
      )}
      {error && (
        <div role="alert" className="rounded border border-danger/30 bg-danger/5 p-3 text-sm text-danger">
          {error}{" "}
          <button type="button" className="underline" onClick={() => void load()}>
            Retry
          </button>
        </div>
      )}
      {data && (
        <>
          <Ladder data={data} live={live} />
          {data.participants.length > 0 && <Sessions days={data.participants} sessions={sessions} onSessions={setSessions} />}
          <h2 className="mt-2 text-base font-semibold">
            Published after close, {data.participants_date ?? data.chain_date ?? DASH}
          </h2>
          <Futures data={data} />
          <Composition days={data.participants} />
          <Participants days={data.participants} />
        </>
      )}
    </div>
  );
}
