import { istTodayIso } from "@/lib/istTime";
import { formatIstDate } from "@/lib/istTime";
import { useMemo } from "react";
import { ExternalLink } from "lucide-react";
import { ForecastReplayChart } from "@/components/charts/ForecastReplayChart";
import { RecordBadges } from "@/components/prediction/forecast-replay/RecordBadges";
import type { ExternalReplay } from "@/lib/forecastReplay/external";
import type { ExternalPredictionRecord, ExternalPredictionSource } from "@/lib/api";
import { resolveApiBase } from "@/lib/apiBase";
import { canApproveNavigationPath, fmtLevel, formatFetchMethodLabel, formatForecastProvenance, formatHorizonMatch, formatPageKindLabel, hasHorizonMismatch } from "@/lib/externalPredictionsUtils";
import { cn } from "@/lib/utils";
import { safeHttpUrl } from "@/lib/safeUrl";
import { formatSignedPercent } from "@/lib/formatters";
import { statusCodeLabel } from "@/lib/statusCodeLabels";

const DIRECTION_COLORS: Record<string, string> = {
  bullish: "#22c55e",
  bearish: "#ef4444",
  neutral: "#94a3b8",
};

const KIND_LABELS: Record<string, string> = {
  media: "Media",
  broker: "Broker",
  global_bank: "Global bank",
  derived: "Derived",
};


export function fmtDate(iso: string | undefined): string {
  if (!iso) return "—";
  const d = new Date(`${iso.slice(0, 10)}T00:00:00`);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return formatIstDate(d);
}

interface Props {
  record: ExternalPredictionRecord;
  source?: ExternalPredictionSource;
  horizonDays: number;
  /** This source's slice of the server replay bundle (`GET /forecast-replay`, `external:<id>`). */
  replay: ExternalReplay;
  onApprovePath?: () => Promise<void>;
  approvingPath?: boolean;
  className?: string;
}

