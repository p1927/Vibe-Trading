import { useCallback, useEffect, useState } from "react";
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
  oiWall,
  straddleRange,
  strikesAround,
  type IntradayFlow,
  type Measure,
  type NiftyPositioningData,
  type ParticipantDay,
  type PositioningLeg,
} from "@/lib/niftyPositioning";

const DASH = "–";
const compact = new Intl.NumberFormat("en-IN", { notation: "compact", maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });

const count = (v: number | null | undefined) => (v == null ? DASH : compact.format(v));
const signed = (v: number | null | undefined) => (v == null ? DASH : `${v > 0 ? "+" : ""}${compact.format(v)}`);
const level = (v: number | null | undefined) => (v == null ? DASH : whole.format(v));
const ratio = (v: number | null | undefined) => (v == null ? DASH : v.toFixed(2));
const change = (v: number | null | undefined) =>
  v == null ? "" : v > 0 ? "text-success" : v < 0 ? "text-danger" : "";

const CARD = "rounded-xl border border-border/60 bg-card p-4 shadow-sm";
const SELECT =
  "rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm outline-none focus:ring-2 focus:ring-primary/40";

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className={CARD}>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 text-lg font-semibold tabular-nums">{value}</div>
    </div>
  );
}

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
        style={{ width, background: `var(--chart-compare-${call ? "a" : "b"})` }}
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

