// Small building blocks shared by the /admin/* pages so every page reads the same way:
// access states, fixed-size skeletons, the one-line summary, filters, Refresh and list rows.
import { RefreshCw, Search } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { ReactNode } from "react";
import { rpcAccessProblem, rpcErrorMessage } from "../lib/rpc-errors";
import type { AccessProblem as AccessProblemWord } from "../lib/rpc-errors";
import { cn } from "../lib/utils";
import { InlineNotice } from "./Notice";
import { Button, buttonVariants } from "./ui/button";
import { Card } from "./ui/card";

export type AdminPageStatus = "loading" | "signed_out" | "forbidden" | "ready";

type AdminLoad<T> =
  | { kind: "ok"; data: T }
  | { kind: "problem"; problem: AccessProblemWord }
  | { kind: "error"; message: string };

/** Runs an admin oRPC read and sorts the outcome: data, signed out / not staff, or a message. */
async function adminLoad<T>(read: () => Promise<T>, fallback: string): Promise<AdminLoad<T>> {
  try {
    return { kind: "ok", data: await read() };
  } catch (error_) {
    const problem = rpcAccessProblem(error_);
    if (problem) {
      return { kind: "problem", problem };
    }
    return { kind: "error", message: rpcErrorMessage(error_, fallback) };
  }
}

/**
 * Loads an admin page's data on mount and whenever `key` changes (e.g. the filters), keeping the
 * old data on screen while a newer request runs; only the newest request's answer is applied.
 * `refresh` is for the header button (spins it), `reload` for after a change.
 */
export function useAdminData<T>(read: () => Promise<T>, fallback: string, key = "") {
  const [status, setStatus] = useState<AdminPageStatus>("loading");
  const [data, setData] = useState<T | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const latest = useRef(0);

  function apply(result: AdminLoad<T>) {
    if (result.kind === "problem") {
      setStatus(result.problem);
      return;
    }
    if (result.kind === "ok") {
      setData(result.data);
      setLoadError(null);
    } else {
      setLoadError(result.message);
    }
    setStatus("ready");
  }

  function reload(): Promise<void> {
    const request = ++latest.current;
    return adminLoad(read, fallback).then((result) => {
      if (request === latest.current) {
        apply(result);
      }
    });
  }

  // Not a dependency itself: it always reads the current `read` (filters) when `key` changes.
  const loadForKey = useEffectEvent(() => {
    void reload();
  });
  useEffect(() => {
    loadForKey();
  }, [key]);

  function refresh() {
    setRefreshing(true);
    void reload().finally(() => setRefreshing(false));
  }

  return { status, data, setData, loadError, refreshing, refresh, reload };
}

/** Text input style shared with /account (shadcn/ui input). */
export const fieldClass =
  "h-9 w-full rounded-md border border-input bg-background px-3 text-base shadow-xs outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/30 sm:text-sm";

export function formatWhen(ms: number | null | undefined): string {
  if (!ms) {
    return "—";
  }
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Muted "a · b · c" line that skips empty parts. */
export function metaLine(parts: Array<string | null | undefined | false>): string {
  return parts.filter(Boolean).join(" · ");
}

/** Signed out: a way to sign in. Signed in but not in ADMIN_EMAILS: say so. */
export function AccessProblem({ status }: { status: "signed_out" | "forbidden" }) {
  if (status === "forbidden") {
    return (
      <InlineNotice tone="error">Your account is not in ADMIN_EMAILS for Remy ID.</InlineNotice>
    );
  }
  return (
    <div className="flex flex-col items-start gap-3">
      <p className="text-sm text-muted-foreground">Sign in with an admin account to continue.</p>
      <a href="/sign-in" className={buttonVariants()}>
        Sign in
      </a>
    </div>
  );
}

/** Header Refresh button. Shown (disabled) while the page loads so the header never shifts. */
export function RefreshButton({
  onRefresh,
  refreshing,
  disabled,
}: {
  onRefresh: () => void;
  refreshing: boolean;
  disabled?: boolean;
}) {
  return (
    <Button variant="outline" size="sm" onClick={onRefresh} disabled={disabled || refreshing}>
      <RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} aria-hidden="true" />
      Refresh
    </Button>
  );
}

