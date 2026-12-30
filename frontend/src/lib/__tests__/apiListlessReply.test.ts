import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";

afterEach(() => vi.unstubAllGlobals());

it("rejects a 200 whose body lacks the list the page maps over", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { headers: { "content-type": "application/json" } })));
  for (const read of [
    api.dataScans, api.historyJobs, api.dataCapabilities, api.getResearchLabCatalog, api.listProjects, api.listAlphas,
    () => api.reports(new URLSearchParams()), api.getObservabilityIssues, api.desk.catalog, api.desk.runs,
    api.getReplayCalendar, () => api.getAgentBoardSummary("a1"), () => api.getAgentBoardWealthCurve("a1"),
    () => api.getAgentBoardHindsight("a1"), () => api.getAgentBoardHindsightCurves("a1"), () => api.getAgentDecisionQuality("a1"),
    () => api.getAgentGradedDecisions("a1"), () => api.getModelVersionTimeline(),
    () => api.getAgentLivePositions("a1"), api.getPortfolio, api.refreshPortfolio, () => api.getPortfolioHistory(),
  ]) {
    await expect(read()).rejects.toThrow("unexpected response");
  }
});

it("says a null reply carried nothing, except where null is an answer", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { headers: { "content-type": "application/json" } })));
  await expect(api.getAdvisoryCandidates()).rejects.toThrow("returned no data (unexpected response)");
  await expect(api.getGoal("s1")).resolves.toBeNull();
});

it("'no portfolio read yet' is an answer, not an unreadable reply", async () => {
  const body = JSON.stringify({ status: "empty", snapshot: null });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { headers: { "content-type": "application/json" } })));
  await expect(api.getPortfolio()).resolves.toEqual({ status: "empty", snapshot: null });
});
