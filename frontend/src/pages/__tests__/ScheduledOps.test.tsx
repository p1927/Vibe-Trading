import { configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";
import { Scheduled } from "@/pages/Scheduled";
import { ApiError, api, type ScheduledRun, type SchedulerRegistryEntry, type VerdictRecord } from "@/lib/api";

// Text queries see what the user sees: the schedule list stays mounted but hidden behind the Jobs panel.
configure({ defaultIgnore: "script, style, [hidden], [hidden] *" });

// Fork operations (pause, logs, details, registry rows, section tabs) live on the Jobs panel of the one page.
function renderScheduled(initialPath = "/scheduled?view=jobs") {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Scheduled />
    </MemoryRouter>,
  );
}

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      listScheduledRuns: vi.fn(),
      createScheduledRun: vi.fn(),
      deleteScheduledRun: vi.fn(),
      pauseScheduledRun: vi.fn(),
      resumeScheduledRun: vi.fn(),
      cancelScheduledRun: vi.fn(),
      triggerScheduledRun: vi.fn(),
      getScheduledRunPreview: vi.fn(),
      listSchedulerRegistry: vi.fn(),
      getSchedulerStatus: vi.fn(),
      resumeScheduler: vi.fn(),
      pauseScheduler: vi.fn(),
      pauseSchedulerRegistryEntry: vi.fn(),
      resumeSchedulerRegistryEntry: vi.fn(),
      triggerSchedulerRegistryEntry: vi.fn(),
      pauseStockSimSchedulerEntry: vi.fn(),
      resumeStockSimSchedulerEntry: vi.fn(),
      triggerStockSimSchedulerEntry: vi.fn(),
      scheduledRunStreamUrl: vi.fn(),
      liveLogStreamUrl: vi.fn(),
    },
  };
});

const mocked = api as unknown as {
  listScheduledRuns: ReturnType<typeof vi.fn>;
  createScheduledRun: ReturnType<typeof vi.fn>;
  deleteScheduledRun: ReturnType<typeof vi.fn>;
  pauseScheduledRun: ReturnType<typeof vi.fn>;
  resumeScheduledRun: ReturnType<typeof vi.fn>;
  cancelScheduledRun: ReturnType<typeof vi.fn>;
  triggerScheduledRun: ReturnType<typeof vi.fn>;
  getScheduledRunPreview: ReturnType<typeof vi.fn>;
  listSchedulerRegistry: ReturnType<typeof vi.fn>;
  getSchedulerStatus: ReturnType<typeof vi.fn>;
  resumeScheduler: ReturnType<typeof vi.fn>;
  pauseScheduler: ReturnType<typeof vi.fn>;
  pauseSchedulerRegistryEntry: ReturnType<typeof vi.fn>;
  resumeSchedulerRegistryEntry: ReturnType<typeof vi.fn>;
  triggerSchedulerRegistryEntry: ReturnType<typeof vi.fn>;
  pauseStockSimSchedulerEntry: ReturnType<typeof vi.fn>;
  resumeStockSimSchedulerEntry: ReturnType<typeof vi.fn>;
  triggerStockSimSchedulerEntry: ReturnType<typeof vi.fn>;
  scheduledRunStreamUrl: ReturnType<typeof vi.fn>;
  liveLogStreamUrl: ReturnType<typeof vi.fn>;
};

// jsdom has no EventSource; LiveLogTail only needs enough of the interface to
// mount without throwing — its own live-stream behavior is covered by
// LiveLogTail.test.tsx (a plain event-driven unit test of the component).
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  listeners: Record<string, ((e: unknown) => void)[]> = {};
  closed = false;
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, handler: (e: unknown) => void) {
    (this.listeners[type] ??= []).push(handler);
  }
  close() {
    this.closed = true;
  }
}

