import { useTranslation } from 'react-i18next';
import { WifiOff, RefreshCw } from "lucide-react";
import type { SSEStatus } from "@/hooks/useSSE";
import { formatIstTime } from "@/lib/istTime";
import { useConnectionStore } from "@/stores/connection";

interface Props {
  status: SSEStatus;
  retryAttempt?: number;
}

/** Shown on every screen while its figures are not being updated (server down, erroring or hung). */
export function ServerBanner() {
  const { t } = useTranslation();
  const lostSince = useConnectionStore((s) => s.lostSince);
  const stalled = useConnectionStore((s) => s.stalled > 0);
  if (lostSince == null && !stalled) return null;
  return (
    <div
      data-testid="server-banner"
      role="alert"
      className="flex items-center gap-2 border-b border-warning/40 bg-warning/15 px-4 py-2 text-xs font-medium text-warning"
    >
      <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>
        {lostSince != null
          ? t("connection.serverLost", { time: formatIstTime(new Date(lostSince)) })
          : t("connection.serverStalled")}
      </span>
    </div>
  );
}

export function ConnectionBanner({ status, retryAttempt }: Props) {
  const { t } = useTranslation();
  // "disconnected" is the store's boot state and the deliberate-teardown state
  // (navigating away from a session) — neither is a connection loss, so only
  // an active reconnect loop may surface the banner.
  if (status !== "reconnecting") return null;
  const terminal = (retryAttempt ?? 0) >= 5;

  return (
    <div
      // Over the page, so nothing jumps when the stream drops; a centred pill, so the header's corner buttons
      // ("Back to agents") stay visible. Clicks pass through until there is a button of its own to press.
      className={`absolute start-1/2 top-1 z-30 flex min-h-8 max-w-[90%] -translate-x-1/2 items-center gap-2 rounded-full border border-warning/30 bg-background px-4 py-1.5 text-xs text-warning shadow-sm rtl:translate-x-1/2 ${terminal ? "" : "pointer-events-none"}`}
      role="status"
    >
      {!terminal ? (
        <>
          <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          <span>{t('connection.reconnecting', { attempt: retryAttempt || 1 })}</span>
        </>
      ) : (
        <>
          <WifiOff className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t('connection.disconnected')}</span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-md border border-warning/40 px-2 py-0.5 font-medium transition-colors hover:bg-warning/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-warning/40"
          >
            {t('connection.reload' as never)}
          </button>
        </>
      )}
    </div>
  );
}
