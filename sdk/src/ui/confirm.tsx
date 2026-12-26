/**
 * Imperative `confirm()` dialog and adaptive `<RemySheet>` overlay, wired into `useOverlay` so
 * Escape and Back always close them cleanly.
 */
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { X } from "lucide-react";
import { useOverlay } from "./overlays";

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

interface PendingConfirm extends ConfirmOptions {
  resolve: (value: boolean) => void;
}

let showConfirm: ((req: PendingConfirm | null) => void) | null = null;

/** Opens an accessible confirmation dialog and resolves to `true` (confirmed) or `false`. */
export function confirm(options: ConfirmOptions): Promise<boolean> {
  if (!showConfirm) {
    return Promise.resolve(
      typeof window !== "undefined" ? window.confirm(options.message ?? options.title) : false,
    );
  }
  return new Promise<boolean>((resolve) => {
    showConfirm?.({ ...options, resolve });
  });
}

export function RemyConfirmHost() {
  const [pending, setPending] = useState<PendingConfirm | null>(null);

  useEffect(() => {
    showConfirm = setPending;
    return () => {
      if (showConfirm === setPending) {
        showConfirm = null;
      }
    };
  }, []);

  const answer = (value: boolean) => {
    if (!pending) {
      return;
    }
    const { resolve } = pending;
    setPending(null);
    resolve(value);
  };

  useOverlay(pending !== null, () => answer(false));

  if (!pending) {
    return null;
  }

  return (
    <div
      className="remy-overlay-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="remy-confirm-title"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          answer(false);
        }
      }}
    >
      <div className="remy-dialog">
        <h2 id="remy-confirm-title" className="remy-dialog-title">
          {pending.title}
        </h2>
        {pending.message ? <p className="remy-dialog-message">{pending.message}</p> : null}
        <div className="remy-dialog-actions">
          <button type="button" className="remy-btn" onClick={() => answer(false)}>
            {pending.cancelLabel ?? "Cancel"}
          </button>
          <button
            type="button"
            className={`remy-btn ${pending.destructive ? "danger" : "primary"}`}
            onClick={() => answer(true)}
          >
            {pending.confirmLabel ?? "Confirm"}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface RemySheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}

/** Bottom sheet on compact screens (`<768px`), centered dialog on wide screens (`>=768px`). */
export function RemySheet({ open, onClose, title, children }: RemySheetProps) {
  useOverlay(open, onClose);

  if (!open) {
    return null;
  }

  return (
    <div
      className="remy-overlay-backdrop remy-sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="remy-sheet">
        <div className="remy-sheet-header">
          <h2 className="remy-dialog-title" style={{ margin: 0 }}>
            {title}
          </h2>
          <button
            type="button"
            className="remy-btn small ghost"
            aria-label="Close"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
        <div className="remy-sheet-body">{children}</div>
      </div>
    </div>
  );
}