/** A grey bar exactly one text line tall, so swapping in the real text moves nothing. */
export function SkeletonText({
  className,
  size = "sm",
}: {
  className?: string;
  size?: "sm" | "xs";
}) {
  return (
    <span className={cn("flex items-center", size === "sm" ? "h-5" : "h-4")} aria-hidden="true">
      <span
        className={cn(
          "block animate-pulse rounded bg-muted",
          size === "sm" ? "h-3.5" : "h-3",
          className,
        )}
      />
    </span>
  );
}

/** Placeholder rows with the same height as a list row of `lines` text lines (2 or 3). */
export function ListSkeleton({
  rows = 5,
  lines = 2,
  label,
}: {
  rows?: number;
  lines?: 2 | 3;
  label: string;
}) {
  const ids = Array.from({ length: rows }, (_, i) => `skeleton-${i}`);
  return (
    <Card className="overflow-hidden" aria-busy="true">
      <ul className="divide-y divide-border">
        {ids.map((id) => (
          <li key={id} className="space-y-0.5 px-4 py-3">
            <SkeletonText className="w-48 max-w-full" />
            <SkeletonText size="xs" className="w-80 max-w-full" />
            {lines === 3 ? <SkeletonText size="xs" className="w-56 max-w-full" /> : null}
          </li>
        ))}
      </ul>
      <span className="sr-only">{label}</span>
    </Card>
  );
}

export interface SummaryItem {
  value: number;
  label: string;
}

/** "25 users · 1 staff · 33 active sessions": counts in one quiet line instead of stat cards. */
export function SummaryLine({ items, lead }: { items: Array<SummaryItem>; lead?: string }) {
  return (
    <p className="text-sm text-muted-foreground">
      {lead ? <span>{lead} </span> : null}
      {items.map((item, i) => (
        <span key={item.label} className="whitespace-nowrap">
          {i > 0 ? <span aria-hidden="true"> · </span> : null}
          <span className="font-medium text-foreground tabular-nums">{item.value}</span>{" "}
          {item.label}
        </span>
      ))}
    </p>
  );
}

/** A row of mutually exclusive filter choices (e.g. All / Auth / Admin). */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex shrink-0 rounded-md border border-input bg-background p-0.5 shadow-xs"
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={selected}
            onClick={() => onChange(option.value)}
            className={cn(
              "h-[26px] cursor-pointer rounded-[5px] px-2.5 text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
              selected && "bg-secondary text-foreground",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/** Search box: Enter or Filter applies it, Clear resets it. */
export function SearchForm({
  label,
  placeholder,
  value,
  onChange,
  onSubmit,
  onClear,
  active,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onClear: () => void;
  /** A search is applied (shows Clear). */
  active: boolean;
}) {
  return (
    <form
      role="search"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
      className="flex w-full min-w-0 gap-2 sm:w-auto"
    >
      <div className="relative min-w-0 flex-1 sm:w-60 sm:flex-none">
        <Search
          className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <input
          type="search"
          aria-label={label}
          className={cn(fieldClass, "h-8 pl-8")}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
        />
      </div>
      <Button type="submit" variant="outline" size="sm">
        Filter
      </Button>
      {active ? (
        <Button type="button" variant="ghost" size="sm" onClick={onClear}>
          Clear
        </Button>
      ) : null}
    </form>
  );
}

/** Bordered list; dims while a refresh or filter change is in flight. */
export function ListCard({ children, busy }: { children: ReactNode; busy?: boolean }) {
  return (
    <Card
      className={cn("overflow-hidden transition-opacity", busy && "opacity-60")}
      aria-busy={busy || undefined}
    >
      <ul className="divide-y divide-border">{children}</ul>
    </Card>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
      {children}
    </p>
  );
}
