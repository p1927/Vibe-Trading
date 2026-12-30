import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hub } from "@/pages/Hub";
import { api } from "@/lib/api";

vi.mock("@/components/NewsPipelineGraph", () => ({ NewsPipelineGraph: () => null }));
vi.mock("@/components/news/EventsCalendar", () => ({ EventsCalendar: () => null }));
vi.mock("@/components/news/FactorRegistryGaps", () => ({ FactorRegistryGaps: () => null }));
vi.mock("@/components/ObservabilityIssuesPanel", () => ({ ObservabilityIssuesPanel: () => null }));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getHubStatus: vi.fn(),
      getHubNewsPipelineConfig: vi.fn(),
      getObservabilitySummary: vi.fn(),
      updateHubNewsPipelineConfig: vi.fn(),
      drainHubStaging: vi.fn(),
      runHubNewsIngest: vi.fn(),
    },
  };
});

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

function status(hub: Record<string, unknown> = {}) {
  return { status: "ok", hub: { generated_at: "2026-10-13T00:00:00Z", ...hub } };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear(); // the schedule section's open/closed state persists there
  mocked.getHubStatus.mockResolvedValue(status());
  mocked.getHubNewsPipelineConfig.mockResolvedValue({ config: { relevance_min_confidence: 0.55 } });
  mocked.getObservabilitySummary.mockResolvedValue({ open_issue_count: 0 });
});

