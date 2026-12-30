import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { NewsImpactPanel } from "@/components/prediction/NewsImpactPanel";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { ...actual.api, getIndexPredictionJobs: vi.fn().mockResolvedValue({}) } };
});

describe("NewsImpactPanel fed by a stream", () => {
  it("claims nothing about the hub before a report has arrived", () => {
    render(<NewsImpactPanel horizonDays={7} externalReport={null} noReportText="Waiting for news…" />);
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for news…");
    expect(screen.queryByText(/No verified headlines/)).toBeNull();
  });
});