function run(overrides: Partial<ScheduledRun> = {}): ScheduledRun {
  return {
    id: "auckland-scan",
    prompt: "pre-open scan of NZX names",
    schedule: "30 23 * * 1-5",
    next_run_at: 1_790_000_000_000,
    status: "pending",
    created_at: 1_780_000_000_000,
    last_run_at: null,
    consecutive_failures: 0,
    last_error: null,
    failure_kind: null,
    config: {},
    timezone: "Pacific/Auckland",
    delivery_channel: null,
    delivery_target: null,
    delivery_status: "none",
    delivery_error: null,
    delivery_updated_at: null,
    last_verdict: null,
    paused: false,
    auto_paused_reason: null,
    section: "general",
    last_result_summary: null,
    dispatch_blocked_reason: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocked.listScheduledRuns.mockResolvedValue([]);
  mocked.listSchedulerRegistry.mockResolvedValue({ status: "ok", entries: [], sources: {} });
  mocked.getSchedulerStatus.mockResolvedValue({ enabled: true, running: true });
  mocked.scheduledRunStreamUrl.mockResolvedValue("http://test/scheduled-runs/x/stream");
  mocked.liveLogStreamUrl.mockImplementation((path: string) => Promise.resolve(`http://test${path}?ticket=t`));
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
});

describe("Scheduled page", () => {

  it("a paused job does not advertise a next run it will not make", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run({ paused: true })]);
    renderScheduled("/scheduled");
    const row = (await screen.findByText("Mon–Fri at 23:30")).closest("li")!;
    expect(within(row).getByText(/Paused: will not run until resumed/)).toBeInTheDocument();
    expect(within(row).queryByText(/Next run:/)).toBeNull();
  });





});


describe("briefing delivery", () => {
  it("keeps delivery off unless a channel is typed", async () => {
    renderScheduled("/scheduled");
    fireEvent.change(screen.getByLabelText(/prompt/i), {
      target: { value: "pre-open scan" },
    });
    fireEvent.click(screen.getByRole("button", { name: /schedule|create/i }));

    await waitFor(() => expect(mocked.createScheduledRun).toHaveBeenCalled());
    const body = mocked.createScheduledRun.mock.calls[0][0];
    expect(body.delivery_channel).toBeNull();
    expect(body.delivery_target).toBeNull();
  });




});

describe("pause, resume, and cancel controls", () => {
  it("pauses a running-schedule job and shows the paused badge after refresh", async () => {
    mocked.listScheduledRuns
      .mockResolvedValueOnce([run({ id: "job-a", paused: false })])
      .mockResolvedValueOnce([run({ id: "job-a", paused: true })]);
    mocked.pauseScheduledRun.mockResolvedValue(run({ id: "job-a", paused: true }));
    renderScheduled();

    fireEvent.click(await screen.findByRole("button", { name: /Pause scheduled run/ }));

    await waitFor(() => expect(mocked.pauseScheduledRun).toHaveBeenCalledWith("job-a"));
    expect(await screen.findByText("Paused")).toBeInTheDocument();
  });

  it("resumes a paused job", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run({ id: "job-a", paused: true })]);
    mocked.resumeScheduledRun.mockResolvedValue(run({ id: "job-a", paused: false }));
    renderScheduled();

    fireEvent.click(await screen.findByRole("button", { name: /Resume scheduled run/ }));

    await waitFor(() => expect(mocked.resumeScheduledRun).toHaveBeenCalledWith("job-a"));
  });

  it("shows a distinct auto-paused badge with the system reason, not a plain paused badge", async () => {
    mocked.listScheduledRuns.mockResolvedValue([
      run({ id: "job-a", paused: true, auto_paused_reason: "auto-paused: recovered on stack boot (stale running)" }),
    ]);
    renderScheduled();

    expect(await screen.findByText("Auto-paused (restart)")).toBeInTheDocument();
    expect(screen.queryByText("Paused")).not.toBeInTheDocument();
  });

  it("only offers cancel for a currently running job", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run({ id: "job-a", status: "running" })]);
    mocked.cancelScheduledRun.mockResolvedValue(run({ id: "job-a", status: "cancelled" }));
    renderScheduled();

    fireEvent.click(await screen.findByRole("button", { name: /Cancel the running execution/ }));

    await waitFor(() => expect(mocked.cancelScheduledRun).toHaveBeenCalledWith("job-a"));
  });

  it("does not offer cancel for a non-running job", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run({ id: "job-a", status: "pending" })]);
    renderScheduled();

    await screen.findByRole("listitem");
    expect(screen.queryByRole("button", { name: /Cancel the running execution/ })).not.toBeInTheDocument();
  });
});

