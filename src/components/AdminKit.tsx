// Small building blocks shared by the /admin/* pages so every page reads the same way: times and
// refreshing for pages filled in by their loaders, the one-line summary, filters, Refresh and list
// rows.
import { useRouter } from "@void/react";
import { RefreshCw, Search } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";
import { usePageTime } from "../lib/shared/page-time";
import { countText } from "../lib/shared/paging";
import type { TimeValue } from "../lib/shared/page-time";
import { cn } from "../lib/shared/utils";
import { Button } from "./ui/button";
import { Card } from "./ui/card";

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

function formatWhenValue(value: TimeValue): string {
  return formatWhen(typeof value === "number" ? value : null);
}

/**
 * `formatWhen` for a server-rendered page (src/lib/page-time.ts): a UTC stamp on the server and in
 * the first browser render, the viewer's local format after, so hydration matches.
 */
export function useWhen(): (ms: number | null | undefined) => string {
  return usePageTime(formatWhenValue);
}

/**
 * Refreshes the page's loader data (Void's `router.refresh()`): `reload` after a change, `refresh`
 * for the header button (spins it while the new data loads). A change also drops every prefetched
 * page (`flushAll`), as a Void action does, so another tab never shows what was there before it.
 */
export function usePageRefresh() {
  const router = useRouter();
  const [refreshing, setRefreshing] = useState(false);

  async function reload(): Promise<void> {
    router.flushAll();
    await router.refresh();
  }

  function refresh() {
    setRefreshing(true);
    void reload().finally(() => setRefreshing(false));
  }

  return { refreshing, refresh, reload };
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Muted "a · b · c" line that skips empty parts. */
export function metaLine(parts: Array<string | null | undefined | false>): string {
  return parts.filter(Boolean).join(" · ");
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

export interface SummaryItem {
  /** A count; COUNT_CAP and over shows "10,000+" (src/lib/paging.ts: counts stop there). */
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
          <span className="font-medium text-foreground tabular-nums">
            {countText(item.value)}
          </span>{" "}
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
