import { useEffect } from "react";

/**
 * Runs `load` now and every `intervalMs`, skipping a tick while the last one is unanswered. A tick that started
 * another read would supersede the hung one (`useLatestRequest`), and its timeout error would never be shown.
 * A new `load` (another agent) starts afresh.
 */
export function usePolling(load: () => Promise<unknown>, intervalMs: number, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        await load();
      } finally {
        busy = false;
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), intervalMs);
    return () => window.clearInterval(timer);
  }, [load, intervalMs, enabled]);
}
