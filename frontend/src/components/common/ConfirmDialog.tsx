import { useServerLost } from "@/stores/connection";
import { useTranslation } from "react-i18next";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel: string;
  cancelLabel: string;
  /** "destructive" for irreversible/high-risk actions (red confirm button); "primary" otherwise. */
  tone?: "primary" | "destructive";
  /** An async handler keeps the confirm button disabled until it settles, so a double click cannot fire the action twice. */
  onConfirm: () => void | Promise<unknown>;
  onCancel: () => void;
  /** Keeps the confirm button disabled until the dialog's content is complete. */
  confirmDisabled?: boolean;
  /** For an action that changes agents, orders or money: off while the server is not answering, because what the
   * user is confirming is old and a hung server would run it late. Never set it on a halt, stop or pause. */
  blockWhenServerLost?: boolean;
  initialFocus?: "confirm" | "cancel";
  /** Extra summary content rendered between the description and the action buttons. */
  children?: ReactNode;
}

/**
 * Minimal dependency-free confirmation modal. Used for actions that need a
 * second, explicit step before firing (e.g. committing a real trading mandate)
 * without pulling in a dialog library for a single use case.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  tone = "primary",
  onConfirm,
  onCancel,
  confirmDisabled = false,
  blockWhenServerLost = false,
  initialFocus = "confirm",
  children,
}: ConfirmDialogProps) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const id = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const inFlight = useRef(false);
  const { t } = useTranslation();
  const lost = useServerLost();
  const serverBlocked = blockWhenServerLost && lost;
  // A running action cannot be cancelled: closing here would look like it was, while it still goes out.
  const cancel = () => {
    if (!inFlight.current) onCancel();
  };
  const onCancelRef = useRef(cancel);
  onCancelRef.current = cancel;
  const [busy, setBusy] = useState(false);

  // One confirm = one action. Orders, mandates and agent commits all confirm through here; the second click of a
  // double click lands before the caller's own "executing" state has re-rendered, so the guard lives in the dialog.
  const confirm = () => {
    if (inFlight.current || serverBlocked) return;
    const result = onConfirm();
    if (!result || typeof (result as Promise<unknown>).then !== "function") return;
    inFlight.current = true;
    setBusy(true);
    const settle = () => {
      inFlight.current = false;
      setBusy(false);
    };
    void (result as Promise<unknown>).then(settle, (error: unknown) => {
      settle();
      throw error;
    });
  };

  useEffect(() => {
    if (!open) return;
    const previouslyFocused = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    (initialFocus === "cancel" ? cancelRef : confirmRef).current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancelRef.current();
        return;
      }
      if (e.key !== "Tab") return;

      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ));
      if (focusable.length === 0) {
        e.preventDefault();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !dialog.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !dialog.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, [open, initialFocus]);

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4"
      onClick={cancel}
    >
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={id}
        aria-describedby={description ? `${id}-description` : undefined}
        className="w-full max-w-sm rounded-2xl border bg-background p-4 shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id={id} className="text-sm font-semibold text-foreground">
          {title}
        </h2>
        {description && <p id={`${id}-description`} className="mt-1 text-xs leading-relaxed text-muted-foreground">{description}</p>}
        {children && <div className="mt-3 max-h-[55vh] overflow-y-auto break-words">{children}</div>}
        {serverBlocked && <p role="alert" className="mt-3 text-xs font-medium text-destructive">{t("connection.serverBlocked")}</p>}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            ref={cancelRef}
            onClick={cancel}
            disabled={busy}
            className="rounded-lg border px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            {cancelLabel}
          </button>
          <button
            ref={confirmRef}
            type="button"
            onClick={confirm}
            disabled={busy || confirmDisabled || serverBlocked}
            aria-busy={busy || undefined}
            className={[
              "rounded-lg px-3 py-1.5 text-xs font-medium transition-opacity hover:opacity-90 disabled:opacity-40",
              tone === "destructive"
                ? "bg-destructive text-destructive-foreground"
                : "bg-primary text-primary-foreground",
            ].join(" ")}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
