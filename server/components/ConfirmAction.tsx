// Two-step inline confirm for destructive actions (no browser dialog): the first click swaps the
// button for "Question? [Confirm] [Cancel]" plus what will happen; Escape or Cancel backs out.
// With `confirmText` (for what can't be undone, e.g. deleting a client) Confirm stays disabled
// until that exact text is typed.
import type { LucideIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent, ReactNode } from "react";
import { cn } from "../lib/shared/utils";
import { fieldClass } from "./AdminKit";
import { Button } from "./ui/button";

interface ConfirmActionProps {
  /** Button label, e.g. capabilityLabel("clients.disable"); also the confirm label by default. */
  label: string;
  /** Asked while confirming, e.g. "Disable Remy Docs?". */
  question: ReactNode;
  /** What will happen, shown under the question while confirming. */
  effect?: ReactNode;
  confirmLabel?: string;
  busyLabel?: string;
  icon?: LucideIcon;
  disabled?: boolean;
  /** Line the confirm row up with the right edge of a row (from sm up). */
  align?: "start" | "end";
  /** "ghost" for long lists where a bordered button on every row would be loud. */
  variant?: "outline" | "ghost";
  /**
   * Typed confirmation: Confirm is enabled only once this exact text (e.g. the client ID) is typed.
   * The confirm panel then takes a whole line of a wrapping flex row.
   */
  confirmText?: string;
  /** "Cancel" in the page's language (staff pages are English; /account is not). */
  cancelLabel?: string;
  /** The words around `confirmText` in "Type <text> to confirm", in the page's language. */
  typeToConfirm?: readonly [string, string];
  /** Runs on confirm; the caller shows the outcome next to this control. */
  onConfirm: () => Promise<void>;
  className?: string;
}

export function ConfirmAction({
  label,
  question,
  effect,
  confirmLabel,
  busyLabel = "Working…",
  icon: Icon,
  disabled,
  align = "start",
  variant = "outline",
  confirmText,
  cancelLabel = "Cancel",
  typeToConfirm = ["Type ", " to confirm"],
  onConfirm,
  className,
}: ConfirmActionProps) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState("");
  const groupRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const ids = useId();
  const typedOk = confirmText === undefined || typed === confirmText;

  // Move focus into the confirm row: to the text box when something must be typed, else to Cancel
  // (the safe choice), so keyboard users land inside it.
  useEffect(() => {
    if (!confirming) {
      return;
    }
    if (confirmText !== undefined) {
      inputRef.current?.focus();
    } else {
      groupRef.current?.querySelector<HTMLButtonElement>("[data-cancel]")?.focus();
    }
  }, [confirming, confirmText]);

  function close() {
    setConfirming(false);
    setTyped("");
  }

  async function confirm() {
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
      close();
    }
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape" && !busy) {
      close();
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (typedOk && !busy) {
      void confirm();
    }
  }

  if (!confirming) {
    return (
      <Button
        variant={variant}
        size="sm"
        className={cn(
          "text-muted-foreground hover:text-foreground",
          // In a row: under the text on phones (left-aligned), at the row's right edge from sm up;
          // a ghost button's padding is pulled back so its text lines up with the row's text.
          align === "end" && "self-start sm:self-auto",
          align === "end" && variant === "ghost" && "-ml-3 sm:ml-0 sm:-mr-3",
          className,
        )}
        disabled={disabled}
        onClick={() => setConfirming(true)}
      >
        {Icon ? <Icon className="h-3.5 w-3.5" aria-hidden="true" /> : null}
        {label}
      </Button>
    );
  }

  const confirmButton = (
    <Button
      type={confirmText === undefined ? "button" : "submit"}
      variant="destructive"
      size="sm"
      disabled={busy || !typedOk}
      onClick={confirmText === undefined ? () => void confirm() : undefined}
    >
      {busy ? busyLabel : (confirmLabel ?? label)}
    </Button>
  );
  const cancelButton = (
    <Button type="button" data-cancel variant="ghost" size="sm" disabled={busy} onClick={close}>
      {cancelLabel}
    </Button>
  );

  if (confirmText !== undefined) {
    const inputId = `${ids}-typed`;
    const effectId = `${ids}-effect`;
    return (
      <div
        ref={groupRef}
        role="group"
        aria-label={label}
        onKeyDown={onKeyDown}
        className={cn(
          "flex min-w-0 basis-full flex-col gap-2 rounded-md border border-border bg-background p-3",
          className,
        )}
      >
        <p className="text-sm font-medium text-foreground">{question}</p>
        {effect ? (
          <p id={effectId} className="max-w-prose text-xs text-muted-foreground">
            {effect}
          </p>
        ) : null}
        <form onSubmit={onSubmit} className="flex flex-col gap-1.5">
          <label htmlFor={inputId} className="text-xs text-muted-foreground">
            {typeToConfirm[0]}
            <bdi dir="ltr" className="font-mono font-medium text-foreground">
              {confirmText}
            </bdi>
            {typeToConfirm[1]}
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={inputRef}
              id={inputId}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              disabled={busy}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              dir="ltr"
              aria-describedby={effect ? effectId : undefined}
              className={cn(fieldClass, "h-8 w-full font-mono sm:w-64")}
            />
            {confirmButton}
            {cancelButton}
          </div>
        </form>
      </div>
    );
  }

  return (
    <div
      ref={groupRef}
      role="group"
      aria-label={label}
      onKeyDown={onKeyDown}
      className={cn("flex min-w-0 flex-col gap-1.5", align === "end" && "sm:ml-auto", className)}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-foreground">{question}</span>
        {confirmButton}
        {cancelButton}
      </div>
      {effect ? <p className="max-w-md text-xs text-muted-foreground">{effect}</p> : null}
    </div>
  );
}