describe("live-log-tail", () => {
  it("does not open a stream until the Logs toggle is clicked", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run({ id: "job-a" })]);
    renderScheduled();

    await screen.findByRole("listitem");
    expect(mocked.scheduledRunStreamUrl).not.toHaveBeenCalled();
  });

  it("clicking Logs mounts the tail and requests a stream URL for that job", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run({ id: "job-a" })]);
    renderScheduled();

    fireEvent.click(await screen.findByRole("button", { name: /Toggle live logs/i }));

    await waitFor(() => {
      expect(mocked.scheduledRunStreamUrl).toHaveBeenCalledWith("job-a");
    });
  });

  it("clicking Logs again collapses the tail and closes the connection", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run({ id: "job-a" })]);
    renderScheduled();

    const toggle = await screen.findByRole("button", { name: /Toggle live logs/i });
    fireEvent.click(toggle);
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));

    fireEvent.click(toggle);

    expect(screen.queryByText("Connecting...")).not.toBeInTheDocument();
  });

  it("expanding a second row's log tail collapses the first", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run({ id: "job-a" }), run({ id: "job-b" })]);
    renderScheduled();

    const toggles = await screen.findAllByRole("button", { name: /Toggle live logs/i });
    fireEvent.click(toggles[0]);
    await waitFor(() => expect(mocked.scheduledRunStreamUrl).toHaveBeenCalledWith("job-a"));

    fireEvent.click(toggles[1]);
    await waitFor(() => expect(mocked.scheduledRunStreamUrl).toHaveBeenCalledWith("job-b"));

    // Only one tail is ever mounted at a time.
    expect(screen.getAllByText("Connecting...")).toHaveLength(1);
  });
});

describe("job details panel", () => {
  it("does not fetch a preview until the Details toggle is clicked", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run({ id: "job-a" })]);
    renderScheduled();

    await screen.findByRole("listitem");
    expect(mocked.getScheduledRunPreview).not.toHaveBeenCalled();
  });

  it("clicking Details fetches and renders the description and preview items", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run({ id: "job-a" })]);
    mocked.getScheduledRunPreview.mockResolvedValue({
      description: "Fetches news from RSS into hub news staging.",
      preview_available: true,
      preview_items: ["https://example.com/feed.xml"],
      preview_note: "mode=light, market=IN, ticker=NIFTY",
      preview_error: null,
    });
    renderScheduled();

    fireEvent.click(await screen.findByRole("button", { name: /Toggle details/i }));

    await waitFor(() => {
      expect(mocked.getScheduledRunPreview).toHaveBeenCalledWith("job-a");
    });
    expect(await screen.findByText("Fetches news from RSS into hub news staging.")).toBeInTheDocument();
    expect(await screen.findByText("https://example.com/feed.xml")).toBeInTheDocument();
  });

  it("shows an unavailable message when the job type has no live preview", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run({ id: "job-a" })]);
    mocked.getScheduledRunPreview.mockResolvedValue({
      description: "Runs the morning hub calibration orchestrator.",
      preview_available: false,
      preview_items: [],
      preview_note: null,
      preview_error: null,
    });
    renderScheduled();

    fireEvent.click(await screen.findByRole("button", { name: /Toggle details/i }));

    expect(await screen.findByText(/Live preview isn.t available/i)).toBeInTheDocument();
  });

  it("clicking Details again collapses the panel", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run({ id: "job-a" })]);
    mocked.getScheduledRunPreview.mockResolvedValue({
      description: "Runs the morning hub calibration orchestrator.",
      preview_available: false,
      preview_items: [],
      preview_note: null,
      preview_error: null,
    });
    renderScheduled();

    const toggle = await screen.findByRole("button", { name: /Toggle details/i });
    fireEvent.click(toggle);
    await screen.findByText("Runs the morning hub calibration orchestrator.");

    fireEvent.click(toggle);

    expect(screen.queryByText("Runs the morning hub calibration orchestrator.")).not.toBeInTheDocument();
  });
});

