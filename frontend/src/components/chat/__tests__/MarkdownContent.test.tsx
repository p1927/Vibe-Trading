import { fireEvent, render, screen } from "@testing-library/react";
import { MarkdownContent } from "../MessageBubble";
import { useProvenanceStore } from "@/stores/provenance";

describe("MarkdownContent", () => {
  it("renders partial markdown with structured elements during stream", () => {
    render(<MarkdownContent content={"## Heading\n\n- first item"} />);
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Heading");
    expect(screen.getByRole("listitem")).toHaveTextContent("first item");
  });

  it("renders streaming cursor when showCursor is true", () => {
    const { container } = render(<MarkdownContent content="Streaming..." showCursor />);
    expect(container.querySelector(".animate-pulse")).not.toBeNull();
  });

  it("does not render cursor by default", () => {
    const { container } = render(<MarkdownContent content="Done." />);
    expect(container.querySelector(".animate-pulse")).toBeNull();
  });

  it("renders an agent source citation as a chip that focuses that source", () => {
    render(<MarkdownContent content={"Close was up. [Source: [[src_hub_NIFTY 50|Hub research]]]"} />);
    expect(screen.queryByText(/\[\[/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Hub research" }));
    expect(useProvenanceStore.getState().focusedRefId).toBe("src_hub_NIFTY 50");
  });
});
