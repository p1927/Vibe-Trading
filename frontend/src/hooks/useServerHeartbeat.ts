import { useEffect } from "react";
import { resolveApiBase } from "@/lib/apiBase";
import { fetchWithTimeout } from "@/lib/apiTransport";
import { useConnectionStore } from "@/stores/connection";

export const HEARTBEAT_INTERVAL_MS = 10_000;
export const HEARTBEAT_TIMEOUT_MS = 8_000;

/**
 * Asks `GET /live` (no auth, does no work) every few seconds, so a server that is down, erroring or hung is
 * noticed on every screen, also one that never polls. Two misses in a row, so one blip does not flash.
 */
export function useServerHeartbeat(): void {
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let misses = 0;
    let lastOk = Date.now();
    const beat = async () => {
      let ok = false;
      try {
        ok = await fetchWithTimeout(`${resolveApiBase()}/live`, { cache: "no-store" }, async (r) => r.ok, HEARTBEAT_TIMEOUT_MS);
      } catch {
        ok = false;
      }
      if (stopped) return;
      if (ok) {
        misses = 0;
        lastOk = Date.now();
        useConnectionStore.setState((s) => (s.lostSince == null ? s : { lostSince: null, recoveries: s.recoveries + 1 }));
      } else if (++misses >= 2) {
        useConnectionStore.setState((s) => (s.lostSince != null ? s : { lostSince: lastOk }));
      }
      timer = setTimeout(beat, HEARTBEAT_INTERVAL_MS);
    };
    void beat();
    return () => {
      stopped = true;
      clearTimeout(timer);
      useConnectionStore.setState({ lostSince: null });
    };
  }, []);
}