function Ladder({ data }: { data: NiftyPositioningData }) {
  const expiries = Object.keys(data.chain?.expiries ?? {});
  const [picked, setPicked] = useState("");
  const [each, setEach] = useState(10);
  const expiry = expiries.includes(picked) ? picked : expiries[0];
  const chain = expiry ? data.chain?.expiries[expiry] : undefined;
  if (!chain) {
    return <section className={CARD}>NSE has not published a strike report for the recent sessions.</section>;
  }
  const { summary, strikes } = chain;
  const rows = strikesAround(strikes, summary.spot_price, each);
  const max = Math.max(1, ...rows.flatMap((r) => [r.ce?.oi ?? 0, r.pe?.oi ?? 0]));
  const atm = strikesAround(strikes, summary.spot_price, 0)[0]?.strike;
  const range = straddleRange(strikes, summary.spot_price);

  return (
    <>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-6">
        <Stat label="Nifty close" value={level(summary.spot_price)} />
        <Stat label="Put wall (most put OI)" value={level(oiWall(strikes, "pe"))} />
        <Stat label="Call wall (most call OI)" value={level(oiWall(strikes, "ce"))} />
        <Stat label="Max pain" value={level(summary.max_pain_strike)} />
        <Stat label="Put/call ratio: OI · volume" value={`${ratio(summary.pcr_oi)} · ${ratio(summary.pcr_volume)}`} />
        <Stat label="Straddle-implied move" value={range === null ? DASH : `±${level(range)}`} />
      </div>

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
          Each side shows open interest, its change today, volume and the likely activity. Activity is inferred from
          price and OI change; NSE does not publish who opened a trade. Figures are contracts.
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

      <section className={cn(CARD, "overflow-x-auto")}>
        <h2 className="text-sm font-semibold">Nifty futures</h2>
        <table className="mt-2 w-full text-sm tabular-nums">
          <thead className="text-xs text-muted-foreground">
            <tr>
              {["Expiry", "Close", "Price change", "Open interest", "OI change", "Volume", "Trades", "Build-up"].map(
                (h) => (
                  <th key={h} className="pb-1 pe-3 text-start font-medium whitespace-nowrap">
                    {h}
                  </th>
                ),
              )}
            </tr>
          </thead>
          <tbody>
            {data.chain?.futures.map((f) => (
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
    </>
  );
}

const FLOWS = {
  since: { label: "OI change since first reading", of: changeSinceOpen, oi: true },
  interval: { label: "OI change per slot", of: intervalChange, oi: true },
  volume: { label: "Traded volume per slot", of: intervalVolume, oi: false },
} as const;

/** Strike by time: how open interest moved, and how much traded, between recorded readings. */
function Intraday({ flow, spot }: { flow: IntradayFlow; spot: number | null }) {
  const [side, setSide] = useState<"ce" | "pe">("ce");
  const [mode, setMode] = useState<keyof typeof FLOWS>("since");
  const near = new Set(
    strikesAround(
      flow.strikes.map((strike) => ({ strike, ce: null, pe: null })),
      spot,
      10,
    ).map((s) => s.strike),
  );
  const view = FLOWS[mode];
  const source = view.oi ? flow[side] : flow[`${side}_volume`];
  const rows = flow.strikes
    .map((strike, i) => ({ strike, moved: view.of(source[i]) }))
    .filter((r) => near.has(r.strike))
    .reverse();
  const max = Math.max(1, ...rows.flatMap((r) => r.moved.map((v) => Math.abs(v ?? 0))));
  const show = view.oi ? signed : count;
  return (
    <section className={cn(CARD, "overflow-x-auto")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Intraday order flow by strike, {flow.date}</h2>
        <div className="flex flex-wrap gap-2">
          <select aria-label="Flow measure" className={SELECT} value={mode} onChange={(e) => setMode(e.target.value as keyof typeof FLOWS)}>
            {Object.entries(FLOWS).map(([id, f]) => (
              <option key={id} value={id}>
                {f.label}
              </option>
            ))}
          </select>
          <select aria-label="Option side" className={SELECT} value={side} onChange={(e) => setSide(e.target.value as "ce" | "pe")}>
            <option value="ce">Calls</option>
            <option value="pe">Puts</option>
          </select>
        </div>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        Expiry {flow.expiry}. Recorded {flow.recorded} of {flow.times.length} {flow.bucket_minutes}-minute slots from{" "}
        {flow.times[0]} to {flow.times[flow.times.length - 1]} IST. Figures are in the {flow.source} feed's own units.{" "}
        {view.oi ? "Green added, red removed." : "Darker traded more; the data does not say who bought or sold first."}{" "}
        Blank means there is no reading to compare.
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
                  {!!v && (
                    <span
                      aria-hidden="true"
                      className={cn("absolute inset-0", !view.oi ? "bg-primary" : v > 0 ? "bg-success" : "bg-danger")}
                      style={{ opacity: Math.abs(v) / max }}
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

function FiiTrend({ days }: { days: ParticipantDay[] }) {
  const [who, setWho] = useState<(typeof PARTICIPANTS)[number]>("FII");
  return (
    <section className={CARD}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Index futures long share, last {days.length} sessions</h2>
        <select aria-label="Participant" className={SELECT} value={who} onChange={(e) => setWho(e.target.value as typeof who)}>
          {PARTICIPANTS.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
      </div>
      <ul className="mt-3 space-y-1 text-xs tabular-nums">
        {[...days].reverse().map((d) => {
          const { fut_idx_long: long, fut_idx_short: short } = d.oi[who];
          const share = longShare(long, short);
          return (
            <li key={d.date} className="grid grid-cols-[5.5rem_1fr_3rem_5rem] items-center gap-2">
              <span className="text-muted-foreground">{d.date}</span>
              <span className="h-3 rounded-sm bg-muted">
                <span className="block h-3 rounded-sm bg-primary" style={{ width: `${share ?? 0}%` }} />
              </span>
              <span className="text-end">{share === null ? DASH : `${share.toFixed(0)}%`}</span>
              <span className={cn("text-end", change(net(long, short)))}>{signed(net(long, short))}</span>
            </li>
          );
        })}
      </ul>
      <p className="mt-2 text-xs text-muted-foreground">
        Bar: long contracts as a share of long plus short. Right: net contracts (negative is net short).
      </p>
    </section>
  );
}

export function NiftyPositioning() {
  const [data, setData] = useState<NiftyPositioningData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [day, setDay] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getHubNiftyPositioning({ day: day || undefined });
      if (res.status !== "ok" || !res.data) throw new Error(res.error || "Positioning data is unavailable");
      setData(res.data);
    } catch (e) {
      setData(null);
      setError(e instanceof Error ? e.message : "Positioning data is unavailable");
    } finally {
      setLoading(false);
    }
  }, [day]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="flex w-full flex-col gap-4 p-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Nifty positioning</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            NSE end-of-day reports, plus recorded intraday snapshots. Strikes: {data?.chain_date ?? DASH}. Participants: {data?.participants_date ?? DASH}.
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          As of
          <input type="date" className={SELECT} value={day} onChange={(e) => setDay(e.target.value)} />
        </label>
      </div>
      {loading && (
        <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Reading NSE reports. The first load can take a minute.
        </div>
      )}
      {error && !loading && (
        <div role="alert" className="rounded border border-danger/30 bg-danger/5 p-3 text-sm text-danger">
          {error}{" "}
          <button type="button" className="underline" onClick={() => void load()}>
            Retry
          </button>
        </div>
      )}
      {data && !loading && (
        <>
          <Ladder data={data} />
          {!data.intraday ? (
            <section className={CARD}>No option-chain snapshots were recorded for the recent sessions.</section>
          ) : "error" in data.intraday ? (
            <section className={CARD}>{data.intraday.error}</section>
          ) : (
            <Intraday
              flow={data.intraday}
              spot={Object.values(data.chain?.expiries ?? {})[0]?.summary.spot_price ?? null}
            />
          )}
          <Composition days={data.participants} />
          <Participants days={data.participants} />
          {data.participants.length > 0 && <FiiTrend days={data.participants} />}
        </>
      )}
    </div>
  );
}
