import { istTodayIso, formatIst } from "@/lib/istTime";
import { useCallback, useState } from "react";
import { Loader2, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { ExternalPredictionCard, fmtDate } from "@/components/prediction/ExternalPredictionCard";
import { ExternalPredictionIssueCard } from "@/components/prediction/ExternalPredictionIssueCard";
import { ExternalPredictionsComparisonChart } from "@/components/charts/ExternalPredictionsComparisonChart";
import { ExternalPredictionsRefreshLogPanel } from "@/components/prediction/ExternalPredictionsRefreshLogPanel";
import { HORIZON_OPTIONS } from "@/components/prediction/PredictionControls";
import type { ExternalRefreshPhase } from "@/hooks/useExternalPredictions";
import { useForecastReplay } from "@/hooks/useForecastReplay";
import type { ExternalPredictionSnapshot, PipelineLogEntry } from "@/lib/api";
import { externalReplayFor, externalSourceId, externalWindow } from "@/lib/forecastReplay/external";
import { filterVisiblePredictions, filterIssuePredictions, computeStreetSummary, fmtLevel, validateAddSourceRequest, buildAddSourcePayload, candidateNeedsEntryUrls, parseMultilineList, normalizeDomain, primarySourceDomain, hasHorizonMismatch, snapshotDisplayUpdatedAt } from "@/lib/externalPredictionsUtils";
import { cn } from "@/lib/utils";
import { statusCodeLabel } from "@/lib/statusCodeLabels";

function fmtTimestamp(iso: string | undefined): string {
  if (!iso) return "Never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return formatIst(d);
}

interface DiscoverPanelProps {
  onDiscover: () => Promise<void>;
  onAddSource: (candidate: Record<string, unknown>) => Promise<void>;
  onRemoveSource: (sourceId: string) => Promise<void>;
  candidates: Array<Record<string, unknown>>;
  sources: ExternalPredictionSnapshot["sources"];
  discovering: boolean;
  busySourceId: string | null;
  onRequestAdd: (candidate: Record<string, unknown>) => void;
}

function parseLines(text: string): string[] {
  return parseMultilineList(text);
}

interface EntryUrlsPromptProps {
  candidate: Record<string, unknown>;
  onCancel: () => void;
  onSubmit: (entryUrls: string[]) => Promise<void>;
  submitting: boolean;
  error: string | null;
}

function EntryUrlsPrompt({ candidate, onCancel, onSubmit, submitting, error }: EntryUrlsPromptProps) {
  const domain =
    normalizeDomain(String(candidate.domain ?? "")) ||
    normalizeDomain(String((candidate.domains as string[] | undefined)?.[0] ?? ""));
  const sampleUrl = String(candidate.sample_url ?? "").trim();
  const [entryUrlsText, setEntryUrlsText] = useState(sampleUrl);
  const [localError, setLocalError] = useState<string | null>(null);

  const handleSubmit = useCallback(async () => {
    const entry_urls = parseLines(entryUrlsText);
    const validated = buildAddSourcePayload(candidate, entry_urls);
    if (!validated.ok) {
      setLocalError(validated.error ?? "Invalid entry URLs.");
      return;
    }
    setLocalError(null);
    await onSubmit(entry_urls);
  }, [candidate, entryUrlsText, onSubmit]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="w-full max-w-md rounded-xl border border-border/60 bg-card p-4 shadow-lg">
        <h3 className="text-sm font-semibold">Entry URLs required</h3>
        <p className="mt-1 text-[11px] text-muted-foreground">
          Add at least one landing page URL for{" "}
          <span className="font-medium text-foreground">
            {String(candidate.display_name ?? domain ?? "this source")}
          </span>
          {domain ? ` (${domain})` : ""} so the browse agent can reach forecast pages.
        </p>
        <textarea
          value={entryUrlsText}
          onChange={(e) => setEntryUrlsText(e.target.value)}
          rows={4}
          className="mt-3 w-full rounded-md border border-border/60 bg-background px-2 py-1.5 text-[11px]"
          placeholder={domain ? `https://${domain}/markets\nhttps://${domain}/markets/{horizon}d` : "https://example.com/markets"}
        />
        {localError || error ? (
          <p className="mt-2 text-[10px] text-red-600 dark:text-red-400">{localError ?? error}</p>
        ) : null}
        <div className="mt-3 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            className="rounded-md border border-border/60 px-3 py-1.5 text-[11px] font-medium hover:bg-muted/40 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={submitting}
            className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-[11px] font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {submitting ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
            Add to watchlist
          </button>
        </div>
      </div>
    </div>
  );
}

function ExternalSourceDiscoverPanel({
  onDiscover,
  onAddSource,
  onRemoveSource,
  candidates,
  sources = [],
  discovering,
  busySourceId,
  onRequestAdd,
}: DiscoverPanelProps) {
  const watchlisted = sources?.filter((s) => s.watchlisted) ?? [];
  const discovered = sources?.filter((s) => !s.watchlisted) ?? [];
  const [manualName, setManualName] = useState("");
  const [manualDomain, setManualDomain] = useState("");
  const [manualEntryUrls, setManualEntryUrls] = useState("");
  const [manualError, setManualError] = useState<string | null>(null);
  const [addingManual, setAddingManual] = useState(false);

  const submitManualAdd = useCallback(async () => {
    const validated = validateAddSourceRequest({
      displayName: manualName,
      domains: [manualDomain],
      entryUrls: parseLines(manualEntryUrls),
      kind: "media",
    });
    if (!validated.ok) {
      setManualError(validated.error ?? "Invalid add-site request.");
      return;
    }
    setManualError(null);
    setAddingManual(true);
    try {
      await onAddSource(validated.payload! as unknown as Record<string, unknown>);
      setManualName("");
      setManualDomain("");
      setManualEntryUrls("");
    } catch (err) {
      setManualError(err instanceof Error ? err.message : "Failed to add source.");
    } finally {
      setAddingManual(false);
    }
  }, [manualDomain, manualEntryUrls, manualName, onAddSource]);

  return (
    <section className="rounded-xl border border-border/60 bg-card/30 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Sources & discovery</h2>
          <p className="text-[11px] text-muted-foreground">
            Crawl4AI + expert agent fetch landing pages for the selected horizon. Click Refresh — never runs automatically.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void onDiscover()}
          disabled={discovering}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-background px-3 py-1.5 text-[11px] font-semibold hover:bg-muted/40 disabled:opacity-50"
        >
          {discovering ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
          Discover sources
        </button>
      </div>

      <div className="mt-4 rounded-lg border border-border/50 bg-background/60 p-3">
        <p className="text-[11px] font-medium text-muted-foreground">Add site manually</p>
        <p className="mt-0.5 text-[10px] text-muted-foreground">
          Domain and entry URLs are required so the browse agent can reach forecast pages.
        </p>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-[10px]">
            <span className="font-medium text-muted-foreground">Display name</span>
            <input
              value={manualName}
              onChange={(e) => setManualName(e.target.value)}
              className="rounded-md border border-border/60 bg-background px-2 py-1.5 text-[11px]"
              placeholder="Example Research"
            />
          </label>
          <label className="flex flex-col gap-1 text-[10px]">
            <span className="font-medium text-muted-foreground">Domain</span>
            <input
              value={manualDomain}
              onChange={(e) => setManualDomain(e.target.value)}
              className="rounded-md border border-border/60 bg-background px-2 py-1.5 text-[11px]"
              placeholder="example.com"
            />
          </label>
        </div>
        <label className="mt-2 flex flex-col gap-1 text-[10px]">
          <span className="font-medium text-muted-foreground">Entry URLs (one per line)</span>
          <textarea
            value={manualEntryUrls}
            onChange={(e) => setManualEntryUrls(e.target.value)}
            rows={3}
            className="rounded-md border border-border/60 bg-background px-2 py-1.5 text-[11px]"
            placeholder={"https://example.com/markets\nhttps://example.com/markets/{horizon}d"}
          />
        </label>
        {manualError ? <p className="mt-2 text-[10px] text-red-600 dark:text-red-400">{manualError}</p> : null}
        <button
          type="button"
          onClick={() => void submitManualAdd()}
          disabled={addingManual}
          className="mt-2 inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-[10px] font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {addingManual ? <Loader2 className="h-3 w-3 animate-spin" /> : <Plus className="h-3 w-3" />}
          Add site
        </button>
      </div>

      {candidates.length ? (
        <div className="mt-3 space-y-2">
          <p className="text-[11px] font-medium text-muted-foreground">New candidates</p>
          {candidates.map((row) => {
            const domain = String(row.domain ?? "");
            const key = domain || String(row.display_name ?? "");
            return (
              <div
                key={key}
                className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border/50 bg-background/60 p-2.5"
              >
                <div className="min-w-0">
                  <p className="text-[12px] font-medium">{String(row.display_name ?? domain)}</p>
                  <p className="text-[10px] text-muted-foreground">{domain}</p>
                  {row.snippet ? (
                    <p className="mt-1 line-clamp-2 text-[11px] text-foreground/80">{String(row.snippet)}</p>
                  ) : null}
                </div>
                <button
                  type="button"
                  onClick={() => onRequestAdd(row)}
                  disabled={busySourceId === key}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-primary px-2 py-1 text-[10px] font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                >
                  {busySourceId === key ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Plus className="h-3 w-3" />
                  )}
                  Add to watchlist
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      <div className="mt-4 grid gap-3 md:grid-cols-2">
        <div>
          <p className="mb-2 text-[11px] font-medium text-muted-foreground">Watchlist ({watchlisted.length})</p>
          <ul className="space-y-1">
            {watchlisted.map((src) => {
              const primaryDomain = primarySourceDomain(src);
              return (
              <li
                key={src.id}
                className="flex items-center justify-between rounded-md bg-muted/20 px-2 py-1.5 text-[11px]"
              >
                <div className="min-w-0">
                  <span className="font-medium">{src.display_name}</span>
                  {primaryDomain ? (
                    <p className="truncate text-[10px] text-muted-foreground">{primaryDomain}</p>
                  ) : null}
                </div>
                {src.removable ? (
                  <button
                    type="button"
                    onClick={() => void onRemoveSource(src.id)}
                    disabled={busySourceId === src.id}
                    className="text-muted-foreground hover:text-red-600"
                    title="Remove from watchlist"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                ) : null}
              </li>
            );
            })}
          </ul>
        </div>
        {discovered.length ? (
          <div>
            <p className="mb-2 text-[11px] font-medium text-muted-foreground">Discovered (not watchlisted)</p>
            <ul className="space-y-1">
              {discovered.map((src) => {
                const primaryDomain = primarySourceDomain(src);
                return (
                <li
                  key={src.id}
                  className="flex items-center justify-between rounded-md bg-muted/10 px-2 py-1.5 text-[11px]"
                >
                  <div className="min-w-0">
                    <span className="font-medium">{src.display_name}</span>
                    {primaryDomain ? (
                      <p className="truncate text-[10px] text-muted-foreground">{primaryDomain}</p>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      onRequestAdd({
                        display_name: src.display_name,
                        domains: src.domains,
                        entry_urls: src.entry_urls,
                        id: src.id,
                        kind: src.kind,
                      })
                    }
                    disabled={busySourceId === src.id}
                    className="inline-flex items-center gap-1 text-primary hover:underline"
                  >
                    <Plus className="h-3 w-3" />
                    Add
                  </button>
                </li>
              );
              })}
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
}

interface Props {
  snapshot: ExternalPredictionSnapshot | null;
  loading: boolean;
  refreshing: boolean;
  refreshPhase?: ExternalRefreshPhase;
  refreshLogs: PipelineLogEntry[];
  runJobId?: string | null;
  reattached?: boolean;
  error: string | null;
  horizonDays: number;
  onHorizonChange: (days: number) => void;
  onRefresh: () => Promise<void>;
  onDiscover: () => Promise<Array<Record<string, unknown>>>;
  onAddSource: (candidate: Record<string, unknown>) => Promise<void>;
  onRemoveSource: (sourceId: string) => Promise<void>;
  onApprovePath?: (sourceId: string) => Promise<void>;
}

export function ExternalPredictionsPanel({
  snapshot,
  loading,
  refreshing,
  refreshPhase = "idle",
  refreshLogs,
  runJobId,
  reattached,
  error,
  horizonDays,
  onHorizonChange,
  onRefresh,
  onDiscover,
  onAddSource,
  onRemoveSource,
  onApprovePath,
}: Props) {
  const [discovering, setDiscovering] = useState(false);
  const [candidates, setCandidates] = useState<Array<Record<string, unknown>>>([]);
  const [busySourceId, setBusySourceId] = useState<string | null>(null);
  const [approvingSourceId, setApprovingSourceId] = useState<string | null>(null);
  const [pendingAddCandidate, setPendingAddCandidate] = useState<Record<string, unknown> | null>(null);
  const [addFlowError, setAddFlowError] = useState<string | null>(null);
  const [addingWithPrompt, setAddingWithPrompt] = useState(false);

  const handleDiscover = useCallback(async () => {
    setDiscovering(true);
    setAddFlowError(null);
    try {
      const rows = await onDiscover();
      setCandidates(rows);
    } catch (err) {
      setAddFlowError(err instanceof Error ? `Discover sources failed: ${err.message}` : "Discover sources failed.");
    } finally {
      setDiscovering(false);
    }
  }, [onDiscover]);

  const handleAdd = useCallback(
    async (candidate: Record<string, unknown>, entryUrlsOverride?: string[]) => {
      const key = String(candidate.id ?? candidate.domain ?? candidate.display_name ?? "");
      setBusySourceId(key);
      setAddFlowError(null);
      try {
        const validated = buildAddSourcePayload(candidate, entryUrlsOverride);
        if (!validated.ok) {
          setAddFlowError(validated.error ?? "Invalid add-site request.");
          return;
        }
        await onAddSource(validated.payload! as unknown as Record<string, unknown>);
        setPendingAddCandidate(null);
      } catch (err) {
        setAddFlowError(err instanceof Error ? err.message : "Failed to add source.");
        throw err;
      } finally {
        setBusySourceId(null);
      }
    },
    [onAddSource],
  );

  const handleRequestAdd = useCallback(
    (candidate: Record<string, unknown>) => {
      setAddFlowError(null);
      if (candidateNeedsEntryUrls(candidate)) {
        setPendingAddCandidate(candidate);
        return;
      }
      handleAdd(candidate).catch(() => undefined); // handleAdd already put the failure in addFlowError
    },
    [handleAdd],
  );

  const handlePromptSubmit = useCallback(
    async (entryUrls: string[]) => {
      if (!pendingAddCandidate) return;
      setAddingWithPrompt(true);
      setAddFlowError(null);
      try {
        await handleAdd(pendingAddCandidate, entryUrls);
      } catch {
        // error surfaced via addFlowError
      } finally {
        setAddingWithPrompt(false);
      }
    },
    [handleAdd, pendingAddCandidate],
  );

  const handleRemove = useCallback(
    async (sourceId: string) => {
      setBusySourceId(sourceId);
      setAddFlowError(null);
      try {
        await onRemoveSource(sourceId);
      } catch (err) {
        setAddFlowError(err instanceof Error ? `Remove source failed: ${err.message}` : "Remove source failed.");
      } finally {
        setBusySourceId(null);
      }
    },
    [onRemoveSource],
  );

  const handleApprovePath = useCallback(
    async (sourceId: string) => {
      if (!onApprovePath) return;
      setApprovingSourceId(sourceId);
      setAddFlowError(null);
      try {
        await onApprovePath(sourceId);
      } catch (err) {
        setAddFlowError(err instanceof Error ? `Approve navigation path failed: ${err.message}` : "Approve navigation path failed.");
      } finally {
        setApprovingSourceId(null);
      }
    },
    [onApprovePath],
  );

  const sourceMap = new Map((snapshot?.sources ?? []).map((s) => [s.id, s]));
  const allPredictions = snapshot?.predictions ?? [];
  const visiblePredictions = filterVisiblePredictions(allPredictions);
  const issuePredictions = filterIssuePredictions(allPredictions);
  const skippedCount = allPredictions.length - visiblePredictions.length - issuePredictions.length;
  const mismatchCount = visiblePredictions.filter((p) => hasHorizonMismatch(p)).length;
  const summary = computeStreetSummary(snapshot, horizonDays);
  const notRead = Boolean(error) && !snapshot; // nothing was read: no count or "none cached" claim
  const displayUpdatedAt = snapshotDisplayUpdatedAt(snapshot);
  const failed = snapshot?.sources_error ?? 0;
  const empty = snapshot?.sources_not_found ?? 0;
  // a refresh that ran and got nothing must not read as "never fetched" or as a good cache
  const nothingFound = Boolean(snapshot?.fetched_at) && !snapshot?.sources_ok && failed + empty > 0;

  // one request for every card: the registered sources of the visible forecasts, one shared window
  const replayIds = [...new Set(visiblePredictions.filter((p) => sourceMap.has(p.source_id)).map((p) => externalSourceId(p.source_id)))].sort();
  const { start, end } = externalWindow(visiblePredictions, istTodayIso());
  const replay = useForecastReplay({ ticker: "NIFTY", sources: replayIds, start, end, horizon: horizonDays, provenance: "live" });

  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-xl border border-border/60 bg-card/30 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">Street forecast summary</h2>
            <p className="text-[11px] text-muted-foreground">
              {notRead ? "Street views not loaded" : `${summary.countedCount} of ${summary.watchlistCount} sources state a ${horizonDays}d target`}
              {summary.spot != null ? ` · NIFTY spot ${fmtLevel(summary.spot)}${summary.spotAsOf ? ` (as of ${fmtDate(summary.spotAsOf)})` : ""}` : ""}
            </p>
          </div>
          <p className="text-[11px] text-muted-foreground">
            Last updated: {notRead ? "unknown" : fmtTimestamp(summary.fetchedAt ?? undefined)}
            {snapshot?.is_stale && summary.fetchedAt ? (
              <span className="ml-1 font-semibold text-amber-700 dark:text-amber-400">(stale: these targets are old)</span>
            ) : null}
          </p>
        </div>
        {summary.targetMedian != null ? (
          <p className="mt-2 text-[12px]">
            Target range{" "}
            <span className="font-semibold tabular-nums">
              {fmtLevel(summary.targetMin)} – {fmtLevel(summary.targetMax)}
            </span>{" "}
            (median {fmtLevel(summary.targetMedian)})
          </p>
        ) : (
          <p className="mt-2 text-[11px] text-muted-foreground">
            {summary.longHorizon.length || summary.undated.length || summary.passed.length
              ? `No street target at the ${horizonDays}d horizon.`
              : notRead
                ? "Stored street views could not be read."
                : nothingFound
                  ? `The last refresh found no forecast: ${failed} source(s) failed, ${empty} had none.`
                  : "No cached forecasts — click Refresh to fetch street views."}
          </p>
        )}
        {summary.longHorizon.length ? (
          <p className="mt-1 text-[11px] text-muted-foreground" data-testid="long-horizon-targets">
            Long-horizon targets (not in range):{" "}
            {summary.longHorizon.map((x) => `${sourceMap.get(x.sourceId)?.display_name ?? x.sourceId} ${fmtLevel(x.mid)}`).join(", ")}
          </p>
        ) : null}
        {summary.passed.length ? (
          <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-400" data-testid="passed-targets">
            Target date passed (not counted):{" "}
            {summary.passed
              .map((x) => `${sourceMap.get(x.sourceId)?.display_name ?? x.sourceId} ${fmtLevel(x.mid)} (${fmtDate(x.targetDate)})`)
              .join(", ")}
          </p>
        ) : null}
        {summary.undated.length ? (
          <p className="mt-1 text-[11px] text-muted-foreground" data-testid="undated-targets">
            No target date stated (not counted):{" "}
            {summary.undated.map((x) => `${sourceMap.get(x.sourceId)?.display_name ?? x.sourceId} ${fmtLevel(x.mid)}`).join(", ")}
          </p>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/60 bg-card/40 p-3">
        <div>
          <h1 className="text-base font-semibold">Miscellaneous — Street views</h1>
          <p className="text-[11px] text-muted-foreground">
            Third-party NIFTY 50 forecasts from media, brokers, and global banks.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
            Horizon
            <select
              value={horizonDays}
              onChange={(e) => onHorizonChange(Number(e.target.value))}
              className="rounded-md border border-border/60 bg-background px-2 py-1 text-[11px] text-foreground"
            >
              {[7, 14, 21, 30, 60].map((d) => {
                const opt = HORIZON_OPTIONS.find((o) => o.days === d);
                return (
                  <option key={d} value={d}>
                    {opt?.label ?? `${d}d`}
                  </option>
                );
              })}
            </select>
          </label>
          <button
            type="button"
            onClick={() => void onRefresh()}
            disabled={refreshing}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-[11px] font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50",
            )}
          >
            {refreshing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            {refreshPhase === "starting"
              ? "Starting…"
              : refreshing
                ? "Refreshing…"
                : "Refresh"}
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
        <span>Last updated: {notRead ? "unknown" : fmtTimestamp(displayUpdatedAt ?? undefined)}</span>
        {snapshot?.sources_ok != null ? (
          <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 tabular-nums text-emerald-800 dark:text-emerald-300">
            {snapshot.sources_ok} forecast{snapshot.sources_ok === 1 ? "" : "s"}
          </span>
        ) : null}
        {(snapshot?.sources_error ?? 0) > 0 ? (
          <span className="rounded-full bg-red-500/10 px-2 py-0.5 tabular-nums text-red-700 dark:text-red-300">
            {snapshot?.sources_error} crawl error{(snapshot?.sources_error ?? 0) === 1 ? "" : "s"}
          </span>
        ) : null}
        {(snapshot?.sources_not_found ?? 0) > 0 ? (
          <span className="rounded-full bg-amber-500/10 px-2 py-0.5 tabular-nums text-amber-800 dark:text-amber-300">
            {snapshot?.sources_not_found} no forecast
          </span>
        ) : null}
        {(snapshot?.refresh_attempt_failures ?? 0) > 0 ? (
          <span className="rounded-full bg-amber-500/15 px-2 py-0.5 font-medium text-amber-800 dark:text-amber-300">
            {snapshot?.refresh_attempt_failures} refresh failed — cached kept
          </span>
        ) : null}
        {refreshing && runJobId ? (
          <span className="rounded-full bg-blue-500/15 px-2 py-0.5 font-mono text-[10px] text-blue-700 dark:text-blue-300">
            Run {runJobId.slice(0, 8)}
            {reattached ? " · reattached" : ""}
          </span>
        ) : null}
        {snapshot?.is_stale ? (
          <span className="rounded-full bg-amber-500/15 px-2 py-0.5 font-semibold text-amber-700 dark:text-amber-300">
            Stale — click Refresh
          </span>
        ) : snapshot?.fetched_at && !nothingFound ? (
          <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 font-semibold text-emerald-700 dark:text-emerald-300">
            Cached
          </span>
        ) : null}
      </div>

      {snapshot?.source_health?.length ? (
        <div className="rounded-xl border border-border/60 bg-card/40 p-3">
          <p className="mb-2 text-[11px] font-semibold text-muted-foreground">Source health</p>
          <div className="flex flex-wrap gap-1.5">
            {snapshot.source_health.map((row) => {
              const pillClass =
                row.status === "available"
                  ? "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300"
                  : row.status === "stale"
                    ? "bg-amber-500/10 text-amber-800 dark:text-amber-300"
                    : row.status === "error"
                      ? "bg-red-500/10 text-red-700 dark:text-red-300"
                      : "bg-muted text-muted-foreground";
              return (
                <span
                  key={row.source_id}
                  title={row.last_error_code ? statusCodeLabel(row.last_error_code) : undefined}
                  className={cn("rounded-full px-2 py-0.5 text-[10px] font-medium", pillClass)}
                >
                  {row.display_name} · {row.status}
                </span>
              );
            })}
          </div>
        </div>
      ) : null}

      {error ? (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-[12px] text-red-700 dark:text-red-300">
          {error}
        </div>
      ) : null}

      <ExternalPredictionsRefreshLogPanel
        logs={refreshLogs}
        refreshing={refreshing}
        refreshPhase={refreshPhase}
      />

      {loading && !snapshot ? (
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading cached forecasts…
        </div>
      ) : null}

      {snapshot ? (
        <>
          <ExternalPredictionsComparisonChart snapshot={snapshot} horizonDays={horizonDays} replay={replay.bundle} />
          {mismatchCount > 0 ? (
            <p className="text-[11px] text-amber-800 dark:text-amber-300">
              {mismatchCount} source(s) have horizon mismatch — comparison chart uses each article&apos;s target date horizon.
            </p>
          ) : null}
          {visiblePredictions.length === 0 && !refreshing ? (
            <div className="rounded-lg border border-border/60 bg-muted/20 px-4 py-8 text-center text-[12px] text-muted-foreground">
              {issuePredictions.length > 0
                ? `No usable NIFTY 50 forecasts for ${horizonDays}d — see ${issuePredictions.length} source issue(s) below.`
                : `No NIFTY 50 index forecasts found for ${horizonDays}d — try another horizon or click Refresh.`}
              {skippedCount > 0 ? (
                <p className="mt-2 text-[11px]">{skippedCount} source(s) had no forecast row for this horizon.</p>
              ) : null}
            </div>
          ) : null}
          {skippedCount > 0 && visiblePredictions.length > 0 ? (
            <p className="text-[11px] text-muted-foreground">
              {skippedCount} source(s) hidden — no forecast row for {horizonDays}d (see issues below if any).
            </p>
          ) : null}
          {issuePredictions.length > 0 ? (
            <section className="space-y-2">
              <h2 className="text-sm font-semibold text-foreground">Sources with issues ({issuePredictions.length})</h2>
              <p className="text-[11px] text-muted-foreground">
                These sources did not produce a usable NIFTY 50 forecast on the latest refresh attempt.
              </p>
              <div className="grid gap-3">
                {issuePredictions.map((record) => (
                  <ExternalPredictionIssueCard
                    key={record.source_id}
                    record={record}
                    source={sourceMap.get(record.source_id)}
                  />
                ))}
              </div>
            </section>
          ) : null}
          <ExternalSourceDiscoverPanel
            onDiscover={handleDiscover}
            onAddSource={handleAdd}
            onRemoveSource={handleRemove}
            candidates={candidates}
            sources={snapshot.sources}
            discovering={discovering}
            busySourceId={busySourceId}
            onRequestAdd={handleRequestAdd}
          />
          <div className="grid gap-4">
            {visiblePredictions.map((record) => (
              <ExternalPredictionCard
                key={record.source_id}
                record={record}
                source={sourceMap.get(record.source_id)}
                horizonDays={horizonDays}
                replay={externalReplayFor(replay.bundle, record.source_id, replay.error, replay.loading)}
                onApprovePath={
                  onApprovePath ? () => handleApprovePath(record.source_id) : undefined
                }
                approvingPath={approvingSourceId === record.source_id}
              />
            ))}
          </div>
        </>
      ) : null}
      {pendingAddCandidate ? (
        <EntryUrlsPrompt
          candidate={pendingAddCandidate}
          onCancel={() => {
            setPendingAddCandidate(null);
            setAddFlowError(null);
          }}
          onSubmit={handlePromptSubmit}
          submitting={addingWithPrompt}
          error={addFlowError}
        />
      ) : null}
      {addFlowError && !pendingAddCandidate ? (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-[12px] text-red-700 dark:text-red-300">
          {addFlowError}
        </div>
      ) : null}
    </div>
  );
}
