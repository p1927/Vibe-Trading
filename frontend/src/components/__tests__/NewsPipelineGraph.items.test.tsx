import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { NewsPipelineGraph } from "../NewsPipelineGraph";
import { api } from "@/lib/api";

vi.mock("@/lib/api", () => ({
  api: { getHubNewsPipelineTraceSummary: vi.fn(), listHubNewsPipelineTraceItems: vi.fn() },
}));

const mocked = api as unknown as {
  getHubNewsPipelineTraceSummary: ReturnType<typeof vi.fn>;
  listHubNewsPipelineTraceItems: ReturnType<typeof vi.fn>;
};

describe("NewsPipelineGraph items", () => {
  it("asks the server for the outcome and ignores a slower answer for the previous node", async () => {
    mocked.getHubNewsPipelineTraceSummary.mockResolvedValue({ summary: { total: 2, by_source: { rss: 2 } } });
    let answerFirst: (v: unknown) => void = () => {};
    mocked.listHubNewsPipelineTraceItems
      .mockImplementationOnce(() => new Promise((resolve) => (answerFirst = resolve)))
      .mockResolvedValueOnce({ items: [{ ref_id: "d", title: "Dropped story", final_status: "discarded" }] });
    render(<NewsPipelineGraph />);

    fireEvent.click(await screen.findByRole("button", { name: /RSS/ }));
    fireEvent.click(screen.getByRole("button", { name: /Discarded/ }));
    await screen.findByText("Dropped story");
    expect(mocked.listHubNewsPipelineTraceItems).toHaveBeenLastCalledWith(
      expect.objectContaining({ finalStatus: "discarded" }),
    );

    await act(async () => answerFirst({ items: [{ ref_id: "r", title: "Slow RSS story" }] }));
    await waitFor(() => expect(screen.queryByText("Slow RSS story")).not.toBeInTheDocument());
    expect(screen.getByText("Dropped story")).toBeInTheDocument();
  });
});
