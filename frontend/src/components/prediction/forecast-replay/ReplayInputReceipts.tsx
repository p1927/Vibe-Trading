import type { ForecastReplayInputReceipts } from "@/lib/api";

export function ReplayInputReceipts({ receipts }: { receipts: ForecastReplayInputReceipts }) {
  return (
    <details className="border-t border-border/50 px-3 py-2 text-xs">
      <summary className="cursor-pointer font-medium">Replay input receipts</summary>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1" data-testid="replay-input-receipts">
        <dt className="text-muted-foreground">Cutoff</dt>
        <dd><time dateTime={receipts.cutoff}>{receipts.cutoff.replace("T", " ")}</time></dd>
        <dt className="text-muted-foreground">Constituent weights</dt>
        <dd>{receipts.members ?? 0} members{receipts.weight_snapshot_day ? ` from ${receipts.weight_snapshot_day}` : ""}</dd>
        {receipts.weights_recorded_at && <>
          <dt className="text-muted-foreground">Weights recorded</dt>
          <dd><time dateTime={receipts.weights_recorded_at}>{receipts.weights_recorded_at}</time></dd>
        </>}
        <dt className="text-muted-foreground">Momentum</dt>
        <dd>{receipts.momentum_signals ?? 0} signals{receipts.latest_momentum_bar_day ? ` through ${receipts.latest_momentum_bar_day}` : ""}</dd>
        <dt className="text-muted-foreground">Stock sentiment</dt>
        <dd>{receipts.sentiment_signals ?? 0} signals</dd>
        <dt className="text-muted-foreground">News</dt>
        <dd>{receipts.eligible_headlines} eligible headlines{receipts.news_overlay ? ` · overlay ${receipts.news_overlay}` : ""}</dd>
        {receipts.price_snapshots?.map(({ year, source, available_by }) => (
          <div key={year} className="contents">
            <dt className="text-muted-foreground">{year} price snapshot</dt>
            <dd>{source} · <time dateTime={available_by}>{available_by}</time></dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
