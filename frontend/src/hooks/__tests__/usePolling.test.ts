import { renderHook } from "@testing-library/react";
import { usePolling } from "../usePolling";

afterEach(() => vi.useRealTimers());

it("does not start another read over one that has not answered", async () => {
  vi.useFakeTimers();
  let answer = () => {};
  const load = vi.fn(() => new Promise<void>((resolve) => { answer = resolve; }));
  renderHook(() => usePolling(load, 1000));
  await vi.advanceTimersByTimeAsync(5000);
  expect(load).toHaveBeenCalledTimes(1);
  answer();
  await vi.advanceTimersByTimeAsync(1000);
  expect(load).toHaveBeenCalledTimes(2);
});
