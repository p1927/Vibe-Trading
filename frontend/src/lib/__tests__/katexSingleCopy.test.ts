import { describe, expect, it } from "vitest";
import lock from "../../../package-lock.json";

// rehype-katex renders the HTML, the app imports katex's CSS: they must be the same copy
// (and the older nested 0.16 copy carries GHSA-238p-pmpm-9mq7).
describe("katex", () => {
  it("is installed once", () => {
    const copies = Object.keys(lock.packages).filter((p) => p.endsWith("node_modules/katex"));
    expect(copies).toEqual(["node_modules/katex"]);
  });
});
