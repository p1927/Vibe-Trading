import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TradePlanWidgetCard } from "@/components/chat/TradePlanWidgetCard";
import { api, type TradePlanWidget } from "@/lib/api";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

const warnings = ["News feed missing: no stories; news factors are unmeasured.", "Spot price is stale"];

function widget(extra: Record<string, unknown>) {
  return {
    type: "trade_plan.widget",
    widget_id: "w1",
    underlying: "NIFTY",
    scenarios: [],
    data_warnings: warnings,
    ...extra,
  } as unknown as TradePlanWidget;
}

describe("TradePlanWidgetCard data warnings", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(api, "getPlanContext").mockResolvedValue({ monitor_enabled: false } as never);
    vi.spyOn(api, "getTradeExecutionMode").mockResolvedValue({ mode: "paper", paper_env: false, live_allowed: true } as never);
  });
  afterEach(() => cleanup());

  it.each([
    ["an index card with no contributors or scenarios", { asset_type: "index" }],
    ["an options card with no strategies", { asset_type: "options" }],
    ["a card with a plan", { asset_type: "index", scenarios: [{ name: "RBI — hold" }] }],
  ])("shows every warning on %s", (_name, extra) => {
    render(<TradePlanWidgetCard widget={widget(extra)} />);
    for (const warning of warnings) expect(screen.getByText(warning)).toBeInTheDocument();
  });

  it("lists the news influence lines on an index card", () => {
    render(<TradePlanWidgetCard widget={widget({ asset_type: "index", news_influence: ["Story: Oil jumps"] })} />);
    expect(screen.getByTestId("news-influence")).toHaveTextContent("Story: Oil jumps");
  });

  it("shows the warnings on a pending plan that cannot be drawn", () => {
    render(<TradePlanWidgetCard widget={widget({ asset_type: "options" })} autonomousMode approvalState="pending" />);
    expect(screen.getByRole("alert")).toHaveTextContent("Spot price is stale");
  });

  it.each(["index", "options"])("draws nothing for an empty %s card without warnings", (asset_type) => {
    const { container } = render(<TradePlanWidgetCard widget={widget({ asset_type, data_warnings: [] })} />);
    expect(container).toBeEmptyDOMElement();
  });
});
