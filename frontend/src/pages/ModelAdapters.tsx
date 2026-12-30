import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, RefreshCw, Cpu } from "lucide-react";
import { cn } from "@/lib/utils";
import { api, type ModelAdapter } from "@/lib/api";

function StatCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border bg-card p-4 shadow-sm">
      <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">{title}</p>
      <div className="mt-2">{children}</div>
    </div>
  );
}

type Draft = {
  priority: number;
  fallback_adapter_id: string;
  rpm: number;
  max_concurrent: number;
};

// MiniMax's request rate and concurrency are the account queue's (minimax_queue), not this per-adapter
// field: the registry refuses a rate_limit for it, so both are shown read-only and never sent.
const SHARED_PACE_PROVIDERS = new Set(["minimax"]);

/** Locale key (modelAdapters.*) for why this draft cannot be saved, or null. The backend persists whatever it is sent, and one bad
 * value (0 rpm, a fraction for priority) would break every adapter lookup until hand-edited. */
type DraftProblemKey = "modelAdapters.problemPriority" | "modelAdapters.problemRpm" | "modelAdapters.problemMaxConcurrent";

function draftProblem(draft: Draft, sharedPace: boolean): DraftProblemKey | null {
  if (!Number.isInteger(draft.priority)) return "modelAdapters.problemPriority";
  if (!sharedPace && !(Number.isInteger(draft.rpm) && draft.rpm >= 1)) return "modelAdapters.problemRpm";
  if (!sharedPace && !(Number.isInteger(draft.max_concurrent) && draft.max_concurrent >= 1)) return "modelAdapters.problemMaxConcurrent";
  return null;
}

function draftFromAdapter(adapter: ModelAdapter): Draft {
  return {
    priority: adapter.priority,
    fallback_adapter_id: adapter.fallback_adapter_id ?? "",
    rpm: adapter.rate_limit.rpm,
    max_concurrent: adapter.rate_limit.max_concurrent,
  };
}

