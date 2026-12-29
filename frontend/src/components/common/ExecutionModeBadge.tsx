import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";

const TONE = {
  paper: "border-info/40 bg-info/10 text-info",
  live: "border-danger/50 bg-danger/10 text-danger",
  unknown: "border-warning/50 bg-warning/10 text-warning",
} as const;

/** OpenAlgo's order mode, re-read on window focus. Anything unreadable shows UNKNOWN, never PAPER. */
export function ExecutionModeBadge() {
  const [mode, setMode] = useState<keyof typeof TONE>("unknown");

  useEffect(() => {
    let latest = 0;
    const load = () => {
      const mine = ++latest;
      api
        .getTradeExecutionMode()
        .then((m) => mine === latest && setMode(m.analyze_mode ? "paper" : "live"))
        .catch(() => mine === latest && setMode("unknown"));
    };
    load();
    window.addEventListener("focus", load);
    return () => {
      latest = -1;
      window.removeEventListener("focus", load);
    };
  }, []);

  return (
    <span
      role="status"
      title="Order mode reported by OpenAlgo"
      className={cn("inline-flex shrink-0 items-center rounded-md border px-2 py-0.5 text-xs font-semibold", TONE[mode])}
    >
      {mode === "paper" ? "Paper trading" : mode === "live" ? "LIVE orders" : "Mode unknown"}
    </span>
  );
}
