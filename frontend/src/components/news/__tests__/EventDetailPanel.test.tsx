import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { EventDetailPanel } from "@/components/news/EventDetailPanel";
import type { HubNewsCalendarEvent } from "@/lib/api";

const panel = (data: Partial<HubNewsCalendarEvent>) =>
  render(<EventDetailPanel item={{ kind: "news", key: "k", data: { articles: [], ...data } as HubNewsCalendarEvent }} onClose={() => {}} />);

describe("news event detail", () => {
  it("shows the move as the source article's, not as the event's result", () => {
    panel({ date: "2020-01-02", event: "Budget", articles: [{ event_id: "e", title: "t", actual_impact: { return_pct: 1.2 } } as never] });
    expect(screen.getByText("Nifty after the article was published:")).toBeInTheDocument();
    expect(screen.queryByText("Result")).toBeNull();
    expect(screen.queryByText("Actual move:")).toBeNull();
  });

  it("an undated claim says the date was not stated", () => {
    panel({ event: "Tariffs", date_confidence: "unstated" });
    expect(screen.getByText("date not stated")).toBeInTheDocument();
  });
});
