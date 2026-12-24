// Times on server-rendered pages. The Worker renders in UTC and in its own Intl data; the browser
// hydrates in the viewer's time zone and its own. Text that differs breaks hydration, so React
// throws the server HTML away and renders again. So every time on a page goes through
// `usePageTime`: on the server and in the browser's first (hydrating) render it is a fixed UTC
// stamp with no Intl in it ("2026-12-24 15:04 UTC"); right after, the page's own local format.
import { useCallback, useSyncExternalStore } from "react";

export type TimeValue = string | number | Date | null | undefined;

function toDate(value: TimeValue): Date | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "2026-12-24 15:04 UTC", the same on every runtime and in every time zone; "" for none. */
export function utcStamp(value: TimeValue): string {
  const date = toDate(value);
  if (!date) {
    return "";
  }
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

const noSubscribe = () => () => {};

/** False on the server and during hydration, true from the render right after (and on later mounts). */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}

/**
 * `format` once the page is live in the browser; the UTC stamp before that, so the server HTML and
 * the first browser render agree. No value (or a bad one) always goes to `format`, which says
 * what "none" looks like ("—", "").
 */
export function usePageTime<A extends Array<unknown>>(
  format: (value: TimeValue, ...rest: A) => string,
): (value: TimeValue, ...rest: A) => string {
  const hydrated = useHydrated();
  return useCallback(
    (value: TimeValue, ...rest: A) =>
      hydrated || toDate(value) === null ? format(value, ...rest) : utcStamp(value),
    [hydrated, format],
  );
}