describe("section grouping", () => {
  it("shows a tab per section present in the list, with counts", async () => {
    mocked.listScheduledRuns.mockResolvedValue([
      run({ id: "a", section: "prediction" }),
      run({ id: "b", section: "prediction" }),
      run({ id: "c", section: "options" }),
    ]);
    renderScheduled();

    await screen.findByText("All (3)");
    expect(screen.getByText("Prediction (2)")).toBeInTheDocument();
    expect(screen.getByText("Options (1)")).toBeInTheDocument();
    expect(screen.queryByText(/Trade Data/)).not.toBeInTheDocument();
  });

  it("filters the list to the selected section", async () => {
    mocked.listScheduledRuns.mockResolvedValue([
      run({ id: "a", prompt: "index job", section: "prediction" }),
      run({ id: "b", prompt: "options job", section: "options" }),
    ]);
    renderScheduled();
    await screen.findByText("All (2)");

    fireEvent.click(screen.getByText("Options (1)"));

    expect(screen.getByText("options job")).toBeInTheDocument();
    expect(screen.queryByText("index job")).not.toBeInTheDocument();
  });

  it("preselects the section named in the URL (deep link from the Prediction panel)", async () => {
    mocked.listScheduledRuns.mockResolvedValue([
      run({ id: "a", prompt: "index job", section: "prediction" }),
      run({ id: "b", prompt: "options job", section: "options" }),
    ]);
    renderScheduled("/scheduled?section=prediction");

    expect(await screen.findByText("index job")).toBeInTheDocument();
    expect(screen.queryByText("options job")).not.toBeInTheDocument();
  });
});

describe("Jobs panel", () => {
  it("is not shown until its page tab is chosen", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run({ id: "a", section: "prediction" })]);
    renderScheduled("/scheduled");
    await screen.findByText("pre-open scan of NZX names");
    expect(screen.queryByText("All (1)")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("link", { name: "Jobs" }));

    expect(await screen.findByText("All (1)")).toBeInTheDocument();
    expect(screen.getByText(/Running now/)).toBeInTheDocument();
  });
});

function registryEntry(overrides: Partial<SchedulerRegistryEntry> = {}): SchedulerRegistryEntry {
  return {
    id: "B:recorder:us:index",
    source: "stock_simulator",
    section: "recorder:us",
    label: "us/index",
    description: null,
    schedule_kind: "recorder_interval",
    schedule_display: "every 300s (estimated)",
    enabled: true,
    status: "idle",
    cancel_requested: false,
    next_run_at: 1_790_000_300_000,
    last_run_at: 1_790_000_000_000,
    last_error: null,
    auto_paused_reason: null,
    supports_live_log: false,
    live_log_stream_url: null,
    controls: { pause: false, resume: false, cancel: false, delete: false, trigger_now: false },
    ...overrides,
  };
}

