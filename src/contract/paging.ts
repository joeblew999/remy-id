// One paging shape for every list that can grow (users, audit events, notices to apps, OAuth
// clients), the same for Web, CLI, MCP and the REST face. A list takes `cursor` (the previous page's
// `nextCursor`, opaque) and `limit` (default PAGE_DEFAULT_LIMIT, at most PAGE_MAX_LIMIT), and answers
// `items` plus `nextCursor` (null on the last page). Pages are keyset pages (src/lib/keyset.ts),
// never OFFSET, so the ten-thousandth page costs what the first does, and nobody (an MCP tool least
// of all) can pull a whole table in one call. Counts beside a list stop at COUNT_CAP.
// tests/paging-contract.test.ts fails on a list procedure without this shape.
import { z } from "zod";
import {
  COUNT_CAP,
  CURSOR_MAX_LENGTH,
  PAGE_DEFAULT_LIMIT,
  PAGE_MAX_LIMIT,
} from "../lib/shared/paging";
import type { ToolText } from "./access";

/** The input every paged list takes (extended with its own filters). */
export const PageInputSchema = z.object({
  cursor: z
    .string()
    .min(1)
    .max(CURSOR_MAX_LENGTH)
    .optional()
    .describe("The previous page's nextCursor, as given; leave it out for the first page."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(PAGE_MAX_LIMIT)
    .default(PAGE_DEFAULT_LIMIT)
    .describe(`Items per page (default ${PAGE_DEFAULT_LIMIT}, at most ${PAGE_MAX_LIMIT}).`),
});

export const NextCursorSchema = z
  .string()
  .nullable()
  .describe("Pass it as `cursor` for the next page; null on the last page.");

/** The answer every paged list gives (extended with its own counts). */
export function pageOf<Item extends z.ZodType>(item: Item) {
  return z.object({ items: z.array(item), nextCursor: NextCursorSchema });
}

/** A count beside a list: exact below COUNT_CAP, which means "that many or more" ("10,000+"). */
export const CappedCountSchema = z
  .number()
  .int()
  .min(0)
  .max(COUNT_CAP)
  .describe(`Exact below ${COUNT_CAP}; ${COUNT_CAP} means ${COUNT_CAP} or more.`);

/** What a paged list's MCP tool tells the model, after its own words. */
export const PAGED_TOOL_NOTE = `Paged: answers up to \`limit\` items (default ${PAGE_DEFAULT_LIMIT}, at most ${PAGE_MAX_LIMIT}) and \`nextCursor\`. For more, call again with \`cursor\` set to that \`nextCursor\` (null: no more); don't raise \`limit\`. Counts stop at ${COUNT_CAP} (${COUNT_CAP} means that many or more).`;

/** A paged list's MCP tool text: its own words, then how to page. */
export function pagedTool(tool: ToolText): ToolText {
  return { ...tool, description: `${tool.description} ${PAGED_TOOL_NOTE}` };
}
