/**
 * REST API origin for `fetch` calls: always same-origin (relative paths).
 *
 * In Vite dev the proxy in `vite.config.ts` forwards every API prefix to the tier's API
 * (`VITE_API_URL`, guarded by `src/__tests__/viteProxy.test.ts`). A cross-port absolute origin
 * was a second, untested path that stalled on 127.0.0.1 pages (separate connection pool shared with
 * SSE streams), so there is one path only.
 */
export function resolveApiBase(): string {
  return "";
}

/** Where the API is, for error messages. */
export function apiLabel(): string {
  return (typeof window === "undefined" ? "" : window.location.origin) || "this origin";
}
