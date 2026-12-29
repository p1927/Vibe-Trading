import { useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { ConfirmDialog } from "../ConfirmDialog";

function DialogHarness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open dialog
      </button>
      <ConfirmDialog
        open={open}
        title="Delete session?"
        confirmLabel="Delete"
        cancelLabel="Cancel"
        onConfirm={() => setOpen(false)}
        onCancel={() => setOpen(false)}
      />
    </>
  );
}

describe("ConfirmDialog keyboard focus", () => {
  it("traps Tab inside the dialog and restores focus after Escape", async () => {
    const user = userEvent.setup();
    render(<DialogHarness />);

    const trigger = screen.getByRole("button", { name: "Open dialog" });
    await user.click(trigger);

    const confirm = screen.getByRole("button", { name: "Delete" });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(confirm).toHaveFocus();

    await user.tab();
    expect(cancel).toHaveFocus();

    await user.tab({ shift: true });
    expect(confirm).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});

describe("ConfirmDialog one confirm = one action", () => {
  const renderWith = (onConfirm: () => void | Promise<unknown>) =>
    render(
      <ConfirmDialog open title="Place order" confirmLabel="Execute" cancelLabel="Cancel" onConfirm={onConfirm} onCancel={() => {}} />,
    );

  it("a double click on an async confirm fires the action once", async () => {
    let settle: () => void = () => {};
    const onConfirm = vi.fn(() => new Promise<void>((resolve) => { settle = resolve; }));
    renderWith(onConfirm);
    const button = screen.getByRole("button", { name: "Execute" });
    await userEvent.dblClick(button);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    settle();
    await waitFor(() => expect(button).toBeEnabled());
  });

  it("a rejected async confirm re-enables the button so the user can retry", async () => {
    const onConfirm = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
    const swallow = (event: PromiseRejectionEvent) => event.preventDefault();
    window.addEventListener("unhandledrejection", swallow);
    renderWith(onConfirm);
    const button = screen.getByRole("button", { name: "Execute" });
    await userEvent.click(button);
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(button);
    expect(onConfirm).toHaveBeenCalledTimes(2);
    window.removeEventListener("unhandledrejection", swallow);
  });

  it("a synchronous confirm is never blocked", async () => {
    const onConfirm = vi.fn();
    renderWith(onConfirm);
    const button = screen.getByRole("button", { name: "Execute" });
    await userEvent.click(button);
    await userEvent.click(button);
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });
});

it("cannot be cancelled while its action is running", async () => {
  const onCancel = vi.fn();
  render(<ConfirmDialog open title="t" confirmLabel="Go" cancelLabel="Cancel" onCancel={onCancel} onConfirm={() => new Promise<void>(() => {})} />);
  await userEvent.click(screen.getByRole("button", { name: "Go" }));
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await userEvent.keyboard("{Escape}");
  expect(onCancel).not.toHaveBeenCalled();
});