describe("cross-service registry entries (Mechanism B)", () => {
  it("shows a read-only recorder row grouped under its own dynamic section", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [registryEntry()],
      sources: { stock_simulator: { status: "ok" } },
    });
    renderScheduled();

    await screen.findByText("All (1)");
    expect(screen.getByText("Recorder (US) (1)")).toBeInTheDocument();
    expect(screen.getByText("us/index")).toBeInTheDocument();
    expect(screen.getByText("read-only")).toBeInTheDocument();
  });

  it("degrades to no extra rows, with a visible reason, when the cross-service call fails", async () => {
    mocked.listSchedulerRegistry.mockRejectedValue(new Error("unreachable"));
    mocked.listScheduledRuns.mockResolvedValue([run({ id: "a" })]);
    renderScheduled();

    // The page's own jobs still render, and the missing rows are explained, not silent.
    expect(await screen.findByText("All (1)")).toBeInTheDocument();
    expect(screen.queryByText(/Recorder \(/)).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("unreachable");
  });

  it("filtering to a recorder section hides scheduled-run rows and vice versa", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run({ id: "a", prompt: "index job", section: "prediction" })]);
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [registryEntry()],
      sources: { stock_simulator: { status: "ok" } },
    });
    renderScheduled();
    await screen.findByText("All (2)");

    fireEvent.click(screen.getByText("Recorder (US) (1)"));
    expect(screen.getByText("us/index")).toBeInTheDocument();
    expect(screen.queryByText("index job")).not.toBeInTheDocument();
  });

  it("shows a Logs toggle once the recorder has a live_log_stream_url", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [
        registryEntry({
          supports_live_log: true,
          live_log_stream_url: "/trade/stock-simulator/log-stream/us",
        }),
      ],
      sources: { stock_simulator: { status: "ok" } },
    });
    renderScheduled();

    expect(await screen.findByText("us/index")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Toggle live logs/i })).toBeInTheDocument();
  });

  it("clicking the recorder's Logs toggle mounts the tail without an api round-trip", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [
        registryEntry({
          supports_live_log: true,
          live_log_stream_url: "/trade/stock-simulator/log-stream/us",
        }),
      ],
      sources: { stock_simulator: { status: "ok" } },
    });
    renderScheduled();

    fireEvent.click(await screen.findByRole("button", { name: /Toggle live logs/i }));

    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    // The stamped relay path goes through the ticket-authed helper, not the scheduled-run stream.
    expect(mocked.liveLogStreamUrl).toHaveBeenCalledWith("/trade/stock-simulator/log-stream/us");
    expect(FakeEventSource.instances[0].url).toBe("http://test/trade/stock-simulator/log-stream/us?ticket=t");
    expect(mocked.scheduledRunStreamUrl).not.toHaveBeenCalled();
  });

  it("does not show a Logs toggle when live_log_stream_url is absent", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [registryEntry()],
      sources: { stock_simulator: { status: "ok" } },
    });
    renderScheduled();

    await screen.findByText("us/index");
    expect(screen.queryByRole("button", { name: /Toggle live logs/i })).not.toBeInTheDocument();
  });

  it("shows Pause for an active, pausable stock_simulator category", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [registryEntry({ controls: { pause: true, resume: false, cancel: false, delete: false, trigger_now: true } })],
      sources: { stock_simulator: { status: "ok" } },
    });
    renderScheduled();

    expect(await screen.findByRole("button", { name: /pause/i })).toBeInTheDocument();
    expect(screen.queryByText("read-only")).not.toBeInTheDocument();
  });

  it("pausing an active stock_simulator category calls the API with the full composite id, not a stripped one", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [registryEntry({ controls: { pause: true, resume: false, cancel: false, delete: false, trigger_now: true } })],
      sources: { stock_simulator: { status: "ok" } },
    });
    mocked.pauseStockSimSchedulerEntry.mockResolvedValue({ status: "ok" });
    renderScheduled();

    fireEvent.click(await screen.findByRole("button", { name: /pause/i }));

    await waitFor(() => {
      expect(mocked.pauseStockSimSchedulerEntry).toHaveBeenCalledWith("B:recorder:us:index");
    });
    expect(mocked.pauseSchedulerRegistryEntry).not.toHaveBeenCalled();
  });

  it("resuming a paused stock_simulator category calls the resume API", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [
        registryEntry({
          enabled: false,
          status: "paused",
          schedule_display: "paused (was every 300s)",
          controls: { pause: false, resume: true, cancel: false, delete: false, trigger_now: false },
        }),
      ],
      sources: { stock_simulator: { status: "ok" } },
    });
    mocked.resumeStockSimSchedulerEntry.mockResolvedValue({ status: "ok" });
    renderScheduled();

    fireEvent.click(await screen.findByRole("button", { name: /resume/i }));

    await waitFor(() => {
      expect(mocked.resumeStockSimSchedulerEntry).toHaveBeenCalledWith("B:recorder:us:index");
    });
  });

  it("shows and dispatches Run now for a triggerable stock_simulator category", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [registryEntry({ controls: { pause: true, resume: false, cancel: false, delete: false, trigger_now: true } })],
      sources: { stock_simulator: { status: "ok" } },
    });
    mocked.triggerStockSimSchedulerEntry.mockResolvedValue({ status: "ok" });
    renderScheduled();

    fireEvent.click(await screen.findByRole("button", { name: /run.*now/i }));

    await waitFor(() => {
      expect(mocked.triggerStockSimSchedulerEntry).toHaveBeenCalledWith("B:recorder:us:index");
    });
  });

  it("does not show Run now when trigger_now is false", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [registryEntry()],
      sources: { stock_simulator: { status: "ok" } },
    });
    renderScheduled();

    await screen.findByText("us/index");
    expect(screen.queryByRole("button", { name: /run.*now/i })).not.toBeInTheDocument();
  });
});

