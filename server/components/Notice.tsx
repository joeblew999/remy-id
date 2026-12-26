// Success/error messages shown next to the control that caused them, instead of a page-wide
// banner. Used by /account and every /admin/* page.
import { CircleAlert, CircleCheck, Info, X } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";
import { m } from "../lib/shared/i18n";
import { cn } from "../lib/shared/utils";

/** success: it worked · error: it failed · info: neither (e.g. "run this in a terminal"). */
export type NoticeTone = "success" | "error" | "info";

const TONE_STYLE: Record<NoticeTone, string> = {
  success: "bg-emerald-50 text-emerald-800",
  error: "bg-red-50 text-red-800",
  info: "bg-muted text-foreground",
};

const TONE_ICON = { success: CircleCheck, error: CircleAlert, info: Info } as const;

export function InlineNotice({
  tone,
  children,
  onDismiss,
  className,
}: {
  tone: NoticeTone;
  children: ReactNode;
  onDismiss?: () => void;
  className?: string;
}) {
  const Icon = TONE_ICON[tone];
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "flex items-start gap-2 rounded-md px-3 py-2 text-sm",
        TONE_STYLE[tone],
        className,
      )}
    >
      <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1 break-words">{children}</div>
      {onDismiss ? (
        <button
          type="button"
          onClick={onDismiss}
          aria-label={m.dismiss()}
          className="-me-1 shrink-0 cursor-pointer rounded p-0.5 opacity-60 outline-none hover:opacity-100 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

/** A message plus the spot it belongs to, e.g. "profile", "register" or "client:<id>". */
export interface Feedback {
  at: string;
  tone: NoticeTone;
  text: string;
}

/** One message at a time; each spot on the page renders only the message tagged with its name. */
export function useFeedback() {
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  return {
    show: (at: string, tone: NoticeTone, text: string) => setFeedback({ at, tone, text }),
    success: (at: string, text: string) => setFeedback({ at, tone: "success", text }),
    error: (at: string, text: string) => setFeedback({ at, tone: "error", text }),
    clear: () => setFeedback(null),
    /** The message for this spot, or null. */
    at: (where: string): Feedback | null => (feedback?.at === where ? feedback : null),
  };
}

export function FeedbackNotice({
  feedback,
  onDismiss,
  className,
}: {
  feedback: Feedback | null;
  onDismiss?: () => void;
  className?: string;
}) {
  if (!feedback) {
    return null;
  }
  return (
    <InlineNotice tone={feedback.tone} onDismiss={onDismiss} className={className}>
      {feedback.text}
    </InlineNotice>
  );
}
