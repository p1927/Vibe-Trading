import { useEffect, useRef } from "react";
import { create } from "zustand";

/**
 * The one record of "is what is on screen still being updated?" (D306). `api.ts` reports reads that hang,
 * `useServerHeartbeat` reports whether the server answers at all; screens read it instead of keeping their own.
 */
interface ConnectionState {
  /** Wall-clock of the last answer before the server stopped answering; null while it answers. */
  lostSince: number | null;
  /** Reads that have had no answer for STALL_MS. */
  stalled: number;
  /** Bumped each time a lost server answers again, so screens re-read at once instead of at their next poll. */
  recoveries: number;
}

export const useConnectionStore = create<ConnectionState>(() => ({ lostSince: null, stalled: 0, recoveries: 0 }));

export const STALL_MS = 30_000;

/** Call when a read starts; the returned function ends it (answered, failed or cancelled). */
export function watchForStall(): () => void {
  let counted = false;
  const timer = setTimeout(() => {
    counted = true;
    useConnectionStore.setState((s) => ({ stalled: s.stalled + 1 }));
  }, STALL_MS);
  return () => {
    clearTimeout(timer);
    if (counted) useConnectionStore.setState((s) => ({ stalled: s.stalled - 1 }));
    counted = false;
  };
}

/** True while the server is not answering: figures are old and an action sent now could act on them late. */
export function useServerLost(): boolean {
  return useConnectionStore((s) => s.lostSince != null);
}

/** Run `reload` when the server answers again. */
export function useOnServerRecovered(reload: () => void): void {
  const recoveries = useConnectionStore((s) => s.recoveries);
  const latest = useRef(reload);
  latest.current = reload;
  const seen = useRef(recoveries);
  useEffect(() => {
    if (recoveries === seen.current) return;
    seen.current = recoveries;
    latest.current();
  }, [recoveries]);
}
