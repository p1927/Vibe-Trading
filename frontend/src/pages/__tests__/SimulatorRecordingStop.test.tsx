import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Simulator } from "@/pages/Simulator";
import { api } from "@/lib/api";

// Every api call the page makes on mount stays pending except the recording reads and the stop under test.
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  const pending = () => new Promise(() => {});
  const fakes: Record<string, unknown> = {
    getActiveRecording: vi.fn(),
    getRecordingJob: vi.fn(),
    stopRecording: vi.fn(),
    streamRecordingJob: vi.fn(),
  };
  return {
    ...actual,
    api: new Proxy(actual.api as Record<string, unknown>, {
      get: (target, prop: string) =>
        prop in fakes ? fakes[prop] : typeof target[prop] === "function" ? vi.fn(pending) : target[prop],
    }),
  };
});

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const job = { job_id: "j1", status: "running", underlyings: ["NIFTY"], logs: [] };

Element.prototype.scrollTo = () => {}; // jsdom has none; the log tail calls it

describe("Simulator recording Stop", () => {
  beforeEach(() => {
    mocked.streamRecordingJob.mockReturnValue(new Promise(() => {}));
    mocked.getActiveRecording.mockResolvedValue({ job });
    mocked.getRecordingJob.mockResolvedValue({ job });
  });

  const open = async () => {
    render(<MemoryRouter><Simulator /></MemoryRouter>);
    return await screen.findByRole("button", { name: "Stop" });
  };

  it("does not read done while the server has not answered", async () => {
    mocked.stopRecording.mockReturnValue(new Promise(() => {}));
    fireEvent.click(await open());
    expect(await screen.findByRole("button", { name: "Stopping…" })).toBeDisabled();
    expect(screen.queryByText("Done")).toBeNull();
  });

  it("keeps the server's status after an accepted stop until the job ends", async () => {
    mocked.stopRecording.mockResolvedValue({ status: "ok", message: "stop requested" });
    fireEvent.click(await open());
    expect(await screen.findByText("Stop requested - waiting for the recorder")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
  });

  it("shows the reason and re-reads the job when the reply is lost", async () => {
    mocked.stopRecording.mockRejectedValue(new Error("The request timed out. The server may still be processing it"));
    mocked.getRecordingJob.mockResolvedValue({ job: { ...job, status: "done" } });
    fireEvent.click(await open());
    expect(await screen.findByText(/may still be processing/)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /Start Recording/ })).toBeInTheDocument();
  });
});

it("does not claim nothing is recording when the check failed", async () => {
  mocked.getActiveRecording.mockReset().mockRejectedValue(new Error("502"));
  render(<MemoryRouter><Simulator /></MemoryRouter>);
  expect(await screen.findByText(/Recording state unknown\./)).toBeInTheDocument();
  expect(screen.queryByText(/No recording in progress/)).toBeNull();
});
