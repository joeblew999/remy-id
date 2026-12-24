// Paging rules shared by the contract (src/contract/paging.ts), the Worker's keyset pages
// (src/lib/keyset.ts), the page loaders, the pages and the CLI: one page size, one cap on counts,
// and the page's place in its URL. No database code (tests/layers.test.ts): the browser and the CLI
// load this file.

/** Items per page when the caller doesn't say (Web, CLI, MCP and the REST face alike). */
export const PAGE_DEFAULT_LIMIT = 50;
/** Most items one call returns: more is the next page (`cursor: nextCursor`), never a bigger limit. */
export const PAGE_MAX_LIMIT = 200;
/** Longest cursor accepted: a cursor holds only its list's name and the last row's sort keys. */
export const CURSOR_MAX_LENGTH = 512;
/**
 * Counts beside a list stop here: a count reads at most this many rows, so it costs the same with a
 * thousand rows or a million. A count equal to COUNT_CAP means "COUNT_CAP or more" ("10,000+").
 */
export const COUNT_CAP = 10_000;

/** A count as people read it: "10,000+" at the cap, else the number as it always showed. */
export function countText(n: number): string {
  return n >= COUNT_CAP ? `${COUNT_CAP.toLocaleString("en-US")}+` : String(n);
}

/** One page of a list: what every paged procedure answers (plus its own counts). */
export interface Page<Item> {
  items: Array<Item>;
  nextCursor: string | null;
}

/**
 * Every item from `start` on, following `nextCursor` to the last page (the CLI's `--all`). The
 * answer is the first page's, with every item and no next cursor.
 */
export async function followPages<Item, P extends Page<Item>>(
  fetchPage: (cursor: string | undefined) => Promise<P>,
  start?: string,
): Promise<P> {
  const first = await fetchPage(start);
  const items = [...first.items];
  let next = first.nextCursor;
  while (next) {
    const page = await fetchPage(next);
    items.push(...page.items);
    next = page.nextCursor;
  }
  return { ...first, items, nextCursor: null };
}

// ---------------------------------------------------------------------------------------------
// A paged admin page's place, kept in its URL (the loader reads it, the Pager links to it)
// ---------------------------------------------------------------------------------------------

/** Separates the cursors in `?back=` (cursors are base64url: never a dot). */
const BACK_SEPARATOR = ".";
/** Pages of Back a URL keeps; past that, Back from the oldest kept page goes to the first page. */
const BACK_MAX = 50;

/** Where a paged page is: this page's cursor (null: the first page) and the cursors before it. */
export interface PageAt {
  cursor: string | null;
  back: Array<string>;
}

/** The page's place from its `?cursor=` and `?back=`. */
export function pageAt(cursor: string | undefined, back: string | undefined): PageAt {
  return {
    cursor: cursor?.trim() || null,
    back: (back ?? "")
      .split(BACK_SEPARATOR)
      .filter((part) => part !== "")
      .slice(-BACK_MAX),
  };
}

/** The `cursor` and `back` query of a place (undefined values stay out of the URL). */
export interface PageQuery {
  cursor: string | undefined;
  back: string | undefined;
}

function queryOf(at: PageAt): PageQuery {
  return {
    cursor: at.cursor ?? undefined,
    back: at.back.length > 0 ? at.back.slice(-BACK_MAX).join(BACK_SEPARATOR) : undefined,
  };
}

/** Where Back and Next go from `at` (null: there is no such page). */
export function pagerQueries(
  at: PageAt,
  nextCursor: string | null,
): { back: PageQuery | null; next: PageQuery | null } {
  const back = at.cursor
    ? queryOf({ cursor: at.back.at(-1) ?? null, back: at.back.slice(0, -1) })
    : null;
  const next = nextCursor
    ? queryOf({ cursor: nextCursor, back: at.cursor ? [...at.back, at.cursor] : [] })
    : null;
  return { back, next };
}
