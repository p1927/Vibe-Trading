import { beforeEach, describe, expect, it, vi } from "vitest";
import { cancelPredictionRunClient, runPredictionAnalysis } from "@/hooks/usePredictionRunCoordinator";
import { api } from "@/lib/api";
import { usePredictionRunStore } from "@/stores/predictionRun";

describe("cancel before the server has named the job", () => {
  beforeEach(() => usePredictionRunStore.getState().reset());

  it("cancels the job the late start reply names, and never attaches to it", async () => {
    let reply!: (v: never) => void;
    vi.spyOn(api, "startIndexPredictionRun").mockReturnValue(new Promise((r) => (reply = r)));
    const cancel = vi.spyOn(api, "cancelIndexPredictionRun").mockResolvedValue({} as never);
    const attach = vi.fn();

    const run = runPredictionAnalysis("NIFTY", 14, false, attach);
    cancelPredictionRunClient("NIFTY"); // no job id yet: the page can only drop its own state
    reply({ job_id: "abc", reused: false } as never);
    await run;

    expect(cancel).toHaveBeenCalledWith("abc");
    expect(attach).not.toHaveBeenCalled();
    expect(usePredictionRunStore.getState().running).toBe(false);
  });
});
