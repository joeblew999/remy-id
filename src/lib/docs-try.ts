// The /docs/try page's public client (DOCS_TRY_CLIENT_ID, src/lib/setup-spec.ts), a setup item that
// round-trips like the MCP client: its state for setup.status and public.docsTry, its registration
// for setup.restore (`bun run setup docs-try`, the Web "Set up" button, setup_restore) and its
// removal for setup.remove (`bun run setup docs-try -- --remove`, the Web "Remove" button,
// setup_remove). The Worker does all three itself: the client has no secret to keep anywhere.
//
// The page acts as an outside app would (src/components/DocsTry.tsx), so the client is registered
// as one: a native (public, PKCE) client, not first party, open to anyone, with the consent screen.
import { oauthClientTable } from "@auth-schema";
import { eq } from "void/db";
import { PRODUCTION_REDIRECTS, isLocalRemyId, safeParseStringArray } from "./admin";
import type { AuditNote, RequestMeta } from "./audit";
import { deleteClient, registerClient } from "./clients";
import { isClientStaffOnly, readClientFirstParty } from "./policy";
import { primaryDb } from "./primary-db";
import {
  DOCS_TRY_CLIENT_ID,
  DOCS_TRY_CLIENT_NAME,
  DOCS_TRY_SCOPES,
  docsTryRedirectUris,
} from "./setup-spec";
import type { DocsTryClientState, RemyIdSite } from "./setup-spec";

/**
 * The redirect URIs the client needs on this site: /docs/try at each of the target's addresses,
 * and on a Remy ID on a developer's machine also at the address the request came to.
 */
export function docsTryExpectedRedirects(site: RemyIdSite, requestUrl?: string): Array<string> {
  const local = requestUrl && isLocalRemyId(requestUrl) ? [new URL(requestUrl).origin] : [];
  return docsTryRedirectUris([...site.origins, ...local]);
}

function sameSet(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  const left = new Set(a);
  return left.size === new Set(b).size && b.every((value) => left.has(value));
}

/**
 * The client as setup.status sees it, read from the D1 primary (registerClient writes it just
 * before a restore reads it back). Fails closed to "missing": the page then says it isn't set up.
 */
export async function docsTryClientState(
  expected: ReadonlyArray<string>,
): Promise<DocsTryClientState> {
  try {
    const row = await primaryDb()
      .select({
        disabled: oauthClientTable.disabled,
        redirectUris: oauthClientTable.redirectUris,
        tokenEndpointAuthMethod: oauthClientTable.tokenEndpointAuthMethod,
      })
      .from(oauthClientTable)
      .where(eq(oauthClientTable.clientId, DOCS_TRY_CLIENT_ID))
      .get();
    if (!row) {
      return "missing";
    }
    if (row.disabled) {
      return "disabled";
    }
    const drifted =
      !sameSet(safeParseStringArray(row.redirectUris), expected) ||
      row.tokenEndpointAuthMethod !== "none" ||
      (await readClientFirstParty(DOCS_TRY_CLIENT_ID)) ||
      (await isClientStaffOnly(DOCS_TRY_CLIENT_ID));
    return drifted ? "drifted" : "ok";
  } catch {
    return "missing";
  }
}

/**
 * Registers the client, or sets it back to what the page needs (its redirects, a public client,
 * not first party, open to anyone, with the consent screen), through clients.register's code.
 * A disabled client stays disabled: enabling it is staff's choice on /admin/clients.
 */
export async function registerDocsTryClient(
  expected: ReadonlyArray<string>,
  actorEmail: string,
  meta: RequestMeta,
  note: AuditNote | undefined,
  requestUrl?: string,
): Promise<"created" | "updated"> {
  const result = await registerClient(
    {
      clientId: DOCS_TRY_CLIENT_ID,
      name: DOCS_TRY_CLIENT_NAME,
      applicationType: "native",
      redirectUris: [...expected],
      postLogoutRedirectUris: [...expected],
      scopes: [...DOCS_TRY_SCOPES],
      skipConsent: false,
      staffOnly: false,
      testSignIn: false,
      firstParty: false,
      rotate: false,
    },
    actorEmail,
    meta,
    requestUrl ? { local: isLocalRemyId(requestUrl) } : PRODUCTION_REDIRECTS,
    note,
  );
  return result.outcome === "created" ? "created" : "updated";
}

/**
 * Deletes the client with its consents and tokens (clients.delete's deletion, without its
 * safeguards: setup owns this client). False when there was nothing to delete.
 */
export async function deleteDocsTryClient(
  actorEmail: string,
  meta: RequestMeta,
  note?: AuditNote,
): Promise<boolean> {
  const removed = await deleteClient(
    DOCS_TRY_CLIENT_ID,
    actorEmail,
    meta,
    "Removed the client /docs/try signs in with (setup remove)",
    note,
  );
  return removed !== null;
}
