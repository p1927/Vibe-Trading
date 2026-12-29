import type { SchedulerRegistryResponse } from "@/lib/api";

/** The registry answers 200 while a source is down (`sources.<name>.status`): that source's rows are missing, not absent. */
export function registrySourceError(
  res: SchedulerRegistryResponse | undefined,
  only?: string,
): string | null {
  const down = Object.entries(res?.sources ?? {})
    .filter(([name, source]) => source.status !== "ok" && (!only || name === only))
    .map(([name, source]) => `${name}: ${source.error ?? source.status}`);
  return down.length ? down.join("; ") : null;
}
