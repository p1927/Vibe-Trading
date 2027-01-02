import { describe, expect, it } from "vitest";
import viteConfig from "../../../vite.config";

type Group = { name: string; test: RegExp };

async function groups(): Promise<{ recursive: boolean | undefined; groups: Group[] }> {
  const cfg = typeof viteConfig === "function" ? await viteConfig({ mode: "test", command: "build" }) : await viteConfig;
  const split = (cfg as { build?: { rolldownOptions?: { output?: { codeSplitting?: { includeDependenciesRecursively?: boolean; groups: Group[] } } } } })
    .build?.rolldownOptions?.output?.codeSplitting;
  return { recursive: split?.includeDependenciesRecursively, groups: split?.groups ?? [] };
}

// One shared chart chunk made every route (even the entry) download Plotly (~650 kB gzip) to reach react.
describe("vite build: chart libraries are split per library", () => {
  it("plotly, lightweight-charts and echarts land in different chunks", async () => {
    const { groups: g } = await groups();
    const chunkOf = (id: string) => g.find((x) => x.test.test(id))?.name;
    const plotly = chunkOf("/node_modules/plotly.js/lib/core.js");
    const lwc = chunkOf("/node_modules/lightweight-charts/dist/x.js");
    const echarts = chunkOf("/node_modules/echarts/lib/core.js");
    expect(new Set([plotly, lwc, echarts]).size).toBe(3);
    expect(chunkOf("/node_modules/react-plotly.js/factory.js")).toBe(plotly);
  });

  it("a group does not pull shared dependencies (react) into the chart chunk", async () => {
    expect((await groups()).recursive).toBe(false);
  });
});