describe("Hub page", () => {
  it("a failed first load claims nothing about news or the hub", async () => {
    mocked.getHubStatus.mockRejectedValue(new Error("hub down"));
    render(<Hub />);
    expect(await screen.findByText("hub down")).toBeInTheDocument();
    expect(screen.queryByText(/No index snapshot/)).not.toBeInTheDocument();
    expect(screen.queryByText("Verified news")).not.toBeInTheDocument();
    expect(document.querySelector(".border-dashed")).toBeNull();
  });

  it("source health lists every circuit, degraded ones first", async () => {
    const rows = Array.from({ length: 15 }, (_, i) => ({ vendor: `v${i}`, capability: "f", status: "available" }));
    mocked.getHubStatus.mockResolvedValue(
      status({ source_availability: [...rows, { vendor: "zed", capability: "f", status: "unavailable" }] }),
    );
    render(<Hub />);
    const down = await screen.findByText("zed · f");
    expect(down.closest("ul")?.querySelectorAll("li")).toHaveLength(16);
    expect(down.closest("ul")?.querySelector("li")).toHaveTextContent("zed · f");
  });

  it("counts cut at the read cap say they are a floor", async () => {
    mocked.getHubStatus.mockResolvedValue({
      ...status({ news_inventory: { distilled_in_union: 50, distilled_capped: true, items: [{ title: "a" }] } }),
      news_page: { total_count: 50, has_more: true },
    });
    render(<Hub />);
    expect(await screen.findByText(/50\+ distilled/)).toBeInTheDocument();
    expect(screen.getByText(/of 50\+/)).toBeInTheDocument();
  });

  it("D393: a closed LLM-Wiki is a deferral notice, never a paused pipeline", async () => {
    mocked.getHubStatus.mockResolvedValue(
      status({
        news_staging: {
          pipeline_paused: false,
          wiki_deferred: true,
          llm_wiki_ok: false,
          user_message: "Start LLM Wiki.app",
          queued: 3,
        },
      }),
    );
    render(<Hub />);
    const banner = await screen.findByTestId("wiki-deferred-banner");
    expect(banner).toHaveTextContent("Start LLM Wiki.app");
    expect(banner).toHaveTextContent(/news ingest, verification and story creation keep running/);
    expect(screen.queryByText("News distillation paused")).toBeNull();
  });

  it("a pause (missing adapter) never blames LLM-Wiki", async () => {
    mocked.getHubStatus.mockResolvedValue(
      status({ news_staging: { pipeline_paused: true, pause_reason: "no_generative_adapter", queued: 1 } }),
    );
    render(<Hub />);
    expect(await screen.findByText("News distillation paused")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/check LLM-Wiki/);
  });

  it("shows why the schedule card is missing when the config call fails", async () => {
    mocked.getHubNewsPipelineConfig.mockRejectedValue(new Error("config 503"));
    render(<Hub />);
    expect(await screen.findByRole("alert")).toHaveTextContent("News pipeline schedule: config 503");
    expect(screen.queryByText("News pipeline schedule")).toBeNull();
  });

  it("shows em-dashes, not zeros, for counts the hub did not report", async () => {
    mocked.getHubStatus.mockResolvedValue(status());
    render(<Hub />);
    expect(await screen.findByText(/— pending in queue/)).toBeInTheDocument();
    expect(screen.getByText(/— staging live/)).toBeInTheDocument();
    expect(screen.getByText(/Entity pipeline:\s*unknown/)).toBeInTheDocument();
    expect(
      screen.getByText((_, el) => el?.tagName === "P" && /Enabled:\s*unknown/.test(el.textContent ?? "")),
    ).toBeInTheDocument();
  });

  it("a real 0 stays 0 for a count the hub did report", async () => {
    mocked.getHubStatus.mockResolvedValue(status({ news_staging: { queued: 0 }, news_inventory: { pending_count: 0 } }));
    render(<Hub />);
    expect(await screen.findByText(/0 pending in queue/)).toBeInTheDocument();
  });

  it("factor coverage: an unreported gate minimum is an em-dash, a reported 0 stays 0%", async () => {
    mocked.getHubStatus.mockResolvedValue(status({ factor_coverage: { passes_gate: false } }));
    const { unmount } = render(<Hub />);
    const gate = (await screen.findByText("Gate min:")).parentElement!;
    expect(gate).toHaveTextContent("Gate min: — · fail");
    expect(gate).not.toHaveTextContent("0%");
    unmount();
    mocked.getHubStatus.mockResolvedValue(status({ factor_coverage: { passes_gate: false, min_pct: 0 } }));
    render(<Hub />);
    expect(await screen.findByText("0%")).toBeInTheDocument();
  });

  it("an ingest that lost some sources says which", async () => {
    mocked.runHubNewsIngest.mockResolvedValue({ status: "partial", message: "sources failed: rss" });
    render(<Hub />);
    fireEvent.click(await screen.findByRole("button", { name: "Run full ingest now" }));
    expect(await screen.findByText("sources failed: rss")).toBeInTheDocument();
  });

  it("lets min relevance confidence be set to 0 instead of snapping back to the default", async () => {
    render(<Hub />);
    fireEvent.click(await screen.findByText("Show schedule settings"));
    const field = (await screen.findByText("Min relevance confidence")).parentElement!.querySelector("input")!;
    fireEvent.change(field, { target: { value: "0" } });
    expect(field).toHaveValue(0);
  });

  it("a reload (the 30s poll runs the same load) does not overwrite an unsaved schedule draft", async () => {
    render(<Hub />);
    fireEvent.click(await screen.findByText("Show schedule settings"));
    const field = (await screen.findByText("Min relevance confidence")).parentElement!.querySelector("input")!;
    fireEvent.change(field, { target: { value: "0.9" } });
    mocked.getHubNewsPipelineConfig.mockResolvedValue({ config: { relevance_min_confidence: 0.1 } });
    const before = mocked.getHubNewsPipelineConfig.mock.calls.length;
    fireEvent.click(screen.getByText("Refresh"));
    await waitFor(() => expect(mocked.getHubNewsPipelineConfig.mock.calls.length).toBeGreaterThan(before));
    await new Promise((r) => setTimeout(r, 50));
    expect(field).toHaveValue(0.9);
  });

  it("saves only edited fields even when polling refreshes the server config", async () => {
    mocked.getHubNewsPipelineConfig.mockResolvedValue({ config: {
      relevance_min_confidence: 0.55, light_lookback_days: 1,
    } });
    mocked.updateHubNewsPipelineConfig.mockResolvedValue({ config: {
      relevance_min_confidence: 0, light_lookback_days: 2,
    } });
    render(<Hub />);
    fireEvent.click(await screen.findByText("Show schedule settings"));
    const field = (await screen.findByText("Min relevance confidence")).parentElement!.querySelector("input")!;
    fireEvent.change(field, { target: { value: "0" } });
    mocked.getHubNewsPipelineConfig.mockResolvedValue({ config: {
      relevance_min_confidence: 0.55, light_lookback_days: 2,
    } });
    const before = mocked.getHubNewsPipelineConfig.mock.calls.length;
    fireEvent.click(screen.getByText("Refresh"));
    await waitFor(() => expect(mocked.getHubNewsPipelineConfig.mock.calls.length).toBeGreaterThan(before));
    await new Promise((resolve) => setTimeout(resolve, 50));
    fireEvent.click(screen.getByText("Save schedule"));
    await waitFor(() => expect(mocked.updateHubNewsPipelineConfig).toHaveBeenCalledWith({ relevance_min_confidence: 0 }));
    await waitFor(() => expect(field).toHaveValue(0));
    // The acknowledged result becomes the next draft baseline.
    fireEvent.click(screen.getByText("Save schedule"));
    await waitFor(() => expect(mocked.updateHubNewsPipelineConfig).toHaveBeenLastCalledWith({}));
  });

  it("labels the last maintainer run with its own finish time, and says when none was recorded", async () => {
    mocked.getHubStatus.mockResolvedValue(
      status({ news_maintainer: { present: true, mode: "maintenance", stages: [], finished_at: "2026-10-01T08:00:00Z" } }),
    );
    const { unmount } = render(<Hub />);
    expect(await screen.findByText(/^Finished /)).toBeInTheDocument();
    unmount();
    mocked.getHubStatus.mockResolvedValue(status({ news_maintainer: { present: true, mode: "maintenance", stages: [] } }));
    render(<Hub />);
    expect(await screen.findByText("Finish time not recorded")).toBeInTheDocument();
  });

  it("a slow response for the previous page does not overwrite the current one", async () => {
    let releaseSlow!: (v: unknown) => void;
    mocked.getHubStatus
      .mockReturnValueOnce(new Promise((resolve) => { releaseSlow = resolve; })) // mount load: slow
      .mockResolvedValue(status({ news_staging: { queued: 7 } })); // later load: fast
    render(<Hub />);
    fireEvent.click(await screen.findByText("Refresh"));
    expect(await screen.findByText(/7 pending in queue/)).toBeInTheDocument();
    releaseSlow(status({ news_staging: { queued: 99 } }));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/99 pending in queue/)).toBeNull();
    expect(screen.getByText(/7 pending in queue/)).toBeInTheDocument();
  });

  it("warns when the news drain is stuck, with the deferred count and the quota error", async () => {
    mocked.getHubStatus.mockResolvedValue(
      status({
        news_staging: { queued: 6, worker_last: { processed: 6, deferred: 6, errors: 0, defer_error: "quota 2056" } },
        news_pipeline: { drain_stalled: ["NIFTY"] },
      }),
    );
    render(<Hub />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("NIFTY");
    expect(alert.textContent).toContain("6 items deferred");
    expect(alert.textContent).toContain("quota 2056");
  });

  it("a failed news-pipeline status read is said, not left looking like a healthy drain", async () => {
    mocked.getHubStatus.mockResolvedValue(status({ news_staging: { queued: 6 }, news_pipeline: { error: "parquet unreadable" } }));
    render(<Hub />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/status could not be read.*parquet unreadable/);
  });

  it("cards can shrink, so one long error word does not widen the phone column and clip the cards below", async () => {
    render(<Hub />);
    expect((await screen.findByText("Source health")).parentElement).toHaveClass("min-w-0");
  });

  it.each([
    ["answers partial", () => mocked.drainHubStaging.mockResolvedValue({ status: "partial", message: "2 groups failed" })],
    ["answers paused", () => mocked.drainHubStaging.mockResolvedValue({ status: "paused", message: "2 groups failed" })],
  ])("a drain that %s keeps its message through the reload that follows it", async (_name, arrange) => {
    arrange();
    render(<Hub />);
    const drain = await screen.findByRole("button", { name: "Drain staging (20)" });
    const loads = mocked.getHubStatus.mock.calls.length;
    fireEvent.click(drain);
    expect(await screen.findByText("2 groups failed")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Refresh")); // a later reload the user asks for clears it
    await waitFor(() => expect(mocked.getHubStatus.mock.calls.length).toBeGreaterThan(loads));
    expect(screen.queryByText("2 groups failed")).toBeNull();
  });
});
