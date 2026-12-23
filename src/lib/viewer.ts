// Who is looking at a page: `account.me` (src/contract/account.ts), asked once per page load and
// shared by the layout and the page. Pages use `can(viewer, scope)` to hide what the viewer can't
// do; the server still decides every call (src/app/rpc.ts). Browser only: call it from effects.
import type { AccountMe } from "../contract/account";
import { rpc } from "./rpc-client";
import type { Scope } from "./scopes";

let cached: Promise<AccountMe> | null = null;

/** The viewer (cached for the page's lifetime; a failed answer is asked again next time). */
export function loadViewer(): Promise<AccountMe> {
  if (!cached) {
    const pending = rpc.account.me({});
    cached = pending;
    pending.catch(() => {
      if (cached === pending) {
        cached = null;
      }
    });
  }
  return cached;
}

/** True when the viewer holds `scope` (false while unknown). */
export function can(viewer: Pick<AccountMe, "scopes"> | null | undefined, scope: Scope): boolean {
  return viewer?.scopes.includes(scope) ?? false;
}
