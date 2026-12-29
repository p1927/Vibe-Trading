import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, request } from "../api";

afterEach(() => vi.unstubAllGlobals());

describe("a structured refusal", () => {
  it("keeps the body's `error` and count, which the delete prompt branches on", async () => {
    const detail = { error: "open_positions", count: 2 };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ detail }), { status: 409 })));
    const err = await request("/autonomous-agents/a", { method: "DELETE" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).detail).toEqual(detail);
  });
});