export function ModelAdapters() {
  const { t } = useTranslation();
  const [adapters, setAdapters] = useState<ModelAdapter[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getModelAdapters();
      // A reply without the list is a failed read, not "none registered".
      if (!Array.isArray(res?.adapters)) throw new Error(res?.message || "/trade/model-adapters returned no adapters list (unexpected response)");
      const list = res.adapters;
      setAdapters(list);
      setDrafts(Object.fromEntries(list.map((a) => [a.adapter_id, draftFromAdapter(a)])));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const patchDraft = (adapterId: string, patch: Partial<Draft>) => {
    setDrafts((prev) => ({ ...prev, [adapterId]: { ...prev[adapterId], ...patch } }));
  };

  const toggleEnabled = async (adapter: ModelAdapter) => {
    setBusy(adapter.adapter_id);
    setError(null);
    try {
      const res = await api.updateModelAdapter(adapter.adapter_id, { enabled: !adapter.enabled });
      // A reply without the list is a failed read, not "none registered".
      if (!Array.isArray(res?.adapters)) throw new Error(res?.message || "/trade/model-adapters returned no adapters list (unexpected response)");
      const list = res.adapters;
      setAdapters(list);
      setDrafts(Object.fromEntries(list.map((a) => [a.adapter_id, draftFromAdapter(a)])));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const saveDraft = async (adapter: ModelAdapter) => {
    const draft = drafts[adapter.adapter_id];
    if (!draft) return;
    setBusy(adapter.adapter_id);
    setError(null);
    try {
      const res = await api.updateModelAdapter(adapter.adapter_id, {
        priority: draft.priority,
        fallback_adapter_id: draft.fallback_adapter_id || null,
        ...(SHARED_PACE_PROVIDERS.has(adapter.provider)
          ? {}
          : { rate_limit: { rpm: draft.rpm, max_concurrent: draft.max_concurrent } }),
      });
      // A reply without the list is a failed read, not "none registered".
      if (!Array.isArray(res?.adapters)) throw new Error(res?.message || "/trade/model-adapters returned no adapters list (unexpected response)");
      const list = res.adapters;
      setAdapters(list);
      setDrafts(Object.fromEntries(list.map((a) => [a.adapter_id, draftFromAdapter(a)])));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const byKind = (kind: string) => adapters.filter((a) => a.kind === kind);

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-6">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Cpu className="h-5 w-5 text-muted-foreground" />
          <h1 className="text-lg font-semibold">{t("modelAdapters.title")}</h1>
        </div>
        <button
          onClick={load}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50"
        >
          {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          {t("modelAdapters.refresh")}
        </button>
      </div>
      <p className="text-sm text-muted-foreground">
        {t("modelAdapters.intro")}
      </p>

      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {(["generative", "embedding"] as const).map((kind) => {
        const list = byKind(kind);
        if (!list.length) return null;
        return (
          <div key={kind} className="space-y-3">
            <h2 className="text-sm font-semibold capitalize text-muted-foreground">{t(kind === "generative" ? "modelAdapters.generativeAdapters" : "modelAdapters.embeddingAdapters")}</h2>
            {kind === "generative" && !list.some((a) => a.enabled) && (
              <p role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-300">
                {t("modelAdapters.noGenerative")}
              </p>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              {list.map((adapter) => {
                const draft = drafts[adapter.adapter_id] ?? draftFromAdapter(adapter);
                const isBusy = busy === adapter.adapter_id;
                const sharedPace = SHARED_PACE_PROVIDERS.has(adapter.provider);
                const problem = draftProblem(draft, sharedPace);
                return (
                  <StatCard key={adapter.adapter_id} title={adapter.adapter_id}>
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <div>
                          <p className="text-sm font-medium">{adapter.provider}</p>
                          <p className="text-xs text-muted-foreground">{adapter.model}</p>
                        </div>
                        <label className="flex items-center gap-1.5 text-xs">
                          <input
                            type="checkbox"
                            checked={adapter.enabled}
                            disabled={isBusy}
                            onChange={() => toggleEnabled(adapter)}
                            className="rounded border-border"
                          />
                          <span className={cn(adapter.enabled ? "text-green-600 dark:text-green-400" : "text-muted-foreground")}>
                            {adapter.enabled ? t("modelAdapters.enabled") : t("modelAdapters.disabled")}
                          </span>
                        </label>
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <label className="space-y-1 text-xs">
                          <span className="text-muted-foreground">{t("modelAdapters.priority")}</span>
                          <input
                            type="number"
                            step={1}
                            value={draft.priority}
                            onChange={(e) => patchDraft(adapter.adapter_id, { priority: Number(e.target.value) })}
                            className="w-full rounded border border-border bg-background px-2 py-1 text-sm"
                          />
                        </label>
                        <label className="space-y-1 text-xs">
                          <span className="text-muted-foreground">{t("modelAdapters.fallbackAdapter")}</span>
                          <select
                            value={draft.fallback_adapter_id}
                            onChange={(e) => patchDraft(adapter.adapter_id, { fallback_adapter_id: e.target.value })}
                            className="w-full rounded border border-border bg-background px-2 py-1 text-sm"
                          >
                            <option value="">{t("modelAdapters.none")}</option>
                            {adapters
                              .filter((a) => a.kind === adapter.kind && a.adapter_id !== adapter.adapter_id)
                              .map((a) => (
                                <option key={a.adapter_id} value={a.adapter_id}>
                                  {a.adapter_id}
                                </option>
                              ))}
                          </select>
                        </label>
                        <label className="space-y-1 text-xs">
                          <span className="text-muted-foreground">{t("modelAdapters.requestsPerMin")}</span>
                          <input
                            type="number"
                            min={1}
                            disabled={sharedPace}
                            title={sharedPace ? t("modelAdapters.requestsPerMinTitle") : undefined}
                            value={draft.rpm}
                            onChange={(e) => patchDraft(adapter.adapter_id, { rpm: Number(e.target.value) })}
                            className="w-full rounded border border-border bg-background px-2 py-1 text-sm"
                          />
                        </label>
                        <label className="space-y-1 text-xs">
                          <span className="text-muted-foreground">{t("modelAdapters.maxConcurrent")}</span>
                          <input
                            type="number"
                            min={1}
                            disabled={sharedPace}
                            title={sharedPace ? t("modelAdapters.requestsPerMinTitle") : undefined}
                            value={draft.max_concurrent}
                            onChange={(e) => patchDraft(adapter.adapter_id, { max_concurrent: Number(e.target.value) })}
                            className="w-full rounded border border-border bg-background px-2 py-1 text-sm"
                          />
                        </label>
                      </div>

                      {sharedPace && (
                        <p className="text-[11px] text-muted-foreground">
                          {t("modelAdapters.requestsPerMinShared")}
                        </p>
                      )}
                      {problem && (
                        <p role="alert" className="text-[11px] text-red-700 dark:text-red-300">
                          {t(problem)}
                        </p>
                      )}
                      <button
                        onClick={() => saveDraft(adapter)}
                        disabled={isBusy || problem !== null}
                        className="w-full rounded-lg border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50"
                      >
                        {isBusy ? t("modelAdapters.saving") : t("modelAdapters.save")}
                      </button>
                    </div>
                  </StatCard>
                );
              })}
            </div>
          </div>
        );
      })}

      {!loading && !error && !adapters.length && (
        <p className="text-sm text-muted-foreground">{t("modelAdapters.empty")}</p>
      )}
    </div>
  );
}
