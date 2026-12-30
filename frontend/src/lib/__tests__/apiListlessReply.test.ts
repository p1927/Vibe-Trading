import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";

afterEach(() => vi.unstubAllGlobals());

it("rejects a 200 whose body lacks the list the page maps over", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { headers: { "content-type": "application/json" } })));
  for (const read of [
    api.dataScans, api.historyJobs, api.dataCapabilities, api.getResearchLabCatalog, api.listProjects, api.listAlphas,
    () => api.reports(new URLSearchParams()), api.getObservabilityIssues, api.desk.catalog, api.desk.runs,
    api.getReplayCalendar,
  ]) {
    await expect(read()).rejects.toThrow("unexpected response");
  }
});
