import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Simulator } from "@/pages/Simulator";
import { api } from "@/lib/api";

// Every api call the page makes on mount stays pending except the replay-status read under test.
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  const pending = () => new Promise(() => {});
  const status = vi.fn();
  const speed = vi.fn();
  return {
    ...actual,
    api: new Proxy(actual.api as Record<string, unknown>, {
      get: (target, prop: string) =>
        prop === "getReplayStatus" ? status : prop === "setReplaySpeed" ? speed : typeof target[prop] === "function" ? vi.fn(pending) : target[prop],
    }),
  };
});

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

describe("Simulator replay-status reconcile", () => {
  beforeEach(() => vi.clearAllMocks());

  it("a failed status read after an armed read flags the Armed badge as unconfirmed", async () => {
    mocked.getReplayStatus.mockResolvedValueOnce({
      replay: { mode: "replay", clock: { replay_date: "2024-04-15" } },
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(
      <MemoryRouter>
        <Simulator />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId("simulator-arm")).toHaveTextContent("Armed · 2024-04-15"));
    expect(screen.queryByTestId("simulator-replay-status-stale")).toBeNull();
    mocked.getReplayStatus.mockRejectedValue(new Error("service restarting"));
    await vi.advanceTimersByTimeAsync(20_500);
    expect(await screen.findByTestId("simulator-replay-status-stale")).toHaveTextContent("service restarting");
    vi.useRealTimers();
  });

  it("a rejected speed change puts the selector back on the running speed", async () => {
    mocked.getReplayStatus.mockResolvedValue({ replay: { mode: "replay", clock: { replay_date: "2024-04-15" } } });
    mocked.setReplaySpeed.mockRejectedValue(new Error("clock gone"));
    render(
      <MemoryRouter>
        <Simulator />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId("simulator-arm")).toHaveTextContent("Armed"));
    const select = screen.getByTestId("simulator-speed") as HTMLSelectElement;
    const before = select.value;
    const other = [...select.options].map((o) => o.value).find((v) => v !== before)!;
    fireEvent.change(select, { target: { value: other } });
    expect(await screen.findByText("clock gone")).toBeInTheDocument();
    expect(select.value).toBe(before);
  });

  it("the speed and loop boxes show the armed clock's, not the page defaults", async () => {
    mocked.getReplayStatus.mockResolvedValue({
      replay: { mode: "replay", clock: { replay_date: "2024-04-15", speed: 5, loop: false } },
    });
    render(<MemoryRouter><Simulator /></MemoryRouter>);
    await waitFor(() => expect((screen.getByTestId("simulator-speed") as HTMLSelectElement).value).toBe("5"));
    expect(screen.getByTestId("simulator-loop")).not.toBeChecked();
  });

  it("a failed status read on open says the replay state is unknown", async () => {
    mocked.getReplayStatus.mockRejectedValue(new Error("service restarting"));
    render(<MemoryRouter><Simulator /></MemoryRouter>);
    expect(await screen.findByTestId("simulator-replay-status-stale")).toHaveTextContent(
      "Replay state unknown (service restarting)",
    );
  });
});
