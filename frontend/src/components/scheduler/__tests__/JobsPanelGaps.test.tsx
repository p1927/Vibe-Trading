import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { JobsPanel } from "@/components/scheduler/JobsPanel";
import type { ScheduledRun, SchedulerRegistryEntry } from "@/lib/api";

const props = {
  runs: [] as ScheduledRun[],
  registryEntries: [] as SchedulerRegistryEntry[],
  busyId: null,
  bulkResumeBusy: false,
  actionError: null,
  expandedLogKey: null,
  setExpandedLogKey: vi.fn(),
  onTogglePause: vi.fn(),
  onToggleRegistryPause: vi.fn(),
  onTriggerRegistry: vi.fn(),
  onCancelRun: vi.fn(),
  onTriggerRun: vi.fn(),
  onResumeAllAutoPaused: vi.fn(),
  streamUrlFor: () => async () => "",
  formatNextRun: () => "",
};

describe("JobsPanel data gaps", () => {
  it("shows why a capture loop is not collecting", () => {
    const entry = {
      id: "B:recorder:us:capture", source: "stock_simulator", section: "recorder:us", label: "us/capture",
      schedule_display: "live capture", enabled: true, status: "failed", next_run_at: null,
      last_error: "the capture thread died", supports_live_log: false,
      controls: { pause: false, resume: false, cancel: false, delete: false, trigger_now: false },
    } as SchedulerRegistryEntry;
    render(<JobsPanel {...props} registryEntries={[entry]} />);
    expect(screen.getByText(/the capture thread died/)).toBeInTheDocument();
  });

  it("shows the scheduled runs that never happened", () => {
    const job = {
      id: "snap", prompt: "snapshot", schedule: "0 16 * * *", status: "completed", paused: false,
      last_run_at: null, last_error: null,
      config: { _missed_runs: { count: 3, from: 1_790_000_000_000, until: 1_790_300_000_000 } },
    } as unknown as ScheduledRun;
    render(<JobsPanel {...props} runs={[job]} />);
    expect(screen.getByTestId("missed-runs-snap")).toHaveTextContent("3 scheduled run(s) did not happen");
  });

  it("does not show a skipped run as a clean success", () => {
    const job = {
      id: "snap2", prompt: "snapshot", schedule: "0 16 * * *", status: "completed", paused: false,
      last_run_at: 1_790_000_000_000, last_error: null, config: {},
      last_result_summary: { skipped: true, reason: "session_running" },
    } as unknown as ScheduledRun;
    render(<JobsPanel {...props} runs={[job]} />);
    expect(screen.getByTestId("result-note-snap2")).toHaveTextContent("skipped — session_running");
  });

  it("names a news source that keeps fetching nothing", () => {
    const job = {
      id: "news", prompt: "ingest", schedule: "0 16 * * *", status: "completed", paused: false,
      last_run_at: null, last_error: null, config: { _sources_stale: { rss: 4 } },
    } as unknown as ScheduledRun;
    render(<JobsPanel {...props} runs={[job]} />);
    expect(screen.getByTestId("stale-sources-news")).toHaveTextContent("rss (4 runs)");
  });
});
