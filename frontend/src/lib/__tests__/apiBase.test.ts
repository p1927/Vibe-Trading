import { afterEach, describe, expect, it, vi } from "vitest";

import { apiLabel, resolveApiBase } from "../apiBase";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("resolveApiBase", () => {
  it("is same-origin on every loopback host and port, so the Vite proxy is the only path", () => {
    for (const hostname of ["localhost", "127.0.0.1"]) {
      for (const port of ["5899", "5909", "8080"]) {
        vi.stubGlobal("window", { location: { protocol: "http:", hostname, port, origin: `http://${hostname}:${port}` } });
        vi.stubEnv("VITE_API_URL", "http://127.0.0.1:8909");
        expect(resolveApiBase()).toBe("");
      }
    }
  });

  it("labels errors with the page origin", () => {
    vi.stubGlobal("window", { location: { origin: "http://127.0.0.1:5909" } });
    expect(apiLabel()).toBe("http://127.0.0.1:5909");
  });
});
