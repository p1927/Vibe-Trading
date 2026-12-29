import { useEffect, useState } from "react";
import { api, type OptionsLedgerMissesResponse } from "@/lib/api";

/** The options prediction ledger's wrong calls for one underlying: category and surprise flag. */
export function OptionsLedgerMissesPanel({ underlying }: { underlying: string }) {
  const [res, setRes] = useState<OptionsLedgerMissesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setRes(null);
    setError(null);
    api
      .getOptionsLedgerMisses(underlying)
      .then((r) => live && setRes(r))
      .catch((e) => live && setError(e instanceof Error ? e.message : "Options ledger misses request failed"));
    return () => {
      live = false;
    };
  }, [underlying]);
  const report = res?.report;
  return (
    <section className="rounded-xl border border-border/60 bg-card p-4 text-xs shadow-sm">
      <div className="mb-2 text-sm font-semibold">Options ledger misses</div>
      {!report ? (
        <p className="text-muted-foreground">
          {error ?? (res ? `No wrong ${underlying} call reconciled yet.` : "Loading…")}
        </p>
      ) : (
        <>
          <p className="mb-2 tabular-nums">
            {report.summary.miss_count} wrong calls, {report.summary.surprise_count} flagged surprise
          </p>
          <div className="max-h-64 overflow-auto">
            <table className="w-full text-left tabular-nums">
              <thead className="text-muted-foreground">
                <tr>
                  {["Predicted", "Expiry", "Strategy", "View", "Expected move", "Actual", "Why"].map((h) => (
                    <th key={h} className="py-1 pr-3 font-medium">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {report.misses.map((m) => (
                  <tr key={`${m.predicted_at}-${m.expiry_date}`} className="border-t border-border/40">
                    <td className="py-1 pr-3">{m.predicted_at.slice(0, 10)}</td>
                    <td className="py-1 pr-3">{m.expiry_date}</td>
                    <td className="py-1 pr-3">{m.strategy_name}</td>
                    <td className="py-1 pr-3">{m.prediction_view}</td>
                    <td className="py-1 pr-3">{m.expected_move_pct == null ? "—" : `${m.expected_move_pct.toFixed(2)}%`}</td>
                    <td className="py-1 pr-3">{m.actual_return_pct.toFixed(2)}%</td>
                    <td className="py-1">
                      {m.miss_category.replace(/_/g, " ")}
                      {m.surprise_flag ? " (surprise)" : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
