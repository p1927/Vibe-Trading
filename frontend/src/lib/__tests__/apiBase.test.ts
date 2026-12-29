import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveApiBase } from "../apiBase";

function atPort(port: string, apiUrl: string) {
  vi.stubGlobal("window", {
    location: { protocol: "http:", hostname: "localhost", port },
  });
  vi.stubEnv("VITE_API_URL", apiUrl);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("resolveApiBase", () => {
  it("talks to the API the tier started the UI with, from any UI port", () => {
    atPort("5899", "http://127.0.0.1:8899");
    expect(resolveApiBase()).toBe("http://localhost:8899");
    atPort("5909", "http://127.0.0.1:8909");
    expect(resolveApiBase()).toBe("http://localhost:8909");
    atPort("8080", "http://127.0.0.1:7001"); // gateway, and a port changed in ports.yaml
    expect(resolveApiBase()).toBe("http://localhost:7001");
  });

  it("stays same-origin without a loopback API url", () => {
    atPort("8899", "");
    expect(resolveApiBase()).toBe("");
    atPort("5899", "http://backend:8899"); // docker-internal name: the browser uses the proxy
    expect(resolveApiBase()).toBe("");
  });
});
