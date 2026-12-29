/// <reference types="vite/client" />
/**
 * REST API origin for `fetch` calls.
 *
 * - Vite dev server: `trade` starts it with `VITE_API_URL` naming its own tier's API
 *   (`stack_start_vibe_ui`, ports from `stack/ports.yaml`), so talk to that port directly, on the
 *   page's own hostname. This works from any UI port, including through the gateway.
 *   `vite.config.ts`'s proxy covers the same prefixes (`src/__tests__/viteProxy.test.ts`); the
 *   absolute origin is defence in depth, since a prefix missing from the proxy returns the SPA's
 *   `index.html` with a 200.
 * - Built bundle served by the API, or no loopback `VITE_API_URL`: same-origin relative paths.
 */
export function resolveApiBase(): string {
  const target = import.meta.env.VITE_API_URL;
  if (typeof window === "undefined" || !import.meta.env.DEV || !target) return "";

  const api = new URL(target);
  if (api.hostname !== "127.0.0.1" && api.hostname !== "localhost") return "";
  return `${window.location.protocol}//${window.location.hostname}:${api.port}`;
}

/** Where the API is, for error messages. */
export function apiLabel(): string {
  return resolveApiBase() || (typeof window === "undefined" ? "" : window.location.origin) || "this origin";
}
