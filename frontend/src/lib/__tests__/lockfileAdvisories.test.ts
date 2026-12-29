import { describe, expect, it } from "vitest";
import lock from "../../../package-lock.json";

// Holds the npm-audit fixes made through package.json overrides and a removed plugin.
const packages: Record<string, { version?: string }> = lock.packages;
const copies = (name: string) => Object.keys(packages).filter((p) => p.endsWith(`node_modules/${name}`));
const atLeast = (name: string, min: string) =>
  copies(name).every((p) => packages[p].version!.localeCompare(min, undefined, { numeric: true }) >= 0);

describe("frontend lockfile", () => {
  // rehype-katex renders the HTML, the app imports katex's CSS: they must be the same copy.
  it("installs katex once", () => {
    expect(copies("katex")).toEqual(["node_modules/katex"]);
  });

  // plotly.js asks for maplibre 4. The override is safe only while src imports lib/core traces, no map traces.
  it("has no copy below a patched release", () => {
    expect(atLeast("maplibre-gl", "5.24.1")).toBe(true);
    expect(atLeast("postcss-selector-parser", "6.1.6")).toBe(true);
  });

  // No patched elliptic exists; it came in through vite-plugin-node-polyfills, which nothing needs.
  it("does not install elliptic", () => {
    expect(copies("elliptic")).toEqual([]);
  });
});
