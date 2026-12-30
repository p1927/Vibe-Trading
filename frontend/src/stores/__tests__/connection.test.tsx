import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { ServerBanner } from "@/components/layout/ConnectionBanner";
import { HEARTBEAT_INTERVAL_MS, HEARTBEAT_TIMEOUT_MS, useServerHeartbeat } from "@/hooks/useServerHeartbeat";
import { api } from "@/lib/api";
import { STALL_MS, useConnectionStore } from "@/stores/connection";

let mode: "ok" | "down" | "hang";
const onConfirm = vi.fn();

function Screen() {
  useServerHeartbeat();
  return (
    <>
      <ServerBanner />
      <ConfirmDialog open title="Place order" confirmLabel="Place" cancelLabel="Cancel" blockWhenServerLost onConfirm={onConfirm} onCancel={() => {}} />
      <ConfirmDialog open title="Halt all" confirmLabel="Halt" cancelLabel="Keep" onConfirm={() => {}} onCancel={() => {}} />
    </>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  mode = "ok";
  vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => {
    if (mode === "ok") return Promise.resolve(new Response("{}", { status: 200 }));
    if (mode === "down") return Promise.reject(new TypeError("refused"));
    return new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("x", "AbortError"))));
  }));
  useConnectionStore.setState({ lostSince: null, stalled: 0, recoveries: 0 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("connection lost", () => {
  it.each(["down", "hang"] as const)("says so and blocks trade-changing confirms while the server is %s", async (broken) => {
    render(<Screen />);
    await pass(1);
    expect(screen.queryByTestId("server-banner")).toBeNull();

    mode = broken;
    await pass(2 * (HEARTBEAT_INTERVAL_MS + HEARTBEAT_TIMEOUT_MS) + 1);
    expect(screen.getByTestId("server-banner").textContent).toContain("not responding since");
    expect(screen.getByRole("button", { name: "Place" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Halt" })).toBeEnabled();

    mode = "ok";
    await pass(HEARTBEAT_INTERVAL_MS + HEARTBEAT_TIMEOUT_MS + 1);
    expect(screen.queryByTestId("server-banner")).toBeNull();
    expect(screen.getByRole("button", { name: "Place" })).toBeEnabled();
    expect(useConnectionStore.getState().recoveries).toBe(1);
  });

  it("counts a read with no answer as stalled until it ends", async () => {
    mode = "hang";
    const read = api.getLiveStatus().catch(() => "failed");
    await pass(STALL_MS + 1);
    expect(useConnectionStore.getState().stalled).toBe(1);
    await pass(200_000);
    await read;
    expect(useConnectionStore.getState().stalled).toBe(0);
  });
});
