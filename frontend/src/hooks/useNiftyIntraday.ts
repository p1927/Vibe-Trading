import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { POLL_MS, atOpen, type NiftyIntradayData } from "@/lib/niftyIntraday";

/**
 * One session's intraday positioning. `day` "" is today: it is polled while the tab is visible and the
 * market is open (or the first answer is still missing, or the market is just opening). A failed poll keeps the last data and sets `error`;
 * a response that arrives after a newer request was issued is dropped (as `useLiveStatus`).
 */
export function useNiftyIntraday(day: string) {
  const [data, setData] = useState<NiftyIntradayData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
  const seqRef = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const res = await api.getHubNiftyPositioningIntraday({ day: day || undefined });
      if (res.status !== "ok" || !res.data) throw new Error(res.error || "Intraday positioning is unavailable");
      if (seq !== seqRef.current) return;
      setData(res.data);
      setError(null);
    } catch (e) {
      if (seq !== seqRef.current) return;
      setError(e instanceof Error ? e.message : "Intraday positioning is unavailable");
    }
  }, [day]);

  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);

  // Another day's figures must not stand under this one's heading.
  useEffect(() => {
    setData(null);
    setError(null);
  }, [day]);

  useEffect(() => {
    if (visible) void refresh();
  }, [visible, refresh]);

  const watch = !day && visible;
  const open = data === null || data.market_open;
  useEffect(() => {
    if (!watch) return;
    const timer = setInterval(() => {
      if (open || atOpen(Date.now())) void refresh();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [watch, open, refresh]);

  return { data, error, refresh };
}