function openalgoEntry(overrides: Partial<SchedulerRegistryEntry> = {}): SchedulerRegistryEntry {
  return {
    id: "C:flow:wf_1",
    source: "openalgo",
    section: "flow",
    label: "wf_1",
    description: null,
    schedule_kind: "apscheduler_trigger",
    schedule_display: "interval[0:05:00]",
    enabled: true,
    status: "idle",
    cancel_requested: false,
    next_run_at: 1_790_000_300_000,
    last_run_at: null,
    last_error: null,
    auto_paused_reason: null,
    supports_live_log: false,
    live_log_stream_url: null,
    controls: { pause: true, resume: true, cancel: false, delete: false, trigger_now: false },
    ...overrides,
  };
}

describe("cross-service registry entries (Mechanism C)", () => {
  it("shows a registry entry's next run in IST with the zone label, not unlabelled UTC", async () => {
    // 1_790_000_300_000 ms = 2026-09-21 14:18:20 UTC = 19:48 IST
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [openalgoEntry({ next_run_at: 1_790_000_300_000 })],
      sources: { openalgo: { status: "ok" } },
    });
    renderScheduled();
    await screen.findByText("wf_1");
    expect(screen.getByText(/Next run:.*19:48 IST/)).toBeInTheDocument();
  });

  it("shows an active openalgo job under its own dynamic section with a Pause button", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [openalgoEntry()],
      sources: { openalgo: { status: "ok" } },
    });
    renderScheduled();

    await screen.findByText("All (1)");
    expect(screen.getByText("Flow (1)")).toBeInTheDocument();
    expect(screen.getByText("wf_1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /pause/i })).toBeInTheDocument();
    expect(screen.queryByText("read-only")).not.toBeInTheDocument();
  });

  it("pausing an active openalgo job calls the API with the raw source and job id", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [openalgoEntry()],
      sources: { openalgo: { status: "ok" } },
    });
    mocked.pauseSchedulerRegistryEntry.mockResolvedValue({ status: "ok" });
    renderScheduled();

    fireEvent.click(await screen.findByRole("button", { name: /pause/i }));

    await waitFor(() => {
      expect(mocked.pauseSchedulerRegistryEntry).toHaveBeenCalledWith("flow", "wf_1");
    });
  });

  it("resuming a paused (disabled) openalgo job calls the resume API", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [openalgoEntry({ id: "C:historify:sched_2", section: "historify", enabled: false })],
      sources: { openalgo: { status: "ok" } },
    });
    mocked.resumeSchedulerRegistryEntry.mockResolvedValue({ status: "ok" });
    renderScheduled();

    fireEvent.click(await screen.findByRole("button", { name: /resume/i }));

    await waitFor(() => {
      expect(mocked.resumeSchedulerRegistryEntry).toHaveBeenCalledWith("historify", "sched_2");
    });
  });

  it("triggering an openalgo job calls the trigger API with the raw source and job id", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [openalgoEntry({ controls: { pause: true, resume: true, cancel: false, delete: false, trigger_now: true } })],
      sources: { openalgo: { status: "ok" } },
    });
    mocked.triggerSchedulerRegistryEntry.mockResolvedValue({ status: "ok" });
    renderScheduled();

    fireEvent.click(await screen.findByRole("button", { name: /run.*now/i }));

    await waitFor(() => {
      expect(mocked.triggerSchedulerRegistryEntry).toHaveBeenCalledWith("flow", "wf_1");
    });
  });

  it("a read-only stock_simulator row and a controllable openalgo row can coexist", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [registryEntry(), openalgoEntry()],
      sources: { stock_simulator: { status: "ok" }, openalgo: { status: "ok" } },
    });
    renderScheduled();

    await screen.findByText("All (2)");
    expect(screen.getByText("read-only")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /pause/i })).toBeInTheDocument();
  });

  it("shows a Logs toggle for a flow/historify job once it has a live_log_stream_url", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [
        openalgoEntry({
          supports_live_log: true,
          live_log_stream_url: "/trade/openalgo/log-stream/flow/wf_1",
        }),
      ],
      sources: { openalgo: { status: "ok" } },
    });
    renderScheduled();

    expect(await screen.findByText("wf_1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Toggle live logs/i })).toBeInTheDocument();
  });

  it("clicking a flow job's Logs toggle mounts the tail against the agent's relay", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [
        openalgoEntry({
          supports_live_log: true,
          live_log_stream_url: "/trade/openalgo/log-stream/flow/wf_1",
        }),
      ],
      sources: { openalgo: { status: "ok" } },
    });
    renderScheduled();

    fireEvent.click(await screen.findByRole("button", { name: /Toggle live logs/i }));

    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    expect(mocked.liveLogStreamUrl).toHaveBeenCalledWith("/trade/openalgo/log-stream/flow/wf_1");
    expect(FakeEventSource.instances[0].url).toBe("http://test/trade/openalgo/log-stream/flow/wf_1?ticket=t");
  });

  it("does not show a Logs toggle for strategy/chartink/python_strategy jobs yet", async () => {
    mocked.listSchedulerRegistry.mockResolvedValue({
      status: "ok",
      entries: [openalgoEntry({ section: "strategy", id: "C:strategy:job_1" })],
      sources: { openalgo: { status: "ok" } },
    });
    renderScheduled();

    await screen.findByText("wf_1");
    expect(screen.queryByRole("button", { name: /Toggle live logs/i })).not.toBeInTheDocument();
  });
});

