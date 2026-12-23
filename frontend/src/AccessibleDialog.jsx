import { useEffect, useId, useRef } from "react";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Accessible modal dialog: role="dialog", aria-modal, initial focus, Tab
 * trap, Escape to cancel, and focus restored to the opener when it still
 * exists (otherwise to the fallback or body).
 */
export default function AccessibleDialog({
  open,
  title,
  description,
  onCancel,
  onConfirm,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  children,
  fallbackFocus = null,
}) {
  const dialogRef = useRef(null);
  const openerRef = useRef(null);
  const id = useId();
  const titleId = `dialog-title-${id}`;
  const descriptionId = `dialog-desc-${id}`;

  useEffect(() => {
    if (!open) return undefined;
    openerRef.current = document.activeElement;
    const dialog = dialogRef.current;
    const focusables = () =>
      [...(dialog?.querySelectorAll(FOCUSABLE) ?? [])].filter(
        (element) => !element.hidden && element.getAttribute("aria-hidden") !== "true"
      );
    const first = focusables()[0] ?? dialog;
    first?.focus();

    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCancel?.();
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) {
        event.preventDefault();
        dialog?.focus();
        return;
      }
      const firstItem = items[0];
      const lastItem = items[items.length - 1];
      if (event.shiftKey && document.activeElement === firstItem) {
        event.preventDefault();
        lastItem.focus();
      } else if (!event.shiftKey && document.activeElement === lastItem) {
        event.preventDefault();
        firstItem.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      const opener = openerRef.current;
      if (opener && typeof opener.focus === "function" && opener.isConnected) {
        opener.focus();
      } else if (fallbackFocus && typeof fallbackFocus.focus === "function") {
        fallbackFocus.focus();
      } else {
        document.body.focus?.();
      }
    };
  }, [open, onCancel, fallbackFocus]);

  if (!open) return null;

  return (
    <div className="dialog-backdrop">
      <div
        ref={dialogRef}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
      >
        <h2 id={titleId}>{title}</h2>
        {description && <p id={descriptionId}>{description}</p>}
        {children}
        <div className="dialog__actions">
          <button type="button" className="btn btn--secondary btn--sm" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button type="button" className="btn btn--primary btn--sm" onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
