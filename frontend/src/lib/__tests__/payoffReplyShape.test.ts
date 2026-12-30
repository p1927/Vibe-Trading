import { api } from "@/lib/api";

afterEach(() => vi.unstubAllGlobals());

// The Options Lab reads these lists unguarded, so a reply without them used to crash the whole page.
it("rejects a payoff reply that has no lists instead of passing it to the page", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })));
  await expect(api.analyzeOptionsPayoff({ legs: [] } as never)).rejects.toThrow("no limitations list");
});
