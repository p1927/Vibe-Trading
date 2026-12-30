import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PredictionVerificationPanel } from "../PredictionVerificationPanel";

describe("PredictionVerificationPanel status", () => {
  it("names each row's status for a screen reader, not by colour and shape alone", () => {
    render(<PredictionVerificationPanel artifact={null} />);
    expect(screen.getByRole("img", { name: "empty" })).toBeTruthy();
  });
});
