import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";

describe("a non-JSON gateway error", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads as an unknown outcome for a write and as unreachable for a read", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } })));
    await expect(api.pauseAutonomousAgent("a")).rejects.toThrow("may have received the request");
    await expect(api.listAutonomousAgents()).rejects.toThrow("Cannot reach the API server");
  });
});