export function ExternalPredictionCard({
  record,
  source,
  horizonDays,
  replay,
  onApprovePath,
  approvingPath,
  className,
}: Props) {
  const name = source?.display_name || record.source_id;
  const replayRecord = replay.records[replay.records.length - 1];
  const replayStyles = useMemo(
    () => ({
      [replayRecord?.source_id ?? ""]: {
        label: name,
        color: DIRECTION_COLORS[record.direction ?? "neutral"] ?? DIRECTION_COLORS.neutral,
        dash: [] as number[],
        hatch: false,
      },
    }),
    [replayRecord, name, record.direction],
  );
  const url = safeHttpUrl(record.provenance?.url);
  const thumbPath = record.provenance?.thumbnail_url as string | undefined;
  const thumbnailSrc = thumbPath
    ? `${resolveApiBase()}${thumbPath.startsWith("/") ? thumbPath : `/${thumbPath}`}`
    : undefined;
  const horizonLabel = formatHorizonMatch(record);
  const forecastProof = formatForecastProvenance(record);
  const showHorizonBadge = hasHorizonMismatch(record); // the server's horizon_fit only: one rule (D398)
  const showApprove = canApproveNavigationPath(source, horizonDays) && onApprovePath;
  const fetchStatus = record.fetch_status || "unknown";
  const pageKind = String(record.provenance?.page_kind || "");
  const pageKindLabel = formatPageKindLabel(pageKind);
  const fetchMethodLabel = formatFetchMethodLabel(record.provenance?.fetch_method as string | undefined);
  const confidence = record.confidence;
  const showCompactThumb = Boolean(thumbnailSrc) && pageKind !== "listing";
  const statusLabel =
    fetchStatus === "ok" && pageKind === "listing"
      ? "Listing page"
      : fetchStatus === "ok" && confidence
        ? `${confidence} confidence`
        : fetchStatus === "ok"
          ? "Forecast"
          : fetchStatus === "error"
            ? "Crawl error"
            : fetchStatus === "not_found"
              ? "No forecast"
              : fetchStatus;
  const statusClass =
    fetchStatus === "ok" && pageKind === "listing"
      ? "bg-amber-500/15 text-amber-800 dark:text-amber-300"
      : fetchStatus === "ok" && confidence === "low"
        ? "bg-amber-500/15 text-amber-800 dark:text-amber-300"
        : fetchStatus === "ok"
          ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
          : fetchStatus === "error"
            ? "bg-red-500/15 text-red-700 dark:text-red-300"
            : "bg-muted text-muted-foreground";
  const lastAttempt = record.provenance?.last_refresh_attempt as
    | { fetch_status?: string; error_message?: string }
    | undefined;
  const staleRefresh =
    fetchStatus === "ok" &&
    lastAttempt?.fetch_status != null &&
    lastAttempt.fetch_status !== "ok";

  return (
    <article
      className={cn(
        "flex flex-col gap-3 rounded-xl border border-border/60 bg-card/40 p-4 shadow-sm",
        className,
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{name}</h3>
            {replayRecord ? <RecordBadges records={[replayRecord]} /> : null}
            {source?.kind ? (
              <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                {KIND_LABELS[source.kind] || source.kind}
              </span>
            ) : null}
            {showHorizonBadge ? (
              <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                Horizon mismatch
              </span>
            ) : null}
            <span className={cn("rounded-full px-2 py-0.5 text-[10px] font-semibold", statusClass)}>
              {statusLabel}
            </span>
            {staleRefresh ? (
              <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                Refresh failed — cached
              </span>
            ) : null}
            {pageKindLabel ? (
              <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                {pageKindLabel}
              </span>
            ) : null}
            {fetchMethodLabel ? (
              <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                {fetchMethodLabel}
              </span>
            ) : null}
          </div>
          {staleRefresh && lastAttempt?.error_message ? (
            <p className="mt-1 text-[10px] text-amber-800 dark:text-amber-300 line-clamp-2">
              Last refresh: {statusCodeLabel(lastAttempt.error_message)}
            </p>
          ) : null}
          {record.error_message && fetchStatus !== "ok" ? (
            <p className="mt-1 text-[10px] text-muted-foreground line-clamp-2">{statusCodeLabel(record.error_message)}</p>
          ) : null}
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            NIFTY 50 index · Spot {fmtLevel(record.spot_at_fetch)} · Published {fmtDate(record.published_at)}
          </p>
          {horizonLabel ? (
            <p className="mt-0.5 text-[10px] text-muted-foreground">{horizonLabel}</p>
          ) : null}
          {forecastProof ? (
            <p className="mt-1 text-[10px] text-foreground/80">
              <span className="font-medium text-muted-foreground">Extracted from:</span> {forecastProof}
            </p>
          ) : null}
          {record.provenance?.horizon_window && forecastProof && !forecastProof.includes("Window") ? (
            <p className="mt-0.5 text-[10px] text-muted-foreground">
              Date window: {record.provenance.horizon_window}
            </p>
          ) : null}
          {url ? (
            <a
              href={safeHttpUrl(url)}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-2 inline-flex max-w-full flex-col gap-0.5 text-[11px] font-medium text-primary hover:underline"
            >
              <span className="inline-flex items-center gap-1">
                {record.provenance?.title ? record.provenance.title.slice(0, 120) : "Source article"}
                <ExternalLink className="h-3 w-3 shrink-0" />
              </span>
              <span className="break-all text-[10px] font-normal text-muted-foreground">{url}</span>
            </a>
          ) : null}
        </div>
        <div className="flex shrink-0 items-start gap-2">
          {showCompactThumb ? (
            <a
              href={safeHttpUrl(url) || thumbnailSrc}
              target="_blank"
              rel="noopener noreferrer"
              className="block overflow-hidden rounded-md border border-border/50 bg-muted/20"
            >
              <img
                src={thumbnailSrc}
                alt={`${name} forecast page screenshot`}
                className="h-24 w-24 object-contain object-top"
                loading="lazy"
              />
            </a>
          ) : null}
          {record.direction ? (
            <span
              className={cn(
                "rounded-md px-2 py-1 text-[11px] font-semibold capitalize",
                record.direction === "bullish" && "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
                record.direction === "bearish" && "bg-red-500/10 text-red-700 dark:text-red-300",
                record.direction === "neutral" && "bg-muted text-muted-foreground",
              )}
            >
              {record.direction}
            </span>
          ) : null}
        </div>
      </div>

      {thumbnailSrc && !showCompactThumb ? (
        <p className="text-[10px] text-muted-foreground">
          Listing-page screenshot hidden — open article link for full page
        </p>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
        {replayRecord ? (
          <ForecastReplayChart
            records={replay.records}
            actuals={replay.actuals}
            anchorDay={replayRecord.issue_day}
            horizon={replayRecord.points[0].horizon_days}
            sourceStyles={replayStyles}
            loading={replay.loading}
            height={280}
            emptyHint="NIFTY 50 index projection from source"
          />
        ) : (
          <div className="flex h-[220px] items-center justify-center rounded-lg bg-muted/20 text-[11px] text-muted-foreground">
            {replay.loading ? "Loading forecast replay…" : (replay.note ?? "No recorded forecast to chart")}
          </div>
        )}

        <div className="flex flex-col gap-4">
          <div className="space-y-1 rounded-lg bg-muted/30 p-2.5 text-[11px]">
            <p>
              Target mid: <span className="font-semibold">{fmtLevel(record.target?.mid)}</span>
            </p>
            <p>
              Range: {fmtLevel(record.target?.low)} – {fmtLevel(record.target?.high)}
            </p>
            <p>Expected return: {formatSignedPercent(record.expected_return_pct)}</p>
            <p>
              Target date: {fmtDate(record.target_date)}
              {record.target_date && record.target_date.slice(0, 10) < istTodayIso() ? (
                <span className="ml-1 font-semibold text-amber-700 dark:text-amber-400">(passed)</span>
              ) : null}
            </p>
          </div>
          <div className="flex flex-col gap-2 text-[12px]">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Rationale</p>
            {record.provenance?.summary ? (
              <p className="text-[12px] leading-relaxed text-foreground/90">{record.provenance.summary}</p>
            ) : null}
            <ul className="list-disc space-y-1.5 ps-4 text-foreground/90">
              {(record.rationale_bullets?.length ? record.rationale_bullets : ["No rationale extracted"]).map(
                (bullet, i) => (
                  <li key={`${bullet}-${i}`}>{bullet}</li>
                ),
              )}
            </ul>
            {showApprove ? (
              <button
                type="button"
                onClick={() => void onApprovePath?.()}
                disabled={approvingPath}
                className="mt-1 inline-flex w-fit items-center rounded-md border border-primary/40 bg-primary/10 px-2.5 py-1 text-[11px] font-semibold text-primary hover:bg-primary/15 disabled:opacity-50"
              >
                {approvingPath ? "Approving…" : "Approve navigation path"}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </article>
  );
}
