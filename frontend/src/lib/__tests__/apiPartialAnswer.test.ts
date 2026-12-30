import { api } from "@/lib/api";

// A 200 missing its list reached a `.length` / `.find` and took the whole page down, its Stop controls with it.
it.each([
  ["live status", () => api.getLiveStatus()],
  ["trading connectors", () => api.getTradingConnectors()],
  ["advisory candidates", () => api.getAdvisoryCandidates()],
  ["execution mode", () => api.getTradeExecutionMode()],
  ["coverage", () => api.getHubStockHistoryCoverage({ week: "2026-12-28" })],
])("%s: a partial answer is a failed load, not data", async (_name, call) => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response('{"status":"ok"}', { status: 200, headers: { "content-type": "application/json" } })));
  await expect(call()).rejects.toThrow("unexpected response");
  vi.unstubAllGlobals();
});
