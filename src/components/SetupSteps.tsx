// Setup steps as /admin/setup shows them (numbered, Browser or Terminal, copyable values), shared
// with /admin/apps, whose add and remove answers carry the same SetupStep list.
import { Check, Copy, ExternalLink, Globe, SquareTerminal } from "lucide-react";
import type { MouseEvent } from "react";
import { useState } from "react";
import type { SetupStep } from "../contract/steps";
import { Button, buttonVariants } from "./ui/button";

export function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);

  async function copy(event: MouseEvent) {
    // Rows live inside <summary>; copying must not also expand/collapse the row.
    event.preventDefault();
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard API may be unavailable outside HTTPS.
    }
  }

  return (
    <Button
      variant="ghost"
      size="sm"
      className="h-7 w-7 shrink-0 px-0 text-muted-foreground hover:text-foreground"
      onClick={(event) => void copy(event)}
      aria-label={copied ? `Copied ${label}` : `Copy ${label}`}
      title={copied ? "Copied" : `Copy ${label}`}
    >
      {copied ? (
        <Check className="h-3.5 w-3.5 text-emerald-700" />
      ) : (
        <Copy className="h-3.5 w-3.5" />
      )}
    </Button>
  );
}

/** A terminal command with a copy button, sized to sit inline in a row. */
export function CommandChip({ command }: { command: string }) {
  return (
    <span className="inline-flex max-w-full items-center gap-0.5 rounded-md border border-input bg-background pl-2.5">
      <code className="truncate font-mono text-xs text-foreground">{command}</code>
      <CopyButton value={command} label={command} />
    </span>
  );
}

/** Label + copyable value (URLs, names) inside an expanded guide. */
export function CopyField({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid grid-cols-1 items-center gap-1 sm:grid-cols-[7rem_1fr]">
      <span className="text-xs text-muted-foreground">{label}</span>
      <div className="flex min-w-0 items-center gap-0.5 rounded-md border border-input bg-background pl-2.5">
        <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground" title={value}>
          {value}
        </code>
        <CopyButton value={value} label={label} />
      </div>
    </div>
  );
}

export function StepActor({ actor }: { actor: "browser" | "terminal" }) {
  const terminal = actor === "terminal";
  const Icon = terminal ? SquareTerminal : Globe;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground"
      title={
        terminal
          ? "Run this in a staff member's terminal, with the secrets store unlocked"
          : "Do this in the browser, signed in to the provider's console"
      }
    >
      <Icon className="h-3 w-3" aria-hidden="true" />
      {terminal ? "Terminal" : "Browser"}
    </span>
  );
}

/** Numbered steps (setup or removal), each marked Browser or Terminal. */
export function StepList({ steps }: { steps: Array<SetupStep> }) {
  return (
    <ol className="space-y-4">
      {steps.map((step) => (
        <li key={step.id} className="grid grid-cols-[1.75rem_1fr] gap-x-2">
          <span className="flex h-6 w-6 items-center justify-center rounded-full border border-border font-mono text-[11px] text-muted-foreground">
            {Number(step.number)}
          </span>
          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-2">
                <span className="text-sm font-medium text-foreground">{step.title}</span>
                <StepActor actor={step.actor} />
              </span>
              {step.actionUrl && step.actionLabel ? (
                <a
                  href={step.actionUrl}
                  target="_blank"
                  rel="noreferrer"
                  className={buttonVariants({ variant: "outline", size: "sm", className: "h-7" })}
                >
                  {step.actionLabel}
                  <ExternalLink className="h-3 w-3" />
                </a>
              ) : null}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">{step.description}</p>
            {step.fields.length > 0 ? (
              <div className="space-y-1.5">
                {step.fields.map((field) => (
                  <CopyField
                    key={`${step.id}:${field.label}`}
                    label={field.label}
                    value={field.value}
                  />
                ))}
              </div>
            ) : null}
          </div>
        </li>
      ))}
    </ol>
  );
}