function verdict(overrides: Partial<VerdictRecord> = {}): VerdictRecord {
  return {
    session_id: "sess-1",
    recorded_at: 1_789_000_000_000,
    parse: "ok",
    outcome: "FLAT",
    items: [{ symbol: "600519.SH", state: "FLAT", reason: "band held" }],
    previous: null,
    ...overrides,
  };
}

describe("Scheduled page loud states", () => {
  it("says so when the executor is paused (it boots paused by design)", async () => {
    mocked.getSchedulerStatus.mockResolvedValue({ enabled: true, running: false });
    renderScheduled();
    expect(await screen.findByTestId("executor-banner")).toHaveTextContent(/paused/i);
  });

  it("resumes the paused executor from the banner after a confirmation, then re-reads its status", async () => {
    // The page re-reads the status when its job list lands, so the answer changes only when the action is taken:
    // a "first read only" mock swapped the button away before the click under load.
    let running = false;
    mocked.getSchedulerStatus.mockImplementation(async () => ({ enabled: true, running }));
    mocked.resumeScheduler.mockImplementation(async () => {
      running = true;
      return { status: "ok", running };
    });
    const nativeConfirm = vi.spyOn(window, "confirm");
    renderScheduled();
    fireEvent.click(await screen.findByTestId("executor-resume"));
    expect(mocked.resumeScheduler).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: /^Resume/ }));
    expect(nativeConfirm).not.toHaveBeenCalled();
    await waitFor(() => expect(mocked.resumeScheduler).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId("executor-banner")).toBeNull());
  });

  it("refreshes the scheduler status line as soon as the executor is resumed", async () => {
    let running = false;
    mocked.getSchedulerStatus.mockImplementation(async () => ({ enabled: true, running }));
    mocked.resumeScheduler.mockImplementation(async () => {
      running = true;
      return { status: "ok", running };
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ total: 0, tasks: [], research: { enabled: true, running, executable: running } }), {
        headers: { "Content-Type": "application/json" },
      }));
    renderScheduled("/scheduled");
    expect(await screen.findByText("Scheduler enabled but stopped")).toBeVisible();
    fireEvent.click(await screen.findByTestId("executor-resume"));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: /^Resume/ }));
    await waitFor(() => expect(screen.queryByText("Scheduler enabled but stopped")).toBeNull());
    fetchSpy.mockRestore();
  });

  it("does not resume the executor when the confirmation is declined", async () => {
    mocked.getSchedulerStatus.mockResolvedValue({ enabled: true, running: false });
    renderScheduled();
    fireEvent.click(await screen.findByTestId("executor-resume"));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(mocked.resumeScheduler).not.toHaveBeenCalled();
  });

  it("has no resume button when the scheduler is disabled on the server", async () => {
    mocked.getSchedulerStatus.mockResolvedValue({ enabled: false, running: false });
    renderScheduled();
    await screen.findByTestId("executor-banner");
    expect(screen.queryByTestId("executor-resume")).toBeNull();
  });

  it("says so when the scheduler is disabled on the server", async () => {
    mocked.getSchedulerStatus.mockResolvedValue({ enabled: false, running: false });
    renderScheduled();
    expect(await screen.findByTestId("executor-banner")).toHaveTextContent(/disabled/i);
  });

  it("pauses the running executor from the page after a confirmation, then re-reads its status", async () => {
    // The page re-reads the status when its job list lands, so the answer changes only when the action is taken:
    // a "first read only" mock swapped the button away before the click under load.
    let running = true;
    mocked.getSchedulerStatus.mockImplementation(async () => ({ enabled: true, running }));
    mocked.pauseScheduler.mockImplementation(async () => {
      running = false;
      return { status: "ok", running };
    });
    renderScheduled();
    fireEvent.click(await screen.findByTestId("executor-pause"));
    expect(mocked.pauseScheduler).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: /^Stop/ }));
    await waitFor(() => expect(mocked.pauseScheduler).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("executor-banner")).toHaveTextContent(/paused/i);
  });

  it("does not pause the executor when the confirmation is declined", async () => {
    mocked.getSchedulerStatus.mockResolvedValue({ enabled: true, running: true });
    renderScheduled();
    fireEvent.click(await screen.findByTestId("executor-pause"));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    expect(mocked.pauseScheduler).not.toHaveBeenCalled();
  });

  it("shows no banner while the executor is running", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run()]);
    renderScheduled();
    await screen.findByRole("listitem");
    expect(screen.queryByTestId("executor-banner")).toBeNull();
  });

  it("shows an alert, not nothing, when the executor status cannot be read", async () => {
    mocked.getSchedulerStatus.mockRejectedValue(new ApiError("status 502", 502));
    renderScheduled();
    expect(await screen.findByText(/Could not read the scheduler executor status/)).toBeInTheDocument();
  });

  it("shows why the recorder/OpenAlgo rows are missing when the registry call fails", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run()]);
    mocked.listSchedulerRegistry.mockRejectedValue(new ApiError("registry down", 503));
    renderScheduled();
    expect(await screen.findByText(/could not be loaded.*registry down/)).toBeInTheDocument();
    expect(screen.getByRole("listitem")).toBeInTheDocument();
  });

  it("surfaces a degraded result summary on a run recorded as completed", async () => {
    mocked.listScheduledRuns.mockResolvedValue([
      run({ status: "completed", last_run_at: 1, last_result_summary: { status: "degraded", reason: "vendor timeout" } }),
    ]);
    renderScheduled("/scheduled");
    expect(await screen.findByTestId("result-note-auckland-scan")).toHaveTextContent("Last result: degraded — vendor timeout");
  });

  it("flags a completed run that recorded no result summary, and stays quiet for a clean one", async () => {
    mocked.listScheduledRuns.mockResolvedValue([
      run({ id: "a", status: "completed", last_run_at: 1, last_result_summary: null }),
      run({ id: "b", status: "completed", last_run_at: 1, last_result_summary: { status: "ok" } }),
    ]);
    renderScheduled("/scheduled");
    expect(await screen.findByTestId("result-note-a")).toHaveTextContent(/no result summary/);
    expect(screen.queryByTestId("result-note-b")).toBeNull();
  });

  it("shows why a due job will never dispatch here", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run({ dispatch_blocked_reason: "collection jobs run on release only" })]);
    renderScheduled("/scheduled");
    expect(await screen.findByTestId("dispatch-blocked-auckland-scan")).toHaveTextContent("collection jobs run on release only");
  });

  it("renders an expired run as Expired in the Jobs view too (one status mapping)", async () => {
    mocked.listScheduledRuns.mockResolvedValue([run({ status: "expired" })]);
    renderScheduled("/scheduled?view=jobs");
    expect(await screen.findByText("Expired")).toBeInTheDocument();
  });
});
