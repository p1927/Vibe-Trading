import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KnowledgeEngine } from "@/pages/KnowledgeEngine";
import { ApiError, api } from "@/lib/api";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: { ...actual.api, queryKnowledgeWiki: vi.fn(), getKnowledgeWikiPage: vi.fn(), getFinancialKnowledgeStatus: vi.fn() },
  };
});

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const entry = { slug: "concepts/kelly", type: "concept", title: "Kelly", tags: [], related: [], sources: [], summary: "s", score: 0.5 };

beforeEach(() => {
  vi.clearAllMocks();
  mocked.queryKnowledgeWiki.mockResolvedValue({ ok: true, count: 1, results: [entry] });
});

describe("KnowledgeEngine wiki tab", () => {
  it("a failed page load is shown and retried on the next open, never cached as the page", async () => {
    mocked.getKnowledgeWikiPage
      .mockRejectedValueOnce(new ApiError("wiki page unavailable", 502))
      .mockResolvedValueOnce({ ok: true, slug: entry.slug, found: true, content: "# Kelly body" });
    render(<KnowledgeEngine />);
    fireEvent.click(await screen.findByText("Kelly"));
    expect(await screen.findByText(/Failed to load: wiki page unavailable/)).toBeInTheDocument();
    fireEvent.click(screen.getByText("Kelly")); // close
    fireEvent.click(screen.getByText("Kelly")); // reopen -> retry
    expect(await screen.findByText("# Kelly body")).toBeInTheDocument();
    expect(mocked.getKnowledgeWikiPage).toHaveBeenCalledTimes(2);
  });

  it("a rejected slug (traversal) reads as not found, not as an empty page", async () => {
    mocked.getKnowledgeWikiPage.mockResolvedValue({ ok: true, slug: entry.slug, found: false });
    render(<KnowledgeEngine />);
    fireEvent.click(await screen.findByText("Kelly"));
    expect(await screen.findByText(/Page not found/)).toBeInTheDocument();
  });

  it("an entry without a score shows an em-dash instead of crashing the list", async () => {
    mocked.queryKnowledgeWiki.mockResolvedValue({ ok: true, count: 1, results: [{ ...entry, score: undefined }] });
    render(<KnowledgeEngine />);
    expect(await screen.findByText("Kelly")).toBeInTheDocument();
    expect(screen.getByText("—")).toBeInTheDocument();
  });

  it("a zero score (nothing to rank against) is not shown as a measured 0.00", async () => {
    mocked.queryKnowledgeWiki.mockResolvedValue({ ok: true, count: 1, results: [{ ...entry, score: 0 }] });
    render(<KnowledgeEngine />);
    expect(await screen.findByText("—")).toBeInTheDocument();
    expect(screen.queryByText("0.00")).toBeNull();
  });

  it("a slow answer to an earlier query never overwrites the newer query's results", async () => {
    const slowOld = { ...entry, slug: "concepts/old", title: "OldResult" };
    const fresh = { ...entry, slug: "concepts/new", title: "NewResult" };
    let releaseOld: (v: unknown) => void = () => {};
    mocked.queryKnowledgeWiki.mockImplementation(({ text }: { text?: string }) =>
      text === "old" ? new Promise((resolve) => { releaseOld = resolve; }) : Promise.resolve({ ok: true, count: 1, results: [text === "new" ? fresh : entry] }),
    );
    render(<KnowledgeEngine />);
    await screen.findByText("Kelly");
    const box = screen.getByPlaceholderText(/Search the wiki/);
    fireEvent.change(box, { target: { value: "old" } });
    await waitFor(() => expect(mocked.queryKnowledgeWiki).toHaveBeenCalledWith(expect.objectContaining({ text: "old" })));
    fireEvent.change(box, { target: { value: "new" } });
    expect(await screen.findByText("NewResult")).toBeInTheDocument();
    releaseOld({ ok: true, count: 1, results: [slowOld] }); // the older request answers last
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText("OldResult")).toBeNull();
    expect(screen.getByText("NewResult")).toBeInTheDocument();
  });
});

describe("KnowledgeEngine corpus tab", () => {
  it("shows the curator run time in IST, not the raw UTC string", async () => {
    mocked.getFinancialKnowledgeStatus.mockResolvedValue({
      ok: true,
      has_run: true,
      report: { skipped: true, reason: "off", ran_at: "2026-12-29T03:45:00+00:00" },
    });
    render(<KnowledgeEngine />);
    fireEvent.click(screen.getByText("Corpus Health"));
    expect(await screen.findByText(/29 Dec 2026, 09:15 IST/)).toBeInTheDocument();
  });
});
