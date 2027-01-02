import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

const PROXY_PATHS = [
  "/api",
  "/data",
  "/auth",
  "/sessions",
  "/settings/llm",
  "/settings/data-sources",
  "/settings/custom-providers",
  "/channels",
  "/mandate",
  "/autonomous-agents",
  "/live",
  "/upload",
  "/shadow-reports",
  "/trade",
  "/trading",
  "/scheduled-runs",
  "/options",
  "/board",
  "/watches",
  "/memory",
  "/knowledge",
  "/execution-advisor",
  "/scheduler-registry",
  "/skills",
  "/system",
  "/qveris",
];

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const apiTarget = env.VITE_API_URL || "http://127.0.0.1:8899";
  const apiProxy = {
    target: apiTarget,
    changeOrigin: true,
    configure: (proxy: {
      on: (event: string, handler: (...args: unknown[]) => void) => void;
    }) => {
      proxy.on("proxyReq", (proxyReq: { setHeader: (name: string, value: string) => void }, req) => {
        const url = req.url ?? "";
        if (url.includes("/stream") || req.headers?.accept?.includes("text/event-stream")) {
          proxyReq.setHeader("Accept", "text/event-stream");
          proxyReq.setHeader("Cache-Control", "no-cache");
        }
      });
      proxy.on("proxyRes", (proxyRes: { headers: Record<string, string | string[] | undefined> }) => {
        const ct = proxyRes.headers["content-type"];
        const contentType = Array.isArray(ct) ? ct[0] : ct;
        if (contentType?.includes("text/event-stream")) {
          proxyRes.headers["cache-control"] = "no-cache";
          proxyRes.headers["x-accel-buffering"] = "no";
        }
      });
    },
  };
  const apiProxyWithHtmlFallback = {
    ...apiProxy,
    bypass(req: { headers: { accept?: string } }) {
      if (req.headers.accept?.includes("text/html")) {
        return "/index.html";
      }
    },
  };

  const proxy = {
    ...Object.fromEntries(PROXY_PATHS.map((p) => [p, apiProxy])),
    // SPA RunDetail page — only the two-segment ``/runs/{id}``
    // form should fall back to ``index.html`` on browser navigation.
    // ``/runs/{id}/code`` and ``/runs/{id}/pine`` are API-only and
    // must keep proxying to the backend even when Accept is text/html.
    "^/runs/[^/]+/?$": apiProxyWithHtmlFallback,
    "/runs": apiProxy,
    "/correlation": apiProxyWithHtmlFallback,
    "/prediction": apiProxyWithHtmlFallback,
    // /options is both the SPA Options Lab route and an API prefix
    // (/options/payoff, /options/chain) — same dual role as /correlation.
    // Overrides the plain PROXY_PATHS entry above.
    "/options": apiProxyWithHtmlFallback,
    // /knowledge and /execution-advisor are SPA pages AND API prefixes too: without the HTML fallback a hard
    // reload on the page was proxied to the API (src/lib/__tests__/viteProxySpaRoutes.test.ts pins every
    // router path that shares a prefix with an API proxy entry).
    "/knowledge": apiProxyWithHtmlFallback,
    "/execution-advisor": apiProxyWithHtmlFallback,
    "^/alpha(?:/|$)": apiProxy,
  };

  return {
    plugins: [
      react(),
    ],
    define: {
      global: "globalThis",
    },
    resolve: {
      alias: { "@": path.resolve(import.meta.dirname, "./src") },
    },
    optimizeDeps: {
      include: [
        "plotly.js/lib/core",
        "plotly.js/lib/scatter",
        "plotly.js/lib/bar",
        "plotly.js/lib/candlestick",
        "react-plotly.js/factory",
      ],
    },
    // Loopback only: the proxy makes every client look local to the keyless API. Docker passes --host.
    server: {
      port: 5899,
      strictPort: true,
      proxy,
    },
    preview: {
      port: 5899,
      strictPort: true,
      proxy,
    },
    build: {
      rolldownOptions: {
        output: {
          // Each chart library gets its own chunk so a route downloads only the ones it imports.
          // includeDependenciesRecursively:false keeps a group from swallowing shared deps (react), which
          // otherwise made every chunk import vendor-plotly (1 MB) just to reach react.
          codeSplitting: {
            includeDependenciesRecursively: false,
            groups: [
              { name: "vendor-react", test: /node_modules\/(react|react-dom|react-router)\//, priority: 50 },
              { name: "vendor-series", test: /node_modules\/echarts\/lib\/chart\// , priority: 40 },
              { name: "vendor-renderer", test: /node_modules\/zrender\//, priority: 40 },
              { name: "vendor-plotly", test: /node_modules\/(plotly\.js|react-plotly\.js)\//, priority: 30 },
              { name: "vendor-lwc", test: /node_modules\/lightweight-charts\//, priority: 30 },
              { name: "vendor-echarts", test: /node_modules\/echarts\//, priority: 20 },
            ],
          },
        },
      },
    },
  };
});
