import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";

const sent = () => new Response(JSON.stringify({ message_id: "m", attempt_id: "a" }), { headers: { "content-type": "application/json" } });
const refused = (status: number) => new Response(JSON.stringify({ detail: "no" }), { status, headers: { "content-type": "application/json" } });

function stubFetch(...answers: (() => Response | Promise<Response>)[]) {
  const ids: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_path: string, options: RequestInit) => {
    ids.push(JSON.parse(String(options.body)).client_message_id);
    return answers.shift()!();
  }));
  return ids;
}

afterEach(() => vi.unstubAllGlobals());

describe("sendMessage client id", () => {
  it("gives each new message its own id, the same words included", async () => {
    const ids = stubFetch(sent, sent);
    await api.sendMessage("s1", "buy");
    await api.sendMessage("s1", "buy");
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).not.toBe(ids[0]);
  });

  it.each([["a dropped connection", () => Promise.reject(new TypeError("Failed to fetch"))], ["a gateway error", () => refused(504)]])(
    "keeps the id after %s, so sending again is the same message",
    async (_name, failure) => {
      const ids = stubFetch(failure, sent, sent);
      await expect(api.sendMessage("s2", "buy")).rejects.toThrow();
      await api.sendMessage("s2", "buy");
      await api.sendMessage("s2", "buy");
      expect(ids[1]).toBe(ids[0]);
      expect(ids[2]).not.toBe(ids[0]);
    },
  );

  it("drops the id after a clear refusal, and never shares it between messages", async () => {
    const ids = stubFetch(() => refused(409), sent, () => refused(500), sent);
    await expect(api.sendMessage("s3", "buy")).rejects.toThrow();
    await api.sendMessage("s3", "buy");
    await expect(api.sendMessage("s3", "sell")).rejects.toThrow();
    await api.sendMessage("s4", "sell");
    expect(new Set(ids).size).toBe(4);
  });
});
