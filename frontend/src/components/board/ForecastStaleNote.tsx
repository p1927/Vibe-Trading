import { formatIst } from "@/lib/istTime";
import type { LivePositionGroup } from "@/lib/api";

/** Says a position's forecast band is old; shown wherever the band is drawn. `named` adds the underlying. */
export function ForecastStaleNote({ group, named = false }: { group: LivePositionGroup; named?: boolean }) {
  if (group.forecast_stale_days == null || group.forecast_stale_days <= 0) return null;
  return (
    <div className="mb-2 text-xs text-amber-700 dark:text-amber-400">
      {named ? `${group.underlying}: ` : ""}Forecast band is {group.forecast_stale_days}d stale (as of{" "}
      {group.forecast_as_of ? formatIst(group.forecast_as_of) : "unknown"}).
    </div>
  );
}
