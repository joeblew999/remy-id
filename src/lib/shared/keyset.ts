// Keyset (cursor) pages for every list that can grow (src/contract/paging.ts), never OFFSET: a page
// is "the next `limit` rows after this position, in this order", read through the order's index, so
// the ten-thousandth page reads what the first does. Each list names its order once:
//
//   const USERS = keyset("users", [
//     { key: userTable.createdAt, order: "desc", kind: "date", of: (row) => row.createdAt },
//     { key: userTable.id, order: "asc", kind: "string", of: (row) => row.id },
//   ]);
//   const rows = await db.select({ … }).from(userTable)
//     .where(and(filters, USERS.after(cursor))).orderBy(...USERS.orderBy).limit(limit + 1);
//   const { items, nextCursor } = USERS.page(rows, limit);
//
// The last key is unique (a row's rowid or a unique id), so the order is total and a cursor names
// one exact position: walking every page gives every row once, with no gap and no repeat, even when
// rows share a time. A cursor is opaque (base64url JSON of the list's name and the last row's keys);
// one that isn't this list's is refused with AdminError 400, BAD_REQUEST through runAdmin.
//
// cappedCount() is the counting rule beside every list: a COUNT that stops at COUNT_CAP rows.
//
// A search or filter goes through its own index (an exact value, a prefix or a range), and SQLite
// then sorts what it found into the list's order: cheap below COUNT_CAP matches. At COUNT_CAP or
// more the matches are common, so the page reads the order's index newest-first and filters as it
// goes (walkOrder() switches the other indexes off): both ways a page never sorts more than
// COUNT_CAP rows nor scans the table for a rare match. (A search ordered by its own index, like
// the users' address search, needs neither.)
import { and, asc, count, db, desc, or, sql } from "void/db";
import type { AnyColumn, SQL } from "void/db";
import { AdminError } from "../admin/admin";
import { COUNT_CAP, CURSOR_MAX_LENGTH, PAGE_DEFAULT_LIMIT, PAGE_MAX_LIMIT } from "./paging";
import type { Page } from "./paging";

/** What a cursor value is: a number, a string, or a time (a Date column, kept as milliseconds). */
type KeyKind = "number" | "string" | "date";
type KeyValue = number | string;

export interface KeyPart<Row> {
  /** The column, or an SQL expression such as a table's rowid. */
  key: AnyColumn | SQL;
  order: "asc" | "desc";
  kind: KeyKind;
  /** The row's value of this key. */
  of: (row: Row) => number | string | Date;
}

export interface Keyset<Row> {
  /** ORDER BY for the list: every key, in order. */
  orderBy: Array<SQL>;
  /** The rows after `cursor` (undefined: from the first row). A bad cursor throws AdminError 400. */
  after: (cursor: string | null | undefined) => SQL | undefined;
  /** The first `limit` of `limit + 1` rows, and the cursor after the last one when there are more. */
  page: <R extends Row>(rows: Array<R>, limit: number) => Page<R>;
}

export const INVALID_CURSOR = "Invalid cursor: start again from the first page.";

/** A page size from a caller: the default when absent, kept between 1 and PAGE_MAX_LIMIT. */
export function pageLimit(raw: number | null | undefined): number {
  const n = Math.floor(Number(raw ?? PAGE_DEFAULT_LIMIT)) || PAGE_DEFAULT_LIMIT;
  return Math.min(Math.max(1, n), PAGE_MAX_LIMIT);
}

function toBase64Url(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) {
    return null;
  }
  try {
    const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function invalidCursor(): never {
  throw new AdminError(400, INVALID_CURSOR);
}

function valueOf(kind: KeyKind, raw: number | string | Date): KeyValue {
  return typeof raw === "object" ? raw.getTime() : kind === "string" ? String(raw) : Number(raw);
}

function fits(kind: KeyKind, value: unknown): value is KeyValue {
  return kind === "string"
    ? typeof value === "string"
    : typeof value === "number" && Number.isSafeInteger(value);
}

/** One list's order, its cursors, and how a page is cut (see the top of this file). */
export function keyset<Row>(name: string, parts: ReadonlyArray<KeyPart<Row>>): Keyset<Row> {
  if (parts.length === 0) {
    throw new Error(`keyset ${name}: no keys`);
  }

  function decode(cursor: string): Array<KeyValue> {
    if (cursor.length > CURSOR_MAX_LENGTH) {
      invalidCursor();
    }
    const json = fromBase64Url(cursor);
    let parsed: unknown;
    try {
      parsed = json === null ? null : JSON.parse(json);
    } catch {
      invalidCursor();
    }
    if (!Array.isArray(parsed) || parsed.length !== parts.length + 1 || parsed[0] !== name) {
      invalidCursor();
    }
    return parts.map((part, i) => {
      const value: unknown = parsed[i + 1];
      return fits(part.kind, value) ? value : invalidCursor();
    });
  }

  /**
   * Rows after `values` from key `i` on: `k <= v AND (k < v OR <the rest>)`, so `k` uses its index.
   * A time is compared as the milliseconds its column stores (timestamp_ms).
   */
  function from(values: ReadonlyArray<KeyValue>, i: number): SQL | undefined {
    const { key, order } = parts[i];
    const value = values[i];
    const strictly = order === "desc" ? sql`${key} < ${value}` : sql`${key} > ${value}`;
    if (i === parts.length - 1) {
      return strictly;
    }
    const orEqual = order === "desc" ? sql`${key} <= ${value}` : sql`${key} >= ${value}`;
    return and(orEqual, or(strictly, from(values, i + 1)));
  }

  return {
    orderBy: parts.map((part) => (part.order === "desc" ? desc(part.key) : asc(part.key))),
    after: (cursor) => (cursor ? from(decode(cursor), 0) : undefined),
    page: (rows, limit) => {
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      const nextCursor =
        rows.length > limit && last
          ? toBase64Url(
              JSON.stringify([name, ...parts.map((part) => valueOf(part.kind, part.of(last)))]),
            )
          : null;
      return { items, nextCursor };
    },
  };
}

type CountSource = Parameters<ReturnType<typeof db.select>["from"]>[0];

/**
 * COUNT(*) of `source` rows matching `where`, stopping at COUNT_CAP: it never reads more than
 * COUNT_CAP matching rows (an unfiltered count reads COUNT_CAP index entries at most). A result of
 * COUNT_CAP means "COUNT_CAP or more". A query for db.batch(): `const [[{ n }]] = await db.batch([...])`.
 */
export function cappedCount(source: CountSource, where?: SQL) {
  const capped = db
    .select({ one: sql<number>`1`.as("one") })
    .from(source)
    .where(where)
    .limit(COUNT_CAP)
    .as("capped");
  return db.select({ n: count() }).from(capped);
}

/**
 * Whether a searched page should walk its order's index (see the top of this file): the search
 * matched COUNT_CAP or more rows, so sorting every match would cost more than walking to a page.
 */
export function walksOrder(matched: number): boolean {
  return matched >= COUNT_CAP;
}

/**
 * The column for a search: with `walk`, its indexes switched off (SQLite's unary `+` keeps the
 * value), so the query walks its ORDER BY index instead; else the plain column.
 */
export function walkOrder(column: AnyColumn, walk: boolean): SQL {
  return walk ? sql`+${column}` : sql`${column}`;
}
