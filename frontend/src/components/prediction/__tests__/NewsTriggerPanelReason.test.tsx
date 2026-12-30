import { render, screen } from "@testing-library/react";
import { NewsTriggerPanel } from "../NewsTriggerPanel";

it("words the refresh codes and leaves a server sentence as written", () => {
  const { rerender } = render(<NewsTriggerPanel monitorEnabled lastReason="skipped: simulator_unavailable" />);
  expect(screen.getByText(/last: skipped, the stock simulator is not answering/)).toBeInTheDocument();
  rerender(<NewsTriggerPanel monitorEnabled lastReason="No artifact for dii_net_5d" />);
  expect(screen.getByText(/last: No artifact for dii_net_5d/)).toBeInTheDocument();
});
