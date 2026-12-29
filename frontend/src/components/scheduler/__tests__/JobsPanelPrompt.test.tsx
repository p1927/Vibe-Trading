import { render, screen } from "@testing-library/react";
import { JobsPanel } from "../JobsPanel";

it("shows what a watch job is, not its saved-note binding", () => {
  const noop = () => {};
  render(
    <JobsPanel
      runs={[{ id: "j", prompt: "watch:note_0123456789ab_r1", status: "pending" } as never]}
      registryEntries={[]} busyId={null} bulkResumeBusy={false} actionError={null} expandedLogKey={null}
      setExpandedLogKey={noop} onTogglePause={noop} onToggleRegistryPause={noop} onTriggerRegistry={noop}
      onCancelRun={noop} onTriggerRun={noop} onResumeAllAutoPaused={noop}
      streamUrlFor={() => async () => ""} formatNextRun={() => ""}
    />,
  );
  expect(screen.queryByText(/watch:note_/)).not.toBeInTheDocument();
});
