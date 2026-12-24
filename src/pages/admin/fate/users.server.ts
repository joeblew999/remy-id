// The staff user list on fate (plans/fate-gui.md), loaded on the server for a full page load: the
// page's one fate request runs in-process (fate server → oRPC router, with this request's session),
// and its snapshot renders the first HTML and hydrates the browser's cache without a second fetch.
// Client navigations and link prefetches skip it and let the browser ask /fate.
// The page gate (src/middleware/02.page-gate.ts) has already refused anyone who isn't staff.
import { defineHandler } from "void";
import type { InferProps } from "void";
import { prefetchPage } from "void-fate/server";
import { usersPageRequest } from "../../../fate/views";

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  const search = c.req.query("q")?.trim() ?? "";
  const result = await prefetchPage(c, (fate) => fate.request(usersPageRequest(search)));
  return result
    ? { search, snapshot: result.snapshot, status: "found" as const }
    : { search, snapshot: null, status: "navigated" as const };
});
