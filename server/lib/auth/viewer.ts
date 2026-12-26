// Who is looking at a page: `account.me` (src/contract/account.ts), which each page's loader asks
// the router for (src/app/page-rpc.ts) and hands the page as `viewer`. Pages use
// `can(viewer, scope)` to hide what the viewer can't do; the server still decides every call
// (src/app/rpc.ts).
import type { AccountMe } from "../../contract/account";
import type { Scope } from "../admin/scopes";

/** True when the viewer holds `scope` (false while unknown). */
export function can(viewer: Pick<AccountMe, "scopes"> | null | undefined, scope: Scope): boolean {
  return viewer?.scopes.includes(scope) ?? false;
}
