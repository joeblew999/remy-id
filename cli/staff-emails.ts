// Remy ID's staff for Cloudflare Access's staff policy (plans/product.md stage 8): ADMIN_EMAILS (the
// bootstrap list, from the secrets store) plus the staff added in /admin/users, read through the
// contract (`users.staff.list`, every page). The Worker has no Cloudflare token, so it can't change
// the policy itself: `bun run setup access` writes it from this list and `bun run doctor` compares
// it. A removed member left in the policy is still refused by Remy ID's own staff check.
import { createRpcClient } from "../src/lib/rpc-client";
import { rpcErrorMessage } from "../src/lib/rpc-errors";
import { accessHeaders, adminAuth, adminRpc, remyIdOrigin } from "./_lib";
import { parseAdminEmails } from "./core-secrets-plan";

/** ADMIN_EMAILS first, then the added staff, lower-cased, each once. */
export function mergeStaffEmails(
  bootstrap: ReadonlyArray<string>,
  added: ReadonlyArray<string>,
): Array<string> {
  return [...new Set([...bootstrap, ...added].map((email) => email.trim().toLowerCase()))].filter(
    Boolean,
  );
}

export interface StaffEmails {
  readonly emails: Array<string>;
  /** Why only ADMIN_EMAILS is in `emails` (the added staff couldn't be read), or null. */
  readonly warning: string | null;
}

/** The admin client for reading the list, or null when this run can't act as staff. */
function staffReader() {
  const origin = remyIdOrigin();
  const secret = process.env.BETTER_AUTH_SECRET?.trim();
  // The signed path first here: a sign-in that has ended would stop the run, and doctor never stops.
  if (secret) {
    return createRpcClient(origin, { signWith: secret, headers: accessHeaders(origin) });
  }
  return adminAuth(origin).kind === "person" ? adminRpc(origin) : null;
}

/** Every added staff address, through `users.staff.list` (paged). */
async function addedStaff(): Promise<Array<string> | string> {
  const rpc = staffReader();
  if (!rpc) {
    return "no sign-in and no BETTER_AUTH_SECRET to read them with";
  }
  const emails: Array<string> = [];
  let cursor: string | undefined;
  try {
    for (let page = 0; page < 10; page++) {
      const result = await rpc.users.staff.list({ limit: 200, ...(cursor ? { cursor } : null) });
      emails.push(...result.items.map((item) => item.email));
      if (!result.nextCursor) {
        return emails;
      }
      cursor = result.nextCursor;
    }
    return emails;
  } catch (error) {
    return rpcErrorMessage(error);
  }
}

/**
 * Remy ID's staff on this target. When the added staff can't be read (the Worker down, an older
 * deploy without them), ADMIN_EMAILS alone, with a warning saying so.
 */
export async function remyIdStaffEmails(): Promise<StaffEmails> {
  const bootstrap = (parseAdminEmails(process.env.ADMIN_EMAILS ?? "") ?? "")
    .split(",")
    .filter(Boolean);
  const added = await addedStaff();
  if (typeof added === "string") {
    return {
      emails: mergeStaffEmails(bootstrap, []),
      warning: `the staff added in Admin could not be read (${added}): ADMIN_EMAILS only`,
    };
  }
  return { emails: mergeStaffEmails(bootstrap, added), warning: null };
}
