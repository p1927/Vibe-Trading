import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import type { IndexPredictionArtifact } from "@/lib/api";
import { PredictionSummary } from "../PredictionSummary";

const base = { spot: 22000, as_of: "2026-10-12T09:56:54+00:00", prediction: { expected_return_pct: 1 } };
const show = (news?: string[]) =>
  render(<PredictionSummary artifact={{ ...base, news_influence: news } as unknown as IndexPredictionArtifact} />);

describe("news influence on the forecast card", () => {
  it("lists the server's lines", () => {
    const lines = ["Recent news shocks: not added: waiting for acceptance", "Story: Oil jumps"];
    const items = show(lines).getByTestId("news-influence").querySelectorAll("li");
    expect([...items].map((li) => li.textContent)).toEqual(lines);
  });

  it("shows nothing when the run had no news block", () => {
    expect(show([]).queryByTestId("news-influence")).toBeNull();
    expect(show(undefined).queryByTestId("news-influence")).toBeNull();
  });
});
