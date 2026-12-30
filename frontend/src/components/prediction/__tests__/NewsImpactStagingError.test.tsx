import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { NewsImpactPanel } from "@/components/prediction/NewsImpactPanel";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { ...actual.api, getIndexPredictionJobs: vi.fn().mockResolvedValue({}) } };
});

describe("NewsImpactPanel with an unread staging queue", () => {
  it("says the list may be missing the newest headlines", async () => {
    render(
      <NewsImpactPanel
        horizonDays={7}
        externalReport={{ status: "ok", items: [], summary: { pending_count: 0, staging_union_error: "OSError: x" } }}
      />,
    );
    expect(await screen.findByText(/Queued headlines could not be read/)).toBeInTheDocument();
  });
});
