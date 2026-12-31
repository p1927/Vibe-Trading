import { useEffect, useState } from "react";
import { History } from "lucide-react";
import { api } from "@/lib/api";
import { formatIst } from "@/lib/istTime";

const POLL_MS = 15_000;

/** While the simulator replays, the page's figures are of a past instant: say which, in IST. */
export function ReplayBanner({ showSettledForecast = false }: { showSettledForecast?: boolean } = {}) {
  const [text, setText] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const read = () =>
      api
        .getReplayStatus()
        .then((res) => {
          if (!live) return;
          const replay = res.replay as { mode?: string; mode_reason?: string; clock?: { sim_now?: string } } | null | undefined;
          if (replay?.mode !== "replay") return setText(null);
          const at = formatIst(replay.clock?.sim_now);
          setText(
            replay.mode_reason === "market_closed_fallback"
              ? showSettledForecast
                ? "Market closed. The forecast uses the latest available settled data. Simulator quotes may still show replay."
                : `Market closed: the simulator is replaying, so the figures here are as of ${at}, not live.`
              : `Replay: this page is as of ${at}, not live. Later data and live-only actions are off.`,
          );
        })
        .catch(() => {}); // an unreadable status keeps the last known answer: it must not read as "live again"
    void read();
    const timer = window.setInterval(() => void read(), POLL_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [showSettledForecast]);

  if (!text) return null;
  return (
    <div role="status" className="flex items-center gap-2 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-[12px] font-medium text-sky-800 dark:text-sky-300">
      <History className="h-4 w-4 shrink-0" />
      {text}
    </div>
  );
}
